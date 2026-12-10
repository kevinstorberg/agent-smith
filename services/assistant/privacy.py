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
    return bounded_text(text, limit)


def bounded_text(text, limit=20000):
    if limit < 128:
        raise ValueError("Assistant result limits must allow at least 128 bytes.")
    if len(text.encode("utf-8")) <= limit:
        return text
    envelope = {
        "truncated": True,
        "message": "Result truncated; use a narrower query.",
        "preview": "",
    }
    allowance = max(0, limit - len(json.dumps(envelope).encode("utf-8")))
    envelope["preview"] = text.encode("utf-8")[:allowance].decode(
        "utf-8", errors="ignore"
    )
    while len(json.dumps(envelope, ensure_ascii=False).encode("utf-8")) > limit:
        envelope["preview"] = envelope["preview"][: len(envelope["preview"]) * 3 // 4]
    return json.dumps(envelope, ensure_ascii=False)
