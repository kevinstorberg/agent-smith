from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path

import httpx
from openai import BadRequestError
import pytest
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, AIMessageChunk
from langchain_core.outputs import ChatGeneration, ChatGenerationChunk, ChatResult
from langchain_openai import ChatOpenAI

from scripts.shared.env import read_env_file
from services.graphs import model_factory
from services.graphs.model_config import BedrockApiKeyAuth, GraphModelConfig
from services.graphs.model_factory import ModelOutputTruncatedError, build_chat_model

API_KEY = "bedrock-test-key-0000000000000000"
RUNTIME_US_EAST_1 = "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1"

FACTORY_ENV = {
    "MODEL_PROVIDER": "bedrock",
    "AWS_REGION": "us-east-1",
    "MODEL_TEMPERATURE": "1.0",
    "MODEL_TOP_P": "0.95",
    "MODEL_MAX_TOKENS": "16384",
    "MODEL_MAX_RETRIES": "6",
    "MODEL_REQUEST_TIMEOUT": "300",
    "MODEL_STREAMING": "false",
    "BIG_MODEL_ID": "us.moonshotai.kimi-k3",
    "BIG_MODEL_SERVER_URL": "https://bedrock-runtime.{region}.amazonaws.com/openai/v1",
    "SMALL_MODEL_ID": "qwen.qwen3-coder-480b-a35b-instruct",
    "SMALL_MODEL_SERVER_URL": "https://bedrock-mantle.{region}.api.aws/v1",
    "OPINION_MODEL_PRESET": "BIG",
    "OPINION_GRADER_MODEL_PRESET": "SMALL",
    "MODEL_AUTH_MODE": "api_key",
    "MODEL_API_KEY": API_KEY,
}


@pytest.fixture
def model_env(monkeypatch):
    """os.environ holding only FACTORY_ENV's graph model settings."""
    for name in [
        name for name in os.environ if ("_MODEL_" in name or name.startswith("MODEL_"))
    ]:
        monkeypatch.delenv(name)
    for name, value in FACTORY_ENV.items():
        monkeypatch.setenv(name, value)
    return monkeypatch


@pytest.fixture
def captured_adapter_kwargs(monkeypatch):
    captured: dict = {}

    class _FakeTransportAdapter:
        def __init__(self, **kwargs):
            captured.update(kwargs)

    monkeypatch.setattr(
        model_factory, "_ObservedChatCompletionsTransportAdapter", _FakeTransportAdapter
    )
    return captured


def test_adapter_is_built_from_the_resolved_config(model_env, captured_adapter_kwargs):
    build_chat_model("opinion")

    captured = captured_adapter_kwargs
    assert captured["model"] == "us.moonshotai.kimi-k3"
    assert captured["base_url"] == RUNTIME_US_EAST_1
    assert captured["api_key"] == API_KEY
    assert (captured["temperature"], captured["top_p"]) == (1.0, 0.95)
    assert captured["max_tokens"] == 16384
    assert (captured["max_retries"], captured["timeout"]) == (6, 300.0)
    assert captured["streaming"] is False
    assert "stream_usage" not in captured
    assert "extra_body" not in captured
    assert [type(callback).__name__ for callback in captured["callbacks"]] == [
        "_ModelGuard"
    ]


def test_shipped_memory_adapter_uses_global_timeout_and_explicit_role_retries(
    model_env, captured_adapter_kwargs
):
    for name, value in read_env_file(
        Path(__file__).resolve().parents[1] / ".env.default"
    ).items():
        if "_MODEL_" in name or name.startswith("MODEL_"):
            model_env.setenv(
                name, API_KEY if name.endswith("_MODEL_SERVER_API_KEY") else value
            )

    model_env.setenv("MODEL_AUTH_MODE", "api_key")
    model_env.delenv("OPINION_MODEL_PRESET")
    build_chat_model("meeting_memory")

    captured = captured_adapter_kwargs
    assert captured["model"] == "us.moonshotai.kimi-k3"
    assert captured["max_tokens"] == 16384
    assert captured["streaming"] is True
    assert (captured["timeout"], captured["max_retries"]) == (120, 0)


def test_shipped_assistant_serializes_fast_model_and_tools_without_network(model_env):
    from langchain_core.messages import HumanMessage
    from services.assistant.graph import TOOLS

    for name, value in read_env_file(
        Path(__file__).resolve().parents[1] / ".env.default"
    ).items():
        if "_MODEL_" in name or name.startswith("MODEL_"):
            model_env.setenv(name, value)
    model_env.setenv("MODEL_AUTH_MODE", "api_key")
    model_env.setenv("MODEL_API_KEY", API_KEY)
    model = build_chat_model("assistant")
    bound = model.bind_tools(TOOLS)
    payload = model._get_request_payload(
        [HumanMessage(content="synthetic request")], **bound.kwargs
    )
    seen = []

    def capture(request):
        seen.append(json.loads(request.content))
        assert str(request.url) == RUNTIME_US_EAST_1 + "/chat/completions"
        assert request.headers["authorization"] == "Bearer " + API_KEY
        return httpx.Response(
            400, json={"error": {"message": "synthetic capture only"}}
        )

    # Exercise SDK serialization against a transport with no network capability.
    with httpx.Client(transport=httpx.MockTransport(capture)) as transport:
        with pytest.raises(BadRequestError):
            model.root_client.with_options(
                http_client=transport, max_retries=0
            ).chat.completions.create(**payload)
    assert len(seen) == 1
    assert seen[0]["model"] == "openai.gpt-oss-20b-1:0"
    assert seen[0]["reasoning_effort"] == "low"
    assert seen[0].get("max_completion_tokens", seen[0].get("max_tokens")) == 16384
    assert seen[0]["stream"] is True
    assert {tool["function"]["name"] for tool in seen[0]["tools"]} == {
        "search_mcp_tools",
        "get_mcp_tool",
        "call_mcp_tool",
    }


def test_grader_role_builds_from_its_own_preset(model_env, captured_adapter_kwargs):
    build_chat_model("opinion_grader")

    assert captured_adapter_kwargs["model"] == "qwen.qwen3-coder-480b-a35b-instruct"
    assert (
        captured_adapter_kwargs["base_url"]
        == "https://bedrock-mantle.us-east-1.api.aws/v1"
    )
    assert captured_adapter_kwargs["api_key"] == API_KEY


def test_streaming_also_requests_usage_in_the_stream(
    model_env, captured_adapter_kwargs
):
    model_env.setenv("MODEL_STREAMING", "true")

    build_chat_model("opinion")

    assert captured_adapter_kwargs["streaming"] is True
    assert captured_adapter_kwargs["stream_usage"] is True


def test_extra_body_is_passed_through_as_a_plain_dict(
    model_env, captured_adapter_kwargs
):
    model_env.setenv("OPINION_MODEL_EXTRA_BODY", '{"service_tier": "flex"}')

    build_chat_model("opinion")

    assert captured_adapter_kwargs["extra_body"] == {"service_tier": "flex"}
    assert type(captured_adapter_kwargs["extra_body"]) is dict


def test_real_adapter_accepts_every_factory_option(model_env):
    model_env.setenv("MODEL_STREAMING", "true")
    model_env.setenv("OPINION_MODEL_EXTRA_BODY", '{"service_tier": "flex"}')

    model = build_chat_model("opinion")

    assert isinstance(model, ChatOpenAI)
    assert (
        model.model_name,
        model.max_tokens,
        model.streaming,
        model.stream_usage,
    ) == (
        "us.moonshotai.kimi-k3",
        16384,
        True,
        True,
    )
    assert model.extra_body == {"service_tier": "flex"}
    assert model.openai_api_base == RUNTIME_US_EAST_1


class _FixedReplyModel(BaseChatModel):
    """Returns one canned generation so the guard runs inside LangChain's real invoke path."""

    finish_reason: str
    metadata_only: bool = False
    streaming: bool = False

    @property
    def _llm_type(self) -> str:
        return "fixed-reply"

    def _stream(self, messages, stop=None, run_manager=None, **kwargs):
        # Streamed replies report finish_reason only on the final chunk.
        yield ChatGenerationChunk(message=AIMessageChunk(content="par"))
        yield ChatGenerationChunk(
            message=AIMessageChunk(content="tial"),
            generation_info={"finish_reason": self.finish_reason},
        )

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        if self.metadata_only:
            message = AIMessage(
                content="partial",
                response_metadata={"finish_reason": self.finish_reason},
            )
            generation = ChatGeneration(message=message)
        else:
            generation = ChatGeneration(
                message=AIMessage(content="partial"),
                generation_info={"finish_reason": self.finish_reason},
            )
        return ChatResult(generations=[generation])


def _guarded(
    finish_reason: str, *, metadata_only: bool = False, streaming: bool = False
) -> _FixedReplyModel:
    config = GraphModelConfig(
        role="opinion",
        settings_chain=("OPINION", "BIG", "MODEL"),
        provider="bedrock",
        model_id="us.moonshotai.kimi-k3",
        server_url=RUNTIME_US_EAST_1,
        authentication=BedrockApiKeyAuth(API_KEY),
        temperature=1.0,
        top_p=0.95,
        max_tokens=64,
        max_retries=2,
        request_timeout=120.0,
        streaming=False,
        extra_body=None,
    )
    return _FixedReplyModel(
        finish_reason=finish_reason,
        metadata_only=metadata_only,
        streaming=streaming,
        callbacks=[model_factory._TruncationGuard(config)],
    )


def test_truncated_reply_raises_through_ainvoke():
    with pytest.raises(ModelOutputTruncatedError) as failure:
        asyncio.run(_guarded("length").ainvoke("hello"))

    message = str(failure.value)
    assert "Graph model role 'opinion' (us.moonshotai.kimi-k3)" in message
    assert "64-token output cap" in message
    assert "OPINION_MODEL_MAX_TOKENS, MODEL_MAX_TOKENS" in message


def test_truncated_reply_raises_through_invoke():
    with pytest.raises(ModelOutputTruncatedError):
        _guarded("length").invoke("hello")


def test_truncation_on_the_final_streamed_chunk_raises():
    with pytest.raises(ModelOutputTruncatedError):
        asyncio.run(_guarded("length", streaming=True).ainvoke("hello"))


def test_complete_streamed_reply_passes_the_guard():
    assert _guarded("stop", streaming=True).invoke("hello").content == "partial"


def test_truncation_reported_only_in_response_metadata_still_raises():
    with pytest.raises(ModelOutputTruncatedError):
        _guarded("length", metadata_only=True).invoke("hello")


@pytest.mark.parametrize("finish_reason", ["stop", "tool_calls"])
def test_complete_replies_pass_the_guard(finish_reason):
    assert asyncio.run(_guarded(finish_reason).ainvoke("hello")).content == "partial"


def test_profile_mode_builds_a_lazy_callable_without_static_key_fallback(
    model_env, captured_adapter_kwargs, monkeypatch
):
    from services.graphs import bedrock_auth
    from services.graphs.bedrock_auth import BedrockProfileTokenProvider

    model_env.delenv("MODEL_API_KEY", raising=False)
    model_env.setenv("MODEL_AUTH_MODE", "aws_profile")
    model_env.setenv("AWS_PROFILE", "test-profile")
    model_env.setenv("AWS_ACCOUNT_ID", "111122223333")
    monkeypatch.setattr(
        bedrock_auth,
        "Session",
        lambda **k: pytest.fail("AWS accessed during construction"),
    )
    build_chat_model("opinion")
    assert isinstance(captured_adapter_kwargs["api_key"], BedrockProfileTokenProvider)
    assert captured_adapter_kwargs["api_key"] != API_KEY
    assert [type(c).__name__ for c in captured_adapter_kwargs["callbacks"]] == [
        "_ModelGuard"
    ]


def test_profile_model_guard_blocks_before_any_aws_access(model_env, monkeypatch):
    from services.graphs import bedrock_auth
    from scripts.shared.automated_tests import PaidModelCallBlocked

    model_env.delenv("MODEL_API_KEY", raising=False)
    model_env.setenv("MODEL_AUTH_MODE", "aws_profile")
    model_env.setenv("AWS_PROFILE", "test-profile")
    model_env.setenv("AWS_ACCOUNT_ID", "111122223333")
    monkeypatch.setattr(
        bedrock_auth,
        "Session",
        lambda **k: pytest.fail("AWS accessed during automated test"),
    )
    model = build_chat_model("opinion")
    with pytest.raises(PaidModelCallBlocked):
        model.invoke("synthetic")


def test_global_cost_controls_reach_the_model_adapter(
    model_env, captured_adapter_kwargs
):
    model_env.setenv("MODEL_MAX_TOKENS", "256")
    model_env.setenv("MODEL_MAX_RETRIES", "0")
    model_env.setenv("MODEL_REQUEST_TIMEOUT", "8")
    build_chat_model("opinion")
    assert (
        captured_adapter_kwargs["max_tokens"],
        captured_adapter_kwargs["max_retries"],
        captured_adapter_kwargs["timeout"],
    ) == (256, 0, 8)


def test_role_limit_reaches_adapter_without_changing_global_limit(
    model_env, captured_adapter_kwargs
):
    model_env.setenv("MODEL_MAX_TOKENS", "512")
    model_env.setenv("OPINION_MODEL_MAX_TOKENS", "128")
    build_chat_model("opinion")
    assert captured_adapter_kwargs["max_tokens"] == 128
    build_chat_model("opinion_grader")
    assert captured_adapter_kwargs["max_tokens"] == 512
