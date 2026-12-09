from __future__ import annotations

from collections.abc import Mapping

from scripts.shared.env import env_prefix

MODEL_ROLES = (
    "assistant",
    "opinion",
    "opinion_grader",
    "curator",
    "curator_grader",
    "curator_reader",
    "persona",
    "meeting_memory",
    "meeting_action_items",
    "meeting_speaker",
)
MODEL_FIELDS = frozenset(
    {
        "PRESET",
        "PROVIDER",
        "ID",
        "SERVER_URL",
        "TEMPERATURE",
        "TOP_P",
        "MAX_TOKENS",
        "MAX_RETRIES",
        "REQUEST_TIMEOUT",
        "STREAMING",
        "EXTRA_BODY",
    }
)
GLOBAL_MODEL_FIELDS = (MODEL_FIELDS - {"ID", "SERVER_URL"}) | {"AUTH_MODE", "API_KEY"}
LEGACY_SETTINGS = {
    "DATABASE_URL_PRODUCTION",
    "DATABASE_URL_DEVELOPMENT",
    "DATABASE_URL_TEST",
    "AWS_COSTS_PROFILE",
    "AWS_COSTS_ACCOUNT_ID",
    "AWS_DEFAULT_PROFILE",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_BEARER_TOKEN_BEDROCK",
}


def model_roles(env: Mapping[str, str]) -> tuple[str, ...]:
    from services.chat.participants import chat_participants

    return (
        *MODEL_ROLES,
        *(participant.model_role for participant in chat_participants(env)),
    )


def reject_obsolete_model_authentication(env: Mapping[str, str]) -> None:
    invalid = sorted(
        name
        for name in env
        if name.startswith("GRAPH_MODEL_")
        or name.endswith(
            (
                "_MODEL_SERVER_API_KEY",
                "_MODEL_REGION",
                "_MODEL_AUTH_MODE",
                "_MODEL_AWS_PROFILE",
                "_MODEL_AWS_ACCOUNT_ID",
            )
        )
    )
    if invalid:
        raise ValueError(
            "Obsolete application-wide model settings: "
            + ", ".join(invalid)
            + "; use MODEL_AUTH_MODE and AWS_PROFILE/AWS_ACCOUNT_ID/AWS_REGION or one MODEL_API_KEY"
        )


def reject_preset_tuning(prefix: str, env: Mapping[str, str]) -> None:
    invalid = sorted(
        f"{prefix}_MODEL_{field}"
        for field in MODEL_FIELDS - {"ID", "SERVER_URL", "PRESET"}
        if f"{prefix}_MODEL_{field}" in env
    )
    if invalid:
        raise ValueError(
            "Presets select model IDs and endpoints only; move "
            + ", ".join(invalid)
            + " to MODEL_* defaults or an explicit <ROLE>_MODEL_* override"
        )


def validate_setting_names(env: Mapping[str, str]) -> None:
    reject_obsolete_model_authentication(env)
    invalid = set(env) & LEGACY_SETTINGS
    role_prefixes = {env_prefix(role) for role in MODEL_ROLES}
    role_prefixes.update(
        env_prefix(f"chat_{name}")
        for name in env.get("CHAT_MODEL_NAMES", "").split(",")
        if name.strip()
    )
    for name in env:
        if name.startswith("GRAPH_MODEL_"):
            invalid.add(name)
        elif name.startswith("DATABASE_") and name != "DATABASE_URL":
            invalid.add(name)
        elif (
            name.startswith("MODEL_")
            and name.removeprefix("MODEL_") not in GLOBAL_MODEL_FIELDS
        ):
            invalid.add(name)
        elif "_MODEL_" in name and name != "CHAT_MODEL_NAMES":
            prefix, _, field = name.partition("_MODEL_")
            if field not in MODEL_FIELDS or prefix == "CHAT":
                invalid.add(name)
            elif prefix not in role_prefixes:
                reject_preset_tuning(prefix, env)
    if invalid:
        raise ValueError(
            "Unsupported or obsolete settings: "
            + ", ".join(sorted(invalid))
            + "; use DATABASE_URL, AWS_PROFILE/AWS_ACCOUNT_ID/AWS_REGION, and MODEL_*; see .env.default"
        )


def configuration_report(env: Mapping[str, str]) -> dict:
    from services.meetings.config import auth_recovery_window
    from scripts.shared.database_safety import (
        database_identity,
        validate_database_target,
        validate_certificate,
    )
    from services.aws_settings import AwsSettings
    from services.graphs.model_config import load_model_config

    validate_setting_names(env)
    recovery_window = auth_recovery_window(env)
    url = env.get("DATABASE_URL", "")
    if not url:
        raise ValueError("DATABASE_URL is required; set it in .env")
    validate_database_target(env.get("APP_ENV", "production"), url)
    validate_certificate(url)
    host, port, database = database_identity(url)
    for name in ("AWS_COSTS_ENABLED", "PINECONE_COSTS_ENABLED"):
        if env.get(name, "false") not in {"true", "false"}:
            raise ValueError(f"{name} must be true or false")
    models = {role: load_model_config(role, env=env) for role in model_roles(env)}
    if (
        env.get("AWS_COSTS_ENABLED") == "true"
        or env.get("AWS_PROFILE")
        or env.get("AWS_ACCOUNT_ID")
    ):
        AwsSettings.from_env(env)
    return {
        "database": {
            "host": host,
            "port": port,
            "name": database,
            "credentials": "redacted",
        },
        "model_provider": "bedrock",
        "model_authentication": env.get("MODEL_AUTH_MODE", "aws_profile"),
        "aws_region": env.get("AWS_REGION"),
        "aws_account": env.get("AWS_ACCOUNT_ID"),
        "aws_profile": "configured" if env.get("AWS_PROFILE") else "not configured",
        "aws_costs_enabled": env.get("AWS_COSTS_ENABLED", "false") == "true",
        "meeting_auth_recovery_hours": recovery_window.total_seconds() / 3600,
        "models": {role: config.model_id for role, config in models.items()},
        "model_limits": {
            role: {
                "max_tokens": config.max_tokens,
                "max_retries": config.max_retries,
                "timeout_seconds": config.request_timeout,
            }
            for role, config in models.items()
        },
    }
