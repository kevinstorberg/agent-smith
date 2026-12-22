from argparse import Namespace
from contextlib import nullcontext
import os
from pathlib import Path
import subprocess
import sys

import pytest

from scripts import manage


@pytest.mark.parametrize("configured", [False, True])
def test_evaluation_interpreter_is_selected_independently(
    tmp_path, monkeypatch, configured
):
    monkeypatch.setattr(manage, "ROOT", tmp_path)
    monkeypatch.setenv("AGENT_SMITH_PYTHON", "/application/bin/python")
    monkeypatch.delenv("AGENT_SMITH_EVAL_PYTHON", raising=False)
    python = tmp_path / (
        "custom/bin/python" if configured else ".venv-evals/bin/python"
    )
    python.parent.mkdir(parents=True)
    python.touch()
    if configured:
        monkeypatch.setenv("AGENT_SMITH_EVAL_PYTHON", str(python))
    assert manage.evaluation_python_executable() == str(python)


def test_missing_evaluation_environment_fails_with_setup_instruction(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(manage, "ROOT", tmp_path)
    monkeypatch.delenv("AGENT_SMITH_EVAL_PYTHON", raising=False)
    with pytest.raises(RuntimeError, match="Run ./setup.sh"):
        manage.evaluation_python_executable()


@pytest.mark.parametrize(
    "backend_only,evals_only,expected",
    [
        (False, False, ["app", "evals", "frontend"]),
        (True, False, ["app"]),
        (False, True, ["evals"]),
    ],
)
def test_audit_runs_each_selected_suite_once(
    monkeypatch, backend_only, evals_only, expected
):
    monkeypatch.setattr(manage, "python_executable", lambda: "/app/bin/python")
    monkeypatch.setattr(
        manage, "evaluation_python_executable", lambda: "/evals/bin/python"
    )
    monkeypatch.setattr(manage, "instance_lock", lambda *_: nullcontext())
    calls = []
    commands = []

    def suite(python, target, extra):
        lane = "evals" if target == "tests/evaluation/" else "app"
        assert target == ("tests/evaluation/" if lane == "evals" else "tests/")
        assert python == f"/{lane}/bin/python"
        assert extra == ["-x"]
        calls.append(lane)

    def frontend():
        calls.append("frontend")
        return "npm"

    monkeypatch.setattr(manage, "audit_python_suite", suite)
    monkeypatch.setattr(manage, "install_frontend", frontend)
    monkeypatch.setattr(
        manage, "checked", lambda command, **_: commands.append(command)
    )
    manage.audit(
        Namespace(backend_only=backend_only, evals_only=evals_only, skip_lint=False),
        ["-x"],
    )
    assert calls == expected
    assert commands[0] == [f"/{expected[0]}/bin/python", "-m", "ruff", "check", "."]
    assert commands[1:] == (
        []
        if backend_only or evals_only
        else [["npm", "run", task] for task in ("lint", "test", "build")]
    )


def test_evaluation_cli_uses_evaluation_python_after_permission_guard(monkeypatch):
    calls = []
    monkeypatch.setattr(sys, "argv", ["manage", "evals", "--suite", "synthetic"])
    monkeypatch.setattr(
        manage, "require_model_calls_allowed", lambda: calls.append("guard")
    )

    def selected_environment(_):
        assert calls == ["guard"]
        return {"PATH": "/app/bin:/usr/bin"}

    def checked(command, **options):
        assert command == [
            "/evals/bin/python",
            "-m",
            "pytest",
            "-p",
            "deepeval",
            "evals/test_suite.py",
            "-v",
            "--suite",
            "synthetic",
        ]
        assert options["env"]["AGENT_SMITH_EVAL_RUN"] == "1"
        assert options["env"]["PATH"].split(os.pathsep)[0] == str(Path("/evals/bin"))
        calls.append("evals")

    monkeypatch.setattr(manage, "selected_environment", selected_environment)
    monkeypatch.setattr(
        manage, "evaluation_python_executable", lambda: "/evals/bin/python"
    )
    monkeypatch.setattr(manage, "checked", checked)
    assert manage.main() == 0
    assert calls == ["guard", "evals"]


def test_evaluation_audit_cli_forwards_failure(monkeypatch, capsys):
    monkeypatch.setattr(
        sys, "argv", ["manage", "audit", "--evals-only", "--skip-lint", "-x"]
    )

    def suite(python, target, extra):
        assert python == "/evals/bin/python"
        assert target == "tests/evaluation/" and extra == ["-x"]
        raise subprocess.CalledProcessError(2, "pytest")

    monkeypatch.setattr(
        manage, "evaluation_python_executable", lambda: "/evals/bin/python"
    )
    monkeypatch.setattr(
        manage,
        "python_executable",
        lambda: pytest.fail("application interpreter selected"),
    )
    monkeypatch.setattr(manage, "audit_python_suite", suite)
    assert manage.main() == 1
    assert "exit code 2" in capsys.readouterr().err


@pytest.mark.parametrize(
    "empty_targets",
    [("tests/",), ("tests/evaluation/",), ("tests/", "tests/evaluation/")],
)
def test_default_audit_filters_can_match_either_suite_but_must_match_one(
    monkeypatch, empty_targets
):
    monkeypatch.setattr(manage, "python_executable", lambda: "/app/bin/python")
    monkeypatch.setattr(
        manage, "evaluation_python_executable", lambda: "/evals/bin/python"
    )
    monkeypatch.setattr(manage, "instance_lock", lambda *_: nullcontext())
    monkeypatch.setattr(manage, "install_frontend", lambda: "npm")
    monkeypatch.setattr(manage, "checked", lambda *_, **__: None)
    targets = []

    def suite(python, target, extra):
        assert extra == ["-k", "selected_test"]
        targets.append(target)
        if target in empty_targets:
            raise subprocess.CalledProcessError(
                5, [python, "-m", "pytest", target, "-v", *extra]
            )

    monkeypatch.setattr(manage, "audit_python_suite", suite)
    expected = (
        pytest.raises(subprocess.CalledProcessError)
        if len(empty_targets) == 2
        else nullcontext()
    )
    with expected:
        manage.audit(
            Namespace(backend_only=False, evals_only=False, skip_lint=True),
            ["-k", "selected_test"],
        )
    assert targets == ["tests/", "tests/evaluation/"]


@pytest.mark.parametrize("extra", [[], ["-x"], ["-q"]])
def test_default_unfiltered_audit_rejects_an_empty_suite(monkeypatch, extra):
    monkeypatch.setattr(manage, "python_executable", lambda: "/app/bin/python")
    monkeypatch.setattr(
        manage, "evaluation_python_executable", lambda: "/evals/bin/python"
    )

    def suite(python, target, options):
        raise subprocess.CalledProcessError(
            5, [python, "-m", "pytest", target, "-v", *options]
        )

    monkeypatch.setattr(manage, "audit_python_suite", suite)
    with pytest.raises(subprocess.CalledProcessError):
        manage.audit(
            Namespace(backend_only=False, evals_only=False, skip_lint=True), extra
        )


def test_default_filtered_audit_preserves_database_process_failure(monkeypatch):
    monkeypatch.setattr(manage, "python_executable", lambda: "/app/bin/python")
    monkeypatch.setattr(
        manage, "evaluation_python_executable", lambda: "/evals/bin/python"
    )

    def suite(*_):
        raise subprocess.CalledProcessError(5, ["initdb"])

    monkeypatch.setattr(manage, "audit_python_suite", suite)
    with pytest.raises(subprocess.CalledProcessError) as raised:
        manage.audit(
            Namespace(backend_only=False, evals_only=False, skip_lint=True),
            ["-k", "synthetic"],
        )
    assert raised.value.cmd == ["initdb"]
