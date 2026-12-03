from __future__ import annotations

import os
import re
from pathlib import Path

from scripts.shared.automated_tests import (
    automated_tests_enabled,
    sanitize_automated_environment,
)


def read_env_file(path: Path) -> dict[str, str]:
    if not path.is_file():
        return {}
    values = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        key, separator, val = line.partition("=")
        key = key.strip()
        val = val.strip()
        if not separator or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
            raise ValueError(f"Invalid environment assignment in {path.name}")
        if key in values:
            raise ValueError(f"Duplicate setting {key} in {path.name}")
        if val.startswith(("'", '"')):
            if len(val) < 2 or val[-1] != val[0]:
                raise ValueError(f"Unclosed quoted value for {key} in {path.name}")
            val = val[1:-1]
        values[key] = val
    return values


def environment(
    harness_root: Path, app_env: str, inherited: dict[str, str] | None = None
) -> dict[str, str]:
    if app_env not in {"test", "production"}:
        raise ValueError(
            "APP_ENV must be production or test; frontend hot reload uses the same .env"
        )
    inherited = dict(os.environ if inherited is None else inherited)
    testing = app_env == "test" or automated_tests_enabled(inherited)
    if testing:
        app_env = "test"
        overrides = {}
    else:
        obsolete = [
            path.name
            for path in (
                harness_root / ".env.production",
                harness_root / ".env.development",
                harness_root / ".env.test",
            )
            if path.exists()
        ]
        if obsolete:
            raise ValueError(
                f"Migrate {', '.join(obsolete)} to .env; environment-specific files are no longer loaded"
            )
        overrides = read_env_file(harness_root / ".env")
        conflicts = sorted(
            key
            for key in overrides
            if key in inherited and inherited[key] != overrides[key]
        )
        if conflicts:
            raise ValueError(
                f"Settings conflict between .env and the process environment: {', '.join(conflicts)}"
            )
    defaults = read_env_file(harness_root / ".env.default")
    result = {**defaults, **inherited, **overrides, "APP_ENV": app_env}
    if not testing:
        from scripts.shared.settings import validate_setting_names

        validate_setting_names(result)
    result.setdefault("MEMORY_STORE_PATH", str(harness_root / "memory_store" / app_env))
    sanitize_automated_environment(result)
    return result


def load_dotenv(harness_root: Path) -> None:
    app_env = os.environ.get("APP_ENV", "production")
    values = environment(harness_root, app_env)
    sanitize_automated_environment(os.environ)
    os.environ.update(values)


_NON_PREFIX_CHARACTERS = re.compile(r"[^A-Z0-9]+")


def env_prefix(name: str) -> str:
    """Environment-variable prefix for a configurable name: "Kimi K3" -> "KIMI_K3"."""
    prefix = _NON_PREFIX_CHARACTERS.sub("_", name.upper()).strip("_")
    if not prefix:
        raise ValueError(
            f"{name!r} has no letters or digits to form an environment variable prefix"
        )
    return prefix


ENV_REFERENCE = re.compile(r"\$\{(\w+)\}")


def env_references(value) -> set[str]:
    """Names of the ${VAR} tokens anywhere in a string, dict or list."""
    if isinstance(value, str):
        return set(ENV_REFERENCE.findall(value))
    if isinstance(value, dict):
        return set().union(*(env_references(v) for v in value.values()))
    if isinstance(value, list):
        return set().union(*(env_references(v) for v in value))
    return set()


def expand_env(value, extra=None):
    """Substitute ${VAR} tokens from the environment, recursing into dicts/lists.

    ``extra`` supplies extra substitutions (e.g. a sync-time ${REPO_ROOT}) that take
    precedence over os.environ. Unknown tokens are left untouched.
    """
    lookup = {**os.environ, **(extra or {})}
    if isinstance(value, str):
        return ENV_REFERENCE.sub(lambda m: lookup.get(m.group(1), m.group(0)), value)
    if isinstance(value, dict):
        return {k: expand_env(v, extra) for k, v in value.items()}
    if isinstance(value, list):
        return [expand_env(v, extra) for v in value]
    return value
