from __future__ import annotations

from services.action_items.db import Conflict, NotFound
from services.assistant.grounding import native_action_items
from services.db.connection import rollback_confirmed
from services.proposals.errors import ProposalConflictError, ProposalNotFoundError

UNCERTAIN = "Outcome unconfirmed; inspect the saved receipt and current item before requesting another change."


class NotAppliedError(ValueError):
    def __init__(self, category: str, message: str):
        super().__init__(message)
        self.category = category


def native_failure(tool, error: Exception) -> NotAppliedError | None:
    if not native_action_items(tool):
        return None
    if tool.name in {
        "action_item_get",
        "action_item_list",
        "action_item_proposal_get",
        "action_item_proposal_list",
    }:
        return NotAppliedError(
            "read_failed",
            "The item could not be read; no change was attempted. Refresh its current details before continuing.",
        )
    if tool.name not in {"action_item_update", "action_item_proposal_approve"}:
        return None
    allowed = {
        Conflict: "revision_conflict",
        ProposalConflictError: "proposal_conflict",
        NotFound: "not_found",
        ProposalNotFoundError: "not_found",
    }
    seen = set()
    while error is not None and id(error) not in seen:
        seen.add(id(error))
        category = allowed.get(type(error))
        if category and rollback_confirmed(error):
            return NotAppliedError(
                category,
                "No change was applied: the item changed, is unavailable, or its review is stale. Read the requested item again before correcting the request.",
            )
        error = error.__cause__
    return None
