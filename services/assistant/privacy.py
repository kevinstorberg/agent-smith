from __future__ import annotations

import json
import re

from scripts.shared.claude_memory_redaction import redact_for_capture

_REFERENCE = re.compile(r"\$\{[A-Za-z_][A-Za-z0-9_]*\}")
_SECRET_KEY = re.compile(
    r"token|secret|password|api.?key|authorization|cookie|credential", re.I
)
_PUBLIC_TOKEN_FIELD = re.compile(
    r"(?:input|output|total|prompt|completion|max|reasoning|cached|cache_read|cache_creation|audio)_tokens(?:_details)?"
    r"|(?:input|output)_token_details|token_usage|token_count|max_token_count"
    r"|(?:input|output|total|prompt|generation)_token_count"
    r"|(?:next_|previous_|prev_)?(?:page|continuation|cursor|pagination)_token"
)


def _sensitive_key(key):
    normalized = re.sub(r"(?<=[a-z])(?=[A-Z])", "_", key).casefold()
    return _SECRET_KEY.search(key) and not _PUBLIC_TOKEN_FIELD.fullmatch(normalized)


def sanitize(value):
    if isinstance(value, dict):
        # Keep credential field schemas usable, while removing example/default values.
        value = {
            key: {
                field: child
                for field, child in item.items()
                if field not in ("default", "examples", "enum", "const")
            }
            if _sensitive_key(key)
            and isinstance(item, dict)
            and set(item) & {"type", "$ref", "anyOf", "oneOf"}
            else item
            for key, item in value.items()
        }
        return {
            key: (
                "[redacted]"
                if _sensitive_key(key)
                and item
                and not (
                    isinstance(item, dict)
                    and set(item) & {"type", "$ref", "anyOf", "oneOf"}
                )
                and not (isinstance(item, str) and _REFERENCE.fullmatch(item))
                else sanitize(item)
            )
            for key, item in value.items()
        }
    if isinstance(value, (tuple, list)):
        return [sanitize(item) for item in value]
    if isinstance(value, str):
        # References are configuration, never the secret values they resolve to.
        refs = []

        def hold(match):
            refs.append(match.group())
            return f"ENVREFERENCE{len(refs) - 1}END"

        held = _REFERENCE.sub(hold, value)
        safe = redact_for_capture(held, mask_base64=False)
        for index, ref in enumerate(refs):
            safe = safe.replace(f"ENVREFERENCE{index}END", ref)
        return safe
    return value


def require_private_input(value):
    if sanitize(value) != value or "[redacted]" in json.dumps(value):
        raise ValueError(
            "Use environment variable references instead of credentials; masked values cannot be saved."
        )


def bounded_result(value, limit=20000):
    text = json.dumps(sanitize(value), ensure_ascii=False, default=str)
    return (
        text
        if len(text) <= limit
        else text[:limit] + "\n[Result truncated; use a narrower query.]"
    )
