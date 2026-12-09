import json
from uuid import uuid4

import pytest
from langchain_core.messages import AIMessage

from services.assistant import store
from services.assistant.gateway import Capability, Gateway, Source, fingerprint
from services.assistant.graph import run
from services.assistant.privacy import sanitize, require_private_input
from services.action_items.server import mcp
from services.chat.server import mcp as chat
from services.db import get_connection
from tests.test_action_items import action_items_empty as action_items_empty


class NativeGateway(Gateway):
    async def read_sources(self):
        return {
            name: Source(name, name, {}, fingerprint(name), server)
            for name, server in {"action-items": mcp, "chat": chat}.items()
        }


def named(gateway, name):
    return next(tool for tool in gateway.tools.values() if tool.name == name)


@pytest.mark.asyncio
async def test_gateway_exact_schema_identity_and_confirmation(action_items_empty):
    gateway = await NativeGateway().discover()
    tool = named(gateway, "action_item_create")
    prepared, args = gateway.prepare(tool.key, {"title": "Through MCP"}, str(uuid4()))
    result = await gateway.invoke(prepared, args)
    assert result["title"] == "Through MCP"
    assert not gateway.needs_confirmation(tool)
    assert gateway.needs_confirmation(tool, True)
    assert gateway.needs_confirmation(named(gateway, "action_item_delete"))
    assert not gateway.needs_confirmation(named(gateway, "action_item_get"), True)
    post = named(gateway, "chat_post")
    assert "agent" not in post.view()["inputSchema"]["properties"]
    with pytest.raises(ValueError, match="smith"):
        gateway.prepare(
            post.key, {"room_id": 1, "agent": "codex", "body": "bad"}, str(uuid4())
        )
    external = Capability("external", Source("x", "x", {}, "x", None), "get", "", {})
    assert gateway.needs_confirmation(external)


@pytest.mark.asyncio
async def test_fingerprint_reconfiguration_prevents_execution(action_items_empty):
    gateway = await NativeGateway().discover()
    tool = named(gateway, "action_item_create")
    tool.source.fingerprint = "changed"
    with pytest.raises(ValueError, match="changed"):
        await gateway.invoke(tool, {"title": "must not run"})


@pytest.mark.parametrize(
    "secret",
    [
        "ASIA" + "X" * 16,
        "ABSK" + "Y" * 60,
        "Bearer " + "Z" * 32,
        "bedrock-api-key-" + "X" * 30,
    ],
)
def test_private_values_cannot_enter_model_history(secret):
    assert secret not in json.dumps(sanitize({"text": secret}))
    with pytest.raises(ValueError):
        require_private_input({"body": secret})
    ref = {"headers": {"Authorization": "${SERVICE_TOKEN}"}}
    assert sanitize(ref) == ref
    require_private_input(ref)
    with pytest.raises(ValueError):
        require_private_input({"headers": {"Authorization": "[redacted]"}})


@pytest.mark.asyncio
async def test_real_stdio_sdk_session_discovers_fixture(tmp_path):
    import sys

    script = tmp_path / "server.py"
    script.write_text(
        'from mcp.server.fastmcp import FastMCP\nm=FastMCP("fixture")\n@m.tool()\ndef echo(text: str)->str: return text\nm.run()\n'
    )
    source = Source(
        "fixture",
        "fixture",
        {"command": sys.executable, "args": [str(script)]},
        "fixture",
        None,
    )
    gateway = Gateway()
    async with gateway.session(source) as client:
        assert [tool.name for tool in (await client.list_tools()).tools] == ["echo"]
        assert (await client.call_tool("echo", {"text": "local fixture"})).content[
            0
        ].text == "local fixture"


class ScriptedModel:
    def __init__(self, replies):
        self.replies = iter(replies)

    def bind_tools(self, tools):
        return self

    async def ainvoke(self, messages):
        return next(self.replies)


@pytest.mark.asyncio
async def test_graph_real_mcp_turn_replay_and_pending_apply(action_items_empty):
    gateway = await NativeGateway().discover()
    conversation = store.create()["id"]
    turn = str(uuid4())
    assert store.begin(conversation, turn, "Create one item")
    assert not store.begin(conversation, turn, "Create one item")
    tool = named(gateway, "action_item_create")
    model = ScriptedModel(
        [
            AIMessage(
                content="",
                tool_calls=[
                    {
                        "id": "create",
                        "name": "call_mcp_tool",
                        "args": {"key": tool.key, "arguments": {"title": "Only once"}},
                    }
                ],
            ),
            AIMessage(content="Created."),
        ]
    )
    await run(gateway, conversation, turn, model=model)
    snapshot = store.snapshot(conversation)
    assert snapshot["turn"]["status"] == "completed"
    receipt = snapshot["actions"][0]
    assert receipt["status"] == "completed"
    assert json.loads(receipt["result"])["title"] == "Only once"
    second = str(uuid4())
    store.begin(conversation, second, "Delete it")
    delete = named(gateway, "action_item_delete")
    item = json.loads(receipt["result"])
    model = ScriptedModel(
        [
            AIMessage(
                content="",
                tool_calls=[
                    {
                        "id": "delete",
                        "name": "call_mcp_tool",
                        "args": {
                            "key": delete.key,
                            "arguments": {
                                "item_id": item["id"],
                                "expected_revision": item["revision"],
                            },
                        },
                    }
                ],
            )
        ]
    )
    await run(gateway, conversation, second, model=model)
    snapshot = store.snapshot(conversation)
    assert snapshot["turn"]["status"] == "waiting_for_confirmation"
    pending = snapshot["actions"][0]
    assert pending["status"] == "pending"
    _, claimed = store.claim_action(conversation, pending["id"], True)
    assert claimed
    _, claimed = store.claim_action(conversation, pending["id"], True)
    assert not claimed
    with get_connection() as conn, conn.cursor() as cur:
        cur.execute(
            "UPDATE assistant_turns SET lease_until=now()-interval '1 second' WHERE id=%s",
            (second,),
        )
    recovered = store.snapshot(conversation)
    assert recovered["turn"]["status"] == "interrupted"
    assert recovered["actions"][0]["status"] == "uncertain"


@pytest.mark.asyncio
async def test_uncertain_remote_write_halts_without_model_retry(action_items_empty):
    gateway = await NativeGateway().discover()
    tool = named(gateway, "action_item_create")
    conversation = store.create()["id"]
    turn = str(uuid4())
    store.begin(conversation, turn, "Create only once")
    invocations = []

    async def uncertain(tool, args):
        invocations.append(args)
        raise TimeoutError("fixture remote outcome unknown")

    gateway.invoke = uncertain
    model = ScriptedModel(
        [
            AIMessage(
                content="",
                tool_calls=[
                    {
                        "id": "one",
                        "name": "call_mcp_tool",
                        "args": {"key": tool.key, "arguments": {"title": "Once"}},
                    },
                    {
                        "id": "two",
                        "name": "call_mcp_tool",
                        "args": {
                            "key": tool.key,
                            "arguments": {"title": "Must not run"},
                        },
                    },
                ],
            )
        ]
    )
    await run(gateway, conversation, turn, model=model)
    snapshot = store.snapshot(conversation)
    assert len(invocations) == 1
    assert snapshot["turn"]["status"] == "failed"
    assert snapshot["actions"][0]["status"] == "uncertain"
    assert (
        len([message for message in snapshot["messages"] if message["type"] == "tool"])
        == 2
    )


def test_credential_schemas_stay_valid_without_exposing_defaults():
    schema = {
        "type": "object",
        "properties": {
            "api_key": {
                "type": "string",
                "default": "private-default",
                "description": "Use an environment reference",
            }
        },
    }
    safe = sanitize(schema)
    assert safe["properties"]["api_key"]["type"] == "string"
    assert "private-default" not in json.dumps(safe)
    assert (
        sanitize({"headers": {"Authorization": "private-value"}})["headers"][
            "Authorization"
        ]
        == "[redacted]"
    )


def test_catalog_reuses_harness_device_scope_and_disabled_configs(tmp_path):
    from services.assistant.gateway import source_enabled

    base = {
        "configs": [
            {
                "enabled": True,
                "device": "company-laptop",
                "repo": str(tmp_path),
                "agents": ["claude"],
                "exclude": False,
            }
        ]
    }
    assert source_enabled(base, "company-laptop", {tmp_path})
    assert not source_enabled(base, "other-device", {tmp_path})
    assert not source_enabled(base, "company-laptop", {tmp_path / "other"})
    base["configs"][0]["enabled"] = False
    assert not source_enabled(base, "company-laptop", {tmp_path})
    assert not source_enabled({"configs": []}, "company-laptop", {tmp_path})


@pytest.mark.asyncio
async def test_bootstrap_uses_actual_mcp_list_result_envelope_and_keeps_aliases(
    monkeypatch,
):
    from services.assistant import gateway as module
    from services.config import DASHBOARD_PORT
    from mcp.server.fastmcp import FastMCP

    harness = FastMCP("harness fixture")
    records = [
        {
            "id": index,
            "version": 1,
            "name": name,
            "content": {
                "metadata": {
                    "url": f"http://127.0.0.1:{DASHBOARD_PORT}/mcp/action-items/"
                }
            },
            "configs": [
                {
                    "enabled": True,
                    "device": "*",
                    "repo": "*",
                    "agents": ["codex"],
                    "exclude": False,
                }
            ],
        }
        for index, name in enumerate(["action-items", "action_items"], 1)
    ]

    @harness.tool()
    def harness_list(item_type: str, project: str) -> list[dict]:
        assert item_type == "tool" and project == "agent-smith"
        return records

    monkeypatch.setattr(
        module, "native_servers", lambda: {"harness": harness, "action-items": mcp}
    )
    gateway = await Gateway().discover()
    assert len(gateway.sources) == 2
    create = [
        tool for tool in gateway.tools.values() if tool.name == "action_item_create"
    ]
    assert len(create) == 2 and create[0].key != create[1].key
    records[1]["content"]["metadata"]["headers"] = {
        "Authorization": "${ASSISTANT_FIXTURE_TOKEN}"
    }
    monkeypatch.setenv("ASSISTANT_FIXTURE_TOKEN", "fixture-one")
    old = (await gateway.read_sources())["2"].fingerprint
    monkeypatch.setenv("ASSISTANT_FIXTURE_TOKEN", "fixture-two")
    assert (await gateway.read_sources())["2"].fingerprint != old
    from copy import deepcopy

    broken = deepcopy(records[1])
    broken.update(id=3, name="broken-server")
    broken["content"]["metadata"] = {"url": "http://[invalid"}
    records.append(broken)
    discovered = await Gateway().discover()
    assert next(row for row in discovered.statuses if row["key"] == "3")[
        "status"
    ].startswith("unavailable")
    assert (
        next(row for row in discovered.statuses if row["key"] == "2")["status"]
        == "ready"
    )
    records.pop()
    records[0]["configs"][0]["enabled"] = False
    assert len(await gateway.read_sources()) == 1
    tool = next(tool for tool in create if tool.source.key == "1")
    with pytest.raises(ValueError, match="changed"):
        await gateway.invoke(tool, {"title": "must not run"})


def test_provider_usage_metadata_survives_history_serialization():
    from langchain_core.messages import messages_from_dict, messages_to_dict

    message = AIMessage(
        content="Reply",
        usage_metadata={
            "input_tokens": 10,
            "output_tokens": 5,
            "total_tokens": 15,
            "input_token_details": {"cache_read": 3},
            "output_token_details": {"reasoning": 2},
        },
        response_metadata={
            "token_usage": {
                "prompt_tokens": 10,
                "completion_tokens": 5,
                "total_tokens": 15,
            }
        },
    )
    restored = messages_from_dict(sanitize(messages_to_dict([message])))[0]
    assert restored.usage_metadata == message.usage_metadata
    assert restored.response_metadata == message.response_metadata
    assert sanitize(
        {"nextPageToken": "opaque-page-cursor", "continuation_token": "opaque-next"}
    ) == {"nextPageToken": "opaque-page-cursor", "continuation_token": "opaque-next"}
    for key in ("access_token", "refresh_token", "AWS_SESSION_TOKEN", "GITHUB_TOKEN"):
        assert sanitize({key: "private-value"})[key] == "[redacted]"
