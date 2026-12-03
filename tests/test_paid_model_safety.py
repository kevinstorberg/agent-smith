from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
from contextlib import contextmanager, nullcontext

import httpx
import pytest

from scripts import manage
from scripts.shared.automated_tests import (
    AUTOMATED_TESTS_ENV,
    LIVE_EVALS_ENV,
    PaidModelCallBlocked,
    automated_tests_enabled,
    live_evals_enabled,
    sanitize_automated_environment,
)
from scripts.shared.env import load_dotenv
from services.graphs.model_factory import build_chat_model
from tests.test_graph_model_factory import FACTORY_ENV, model_env as model_env

ROOT = Path(__file__).resolve().parent.parent
AUTOMATED_AT_COLLECTION = automated_tests_enabled()


def test_automated_mode_is_active_at_collection():
    assert AUTOMATED_AT_COLLECTION


def test_plain_pytest_activates_protection_before_collection_despite_inherited_live_opt_in():
    env = {**os.environ, LIVE_EVALS_ENV: "1"}
    env.pop(AUTOMATED_TESTS_ENV, None)
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "-q",
            "tests/test_paid_model_safety.py",
            "-k",
            "automated_mode_is_active_at_collection",
        ],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr
    assert "1 passed" in result.stdout


@pytest.fixture
def protected_model(monkeypatch, model_env):
    sends = []

    def send(*args, **kwargs):
        sends.append("sync")
        raise AssertionError("A protected model reached HTTP send")

    async def send_async(*args, **kwargs):
        sends.append("async")
        raise AssertionError("A protected model reached HTTP send")

    monkeypatch.setattr(httpx.Client, "send", send)
    monkeypatch.setattr(httpx.AsyncClient, "send", send_async)
    monkeypatch.setenv("MODEL_MAX_RETRIES", "0")
    return build_chat_model("opinion"), sends


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["invoke", "ainvoke", "stream", "astream"])
async def test_real_model_is_blocked_before_any_http_send(
    protected_model, monkeypatch, mode
):
    model, sends = protected_model
    monkeypatch.setenv(LIVE_EVALS_ENV, "1")
    with pytest.raises(PaidModelCallBlocked, match="disabled in automated tests"):
        if mode == "invoke":
            model.invoke("synthetic canary")
        elif mode == "ainvoke":
            await model.ainvoke("synthetic canary")
        elif mode == "stream":
            list(model.stream("synthetic canary"))
        else:
            async for _ in model.astream("synthetic canary"):
                pytest.fail("Protected model yielded a chunk")
    assert sends == []


def test_model_guard_is_inherited_by_a_child_even_if_it_selects_production():
    code = """
import asyncio, json, os
import httpx
from scripts.shared.automated_tests import automated_tests_enabled, PaidModelCallBlocked
from services.graphs.model_factory import build_chat_model
os.environ['APP_ENV'] = 'production'
assert automated_tests_enabled()
sends = []
def send(*args, **kwargs):
    sends.append('sync')
    raise AssertionError('Child reached HTTP send')
async def send_async(*args, **kwargs):
    sends.append('async')
    raise AssertionError('Child reached HTTP send')
httpx.Client.send, httpx.AsyncClient.send = send, send_async
model = build_chat_model('opinion')
blocked = []
async def check():
    for mode in ('invoke', 'ainvoke', 'stream', 'astream'):
        try:
            if mode == 'invoke': model.invoke('synthetic canary')
            elif mode == 'ainvoke': await model.ainvoke('synthetic canary')
            elif mode == 'stream': list(model.stream('synthetic canary'))
            else:
                async for _ in model.astream('synthetic canary'): pass
        except PaidModelCallBlocked:
            blocked.append(mode)
    assert len(blocked) == 4 and not sends
asyncio.run(check())
print(json.dumps({'blocked': blocked, 'sends': len(sends)}))
"""
    env = {**os.environ, **FACTORY_ENV, "MODEL_MAX_RETRIES": "0", LIVE_EVALS_ENV: "1"}
    result = subprocess.run(
        [sys.executable, "-c", code],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {
        "blocked": ["invoke", "ainvoke", "stream", "astream"],
        "sends": 0,
    }


@pytest.mark.parametrize("model", ["claude-test", "gpt-test", "gemini-test"])
def test_direct_evaluator_agent_is_denied_before_context_or_sdk_use(monkeypatch, model):
    from evals.shared import runner

    monkeypatch.setattr(
        runner,
        "_load_rules_context",
        lambda: pytest.fail("Evaluator read context before the paid-call guard"),
    )
    monkeypatch.setenv(LIVE_EVALS_ENV, "1")
    with pytest.raises(PaidModelCallBlocked):
        runner.run_agent(model, "synthetic canary")


def test_direct_judge_is_denied_before_metric_construction(monkeypatch):
    from evals.shared import judge

    monkeypatch.setattr(
        judge, "GEval", lambda **kwargs: pytest.fail("Judge constructed a live metric")
    )
    with pytest.raises(PaidModelCallBlocked):
        judge.evaluate(
            "synthetic", "synthetic", judge_prompt="synthetic", rule_content="synthetic"
        )


def test_eval_cli_is_denied_before_selecting_an_environment_or_launching_pytest(
    monkeypatch, capsys
):
    monkeypatch.setattr(sys, "argv", ["manage", "evals"])
    monkeypatch.setattr(
        manage,
        "selected_environment",
        lambda *_: pytest.fail("Eval CLI selected a live environment"),
    )
    assert manage.main() == 1
    assert "disabled in automated tests" in capsys.readouterr().err


@pytest.mark.parametrize("skip_lint", [False, True])
@pytest.mark.parametrize("pytest_fails", [False, True])
def test_audit_forces_automated_mode_and_sanitizes_its_pytest_environment(
    tmp_path, monkeypatch, skip_lint, pytest_fails
):
    (tmp_path / ".env.test").write_text(
        "OPENAI_API_KEY=fake-file\nLANGSMITH_TRACING=true\n"
    )
    monkeypatch.setattr(manage, "ROOT", tmp_path)
    monkeypatch.setattr(manage, "python_executable", lambda: sys.executable)
    monkeypatch.setenv(LIVE_EVALS_ENV, "1")
    monkeypatch.setenv("PERSONA_MODEL_SERVER_API_KEY", "fake-inherited")
    captured = []
    cluster_events = []

    @contextmanager
    def cluster():
        cluster_events.append("opened")
        try:
            yield "postgresql://owned-db/agent_smith_test"
        finally:
            cluster_events.append("closed")

    def checked(command, **options):
        captured.append((command, options))
        if "pytest" in command:
            child_env = options["env"]
            assert Path(child_env["MEMORY_STORE_PATH"]).is_dir()
            assert Path(child_env["HOME"]).is_dir()
            assert child_env["HOME"] != os.environ.get("HOME")
            assert (
                Path(child_env["COSTS_CACHE_PATH"]).parent
                == Path(child_env["HOME"]).parent
            )
            assert child_env["HF_HUB_DISABLE_IMPLICIT_TOKEN"] == "1"
            assert child_env["HF_TOKEN_PATH"].startswith(
                str(Path(child_env["HOME"]).parent)
            )
            if pytest_fails:
                raise RuntimeError("synthetic pytest failure")

    monkeypatch.setattr(manage, "temporary_postgres", cluster)
    monkeypatch.setattr(manage, "checked", checked)
    expected = (
        pytest.raises(RuntimeError, match="synthetic pytest failure")
        if pytest_fails
        else nullcontext()
    )
    with expected:
        manage.audit(
            type("Args", (), {"backend_only": True, "skip_lint": skip_lint})(),
            ["-k", "synthetic"],
        )
    command, options = next(item for item in captured if "pytest" in item[0])
    assert "tests/" in command
    assert command[-2:] == ["-k", "synthetic"]
    assert [item[0] for item in captured if "ruff" in item[0]] == (
        [] if skip_lint else [[sys.executable, "-m", "ruff", "check", "."]]
    )
    env = options["env"]
    assert (
        env[AUTOMATED_TESTS_ENV] == "1"
        and env["DATABASE_URL"] == "postgresql://owned-db/agent_smith_test"
    )
    assert (
        not {LIVE_EVALS_ENV, "OPENAI_API_KEY", "PERSONA_MODEL_SERVER_API_KEY"}
        & env.keys()
    )
    assert env["LANGSMITH_TRACING"] == "false"
    assert env["MEMORY_BACKEND"] == "lancedb"
    assert not Path(env["MEMORY_STORE_PATH"]).exists()
    assert cluster_events == ["opened", "closed"]


@pytest.mark.parametrize("flags,skip_lint", [([], False), (["--skip-lint"], True)])
def test_audit_cli_consumes_optional_lint_flag_before_forwarding_pytest_options(
    monkeypatch, flags, skip_lint
):
    captured = []
    monkeypatch.setattr(
        sys,
        "argv",
        ["manage", "audit", "--backend-only", *flags, "-k", "audit_contract"],
    )
    monkeypatch.setattr(
        manage, "audit", lambda args, extra: captured.append((args, extra))
    )

    assert manage.main() == 0

    args, extra = captured.pop()
    assert args.backend_only is True
    assert args.skip_lint is skip_lint
    assert extra == ["-k", "audit_contract"]


@pytest.mark.parametrize("opt_in", [False, True])
def test_live_evaluation_collection_is_denied_before_database_collection(opt_in):
    env = {**os.environ, "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1", "DATABASE_URL": ""}
    env.pop(LIVE_EVALS_ENV, None)
    if opt_in:
        env[LIVE_EVALS_ENV] = "1"
    result = subprocess.run(
        [sys.executable, "-m", "pytest", "--collect-only", "-q", "evals/test_suite.py"],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 4
    assert "Live evaluations require ./evals.sh" in result.stderr
    assert "DATABASE_URL is required" not in result.stderr


@pytest.mark.parametrize(
    "automated,opt_in,expected",
    [
        (False, False, False),
        (False, True, True),
        (True, False, False),
        (True, True, False),
    ],
)
def test_live_opt_in_never_overrides_automated_mode(automated, opt_in, expected):
    env = {
        AUTOMATED_TESTS_ENV: "1" if automated else "0",
        LIVE_EVALS_ENV: "1" if opt_in else "0",
    }
    assert live_evals_enabled(env) is expected


def test_environment_sanitization_preserves_database_and_local_embedding_settings():
    env = {
        AUTOMATED_TESTS_ENV: "1",
        LIVE_EVALS_ENV: "1",
        "OPENAI_API_KEY": "fake",
        "PERSONA_MODEL_SERVER_API_KEY": "fake",
        "AWS_SESSION_TOKEN": "fake",
        "AWS_PROFILE": "fake",
        "LANGSMITH_TRACING": "true",
        "DATABASE_URL": "owned-db",
        "MEMORY_EMBEDDING_DEVICE": "cpu",
    }
    sanitize_automated_environment(env)
    assert (
        not {
            LIVE_EVALS_ENV,
            "OPENAI_API_KEY",
            "PERSONA_MODEL_SERVER_API_KEY",
            "AWS_SESSION_TOKEN",
            "AWS_PROFILE",
        }
        & env.keys()
    )
    assert env["LANGSMITH_TRACING"] == "false"
    assert env["DATABASE_URL"] == "owned-db" and env["MEMORY_EMBEDDING_DEVICE"] == "cpu"


def test_dotenv_reload_removes_actual_inherited_credentials_and_rejects_file_credentials(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(
        os,
        "environ",
        {
            AUTOMATED_TESTS_ENV: "1",
            LIVE_EVALS_ENV: "1",
            "APP_ENV": "test",
            "OPENAI_API_KEY": "fake-inherited",
            "LANGSMITH_TRACING": "true",
            "DATABASE_URL": "owned-db",
        },
    )
    (tmp_path / ".env.test").write_text(
        "ANTHROPIC_API_KEY=fake-file\nPERSONA_MODEL_SERVER_API_KEY=fake-file\nLANGCHAIN_TRACING_V2=true\n"
    )
    load_dotenv(tmp_path)
    assert (
        not {
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "PERSONA_MODEL_SERVER_API_KEY",
            LIVE_EVALS_ENV,
        }
        & os.environ.keys()
    )
    assert (
        os.environ["LANGCHAIN_TRACING_V2"] == os.environ["LANGSMITH_TRACING"] == "false"
    )
    assert os.environ["DATABASE_URL"] == "owned-db"


def test_ordinary_application_environment_is_unchanged():
    env = {"OPENAI_API_KEY": "fake", LIVE_EVALS_ENV: "1", "LANGSMITH_TRACING": "true"}
    expected = dict(env)
    sanitize_automated_environment(env)
    assert env == expected


@pytest.mark.parametrize("agent", ["claude", "codex", "gemini"])
def test_agent_cli_is_blocked_before_process_creation(tmp_path, agent):
    import stat

    marker = tmp_path / "launched"
    executable = tmp_path / agent
    executable.write_text(f"#!/bin/sh\ntouch '{marker}'\n")
    executable.chmod(stat.S_IRUSR | stat.S_IWUSR | stat.S_IXUSR)
    with pytest.raises(PaidModelCallBlocked, match="Agent CLI execution is disabled"):
        subprocess.run([str(executable), "--version"], check=True)
    assert not marker.exists()


def test_shell_wrapped_agent_is_blocked_before_process_creation(tmp_path):
    marker = tmp_path / "launched"
    with pytest.raises(PaidModelCallBlocked, match="Agent CLI execution is disabled"):
        subprocess.run(
            ["/bin/sh", "-c", f"touch '{marker}'; codex exec 'never send'"], check=True
        )
    assert not marker.exists()


def test_deepeval_cannot_reload_device_dotenv_or_start_telemetry(tmp_path):
    (tmp_path / ".env").write_text("UNEXPECTED_DEVICE_CREDENTIAL=synthetic-canary\n")
    code = """
import json, os, socket
assert os.environ['DEEPEVAL_DISABLE_DOTENV'] == '1'
def reject_network(*args, **kwargs):
    raise AssertionError('SDK attempted external network access during test setup')
socket.getaddrinfo = reject_network
socket.socket.connect = reject_network
import deepeval
from deepeval.telemetry.client import NoopBackend, get_backend, telemetry_opt_out
assert 'UNEXPECTED_DEVICE_CREDENTIAL' not in os.environ
assert telemetry_opt_out()
assert isinstance(get_backend(), NoopBackend)
print(json.dumps({'device_dotenv_loaded': False, 'telemetry': 'disabled'}))
"""
    env = {**os.environ, "PYTHONPATH": str(ROOT)}
    result = subprocess.run(
        [sys.executable, "-c", code],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {
        "device_dotenv_loaded": False,
        "telemetry": "disabled",
    }


def test_deepeval_pytest_plugin_is_opt_in(pytestconfig):
    assert pytestconfig.pluginmanager.is_blocked("deepeval")
