from __future__ import annotations

import argparse
from pathlib import Path
import sys
import venv
from contextlib import ExitStack

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from scripts.manage import install_frontend
from scripts.shared.backend_dependencies import (
    ensure_backend_dependencies,
    environment_identity,
)
from scripts.shared.processes import instance_lock


def prepare_environment(name: str) -> str:
    directory = ROOT / name
    if directory.is_symlink():
        raise RuntimeError(
            f"Setup environment must not be a symbolic link: {directory}"
        )
    python = directory / "bin/python"
    if not python.exists():
        venv.EnvBuilder(with_pip=True).create(directory)
    identity = environment_identity(str(python))
    if Path(identity["prefix"]).resolve() != directory.resolve():
        raise RuntimeError(f"Setup interpreter does not belong to {directory}")
    return str(python)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Install native Agent Smith dependencies once"
    )
    parser.add_argument(
        "--refresh", action="store_true", help="Refresh Python and npm dependencies"
    )
    args = parser.parse_args()
    if sys.version_info[:2] != (3, 13):
        raise SystemExit(
            "Setup requires Python 3.13. Install it or set PYTHON_BIN to its executable."
        )
    with ExitStack() as stack:
        for app_env in ("production", "development"):
            stack.enter_context(instance_lock(ROOT, app_env))
        evaluations = prepare_environment(".venv-evals")
        ensure_backend_dependencies(
            ROOT,
            evaluations,
            upgrade=args.refresh,
            manifest="requirements-evals.txt",
        )
        python = prepare_environment(".venv")
        ensure_backend_dependencies(
            ROOT, python, upgrade=args.refresh, migrate_legacy=True
        )
        install_frontend(force=args.refresh)
    print(
        "Native dependencies ready. Configure .env, then run ./run.sh dev or ./run.sh."
    )


if __name__ == "__main__":
    main()
