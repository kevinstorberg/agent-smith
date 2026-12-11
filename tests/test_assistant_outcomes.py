from __future__ import annotations

import asyncio
import json

import pytest
from mcp.server.fastmcp.exceptions import ToolError

from services.action_items import db
from services.assistant import store
from services.assistant.graph import execute_action
from services.assistant.outcomes import native_failure
from services.assistant.runtime import Runtime
from tests.test_action_items import action_items_empty as action_items_empty
from tests.test_assistant_execution import conversation
from tests.test_assistant_gateway import NativeGateway, named


@pytest.mark.asyncio
async def test_native_stale_revision_is_confirmed_not_applied(action_items_empty):
    task = db.create({"title": "Protected"})
    current = db.update(
        task["id"], {"expected_revision": 1, "description": "Owner edit"}
    )
    gateway = await NativeGateway().discover()
    tool = named(gateway, "action_item_update")
    key, turn = conversation()
    args = {
        "item_id": task["id"],
        "changes": {"expected_revision": 1, "title": "Must not apply"},
    }
    receipt = store.action(turn, "stale", tool, args, False)
    result = await execute_action(gateway, tool, args, receipt)
    assert result["status"] == "failed" and result["not_applied"]
    assert result["error_type"] == "revision_conflict"
    assert store.snapshot(key)["actions"][0]["status"] == "failed"
    assert db.get(task["id"]) == current


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cause",
    [
        ValueError("PRIVATE_ERROR"),
        db.Conflict("unproven conflict"),
        TimeoutError("PRIVATE_ERROR"),
    ],
)
async def test_unproven_post_commit_errors_remain_uncertain(
    action_items_empty, cause, monkeypatch
):
    task = db.create({"title": "Original"})
    gateway = await NativeGateway().discover()
    tool = named(gateway, "action_item_update")

    async def commit_then_fail(name, args):
        db.update(args["item_id"], args["changes"])
        raise ToolError("PRIVATE_WRAPPER") from cause

    monkeypatch.setattr(tool.source.native, "call_tool", commit_then_fail)
    key, turn = conversation()
    args = {
        "item_id": task["id"],
        "changes": {"expected_revision": 1, "title": "Committed"},
    }
    receipt = store.action(turn, "once", tool, args, False)
    result = await execute_action(gateway, tool, args, receipt)
    assert result["status"] == "uncertain"
    assert db.get(task["id"])["title"] == "Committed"
    assert "PRIVATE" not in json.dumps(result)
    assert store.snapshot(key)["actions"][0]["status"] == "uncertain"


@pytest.mark.asyncio
async def test_failed_receipt_ack_after_success_keeps_authoritative_completion(
    action_items_empty, monkeypatch
):
    gateway = await NativeGateway().discover()
    tool = named(gateway, "action_item_create")
    key, turn = conversation()
    args = {"title": "Exactly once", "request_id": turn}
    receipt = store.action(turn, "once", tool, args, False)
    finish = store.finish_action

    def acknowledged_late(action_id, status, result):
        saved = finish(action_id, status, result)
        if status == "completed":
            raise TimeoutError("Receipt acknowledgment lost")
        return saved

    monkeypatch.setattr(store, "finish_action", acknowledged_late)
    result = await execute_action(gateway, tool, args, receipt)
    assert result["status"] == "completed"
    assert db.list_items()["total"] == 1
    assert store.snapshot(key)["actions"][0]["status"] == "completed"


@pytest.mark.asyncio
async def test_apply_does_not_report_an_uncertain_write_as_completed(
    action_items_empty, monkeypatch
):
    gateway = await NativeGateway().discover()
    tool = named(gateway, "action_item_create")
    key, turn = conversation()
    pending = store.action(turn, "preview", tool, {"title": "One preview"}, True)
    store.finish(turn, "waiting_for_confirmation")

    async def fail(*args):
        raise TimeoutError("PRIVATE_TIMEOUT")

    gateway.invoke = fail
    runtime = Runtime()

    async def existing(*args, **kwargs):
        return gateway

    monkeypatch.setattr(runtime, "gateway", existing)
    await runtime.apply(key, pending["id"], True, "http://local/callback")
    await asyncio.gather(*runtime.tasks.values())
    snapshot = store.snapshot(key)
    assert snapshot["turn"]["status"] == "failed"
    assert snapshot["actions"][0]["status"] == "uncertain"
    assert "PRIVATE" not in json.dumps(snapshot)


@pytest.mark.asyncio
async def test_failure_classification_does_not_follow_new_conflict_subclasses(
    action_items_empty,
):
    from services.db import get_connection
    from services.db.connection import rollback_confirmed

    class FutureConflict(db.Conflict):
        pass

    failure = FutureConflict("Unmapped future error")
    try:
        with get_connection() as conn, conn.cursor() as cur:
            cur.execute("SELECT 1")
            raise failure
    except FutureConflict:
        pass
    assert rollback_confirmed(failure)
    tool = named(await NativeGateway().discover(), "action_item_update")
    assert native_failure(tool, failure) is None
