from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import subprocess
from types import SimpleNamespace

import pytest

from scripts.shared import backend_dependencies as dependencies
from scripts.shared.atomic_json import exclusive_file_lock
from scripts.shared.requirements import requirements_snapshot


@pytest.fixture
def installation(tmp_path, monkeypatch):
    root = tmp_path / "repository"
    root.mkdir()
    requirements = root / "requirements.txt"
    requirements.write_text("boto3[crt]>=1.41,<2\nprometheus-client>=0.26,<1\n")
    prefix = tmp_path / "environment"
    prefix.mkdir()
    python = prefix / "bin/python"
    python.parent.mkdir()
    python.write_text("temporary interpreter")
    python.chmod(0o700)
    state = SimpleNamespace(
        identity={
            "prefix": str(prefix),
            "base_prefix": "/base",
            "version": [3, 13, 15],
            "executable": str(python),
        },
        calls=[],
        installed=True,
        failure=None,
        drift=None,
        malformed=False,
        legacy=None,
    )

    def run(command, **kwargs):
        state.calls.append((command, kwargs))
        if command[-1] == dependencies._DEEPEVAL:
            return SimpleNamespace(returncode=0, stdout=json.dumps(state.legacy))
        if command[-1] == dependencies._IDENTITY:
            return SimpleNamespace(returncode=0, stdout=json.dumps(state.identity))
        if "-c" in command:
            if state.failure == "smoke":
                raise subprocess.CalledProcessError(1, command)
            return SimpleNamespace(returncode=0, stdout="")
        operation = next(
            name for name in ("install", "uninstall", "check") if name in command
        )
        if state.failure == operation:
            raise subprocess.CalledProcessError(1, command)
        if state.failure == operation + " timeout":
            raise subprocess.TimeoutExpired(command, kwargs["timeout"])
        if operation == "uninstall":
            state.legacy = None
        if operation == "install":
            report = Path(command[command.index("--report") + 1])
            report.write_text(
                json.dumps(
                    {
                        "install": "invalid"
                        if state.malformed
                        else ([{}] if state.installed else [])
                    }
                )
            )
            (prefix / "package-marker").write_text("satisfied")
            if state.drift == "requirements":
                requirements.write_text("changed-during-install\n")
            elif state.drift == "included":
                (root / "requirements-common.txt").write_text(
                    "changed-during-install\n"
                )
            elif state.drift == "interpreter":
                state.identity["version"] = [3, 13, 16]
        return SimpleNamespace(returncode=0, stdout="No broken requirements found.\n")

    monkeypatch.setattr(dependencies.subprocess, "run", run)
    return root, python, prefix, state


def test_installs_complete_manifest_and_atomically_records_verified_success(
    installation,
):
    root, python, prefix, state = installation
    assert dependencies.ensure_backend_dependencies(root, str(python)) is True
    command, options = next((c, o) for c, o in state.calls if "install" in c)
    assert command[:4] == [str(python), "-I", "-m", "pip"]
    assert command[command.index("--prefix") + 1] == str(prefix)
    assert command[command.index("-r") + 1] == str(root / "requirements.txt")
    assert "--upgrade" not in command and "--require-virtualenv" in command
    assert options["timeout"] == 600
    assert any("check" in c for c, _ in state.calls)
    assert next(o for c, o in state.calls if "check" in c)["capture_output"] is False
    receipt = json.loads((prefix / ".agent-smith-requirements-hash").read_text())
    assert (
        receipt["requirements_sha256"]
        == requirements_snapshot(root / "requirements.txt").fingerprint
    )
    assert receipt["python"] == state.identity


def test_receipt_never_suppresses_pip_and_identical_noop_does_not_rewrite_it(
    installation,
):
    root, python, prefix, state = installation
    dependencies.ensure_backend_dependencies(root, str(python))
    receipt = prefix / ".agent-smith-requirements-hash"
    before = receipt.stat().st_mtime_ns, receipt.read_bytes()
    state.installed = False
    assert dependencies.ensure_backend_dependencies(root, str(python)) is False
    assert sum("install" in c for c, _ in state.calls) == 2
    assert (receipt.stat().st_mtime_ns, receipt.read_bytes()) == before


def test_legacy_hash_never_skips_actual_package_validation(installation):
    root, python, prefix, state = installation
    receipt = prefix / ".agent-smith-requirements-hash"
    receipt.write_text(
        hashlib.sha256((root / "requirements.txt").read_bytes()).hexdigest()
    )
    assert dependencies.ensure_backend_dependencies(root, str(python)) is True
    assert sum("install" in c for c, _ in state.calls) == 1
    assert json.loads(receipt.read_text())["version"] == 2


@pytest.mark.parametrize("upgrade", [False, True])
def test_upgrade_is_explicit_only(installation, upgrade):
    root, python, _, state = installation
    dependencies.ensure_backend_dependencies(root, str(python), upgrade=upgrade)
    command = next(c for c, _ in state.calls if "install" in c)
    assert ("--upgrade" in command) is upgrade


@pytest.mark.parametrize(
    "failure", ["install", "check", "install timeout", "check timeout"]
)
def test_failure_is_bounded_and_never_writes_success_receipt(installation, failure):
    root, python, prefix, state = installation
    state.failure = failure
    with pytest.raises(RuntimeError, match="dependencies"):
        dependencies.ensure_backend_dependencies(root, str(python))
    assert not (prefix / ".agent-smith-requirements-hash").exists()
    assert sum("install" in c for c, _ in state.calls) == 1


@pytest.mark.parametrize("drift", ["requirements", "interpreter"])
def test_changed_inputs_never_stamp_success(installation, drift):
    root, python, prefix, state = installation
    state.drift = drift
    with pytest.raises(RuntimeError, match="changed"):
        dependencies.ensure_backend_dependencies(root, str(python))
    assert not (prefix / ".agent-smith-requirements-hash").exists()


def test_system_python_is_rejected_before_installation(installation):
    root, python, prefix, state = installation
    state.identity["base_prefix"] = str(prefix)
    with pytest.raises(RuntimeError, match="virtual environment"):
        dependencies.ensure_backend_dependencies(root, str(python))
    assert not any("install" in c for c, _ in state.calls)


@pytest.mark.parametrize("kind", ["receipt", "lock"])
def test_symlink_state_is_rejected_without_modifying_target(installation, kind):
    root, python, prefix, state = installation
    target = prefix / "unrelated"
    target.write_text("preserve")
    name = (
        ".agent-smith-requirements-hash"
        if kind == "receipt"
        else ".agent-smith-dependencies.lock"
    )
    (prefix / name).symlink_to(target)
    with pytest.raises((RuntimeError, ValueError), match="symbolic link"):
        dependencies.ensure_backend_dependencies(root, str(python))
    assert target.read_text() == "preserve"
    assert not any("install" in c for c, _ in state.calls)


def test_contending_environment_lock_fails_before_pip(installation):
    root, python, prefix, state = installation
    with exclusive_file_lock(prefix / ".agent-smith-dependencies.lock"):
        with pytest.raises(RuntimeError, match="already running"):
            dependencies.ensure_backend_dependencies(root, str(python))
    assert not any("install" in c for c, _ in state.calls)


def test_package_configuration_cannot_redirect_force_upgrade_or_receive_app_secrets(
    installation, monkeypatch
):
    root, python, _, state = installation
    for key in [
        "PIP_TARGET",
        "PIP_PREFIX",
        "PIP_USER",
        "PIP_ROOT",
        "PIP_UPGRADE",
        "PIP_FORCE_REINSTALL",
        "PYTHONPATH",
        "AWS_SECRET_ACCESS_KEY",
        "DATABASE_URL",
    ]:
        monkeypatch.setenv(key, "private-sentinel")
    monkeypatch.setenv("PIP_INDEX_URL", "https://example.invalid/simple")
    dependencies.ensure_backend_dependencies(root, str(python))
    for _, kwargs in state.calls:
        env = kwargs["env"]
        assert "private-sentinel" not in env.values()
        assert env["PIP_INDEX_URL"] == "https://example.invalid/simple"
        assert env["PIP_CONFIG_FILE"] == os.devnull


def test_malformed_install_report_never_stamps_success(installation):
    root, python, prefix, state = installation
    state.malformed = True
    with pytest.raises(RuntimeError, match="report"):
        dependencies.ensure_backend_dependencies(root, str(python))
    assert not (prefix / ".agent-smith-requirements-hash").exists()


def test_included_requirement_drift_never_stamps_success(installation):
    root, python, prefix, state = installation
    (root / "requirements.txt").write_text("-r requirements-common.txt\n")
    (root / "requirements-common.txt").write_text("example==1\n")
    state.drift = "included"
    with pytest.raises(RuntimeError, match="inputs changed"):
        dependencies.ensure_backend_dependencies(root, str(python))
    assert not (prefix / ".agent-smith-requirements-hash").exists()


def test_application_rejects_legacy_deepeval_before_any_package_changes(installation):
    root, python, prefix, state = installation
    state.legacy = str(prefix / "lib/site-packages")
    with pytest.raises(RuntimeError, match=r"run ./setup.sh"):
        dependencies.ensure_backend_dependencies(root, str(python))
    assert not any(
        "install" in command or "uninstall" in command for command, _ in state.calls
    )


def test_explicit_migration_removes_only_owned_deepeval_before_install(installation):
    root, python, prefix, state = installation
    state.legacy = str(prefix / "lib/site-packages")
    dependencies.ensure_backend_dependencies(root, str(python), migrate_legacy=True)
    commands = [command for command, _ in state.calls]
    removed = next(command for command in commands if "uninstall" in command)
    installed = next(command for command in commands if "install" in command)
    assert removed[removed.index("uninstall") :] == ["uninstall", "--yes", "deepeval"]
    assert commands.index(removed) < commands.index(installed)
    assert state.legacy is None
    assert (prefix / ".agent-smith-requirements-hash").exists()


def test_migration_does_not_remove_deepeval_outside_owned_environment(installation):
    root, python, _, state = installation
    state.legacy = "/system/site-packages"
    with pytest.raises(RuntimeError, match="outside the owned"):
        dependencies.ensure_backend_dependencies(root, str(python), migrate_legacy=True)
    assert not any("uninstall" in command for command, _ in state.calls)


def test_failed_migration_does_not_install_or_stamp_success(installation):
    root, python, prefix, state = installation
    state.legacy = str(prefix / "lib/site-packages")
    state.failure = "uninstall"
    with pytest.raises(RuntimeError, match="dependencies command failed"):
        dependencies.ensure_backend_dependencies(root, str(python), migrate_legacy=True)
    assert not any("install" in command for command, _ in state.calls)
    assert not (prefix / ".agent-smith-requirements-hash").exists()


@pytest.mark.parametrize("failure", [None, "smoke"])
def test_eval_manifest_verifies_imports_before_stamping_success(installation, failure):
    root, python, prefix, state = installation
    (root / "requirements-evals.txt").write_text("deepeval>=4.3.7,<5\n")
    state.failure = failure
    if failure:
        with pytest.raises(RuntimeError, match="dependencies command failed"):
            dependencies.ensure_backend_dependencies(
                root, str(python), manifest="requirements-evals.txt"
            )
    else:
        dependencies.ensure_backend_dependencies(
            root, str(python), manifest="requirements-evals.txt"
        )
    commands = [command for command, _ in state.calls]
    install = next(command for command in commands if "install" in command)
    assert install[install.index("-r") + 1] == str(root / "requirements-evals.txt")
    smoke = next(
        command for command in commands if "import evals.shared.judge" in command[-1]
    )
    assert "activate_automated_tests()" in smoke[-1]
    assert "socket.socket.connect = reject_network" in smoke[-1]
    assert (
        next(options for command, options in state.calls if command == smoke)[
            "capture_output"
        ]
        is False
    )
    assert (prefix / ".agent-smith-requirements-hash").exists() is (failure is None)
