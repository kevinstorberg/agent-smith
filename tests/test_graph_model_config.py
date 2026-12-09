from __future__ import annotations

from pathlib import Path

import pytest

from scripts.shared.env import read_env_file
from services.chat.participants import (
    CHAT_MODEL_ROLE,
    ChatParticipant,
    chat_participants,
)
from services.graphs.model_config import (
    BedrockProfileAuth,
    load_model_config,
    resolve_model_id,
    resolve_request_timeout,
)

REPO_ROOT = Path(__file__).resolve().parents[1]
API_KEY = "bedrock-test-key-0000000000000000"
MANTLE_TEMPLATE = "https://bedrock-mantle.{region}.api.aws/v1"
RUNTIME_TEMPLATE = "https://bedrock-runtime.{region}.amazonaws.com/openai/v1"
RUNTIME_US_EAST_1 = "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1"
MANTLE_US_EAST_1 = "https://bedrock-mantle.us-east-1.api.aws/v1"

BASE_ENV = {
    "MODEL_PROVIDER": "bedrock",
    "AWS_REGION": "us-east-1",
    "MODEL_TEMPERATURE": "1.0",
    "MODEL_TOP_P": "0.95",
    "MODEL_MAX_TOKENS": "8192",
    "MODEL_MAX_RETRIES": "6",
    "MODEL_REQUEST_TIMEOUT": "300",
    "MODEL_STREAMING": "false",
    "BIG_MODEL_ID": "us.moonshotai.kimi-k3",
    "BIG_MODEL_SERVER_URL": RUNTIME_TEMPLATE,
    "SMALL_MODEL_ID": "qwen.qwen3-coder-480b-a35b-instruct",
    "SMALL_MODEL_SERVER_URL": MANTLE_TEMPLATE,
    "OPINION_MODEL_PRESET": "BIG",
    "MODEL_AUTH_MODE": "api_key",
    "MODEL_API_KEY": API_KEY,
}


def env(**overrides: str | None) -> dict[str, str]:
    merged = {**BASE_ENV, **overrides}
    return {name: value for name, value in merged.items() if value is not None}


def test_role_reads_model_endpoint_from_preset_and_shared_limits():
    config = load_model_config("opinion", env=env())

    assert config.settings_chain == ("OPINION", "BIG", "MODEL")
    assert config.provider == "bedrock"
    assert config.model_id == "us.moonshotai.kimi-k3"
    assert config.server_url == RUNTIME_US_EAST_1
    assert config.authentication.api_key == API_KEY
    assert config.max_tokens == 8192
    assert (config.temperature, config.top_p) == (1.0, 0.95)
    assert (config.max_retries, config.request_timeout) == (6, 300.0)
    assert config.streaming is False
    assert config.extra_body is None


def test_explicit_role_settings_override_global_limits():
    config = load_model_config("opinion", env=env(OPINION_MODEL_MAX_TOKENS="32768"))

    assert config.max_tokens == 32768


def test_preset_names_are_normalized():
    config = load_model_config("opinion", env=env(OPINION_MODEL_PRESET=" big "))

    assert config.model_id == "us.moonshotai.kimi-k3"


def test_grader_uses_its_own_preset_and_shared_credentials():
    config = load_model_config(
        "opinion_grader", env=env(OPINION_GRADER_MODEL_PRESET="SMALL")
    )

    assert config.settings_chain == ("OPINION_GRADER", "SMALL", "MODEL")
    assert config.model_id == "qwen.qwen3-coder-480b-a35b-instruct"
    assert config.server_url == MANTLE_US_EAST_1
    assert config.authentication.api_key == API_KEY
    assert config.max_tokens == 8192


def test_parent_role_settings_do_not_reach_the_child_role():
    config = load_model_config(
        "opinion_grader",
        env=env(
            OPINION_GRADER_MODEL_PRESET="SMALL", OPINION_MODEL_REQUEST_TIMEOUT="30"
        ),
    )

    assert config.request_timeout == 300.0


def test_role_without_its_own_preset_or_model_id_fails_instead_of_inheriting_one():
    with pytest.raises(ValueError) as failure:
        load_model_config("opinion_grader", env=env())

    message = str(failure.value)
    assert "has no MODEL_ID configured" in message
    assert "OPINION_GRADER_MODEL_ID" in message
    assert "OPINION_GRADER_MODEL_PRESET" in message


def test_missing_setting_lists_every_variable_that_could_set_it():
    with pytest.raises(
        ValueError,
        match="OPINION_MODEL_MAX_TOKENS, MODEL_MAX_TOKENS",
    ):
        load_model_config("opinion", env=env(MODEL_MAX_TOKENS=None))


@pytest.mark.parametrize(
    ("overrides", "match"),
    [
        (
            {"OPINION_MODEL_PRESET": "TYPO"},
            "OPINION_MODEL_PRESET has no model definition",
        ),
        ({"OPINION_MODEL_PRESET": "  "}, "OPINION_MODEL_PRESET is empty"),
        (
            {"OPINION_MODEL_PRESET": "-"},
            "OPINION_MODEL_PRESET must contain letters or digits",
        ),
        ({"OPINION_MODEL_PRESET": "model"}, "names a role settings level"),
        ({"BIG_MODEL_PRESET": "SMALL"}, "presets cannot name other presets"),
    ],
)
def test_invalid_presets_are_rejected(overrides, match):
    with pytest.raises(ValueError, match=match):
        load_model_config("opinion", env=env(**overrides))


def test_global_preset_is_used_without_parent_inheritance():
    config = load_model_config("opinion_grader", env=env(MODEL_PRESET="SMALL"))
    assert config.settings_chain == ("OPINION_GRADER", "SMALL", "MODEL")
    assert config.model_id == "qwen.qwen3-coder-480b-a35b-instruct"


def test_role_cannot_be_named_model():
    with pytest.raises(ValueError, match="cannot be named MODEL"):
        load_model_config("model", env=env())


@pytest.mark.parametrize(
    ("overrides", "match"),
    [
        (
            {"OPINION_MODEL_MAX_TOKENS": "0"},
            "OPINION_MODEL_MAX_TOKENS must be a positive integer",
        ),
        (
            {"OPINION_MODEL_MAX_TOKENS": "8192.5"},
            "OPINION_MODEL_MAX_TOKENS must be a positive integer",
        ),
        (
            {"MODEL_TOP_P": "1.5"},
            "MODEL_TOP_P must be a number in \\(0, 1\\]",
        ),
        (
            {"MODEL_TEMPERATURE": "-1"},
            "MODEL_TEMPERATURE must be a number >= 0",
        ),
        (
            {"MODEL_TEMPERATURE": "nan"},
            "MODEL_TEMPERATURE must be a number >= 0",
        ),
        (
            {"OPINION_MODEL_MAX_RETRIES": "-1"},
            "OPINION_MODEL_MAX_RETRIES must be an integer >= 0",
        ),
        (
            {"OPINION_MODEL_REQUEST_TIMEOUT": "0"},
            "OPINION_MODEL_REQUEST_TIMEOUT must be a positive number",
        ),
        (
            {"MODEL_STREAMING": "yes"},
            "MODEL_STREAMING must be true or false",
        ),
        ({"OPINION_MODEL_PROVIDER": "aws_kimi"}, "supported providers: bedrock"),
        ({"OPINION_MODEL_ID": "moonshotai/Kimi-K2.6"}, "dot notation"),
    ],
)
def test_invalid_values_name_the_variable_that_supplied_them(overrides, match):
    with pytest.raises(ValueError, match=match):
        load_model_config("opinion", env=env(**overrides))


@pytest.mark.parametrize(
    ("raw", "expected"), [("true", True), ("TRUE", True), ("false", False)]
)
def test_streaming_flag_parses_true_or_false(raw, expected):
    assert (
        load_model_config("opinion", env=env(MODEL_STREAMING=raw)).streaming is expected
    )


def test_region_placeholder_uses_the_shared_aws_region():
    config = load_model_config("opinion", env=env(AWS_REGION="us-west-2"))

    assert (
        config.server_url == "https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1"
    )


def test_literal_url_is_accepted_when_it_agrees_with_the_region():
    config = load_model_config(
        "opinion", env=env(OPINION_MODEL_SERVER_URL=MANTLE_US_EAST_1)
    )

    assert config.server_url == MANTLE_US_EAST_1


def test_literal_url_for_another_region_is_rejected():
    with pytest.raises(
        ValueError,
        match="targets region eu-central-1, but AWS_REGION is 'us-east-1'",
    ):
        load_model_config(
            "opinion",
            env=env(
                OPINION_MODEL_SERVER_URL="https://bedrock-mantle.eu-central-1.api.aws/v1"
            ),
        )


def test_region_placeholder_without_a_region_is_rejected():
    with pytest.raises(
        ValueError,
        match="uses \\{region\\}, but graph model role 'opinion' has no AWS_REGION",
    ):
        load_model_config("opinion", env=env(AWS_REGION=None))


@pytest.mark.parametrize("region", ["us_east_1", "US-EAST-1", "useast1"])
def test_malformed_region_is_rejected(region):
    with pytest.raises(ValueError, match="must be an AWS region such as us-east-1"):
        load_model_config("opinion", env=env(AWS_REGION=region))


def test_unknown_url_placeholder_is_rejected():
    with pytest.raises(ValueError, match="unknown placeholder"):
        load_model_config(
            "opinion",
            env=env(
                OPINION_MODEL_SERVER_URL="https://bedrock-runtime.{regoin}.amazonaws.com/openai/v1"
            ),
        )


@pytest.mark.parametrize(
    "url",
    [
        "http://localhost:30000/v1",
        "https://example.com/v1",
        "http://bedrock-mantle.us-east-1.api.aws/v1",
        "https://bedrock-runtime.us-east-1.amazonaws.com.evil.example/v1",
        "https://evil.example/bedrock-runtime.us-east-1.amazonaws.com",
    ],
)
def test_non_bedrock_urls_are_rejected(url):
    with pytest.raises(ValueError, match="must be an https Amazon Bedrock endpoint"):
        load_model_config("opinion", env=env(OPINION_MODEL_SERVER_URL=url))


@pytest.mark.parametrize(
    "api_key", ["", "your-bedrock-api-key", "local-kimi", "short-key"]
)
def test_placeholder_api_keys_are_rejected_without_echoing_them(api_key):
    with pytest.raises(
        ValueError, match="must be a real Amazon Bedrock API key"
    ) as failure:
        load_model_config("opinion", env=env(MODEL_API_KEY=api_key))

    if api_key:
        assert api_key not in str(failure.value)


def test_missing_api_key_lists_every_variable_that_could_set_it():
    with pytest.raises(ValueError, match="MODEL_API_KEY must be a real"):
        load_model_config("opinion", env=env(MODEL_API_KEY=None))


def test_api_key_is_kept_out_of_the_config_repr():
    assert API_KEY not in repr(load_model_config("opinion", env=env()))


@pytest.mark.parametrize(
    ("variable", "match"),
    [
        ("OPINION_MODEL_THINKING", "OPINION_MODEL_THINKING is obsolete"),
        ("OPINION_MODEL", "OPINION_MODEL is obsolete: it was renamed to MODEL_ID"),
        (
            "BIG_MODEL_BASE_URL",
            "BIG_MODEL_BASE_URL is obsolete: it was renamed to MODEL_SERVER_URL",
        ),
        (
            "GRAPH_MODEL_API_KEY",
            "Obsolete application-wide model settings",
        ),
    ],
)
def test_obsolete_settings_fail_loudly(variable, match):
    with pytest.raises(ValueError, match=match):
        load_model_config("opinion", env=env(**{variable: "anything"}))


def test_extra_body_is_parsed_into_a_read_only_mapping():
    config = load_model_config(
        "opinion",
        env=env(
            OPINION_MODEL_EXTRA_BODY='{"service_tier": "flex", "reasoning_effort": "high"}'
        ),
    )

    assert dict(config.extra_body) == {
        "service_tier": "flex",
        "reasoning_effort": "high",
    }
    with pytest.raises(TypeError):
        config.extra_body["service_tier"] = "priority"


@pytest.mark.parametrize("raw", ["not json", "[1, 2]", '"flex"'])
def test_extra_body_must_be_a_json_object(raw):
    with pytest.raises(ValueError, match="MODEL_EXTRA_BODY must be a JSON object"):
        load_model_config("opinion", env=env(MODEL_EXTRA_BODY=raw))


@pytest.mark.parametrize(
    ("field", "remedy"),
    [
        ("max_tokens", "set MODEL_MAX_TOKENS instead"),
        ("stream", "set MODEL_STREAMING instead"),
        ("model", "set MODEL_ID instead"),
        ("messages", "the graph runtime sets it"),
        ("tools", "the graph runtime sets it"),
    ],
)
def test_extra_body_cannot_override_fields_the_runtime_sends(field, remedy):
    with pytest.raises(ValueError, match=f"may not set '{field}': {remedy}"):
        load_model_config(
            "opinion", env=env(OPINION_MODEL_EXTRA_BODY=f'{{"{field}": 1}}')
        )


def test_model_id_resolves_without_credentials():
    assert (
        resolve_model_id("opinion", env=env(MODEL_API_KEY=None))
        == "us.moonshotai.kimi-k3"
    )


@pytest.mark.parametrize(
    "omitted,expected", [([], 45), (["PERSONA_MODEL_REQUEST_TIMEOUT"], 120)]
)
def test_request_timeout_resolves_role_or_global_without_credentials(omitted, expected):
    settings = {
        "PERSONA_MODEL_PRESET": "SMALL",
        "SMALL_MODEL_ID": "synthetic-model",
        "PERSONA_MODEL_REQUEST_TIMEOUT": "45",
        "CURATOR_MODEL_REQUEST_TIMEOUT": "90",
        "MODEL_REQUEST_TIMEOUT": "120",
    }
    for name in omitted:
        del settings[name]
    assert resolve_request_timeout("persona", env=settings) == expected


@pytest.mark.parametrize("timeout", ["0", "-1", "nan", "inf", "", "not-a-number"])
def test_request_timeout_resolver_rejects_invalid_policy(timeout):
    with pytest.raises(
        ValueError,
        match="PERSONA_MODEL_REQUEST_TIMEOUT must be a positive number of seconds",
    ):
        resolve_request_timeout(
            "persona", env={"PERSONA_MODEL_REQUEST_TIMEOUT": timeout}
        )


@pytest.mark.parametrize(
    "role,expected", [("persona", 45), ("meeting_memory", 120), ("meeting_speaker", 30)]
)
def test_shipped_analysis_request_timeout_policy_is_shared_with_model_factory(
    role, expected
):
    settings = _shipped_env()
    assert resolve_request_timeout(role, env=settings) == expected
    assert load_model_config(role, env=settings).request_timeout == expected


def _shipped_env() -> dict[str, str]:
    values = read_env_file(REPO_ROOT / ".env.default")
    values.update(MODEL_AUTH_MODE="api_key", MODEL_API_KEY=API_KEY)
    return values


@pytest.mark.parametrize(
    ("role", "fallback_role"),
    [
        ("opinion", None),
        ("opinion_grader", "opinion"),
        ("curator", None),
        ("curator_grader", "curator"),
        ("curator_reader", "curator"),
        ("chat_kimi", CHAT_MODEL_ROLE),
    ],
)
def test_shipped_config_runs_all_kimi_roles_on_kimi_k3_via_bedrock_runtime(
    role, fallback_role
):
    config = load_model_config(role, env=_shipped_env())

    assert config.model_id == "us.moonshotai.kimi-k3"
    assert config.server_url == RUNTIME_US_EAST_1
    assert config.max_tokens == 16384
    assert (config.streaming, config.request_timeout, config.max_retries) == (
        True,
        120.0,
        2,
    )


def test_shipped_config_gives_each_chat_participant_its_own_model():
    shipped = _shipped_env()
    participants = chat_participants(shipped)

    assert participants == [
        ChatParticipant(name="Kimi", model_role="chat_kimi"),
        ChatParticipant(name="Qwen", model_role="chat_qwen"),
    ]
    resolved = {
        p.name: load_model_config(p.model_role, env=shipped) for p in participants
    }
    assert (resolved["Kimi"].model_id, resolved["Kimi"].server_url) == (
        "us.moonshotai.kimi-k3",
        RUNTIME_US_EAST_1,
    )
    assert (resolved["Qwen"].model_id, resolved["Qwen"].server_url) == (
        "qwen.qwen3-coder-480b-a35b-instruct",
        MANTLE_US_EAST_1,
    )
    assert (
        resolved["Qwen"].max_tokens,
        resolved["Qwen"].max_retries,
        resolved["Qwen"].request_timeout,
        resolved["Qwen"].streaming,
    ) == (8192, 6, 300, False)


def test_shipped_config_requires_explicit_aws_profile():
    with pytest.raises(ValueError, match="AWS_PROFILE"):
        load_model_config("opinion", env=read_env_file(REPO_ROOT / ".env.default"))


def test_speaker_role_uses_its_small_preset_and_shared_credentials():
    shipped = _shipped_env()
    config = load_model_config("meeting_speaker", env=shipped)
    assert config.model_id == "openai.gpt-oss-20b-1:0"
    assert config.server_url == RUNTIME_US_EAST_1
    assert config.authentication.api_key == API_KEY
    assert config.max_tokens == 4096
    assert (
        config.request_timeout == 30
        and config.max_retries == 0
        and not config.streaming
    )
    assert dict(config.extra_body) == {"reasoning_effort": "low"}
    assert resolve_model_id("persona", env=shipped) == "us.moonshotai.kimi-k3"


def test_assistant_fast_default_preserves_shared_device_auth_and_global_models():
    shipped = _shipped_env()
    shipped.update(
        MODEL_AUTH_MODE="aws_profile",
        AWS_PROFILE="company-test",
        AWS_ACCOUNT_ID="111122223333",
    )
    shipped.pop("MODEL_API_KEY")
    assistant = load_model_config("assistant", env=shipped)
    opinion = load_model_config("opinion", env=shipped)
    assert assistant.model_id == "openai.gpt-oss-20b-1:0"
    assert assistant.server_url == opinion.server_url == RUNTIME_US_EAST_1
    assert (
        assistant.authentication
        == opinion.authentication
        == BedrockProfileAuth("company-test", "111122223333")
    )
    assert assistant.max_tokens == opinion.max_tokens == 16384
    assert dict(assistant.extra_body) == {"reasoning_effort": "low"}
    assert opinion.extra_body is None
    assert opinion.model_id == "us.moonshotai.kimi-k3"


PROFILE_ENV = {
    "MODEL_AUTH_MODE": "aws_profile",
    "AWS_PROFILE": "test-profile",
    "AWS_ACCOUNT_ID": "111122223333",
}


def test_profile_authentication_does_not_read_static_credentials():
    settings = env(**PROFILE_ENV, MODEL_API_KEY="invalid-and-unused")
    with pytest.raises(ValueError, match="MODEL_API_KEY is unused"):
        load_model_config("opinion", env=settings)
    del settings["MODEL_API_KEY"]
    config = load_model_config("opinion", env=settings)
    assert config.authentication == BedrockProfileAuth("test-profile", "111122223333")
    assert config.region == "us-east-1"
    assert load_model_config("opinion", env=settings) == config


@pytest.mark.parametrize(
    ("overrides", "match"),
    [
        ({"MODEL_AUTH_MODE": "ambient"}, "MODEL_AUTH_MODE"),
        ({"AWS_PROFILE": ""}, "AWS_PROFILE"),
        ({"AWS_PROFILE": "  "}, "AWS_PROFILE"),
        ({"AWS_ACCOUNT_ID": ""}, "AWS_ACCOUNT_ID"),
        ({"AWS_ACCOUNT_ID": "18042528313"}, "AWS_ACCOUNT_ID"),
        ({"AWS_ACCOUNT_ID": "١١١١٢٢٢٢٣٣٣٣"}, "AWS_ACCOUNT_ID"),
        ({"OPINION_MODEL_AUTH_MODE": "api_key"}, "application-wide"),
        ({"BIG_MODEL_AWS_PROFILE": "another"}, "application-wide"),
        ({"UNUSED_MODEL_AWS_ACCOUNT_ID": "444455556666"}, "application-wide"),
    ],
)
def test_invalid_application_authentication_is_rejected(overrides, match):
    with pytest.raises(ValueError, match=match):
        load_model_config(
            "opinion", env=env(**{**PROFILE_ENV, "MODEL_API_KEY": None, **overrides})
        )


@pytest.mark.parametrize(
    "url",
    [
        "https://bedrock-agent.us-east-1.amazonaws.com/v1",
        "https://bedrock-mantle.us-east-1.amazonaws.com/v1",
        "https://bedrock-runtime.us-east-1.api.aws/openai/v1",
        "https://bedrock-runtime.us-east-1.amazonaws.com/v1",
        "https://bedrock-mantle.us-east-1.api.aws/openai/v10",
        "https://bedrock-mantle.us-east-1.api.aws/openai/v1/extra",
        "https://bedrock-mantle.us-east-1.api.aws/v1//",
        "https://bedrock-mantle.us-east-1.api.aws/v1/../openai/v1",
        "https://bedrock-mantle.us-east-1.api.aws/v1?token=unexpected",
    ],
)
def test_profile_authentication_rejects_unsupported_endpoint_families(url):
    with pytest.raises(ValueError, match="requires a Bedrock"):
        load_model_config(
            "opinion",
            env=env(**PROFILE_ENV, MODEL_API_KEY=None, BIG_MODEL_SERVER_URL=url),
        )


@pytest.mark.parametrize(
    ("role", "parent"),
    [
        ("opinion", None),
        ("opinion_grader", "opinion"),
        ("curator", None),
        ("curator_grader", "curator"),
        ("curator_reader", "curator"),
        ("persona", "curator"),
        ("meeting_memory", "curator"),
        ("meeting_action_items", "curator"),
        ("meeting_speaker", "curator"),
        ("chat_kimi", "chat"),
        ("chat_qwen", "chat"),
    ],
)
def test_all_shipped_roles_share_profile_authentication_and_preserve_models(
    role, parent
):
    settings = _shipped_env()
    before = load_model_config(role, env=settings)
    settings.update(PROFILE_ENV)
    del settings["MODEL_API_KEY"]
    after = load_model_config(role, env=settings)
    assert after.authentication == BedrockProfileAuth("test-profile", "111122223333")
    assert (after.model_id, after.server_url, after.max_tokens, after.streaming) == (
        before.model_id,
        before.server_url,
        before.max_tokens,
        before.streaming,
    )


@pytest.mark.parametrize(
    "url",
    [
        "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
        "https://bedrock-mantle.us-east-1.api.aws/v1",
        "https://bedrock-mantle.us-east-1.api.aws/openai/v1",
        "https://bedrock-mantle.us-east-1.api.aws/openai/v1/",
    ],
)
def test_profile_auth_accepts_exact_documented_chat_completion_paths(url):
    config = load_model_config(
        "opinion", env=env(**PROFILE_ENV, MODEL_API_KEY=None, BIG_MODEL_SERVER_URL=url)
    )
    assert config.server_url == url
    assert config.region == "us-east-1"
    assert config.authentication == BedrockProfileAuth("test-profile", "111122223333")


@pytest.mark.parametrize(
    "url",
    [
        "https://bedrock-mantle.us-east-1.api.aws.attacker.invalid/v1",
        "https://bedrock-mantle.us-east-1.api.aws@attacker.invalid/v1",
        "https://bedrock-mantle-lookalike.us-east-1.api.aws/v1",
    ],
)
def test_shared_profile_endpoint_helper_rejects_lookalike_hosts(url):
    from services.graphs.model_config import bedrock_profile_region

    with pytest.raises(ValueError, match="requires a Bedrock"):
        bedrock_profile_region(url)


@pytest.mark.parametrize(
    "field,value",
    [
        ("MAX_TOKENS", "512"),
        ("MAX_RETRIES", "0"),
        ("REQUEST_TIMEOUT", "10"),
        ("STREAMING", "true"),
    ],
)
def test_named_presets_cannot_hide_explicit_spending_controls(field, value):
    with pytest.raises(ValueError, match="Presets select model IDs and endpoints only"):
        load_model_config("opinion", env=env(**{f"BIG_MODEL_{field}": value}))


def test_secret_in_misconfigured_preset_is_not_echoed():
    with pytest.raises(ValueError) as failure:
        load_model_config(
            "opinion", env=env(OPINION_MODEL_PRESET="PRIVATE_CREDENTIAL_VALUE")
        )
    assert "PRIVATE" not in str(failure.value)
