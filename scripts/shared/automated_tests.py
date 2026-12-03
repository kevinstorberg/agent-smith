from __future__ import annotations

import json
import os
import shlex
import sys
from collections.abc import Mapping, MutableMapping
from functools import cache
from pathlib import Path

AUTOMATED_TESTS_ENV = "AGENT_SMITH_AUTOMATED_TESTS"
LIVE_EVALS_ENV = "AGENT_SMITH_EVAL_RUN"
_CREDENTIALS = {
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_SECURITY_TOKEN",
    "AWS_BEARER_TOKEN_BEDROCK",
    "AWS_PROFILE",
    "AWS_DEFAULT_PROFILE",
    "AWS_CONFIG_FILE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "MODEL_AUTH_MODE",
    "AWS_ACCOUNT_ID",
    "CODEX_HOME",
    "CLAUDE_CONFIG_DIR",
    "GEMINI_CLI_HOME",
    "DEEPEVAL_HOME",
}
_TRACING_DISABLED = {
    "LANGCHAIN_TRACING": "false",
    "LANGCHAIN_TRACING_V2": "false",
    "LANGSMITH_TRACING": "false",
    "OTEL_SDK_DISABLED": "true",
    "HF_HUB_DISABLE_IMPLICIT_TOKEN": "1",
    "HF_HUB_DISABLE_TELEMETRY": "1",
    "DO_NOT_TRACK": "1",
    "DEEPEVAL_DISABLE_DOTENV": "1",
    "DEEPEVAL_TELEMETRY_OPT_OUT": "true",
    "DEEPEVAL_UPDATE_WARNING_OPT_IN": "false",
}


class PaidModelCallBlocked(RuntimeError):
    pass


def automated_tests_enabled(env: Mapping[str, str] | None = None) -> bool:
    return (os.environ if env is None else env).get(AUTOMATED_TESTS_ENV) == "1"


def require_model_calls_allowed() -> None:
    if automated_tests_enabled():
        raise PaidModelCallBlocked(
            "Paid model requests are disabled in automated tests; use a scripted model or fake agent."
        )


@cache
def _install_agent_process_guard() -> None:
    from scripts.shared.agents import AGENT_TARGETS

    def guard(event: str, args: tuple) -> None:
        if event != "subprocess.Popen" or os.environ.get(AUTOMATED_TESTS_ENV) != "1":
            return
        executable, arguments, *_ = args
        words = [executable]
        if Path(os.fsdecode(executable)).name in {"sh", "bash", "zsh", "dash", "ksh"}:
            try:
                commands = (
                    list(arguments)
                    if isinstance(arguments, (list, tuple))
                    else [arguments]
                )
                words += [
                    token
                    for word in commands
                    for token in shlex.split(os.fsdecode(word))
                ]
            except ValueError:
                raise PaidModelCallBlocked(
                    "Ambiguous shell commands are disabled in automated tests"
                ) from None
        if any(
            Path(os.fsdecode(word).strip("`$(){};|&")).stem in AGENT_TARGETS
            for word in words
        ):
            raise PaidModelCallBlocked(
                "Agent CLI execution is disabled in automated tests; use a scripted model or fake process."
            )

    sys.addaudithook(guard)


def live_evals_enabled(env: Mapping[str, str] | None = None) -> bool:
    values = os.environ if env is None else env
    return not automated_tests_enabled(values) and values.get(LIVE_EVALS_ENV) == "1"


def sanitize_automated_environment(env: MutableMapping[str, str]) -> None:
    if not automated_tests_enabled(env):
        return
    _install_agent_process_guard()
    try:
        sources = json.loads(env.get("MEETING_SOURCES_JSON", "{}"))
    except (TypeError, ValueError):
        sources = {}
    if isinstance(sources, dict):
        for source in sources.values():
            if isinstance(source, dict) and isinstance(source.get("api_key_env"), str):
                env.pop(source["api_key_env"], None)
    env["MEETING_SOURCES_JSON"] = "{}"
    for name in tuple(env):
        if (
            name.startswith("PG")
            or name in _CREDENTIALS
            or name.endswith(("_KEY", "_TOKEN", "_SECRET", "_PASSWORD", "_CREDENTIALS"))
        ):
            env.pop(name, None)
    env[AUTOMATED_TESTS_ENV] = "1"
    env.pop(LIVE_EVALS_ENV, None)
    env.update(_TRACING_DISABLED)


def activate_automated_tests() -> None:
    os.environ[AUTOMATED_TESTS_ENV] = "1"
    sanitize_automated_environment(os.environ)
