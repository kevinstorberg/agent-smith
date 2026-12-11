from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Barrier
from types import SimpleNamespace

import pytest
from psycopg2.extras import Json

from services.db import get_connection
from services.graphs import agents
from services.meetings import action_item_analysis, action_item_db, context_recovery
from services.meetings.action_item_analysis import analyze_action_items
from services.meetings.action_item_trace import CONTEXT_POLICY
from tests.conftest import action_item_owner
from tests.test_meeting_action_item_proposals import (
    _clean_jobs as _clean_jobs,
    clean_generated_proposals as clean_generated_proposals,
    candidate,
    feed as feed,
    graph_result,
    install_analysis,
    proposal_rows,
    saved as saved,
    scripted_action_item_filter as scripted_action_item_filter,
    worker as worker,
)
from tests.test_meeting_sync import STAMP, source as source
from tests.test_meeting_memory_agent import ScriptedModel, call

NOW = STAMP + timedelta(hours=24)


def execute(sql, params=()):
    with get_connection() as conn, conn.cursor() as cur:
        cur.execute(sql, params)


def fail(key):
    execute(
        """UPDATE meeting_action_item_runs SET action_items_status='failed',
        action_items_error='ActionItemContextTooLarge',action_items_attempts=3,
        action_items_next_attempt_at=clock_timestamp()-interval '1 second' WHERE meeting_id=%s""",
        (key,),
    )


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    monkeypatch.setattr(
        context_recovery, "datetime", SimpleNamespace(now=lambda tz: NOW)
    )


@pytest.fixture
def missed(saved):
    meeting = saved()
    fail(meeting["id"])
    return meeting


@pytest.mark.parametrize(
    "age,recovered",
    [
        (timedelta(hours=48), True),
        (timedelta(hours=48, microseconds=1), False),
        (timedelta(hours=1), True),
        (timedelta(microseconds=-1), False),
    ],
)
def test_context_recovery_uses_bounded_meeting_age(source, missed, age, recovered):
    execute(
        "UPDATE meeting_summaries SET meeting_start=%s WHERE id=%s",
        (NOW - age, missed["id"]),
    )
    report = context_recovery.recover_recent(source.name)
    assert report["requeued"] == int(recovered)
    record = action_item_db.get_record(missed["id"])
    assert record["action_items_status"] == ("pending" if recovered else "failed")
    if recovered:
        assert record["action_items_attempts"] == 0
        assert (
            record["action_items_artifact"]["context_recovery"]["previous_attempts"]
            == 3
        )


def test_recovery_grants_one_new_retry_cycle_and_preserves_receipts(source, missed):
    execute(
        "UPDATE meeting_action_item_runs SET action_items_artifact=%s WHERE meeting_id=%s",
        (Json({"published_ids": [12]}), missed["id"]),
    )
    assert context_recovery.recover_recent(source.name)["requeued"] == 1
    current = action_item_db.get_record(missed["id"])
    assert current["action_items_artifact"]["published_ids"] == [12]
    assert (
        current["action_items_artifact"]["context_recovery"]["policy"] == CONTEXT_POLICY
    )
    assert (
        current["action_items_artifact"]["diagnostics"]["events"][-1][
            "previous_attempts"
        ]
        == 3
    )
    fail(missed["id"])
    before = action_item_db.get_record(missed["id"])
    report = context_recovery.recover_recent(source.name)
    assert report["requeued"] == 0 and report["backlog"]["count"] == 1
    assert action_item_db.get_record(missed["id"]) == before


@pytest.mark.parametrize(
    "case",
    [
        "claimed",
        "candidates",
        "changed",
        "unavailable",
        "other_error",
        "done",
        "already_recovered",
    ],
)
def test_context_recovery_excludes_unsafe_or_unrelated_records(source, missed, case):
    key = missed["id"]
    if case == "claimed":
        execute(
            "UPDATE meeting_action_item_runs SET claim_owner=%s,claim_until=clock_timestamp()+interval '1 hour' WHERE meeting_id=%s",
            (action_item_owner("context-other"), key),
        )
    elif case == "candidates":
        execute(
            "UPDATE meeting_action_item_runs SET action_items_artifact=%s WHERE meeting_id=%s",
            (Json({"items": []}), key),
        )
    elif case == "changed":
        execute("UPDATE meeting_summaries SET revision=revision+1 WHERE id=%s", (key,))
    elif case == "unavailable":
        execute("UPDATE meeting_summaries SET available=false WHERE id=%s", (key,))
    elif case == "other_error":
        execute(
            "UPDATE meeting_action_item_runs SET action_items_error='BedrockAuthenticationError' WHERE meeting_id=%s",
            (key,),
        )
    elif case == "done":
        execute(
            "UPDATE meeting_action_item_runs SET action_items_status='done' WHERE meeting_id=%s",
            (key,),
        )
    else:
        execute(
            "UPDATE meeting_action_item_runs SET action_items_artifact=%s WHERE meeting_id=%s",
            (Json({"context_recovery": {"policy": CONTEXT_POLICY}}), key),
        )
    before = action_item_db.get_record(key)
    assert context_recovery.recover_recent(source.name)["requeued"] == 0
    assert action_item_db.get_record(key) == before


def test_recovery_defers_catalog_inference_without_changing_failure(
    source, missed, monkeypatch
):
    tasks = [
        {
            "id": i,
            "revision": 1,
            "title": f"Task {i}",
            "status": "completed",
            "description": "x" * 2000,
        }
        for i in range(1, 101)
    ]
    monkeypatch.setattr(action_item_db, "inventory", lambda: (tasks, []))
    before = action_item_db.get_record(missed["id"])
    report = context_recovery.recover_recent(source.name)
    assert report["requeued"] == 0 and report["deferred"] == 1
    assert report["backlog"]["items"][0]["meeting_id"] == missed["id"]
    assert action_item_db.get_record(missed["id"]) == before


def test_source_change_between_preflight_and_requeue_is_rejected(
    source, missed, monkeypatch
):
    original = context_recovery._requeue

    def changed(candidate, params):
        execute(
            "UPDATE meeting_summaries SET revision=revision+1 WHERE id=%s",
            (missed["id"],),
        )
        return original(candidate, params)

    monkeypatch.setattr(context_recovery, "_requeue", changed)
    assert context_recovery.recover_recent(source.name)["requeued"] == 0
    assert action_item_db.get_record(missed["id"])["action_items_attempts"] == 3


def test_two_workers_cannot_reset_the_same_failure_twice(source, missed, monkeypatch):
    barrier = Barrier(2)
    original = context_recovery._candidates

    def selected(params):
        rows = original(params)
        barrier.wait(timeout=5)
        return rows

    monkeypatch.setattr(context_recovery, "_candidates", selected)
    with ThreadPoolExecutor(max_workers=2) as pool:
        reports = list(
            pool.map(lambda _: context_recovery.recover_recent(source.name), range(2))
        )
    assert sum(report["requeued"] for report in reports) == 1
    events = action_item_db.get_record(missed["id"])["action_items_artifact"][
        "diagnostics"
    ]["events"]
    assert [event["event"] for event in events] == ["recovered"]


def test_recovery_batches_and_failed_backlog_are_bounded(source, saved):
    for i in range(21):
        fail(saved(str(i))["id"])
    report = context_recovery.recover_recent(source.name)
    assert report["requeued"] == 20 and report["backlog"]["count"] == 1
    assert len(report["backlog"]["items"]) == 1
    assert context_recovery.recover_recent(source.name)["requeued"] == 1


@pytest.mark.asyncio
async def test_exhausted_backlog_cannot_hide_behind_successful_imports(
    source, missed, worker, feed, monkeypatch
):
    execute(
        "UPDATE meeting_action_item_runs SET action_items_artifact=%s WHERE meeting_id=%s",
        (Json({"context_recovery": {"policy": CONTEXT_POLICY}}), missed["id"]),
    )
    install_analysis(monkeypatch, items=[])
    result = await graph_result(source)
    assert result["summary_outcome"] == "completed"
    assert result["outcome"] == "failed"
    assert result["action_items"]["outcome"] == "idle"
    assert (
        result["action_items"]["backlog"]["items"][0]["error_type"]
        == "ActionItemContextTooLarge"
    )


@pytest.mark.asyncio
async def test_normal_job_recovers_and_publishes_once_through_the_real_tool_loop(
    source, missed, worker, feed, monkeypatch
):
    model = ScriptedModel(replies=[call("stage_action_items", items=[candidate()])])
    monkeypatch.setattr(agents, "build_chat_model", lambda *a, **kw: model)
    monkeypatch.setattr(
        action_item_analysis, "analyze_action_items", analyze_action_items
    )
    before, _ = action_item_db.inventory()
    result = await graph_result(source)
    assert result["context_recovery"]["requeued"] == 1
    assert result["action_items"]["context"]["mode"] == "full"
    assert result["action_items"]["outcome"] == "done"
    rows = proposal_rows(source)
    assert len(rows) == 1 and rows[0]["status"] == "pending"
    assert (await graph_result(source))["action_items"]["outcome"] == "idle"
    assert len(model.seen) == 1 and len(proposal_rows(source)) == 1
    assert action_item_db.inventory()[0] == before
    status = action_item_db.status(missed["id"])
    assert status["diagnostics"]["events"][-1]["event"] == "completed"


def test_zero_recovery_window_does_not_reset_failures(source, missed, monkeypatch):
    monkeypatch.setenv("MEETING_AUTH_RECOVERY_HOURS", "0")
    assert context_recovery.recover_recent(source.name)["outcome"] == "disabled"
    assert action_item_db.get_record(missed["id"])["action_items_attempts"] == 3
