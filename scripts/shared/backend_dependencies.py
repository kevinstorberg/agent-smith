from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import tempfile

from scripts.shared.atomic_json import atomic_write_json, exclusive_file_lock
from scripts.shared.requirements import requirements_snapshot

_IDENTITY = "import json,sys; print(json.dumps({'prefix':sys.prefix,'base_prefix':sys.base_prefix,'version':list(sys.version_info[:3]),'executable':sys.executable}))"
_DEEPEVAL = """import importlib.metadata, json
try:
    location = str(importlib.metadata.distribution('deepeval').locate_file(''))
except importlib.metadata.PackageNotFoundError:
    location = None
print(json.dumps(location))
"""
_HOST_ENVIRONMENT = {
    "PATH",
    "HOME",
    "TMPDIR",
    "TMP",
    "TEMP",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "SYSTEMROOT",
    "WINDIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "PIP_INDEX_URL",
    "PIP_EXTRA_INDEX_URL",
    "PIP_TRUSTED_HOST",
    "PIP_CERT",
    "PIP_CLIENT_CERT",
    "PIP_CACHE_DIR",
    "PIP_PROXY",
}


def _environment() -> dict[str, str]:
    env = {key: value for key, value in os.environ.items() if key in _HOST_ENVIRONMENT}
    # Hidden pip configuration must not force upgrades or redirect the owned destination.
    env["PIP_CONFIG_FILE"] = os.devnull
    return env


def _run(command: list[str], *, timeout: int, capture: bool = True):
    try:
        return subprocess.run(
            command,
            env=_environment(),
            text=True,
            capture_output=capture,
            timeout=timeout,
            check=True,
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError(
            f"Backend dependencies timed out after {timeout} seconds; retry ./run.sh after checking package index connectivity"
        ) from None
    except subprocess.CalledProcessError as error:
        raise RuntimeError(
            f"Backend dependencies command failed with exit {error.returncode}; check package availability, compatibility and index connectivity"
        ) from None
    except OSError:
        raise RuntimeError(
            "Backend dependencies could not run the selected Python/pip executable"
        ) from None


def environment_identity(python: str) -> dict:
    result = _run([python, "-I", "-c", _IDENTITY], timeout=30)
    try:
        identity = json.loads(result.stdout)
        prefix = Path(identity["prefix"])
        base = Path(identity["base_prefix"])
        version = identity["version"]
        valid = (
            prefix.is_absolute()
            and prefix.is_dir()
            and prefix.resolve() != base.resolve()
            and isinstance(version, list)
            and len(version) == 3
            and all(type(part) is int for part in version)
            and version[:2] == [3, 13]
            and isinstance(identity["executable"], str)
            and Path(identity["executable"]).is_absolute()
        )
    except (ValueError, KeyError, TypeError):
        valid = False
    if not valid:
        raise RuntimeError(
            "Backend dependencies require an initialized Python 3.13 virtual environment"
        )
    return identity


def _legacy_deepeval(python: str) -> Path | None:
    result = _run([python, "-I", "-c", _DEEPEVAL], timeout=30)
    try:
        location = json.loads(result.stdout)
        if location is None:
            return None
        if isinstance(location, str) and Path(location).is_absolute():
            return Path(location).resolve()
    except ValueError:
        pass
    raise RuntimeError("Backend dependencies returned invalid DeepEval metadata")


def verify_evaluation_dependencies(root: Path, python: str) -> None:
    with tempfile.TemporaryDirectory(prefix="agent-smith-eval-import-") as temporary:
        code = (
            "import os, sys, socket\n"
            f"sys.path.insert(0, {str(Path(root).resolve())!r})\n"
            f"os.environ['HOME'] = {temporary!r}\n"
            "from scripts.shared.automated_tests import activate_automated_tests\n"
            "activate_automated_tests()\n"
            "def reject_network(*args, **kwargs):\n"
            "    raise RuntimeError('Evaluation import attempted network access')\n"
            "socket.getaddrinfo = reject_network\n"
            "socket.socket.connect = reject_network\n"
            "import evals.shared.judge\n"
            "from deepeval.metrics.utils import models\n"
            "from deepeval.telemetry.client import NoopBackend, get_backend\n"
            "assert isinstance(get_backend(), NoopBackend)\n"
        )
        _run([python, "-I", "-c", code], timeout=60, capture=False)


def ensure_backend_dependencies(
    root: Path,
    python: str,
    *,
    upgrade: bool = False,
    manifest: str = "requirements.txt",
    migrate_legacy: bool = False,
) -> bool:
    root = Path(root).resolve()
    requirements = root / manifest
    if not requirements.resolve().is_relative_to(root):
        raise ValueError("Backend requirements must be inside the repository")
    if not requirements.is_file():
        raise RuntimeError(f"Backend dependencies require {manifest}")
    executable = Path(python).absolute()
    if not executable.is_file() or not os.access(executable, os.X_OK):
        raise RuntimeError(
            "Backend dependencies require an executable Python virtual environment"
        )
    if type(upgrade) is not bool:
        raise ValueError("Backend dependency upgrade must be a boolean")
    if type(migrate_legacy) is not bool:
        raise ValueError("Legacy dependency migration must be a boolean")
    application = requirements == root / "requirements.txt"
    if migrate_legacy and not application:
        raise ValueError("Legacy DeepEval migration is only valid for the application")
    python = str(executable)
    print("Backend dependencies: checking declared requirements", flush=True)
    try:
        identity = environment_identity(python)
        prefix = Path(identity["prefix"]).resolve()
        with exclusive_file_lock(
            prefix / ".agent-smith-dependencies.lock", "Backend dependencies"
        ):
            receipt = prefix / ".agent-smith-requirements-hash"
            if receipt.is_symlink():
                raise ValueError(
                    f"Refusing a symbolic link dependency receipt: {receipt}"
                )
            if environment_identity(python) != identity:
                raise RuntimeError(
                    "Backend dependencies interpreter changed during preparation"
                )
            snapshot = requirements_snapshot(requirements)
            removed_legacy = False
            if application:
                location = _legacy_deepeval(python)
                if location is not None:
                    if not migrate_legacy:
                        raise RuntimeError(
                            "Legacy DeepEval remains in the application environment; "
                            "run ./setup.sh to migrate evaluation dependencies"
                        )
                    if not location.is_relative_to(prefix):
                        raise RuntimeError(
                            "Legacy DeepEval is outside the owned application environment"
                        )
                    print(
                        "Migrating DeepEval out of the application environment",
                        flush=True,
                    )
                    _run(
                        [
                            python,
                            "-I",
                            "-m",
                            "pip",
                            "--disable-pip-version-check",
                            "--no-input",
                            "--require-virtualenv",
                            "uninstall",
                            "--yes",
                            "deepeval",
                        ],
                        timeout=60,
                        capture=False,
                    )
                    if _legacy_deepeval(python) is not None:
                        raise RuntimeError("Legacy DeepEval removal did not complete")
                    removed_legacy = True
            with tempfile.TemporaryDirectory(
                prefix="agent-smith-dependencies-"
            ) as temporary:
                report = Path(temporary) / "install.json"
                command = [
                    python,
                    "-I",
                    "-m",
                    "pip",
                    "--disable-pip-version-check",
                    "--no-input",
                    "--require-virtualenv",
                    "install",
                    "--quiet",
                    "--retries",
                    "0",
                    "--timeout",
                    "15",
                    "--prefix",
                    str(prefix),
                    "--report",
                    str(report),
                    "-r",
                    str(requirements),
                ]
                if upgrade:
                    command.append("--upgrade")
                _run(command, timeout=600, capture=False)
                try:
                    installed = json.loads(report.read_text())["install"]
                    if not isinstance(installed, list) or not all(
                        isinstance(row, dict) for row in installed
                    ):
                        raise ValueError
                except (OSError, ValueError, KeyError, TypeError):
                    raise RuntimeError(
                        "Backend dependencies returned an invalid installation report"
                    ) from None
            _run(
                [
                    python,
                    "-I",
                    "-m",
                    "pip",
                    "--disable-pip-version-check",
                    "--require-virtualenv",
                    "check",
                ],
                timeout=30,
                capture=False,
            )
            if requirements == root / "requirements-evals.txt":
                verify_evaluation_dependencies(root, python)
            if (
                requirements_snapshot(requirements) != snapshot
                or environment_identity(python) != identity
            ):
                raise RuntimeError(
                    "Backend dependencies inputs changed during installation; rerun ./run.sh"
                )
            atomic_write_json(
                receipt,
                {
                    "version": 2,
                    "manifest": str(snapshot.manifest.relative_to(root)),
                    "requirements_sha256": snapshot.fingerprint,
                    "python": identity,
                },
            )
        print(
            f"Backend dependencies: ready ({len(installed)} packages installed)",
            flush=True,
        )
        return bool(installed) or removed_legacy
    except (OSError, RuntimeError, ValueError):
        print("Backend dependencies: failed; application startup stopped", flush=True)
        raise
