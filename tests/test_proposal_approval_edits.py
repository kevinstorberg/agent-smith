from __future__ import annotations

import pytest
from services.db import get_connection

from services.action_items import db, proposals
from services.assistant import store
from services.assistant.graph import run
from services.proposals.errors import ProposalConflictError
from tests.test_action_item_epics import epic
from tests.test_action_item_proposal_placement import placement, stored_state
from tests.test_action_item_proposals import (
    candidate,
    client as client,
    empty_task_proposals as empty_task_proposals,
    source as source,
    source_factory as source_factory,
)
from tests.test_assistant_execution import call, conversation
from tests.test_assistant_gateway import NativeGateway, ScriptedModel, named
from langchain_core.messages import AIMessage


def test_approval_edits_create_once_without_rewriting_frozen_evidence(source):
    pending = proposals.stage_and_persist(source, candidate())
    before = proposals.get_for_review(pending["id"])
    request = {
        "changes": {
            "title": "Whiteboard the design with Riley",
            "description": "Discuss the design together.",
            "is_priority": True,
        }
    }
    approved = proposals.promote_proposal(pending["id"], request)
    task = db.get(approved["applied_ref"]["action_item_id"])
    assert task["title"] == request["changes"]["title"] and task["is_priority"]
    assert task["description"] == request["changes"]["description"]
    assert approved["applied_ref"]["approval_changes"] == request["changes"]
    assert proposals.promote_proposal(pending["id"], request) == approved
    assert db.list_items({"status": "all"})["total"] == 1
    after = proposals.get_for_review(pending["id"])
    assert after["evidence"] == before["evidence"]
    assert after["proposed_item"] == before["proposed_item"]
    with pytest.raises(ProposalConflictError, match="edits"):
        proposals.promote_proposal(
            pending["id"], {"changes": {"title": "Different request"}}
        )


def test_omitted_priority_and_manual_fields_are_preserved(source):
    task = db.create(
        {
            "title": "Tracked task",
            "description": "Manual notes",
            "tags": ["manual"],
            "due_at": "2030-01-02T12:00:00Z",
            "is_priority": True,
        }
    )
    pending = proposals.stage_and_persist(
        source, candidate(target=task, changes={"title": "Proposed wording"})
    )
    approved = proposals.promote_proposal(
        pending["id"], {"changes": {"title": "Owner wording"}}
    )
    saved = db.get(approved["applied_ref"]["action_item_id"])
    assert saved["title"] == "Owner wording"
    for key in ("description", "tags", "due_at", "is_priority"):
        assert saved[key] == task[key]


def test_explicit_clears_and_false_are_distinct_from_omitted_fields(source):
    task = db.create(
        {
            "title": "Tracked task",
            "description": "Manual notes",
            "tags": ["manual"],
            "due_at": "2030-01-02T12:00:00Z",
            "project": "Existing project",
            "is_priority": True,
        }
    )
    pending = proposals.stage_and_persist(
        source, candidate(target=task, changes={"title": "Reviewed wording"})
    )
    request = {
        "changes": {
            "description": None,
            "tags": None,
            "due_at": None,
            "project": None,
            "is_priority": False,
        }
    }
    approved = proposals.promote_proposal(pending["id"], request)
    saved = db.get(task["id"])
    assert saved["description"] == "" and saved["tags"] == []
    assert (
        saved["due_at"] is None
        and saved["project"] is None
        and not saved["is_priority"]
    )
    assert approved["applied_ref"]["approval_changes"] == {
        "description": "",
        "tags": [],
        "due_at": None,
        "project": None,
        "is_priority": False,
    }
    assert proposals.promote_proposal(pending["id"], request) == approved


@pytest.mark.parametrize(
    "approval",
    [
        {"changes": {"title": None}},
        {"changes": {"is_priority": "true"}},
        {"changes": {"item_id": 9}},
        {"changes": {"expected_revision": 1}},
        {"complete": True, "changes": {"status": "open"}},
        {"changes": []},
    ],
)
def test_invalid_approval_edits_do_not_mutate_anything(source, approval):
    pending = proposals.stage_and_persist(source, candidate())
    before = stored_state()
    with pytest.raises(ValueError):
        proposals.promote_proposal(pending["id"], approval)
    assert stored_state() == before


def test_changed_priority_or_omitted_edits_cannot_replay_another_decision(source):
    pending = proposals.stage_and_persist(source, candidate())
    request = {"changes": {"is_priority": True}}
    approved = proposals.promote_proposal(pending["id"], request)
    for changed in ({}, {"changes": {"is_priority": False}}):
        with pytest.raises(ProposalConflictError, match="edits"):
            proposals.promote_proposal(pending["id"], changed)
    task = db.get(approved["applied_ref"]["action_item_id"])
    db.delete(task["id"], {"expected_revision": task["revision"]})
    assert proposals.promote_proposal(pending["id"], request) == approved
    assert db.list_items({"status": "all"})["total"] == 0


def test_edited_create_still_rejects_an_existing_completed_duplicate(source):
    existing = db.create({"title": "Already tracked", "status": "completed"})
    pending = proposals.stage_and_persist(source, candidate())
    before = stored_state()
    with pytest.raises(ProposalConflictError, match="equivalent"):
        proposals.promote_proposal(
            pending["id"],
            {"changes": {"title": existing["title"], "is_priority": True}},
        )
    assert stored_state() == before


@pytest.mark.parametrize("update", [False, True])
def test_edited_approval_placement_and_receipt_rollback_together(
    source, monkeypatch, update
):
    target = (
        db.create({"title": "Tracked task", "is_priority": False}) if update else None
    )
    pending = proposals.stage_and_persist(
        source,
        candidate(
            target=target, changes={"description": "Meeting note"} if update else None
        ),
    )
    destination = epic("Reviewed work")
    request = {
        **placement(destination),
        "changes": {"title": "Owner wording", "is_priority": True},
    }
    before = stored_state()
    record = proposals._record_decision

    def fail(*args, **kwargs):
        record(*args, **kwargs)
        raise RuntimeError("Synthetic receipt failure")

    with monkeypatch.context() as patch:
        patch.setattr(proposals, "_record_decision", fail)
        with pytest.raises(RuntimeError, match="receipt failure"):
            proposals.promote_proposal(pending["id"], request)
    assert stored_state() == before
    approved = proposals.promote_proposal(pending["id"], request)
    assert db.get(approved["applied_ref"]["action_item_id"])["is_priority"]


def test_http_approval_uses_the_same_atomic_edit_contract(source, client):
    pending = proposals.stage_and_persist(source, candidate())
    response = client.post(
        f"/action-item-proposals/{pending['id']}/approve",
        json={"changes": {"title": "Owner wording", "is_priority": True}},
    )
    assert response.status_code == 200
    task = db.get(response.json()["applied_ref"]["action_item_id"])
    assert task["title"] == "Owner wording" and task["is_priority"]


@pytest.mark.asyncio
async def test_assistant_accepts_edited_priority_proposal_without_touching_historical_task(
    source,
):
    historical = db.create({"title": "Unrelated prior work"})
    pending = proposals.stage_and_persist(source, candidate())
    gateway = await NativeGateway().discover()
    get, approve = (
        named(gateway, "action_item_proposal_get"),
        named(gateway, "action_item_proposal_approve"),
    )
    assert approve.key in {
        t["key"] for t in gateway.search("proposal priority")["tools"]
    }
    key, turn = conversation(
        "Accept the requested proposal with my revised wording and mark Priority"
    )
    await run(
        gateway,
        key,
        turn,
        model=ScriptedModel(
            [
                call("get_mcp_tool", "schema", key=approve.key),
                call(
                    "call_mcp_tool",
                    "read-proposal",
                    key=get.key,
                    arguments={"proposal_id": pending["id"]},
                ),
                call(
                    "call_mcp_tool",
                    "accept",
                    key=approve.key,
                    arguments={
                        "proposal_id": pending["id"],
                        "changes": {
                            "title": "Whiteboard the design with Riley",
                            "is_priority": True,
                        },
                    },
                ),
                AIMessage(
                    content="Accepted with the requested wording and marked Priority."
                ),
            ]
        ),
    )
    snapshot = store.snapshot(key)
    assert snapshot["turn"]["status"] == "completed"
    assert all(a["status"] == "completed" for a in snapshot["actions"])
    approved = proposals.get_for_review(pending["id"])
    task = db.get(approved["applied_ref"]["action_item_id"])
    assert task["title"] == "Whiteboard the design with Riley" and task["is_priority"]
    assert db.get(historical["id"]) == historical


@pytest.mark.parametrize("stale", ["source", "target"])
def test_owner_edits_do_not_bypass_current_source_or_target_checks(source, stale):
    target = db.create({"title": "Tracked task"})
    pending = proposals.stage_and_persist(
        source, candidate(target=target, changes={"description": "Proposed update"})
    )
    if stale == "source":
        with get_connection() as conn, conn.cursor() as cur:
            cur.execute(
                "UPDATE meeting_summaries SET revision=revision+1 WHERE id=%s",
                (source["id"],),
            )
    else:
        db.update(
            target["id"],
            {
                "expected_revision": target["revision"],
                "description": "Current manual edit",
            },
        )
    before = stored_state()
    with pytest.raises(ProposalConflictError):
        proposals.promote_proposal(
            pending["id"], {"changes": {"title": "Owner wording", "is_priority": True}}
        )
    assert stored_state() == before


def test_complete_choice_and_edited_priority_are_applied_atomically(source):
    pending = proposals.stage_and_persist(source, candidate())
    request = {
        "complete": True,
        "changes": {"title": "Reviewed completed work", "is_priority": True},
    }
    approved = proposals.promote_proposal(pending["id"], request)
    task = db.get(approved["applied_ref"]["action_item_id"])
    assert task["status"] == "completed" and task["is_priority"]
    assert approved["review_outcome"] == "completed"
    assert proposals.promote_proposal(pending["id"], request) == approved


@pytest.mark.asyncio
async def test_invalid_native_approval_choices_can_be_corrected_before_execution(
    source,
):
    pending = proposals.stage_and_persist(source, candidate())
    gateway = await NativeGateway().discover()
    get, approve = (
        named(gateway, "action_item_proposal_get"),
        named(gateway, "action_item_proposal_approve"),
    )
    key, turn = conversation("Accept this proposal with my edits")
    await run(
        gateway,
        key,
        turn,
        model=ScriptedModel(
            [
                call(
                    "call_mcp_tool",
                    "read",
                    key=get.key,
                    arguments={"proposal_id": pending["id"]},
                ),
                call(
                    "call_mcp_tool",
                    "invalid",
                    key=approve.key,
                    arguments={
                        "proposal_id": pending["id"],
                        "complete": True,
                        "changes": {"status": "open"},
                    },
                ),
                call(
                    "call_mcp_tool",
                    "correct",
                    key=approve.key,
                    arguments={
                        "proposal_id": pending["id"],
                        "changes": {"title": "Owner wording", "is_priority": True},
                    },
                ),
                AIMessage(content="Accepted with your edits."),
            ]
        ),
    )
    snapshot = store.snapshot(key)
    assert snapshot["turn"]["status"] == "completed"
    assert len(snapshot["actions"]) == 2
    assert all(a["status"] == "completed" for a in snapshot["actions"])
    task = db.get(
        proposals.get_for_review(pending["id"])["applied_ref"]["action_item_id"]
    )
    assert task["title"] == "Owner wording" and task["is_priority"]
