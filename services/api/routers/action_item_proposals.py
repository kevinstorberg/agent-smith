from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, HTTPException, Path, Query

from services.action_items import proposals
from services.action_items.proposal_contracts import ProposalApprove
from services.api.models.action_item_proposal import (
    PROPOSAL_SORTS,
    ACTION_ITEM_PROPOSAL_STATUSES,
    count_by_status,
)
from services.api.models.shared.listing import sort_pattern
from services.api.routers.base import (
    delete_response,
    query_result,
    resolve_proposal,
)

router = APIRouter()


@router.get("")
def list_all(
    status: str | None = Query(None),
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    q: Annotated[str, Query(max_length=1000)] = "",
    sort: Annotated[str, Query(pattern=sort_pattern(PROPOSAL_SORTS))] = "newest",
):
    if status is not None and status not in ACTION_ITEM_PROPOSAL_STATUSES:
        raise HTTPException(
            422, f"status must be one of {ACTION_ITEM_PROPOSAL_STATUSES}"
        )
    return query_result(
        proposals.list_for_review,
        status=status,
        limit=limit,
        offset=offset,
        q=q,
        sort=sort,
    )


@router.get("/counts")
def counts():
    return count_by_status()


@router.get("/{proposal_id}")
def get_one(proposal_id: int = Path(gt=0)):
    return resolve_proposal(proposals.get_for_review, proposal_id)


@router.post("/{proposal_id}/approve")
def approve(body: ProposalApprove | None = None, proposal_id: int = Path(gt=0)):
    return resolve_proposal(
        lambda key: proposals.promote_proposal(key, body), proposal_id
    )


@router.post("/{proposal_id}/reject")
def reject(proposal_id: int = Path(gt=0)):
    return resolve_proposal(proposals.reject_proposal, proposal_id)


@router.delete("/{proposal_id}")
def remove(proposal_id: int = Path(gt=0)):
    resolve_proposal(proposals.delete_proposal, proposal_id)
    return delete_response(proposal_id)
