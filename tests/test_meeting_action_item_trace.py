from __future__ import annotations

import json
import logging

import pytest

from services.db import get_connection
from services.meetings import action_item_db, processing_db
from services.meetings.action_item_analysis import prepare_action_item_context
from services.meetings.action_item_trace import append_event
from services.observability import trigger_context
from tests.conftest import action_item_owner
from tests.test_meeting_action_item_proposals import (
    _clean_jobs as _clean_jobs,
    clean_generated_proposals as clean_generated_proposals,
    feed as feed,
    saved as saved,
    scripted_action_item_filter as scripted_action_item_filter,
    worker as worker,
)
from tests.test_meeting_sync import source as source


def test_diagnostics_keep_attempts_and_checkpoint_separate(source, saved):
    meeting = saved()
    owner = action_item_owner("diagnostic-owner")
    action_item_db.claim([(source.provider, source.account_key)], owner)
    with get_connection() as conn, conn.cursor() as cur:
        cur.execute(
            "UPDATE meeting_action_item_runs SET action_items_attempts=2 WHERE meeting_id=%s",
            (meeting["id"],),
        )
    with trigger_context(job_id=71, execution_id=72, device="Paralign"):
        for count in range(25):
            action_item_db.record_diagnostic(
                meeting["id"], owner, "context_ready", inventory_count=count
            )
        action_item_db.save_progress(meeting["id"], owner, {"published_ids": []})
        current = action_item_db.get_record(meeting["id"])
        assert current["action_items_attempts"] == 2
        assert "items" not in current["action_items_artifact"]
        assert len(current["action_items_artifact"]["diagnostics"]["events"]) == 20
        action_item_db.record_failure(meeting["id"], owner, "SyntheticFailure")
    status = processing_db.get_processing(meeting["id"])
    event = status["action_item_proposals"]["diagnostics"]["events"][-1]
    assert event["event"] == "failed" and event["attempt"] == 3
    assert event["job_id"] == 71 and event["execution_id"] == 72
    assert event["device"] == "Paralign"
    assert status["ingestion"]["source"] == source.name
    assert status["ingestion"]["imported_at"].isoformat() == meeting["first_seen_at"]


def test_diagnostic_metadata_rejects_prompt_and_secret_fields():
    with pytest.raises(ValueError, match="diagnostic fields"):
        append_event({}, "started", attempt=1, raw_prompt="PRIVATE_PROMPT")
    with pytest.raises(ValueError, match="bounded scalar"):
        append_event({}, "failed", attempt=1, error_type="PRIVATE_SECRET" * 100)


@pytest.mark.asyncio
async def test_job_receipt_and_mcp_status_share_a_safe_processing_paper_trail(
    source, saved, worker, feed, monkeypatch, caplog
):
    from services.jobs.scheduler import execute_job
    from services.jobs.models.execution import list_executions_for_job
    from services.meetings import action_item_analysis
    from services.meetings.server import meeting_processing_status

    meeting = saved(text="PRIVATE_MEETING_BODY")
    caplog.set_level(logging.INFO, logger="agent_smith.work")

    async def analyze(snapshot, inventory, previous, projects, **kwargs):
        _, prepared = prepare_action_item_context(
            snapshot, inventory, previous, projects
        )
        await kwargs["on_context"](prepared.diagnostics)
        return {"items": [], "reason": "No new work"}

    monkeypatch.setattr(action_item_analysis, "analyze_action_items", analyze)
    result = await execute_job(worker, device="Paralign")
    assert result["success"] is True
    executions, _ = list_executions_for_job(worker["id"], limit=1)
    receipt = json.loads(executions[0]["result"]["output"])["action_items"]
    assert receipt["trace"]["execution_id"] == result["execution_id"]
    assert receipt["trace"]["device"] == "Paralign"
    assert receipt["context"]["input_characters"] < receipt["context"]["context_limit"]
    status = meeting_processing_status(meeting["id"])
    assert (
        status["action_item_proposals"]["diagnostics"]["events"][-1]["event"]
        == "completed"
    )
    assert (
        status["action_item_proposals"]["diagnostics"]["events"][-1]["execution_id"]
        == result["execution_id"]
    )
    assert "PRIVATE_MEETING_BODY" not in json.dumps(receipt)
    assert "PRIVATE_MEETING_BODY" not in json.dumps(status, default=str)
    stage_results = [
        record.work_decision
        for record in caplog.records
        if getattr(record, "work_decision", {}).get("decision") == "stage_result"
    ]
    assert any(
        event["execution_id"] == result["execution_id"]
        and event["stage"] == "action_items"
        for event in stage_results
    )
    assert "PRIVATE_MEETING_BODY" not in json.dumps(stage_results)
