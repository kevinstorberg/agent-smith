from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timezone

from services.config import DEVICE_NAME
from services.observability import current_trigger

HISTORY_LIMIT = 20
CONTEXT_POLICY = "supported-task-context-v1"
_METRICS = frozenset(
    {
        "mode",
        "inventory_count",
        "completed_count",
        "input_characters",
        "context_limit",
        "inventory_hash",
        "candidate_count",
        "proposal_count",
        "error_type",
        "outcome",
        "previous_attempts",
        "policy",
        "skipped_count",
    }
)


def append_event(artifact: dict, event: str, *, attempt: int, **metrics) -> dict:
    if event not in {
        "started",
        "context_ready",
        "generated",
        "completed",
        "failed",
        "recovered",
    }:
        raise ValueError("Unsupported Action Item processing event")
    if type(attempt) is not int or attempt < 0 or set(metrics) - _METRICS:
        raise ValueError("Invalid Action Item processing diagnostic fields")
    if any(
        not isinstance(value, (str, int, bool))
        or isinstance(value, str)
        and len(value) > 100
        for value in metrics.values()
    ):
        raise ValueError("Action Item diagnostics require bounded scalar metadata")
    trigger = current_trigger()
    trace = {
        key: trigger[key]
        for key in (
            "job_id",
            "execution_id",
            "graph_run_id",
            "request_id",
            "meeting_id",
            "source_revision",
            "source_hash",
        )
        if key in trigger
    }
    entry = {
        "at": datetime.now(timezone.utc).isoformat(),
        "event": event,
        "stage": "action_items",
        "attempt": attempt,
        "device": trigger.get("device", DEVICE_NAME),
        **trace,
        **metrics,
    }
    result = deepcopy(artifact)
    history = result.get("diagnostics", {}).get("events", [])
    result["diagnostics"] = {"events": [*history, entry][-HISTORY_LIMIT:]}
    return result


def preserve_diagnostics(current: dict, replacement: dict) -> dict:
    result = deepcopy(replacement)
    for key in ("diagnostics", "context_recovery"):
        if key in current and key not in result:
            result[key] = deepcopy(current[key])
    return result
