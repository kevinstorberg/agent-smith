from __future__ import annotations

import json
from pathlib import Path

import pytest

from scripts.shared.env import environment, read_env_file
from scripts.shared.settings import configuration_report


def test_single_env_overrides_documented_defaults(tmp_path):
    (tmp_path / ".env.default").write_text("DASHBOARD_PORT=7654\n")
    (tmp_path / ".env").write_text("DASHBOARD_PORT=8765\n")
    assert environment(tmp_path, "production", {})["DASHBOARD_PORT"] == "8765"


def test_role_override_uses_chat_names_from_documented_defaults(tmp_path):
    (tmp_path / ".env.default").write_text("CHAT_MODEL_NAMES=Kimi,Qwen\n")
    (tmp_path / ".env").write_text("CHAT_QWEN_MODEL_MAX_TOKENS=1024\n")
    assert (
        environment(tmp_path, "production", {})["CHAT_QWEN_MODEL_MAX_TOKENS"] == "1024"
    )


def test_assistant_settings_are_a_validated_role_and_invalid_tuning_fails():
    from scripts.shared.settings import validate_setting_names
    from services.graphs.model_config import load_model_config

    values = read_env_file(Path(__file__).resolve().parents[1] / ".env.default")
    values.update(
        MODEL_AUTH_MODE="api_key", MODEL_API_KEY="bedrock-test-key-0000000000000000"
    )
    validate_setting_names(values)
    values["ASSISTANT_MODEL_PRESET"] = "KIMI_K3"
    values["ASSISTANT_MODEL_EXTRA_BODY"] = "{}"
    assert (
        load_model_config("assistant", env=values).model_id == "us.moonshotai.kimi-k3"
    )
    values["ASSISTANT_MODEL_MAX_TOKENS"] = "invalid"
    with pytest.raises(ValueError, match="ASSISTANT_MODEL_MAX_TOKENS"):
        load_model_config("assistant", env=values)


def test_conflicting_process_and_file_credentials_fail_without_values(tmp_path):
    (tmp_path / ".env").write_text("MODEL_API_KEY=PRIVATE_FILE_KEY\n")
    with pytest.raises(ValueError, match="Settings conflict.*MODEL_API_KEY") as failure:
        environment(tmp_path, "production", {"MODEL_API_KEY": "PRIVATE_PROCESS_KEY"})
    assert "PRIVATE" not in str(failure.value)


def test_identical_inherited_settings_work_for_child_processes(tmp_path):
    (tmp_path / ".env").write_text("DASHBOARD_PORT=8765\n")
    assert (
        environment(tmp_path, "production", {"DASHBOARD_PORT": "8765"})[
            "DASHBOARD_PORT"
        ]
        == "8765"
    )


@pytest.mark.parametrize("name", [".env.production", ".env.development", ".env.test"])
def test_legacy_files_require_explicit_migration_without_reading_them(tmp_path, name):
    (tmp_path / name).write_text("PRIVATE_INVALID_CONTENT")
    with pytest.raises(ValueError, match="Migrate") as failure:
        environment(tmp_path, "production", {})
    assert "PRIVATE" not in str(failure.value)


@pytest.mark.parametrize(
    "name",
    [
        "DATABASE_URL_PRODUCTION",
        "DATABASE_URL_TEST",
        "DATABASE_ULR",
        "GRAPH_MODEL_AUTH_MODE",
        "OPINION_MODEL_SERVER_API_KEY",
        "CHAT_MODEL_REQUEST_TIMEOUT",
        "MODEL_API_KEI",
        "MODEL_ID",
        "AWS_COSTS_PROFILE",
        "AWS_ACCESS_KEY_ID",
    ],
)
def test_obsolete_or_misspelled_settings_are_never_silently_ignored(tmp_path, name):
    (tmp_path / ".env").write_text(f"{name}=PRIVATE_VALUE\n")
    with pytest.raises(ValueError, match=name) as failure:
        environment(tmp_path, "production", {})
    assert "PRIVATE_VALUE" not in str(failure.value)


def test_config_report_resolves_every_role_without_network_or_secrets(monkeypatch):
    root = Path(__file__).resolve().parents[1]
    env = {
        **read_env_file(root / ".env.default"),
        "APP_ENV": "production",
        "DATABASE_URL": "postgresql://PRIVATE_USERNAME:PRIVATE_PASSWORD@db.invalid/app",
        "AWS_PROFILE": "PRIVATE_PROFILE",
        "AWS_ACCOUNT_ID": "111122223333",
    }
    monkeypatch.setattr(
        "services.graphs.bedrock_auth.Session",
        lambda **_: pytest.fail("AWS credentials accessed"),
    )
    monkeypatch.setattr(
        "psycopg2.connect", lambda *_a, **_k: pytest.fail("Database accessed")
    )
    report = configuration_report(env)
    assert report["meeting_auth_recovery_hours"] == 48
    assert "PRIVATE" not in json.dumps(report)
    assert report["models"]["meeting_memory"] == "us.moonshotai.kimi-k3"
    assert report["models"]["assistant"] == "openai.gpt-oss-20b-1:0"
    assert report["models"]["meeting_speaker"] == "openai.gpt-oss-20b-1:0"
    assert report["models"]["chat_qwen"] == "qwen.qwen3-coder-480b-a35b-instruct"
    assert report["model_authentication"] == "aws_profile"
    assert report["database"] == {
        "host": "db.invalid",
        "port": 5432,
        "name": "app",
        "credentials": "redacted",
    }
    assert report["model_limits"]["meeting_memory"] == {
        "max_tokens": 16384,
        "max_retries": 0,
        "timeout_seconds": 120,
    }


def test_invalid_database_port_does_not_echo_credentials():
    from scripts.shared.database_safety import database_identity

    with pytest.raises(ValueError) as failure:
        database_identity("postgresql://user:PRIVATE_PASSWORD@host:PRIVATE_PORT/app")
    assert "PRIVATE" not in str(failure.value)


def test_invalid_recovery_window_fails_before_database_configuration():
    with pytest.raises(ValueError, match="MEETING_AUTH_RECOVERY_HOURS"):
        configuration_report({"MEETING_AUTH_RECOVERY_HOURS": "invalid"})


def test_test_mode_refuses_persistent_memory_path():
    from scripts.shared.database_safety import validate_memory_target

    with pytest.raises(ValueError, match="disposable temporary directory"):
        validate_memory_target(
            Path("/app"),
            {"APP_ENV": "test", "MEMORY_STORE_PATH": "/persistent/production"},
        )


def test_test_credentials_are_removed_even_with_inherited_production_selection(
    tmp_path,
):
    result = environment(
        tmp_path,
        "production",
        {
            "AGENT_SMITH_AUTOMATED_TESTS": "1",
            "APP_ENV": "production",
            "SLACK_ACCESS_TOKEN": "PRIVATE_SLACK",
            "GITHUB_PERSONAL_ACCESS_TOKEN": "PRIVATE_GITHUB",
            "MODEL_API_KEY": "PRIVATE_BEDROCK",
            "AWS_PROFILE": "PRIVATE_AWS",
            "AGENT_SMITH_EVAL_RUN": "1",
        },
    )
    assert result["APP_ENV"] == "test"
    assert "PRIVATE" not in json.dumps(result)
    assert "AGENT_SMITH_EVAL_RUN" not in result


def test_hot_reload_and_normal_launch_inspect_the_same_instance_once(monkeypatch):
    from contextlib import nullcontext
    from scripts import manage

    inspected = []

    def recorded(mode):
        inspected.append(mode)
        return 123 if mode == "production" else None

    monkeypatch.setattr(manage, "recorded_instance", recorded)
    monkeypatch.setattr(manage, "instance_lock", lambda *args: nullcontext())
    manage.validate_startup_instances("development")
    assert inspected == ["production", "development"]
    assert manage.MODES["dev"] == manage.MODES["production"] == "production"


def test_config_command_reads_only_its_checkout_and_prints_no_credentials(
    tmp_path, monkeypatch, capsys
):
    import os
    import sys
    from scripts import manage

    root = Path(__file__).resolve().parents[1]
    (tmp_path / ".env.default").write_text((root / ".env.default").read_text())
    (tmp_path / ".env").write_text(
        "DATABASE_URL=postgresql://PRIVATE_USER:PRIVATE_PASSWORD@db.invalid/app\n"
        "AWS_PROFILE=PRIVATE_PROFILE\nAWS_ACCOUNT_ID=111122223333\n"
    )
    monkeypatch.setattr(os, "environ", {})
    monkeypatch.setattr(manage, "ROOT", tmp_path)
    monkeypatch.setattr(sys, "argv", ["manage", "config"])
    assert manage.main() == 0
    output = capsys.readouterr().out
    assert "PRIVATE" not in output
    assert json.loads(output)["aws_account"] == "111122223333"


def test_custom_meeting_credential_names_are_sanitized():
    from scripts.shared.automated_tests import sanitize_automated_environment

    env = {
        "AGENT_SMITH_AUTOMATED_TESTS": "1",
        "MEETING_SOURCES_JSON": json.dumps(
            {"work": {"api_key_env": "CUSTOM_GRANOLA_AUTH"}}
        ),
        "CUSTOM_GRANOLA_AUTH": "PRIVATE_CUSTOM_CREDENTIAL",
        "WORK_GRANOLA_TOKEN": "PRIVATE_TOKEN",
    }
    sanitize_automated_environment(env)
    assert "PRIVATE" not in json.dumps(env)
    assert env["MEETING_SOURCES_JSON"] == "{}"


def test_custom_credential_reference_cannot_remove_automated_guard():
    from scripts.shared.automated_tests import sanitize_automated_environment

    env = {
        "AGENT_SMITH_AUTOMATED_TESTS": "1",
        "AGENT_SMITH_EVAL_RUN": "1",
        "MEETING_SOURCES_JSON": json.dumps(
            {"invalid": {"api_key_env": "AGENT_SMITH_AUTOMATED_TESTS"}}
        ),
    }
    sanitize_automated_environment(env)
    assert env["AGENT_SMITH_AUTOMATED_TESTS"] == "1"
    assert "AGENT_SMITH_EVAL_RUN" not in env


def test_postgres_process_environment_cannot_redirect_disposable_connections():
    from scripts.shared.automated_tests import sanitize_automated_environment

    env = {
        "AGENT_SMITH_AUTOMATED_TESTS": "1",
        "DATABASE_URL": "owned-disposable-url",
        "PGHOSTADDR": "private-target",
        "PGSERVICE": "private-service",
        "PGPASSWORD": "private-password",
        "PGPASSFILE": "private-file",
    }
    sanitize_automated_environment(env)
    assert not any(name.startswith("PG") for name in env)
    assert env["DATABASE_URL"] == "owned-disposable-url"
