from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
import os
from threading import Barrier
from types import SimpleNamespace

import pytest
from psycopg2.extras import Json

from services.db import get_connection
from services.meetings import action_item_db, auth_recovery, digestion_db
from services.meetings.config import auth_recovery_window
from tests.test_meeting_sync import STAMP, source as source
from tests.test_meeting_action_item_proposals import (
    _clean_jobs as _clean_jobs,
    clean_generated_proposals as clean_generated_proposals,
    feed as feed,
    graph_result,
    install_analysis,
    proposal_rows,
    saved as saved,
    scripted_action_item_filter as scripted_action_item_filter,
    worker as worker,
)

NOW = STAMP + timedelta(hours=24)


def execute(sql, params=()):
    with get_connection() as conn, conn.cursor() as cur:
        cur.execute(sql, params)


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    monkeypatch.setattr(auth_recovery, "datetime", SimpleNamespace(now=lambda tz: NOW))


@pytest.fixture
def credentials(monkeypatch):
    monkeypatch.setenv("MODEL_AUTH_MODE", "aws_profile")
    monkeypatch.setenv("AWS_PROFILE", "recovery-test-profile")
    monkeypatch.setenv("AWS_ACCOUNT_ID", "111122223333")
    monkeypatch.setenv("AWS_REGION", "us-east-1")
    state = SimpleNamespace(valid=True, probes=0)

    def verify(provider):
        state.probes += 1
        assert provider._authentication.profile_name == "recovery-test-profile"
        assert provider._authentication.expected_account_id == "111122223333"
        if not state.valid:
            raise auth_recovery.BedrockAuthenticationError("Synthetic expired login")

    monkeypatch.setattr(
        auth_recovery.BedrockProfileTokenProvider, "verify_credentials", verify
    )
    return state


@pytest.fixture
def missed(saved):
    meeting = saved()
    execute(
        """UPDATE meeting_action_item_runs SET action_items_status='failed',
        action_items_error='BedrockAuthenticationError',action_items_attempts=3,
        action_items_next_attempt_at=clock_timestamp()-interval '1 second' WHERE meeting_id=%s""",
        (meeting["id"],),
    )
    return meeting


@pytest.mark.parametrize("hours", ["-1", "NaN", "inf", "", "abc", "1e300"])
def test_invalid_recovery_window_fails_without_echoing_values(hours):
    with pytest.raises(ValueError, match="MEETING_AUTH_RECOVERY_HOURS"):
        auth_recovery_window({"MEETING_AUTH_RECOVERY_HOURS": hours})


def test_default_and_device_specific_windows():
    assert auth_recovery_window({}) == timedelta(hours=48)
    assert auth_recovery_window({"MEETING_AUTH_RECOVERY_HOURS": "12"}) == timedelta(
        hours=12
    )


@pytest.mark.parametrize(
    "age,recovered",
    [
        (timedelta(hours=48), True),
        (timedelta(hours=48, microseconds=1), False),
        (timedelta(hours=1), True),
        (timedelta(microseconds=-1), False),
    ],
)
def test_meeting_time_bounds_the_recovery_window(
    source, missed, credentials, age, recovered
):
    execute(
        "UPDATE meeting_summaries SET meeting_start=%s WHERE id=%s",
        (NOW - age, missed["id"]),
    )
    report = auth_recovery.recover_recent(source.name)
    record = action_item_db.get_record(missed["id"])
    assert record["action_items_status"] == ("pending" if recovered else "failed")
    assert report["outcome"] == ("requeued" if recovered else "idle")
    assert credentials.probes == int(recovered)


def test_failed_identity_check_does_not_change_processing_state(
    source, missed, credentials
):
    credentials.valid = False
    before = action_item_db.get_record(missed["id"])
    report = auth_recovery.recover_recent(source.name)
    assert report["outcome"] == "blocked"
    assert credentials.probes == 1
    assert action_item_db.get_record(missed["id"]) == before


def test_configured_window_reaches_recovery_selection(
    source, missed, credentials, monkeypatch
):
    monkeypatch.setenv("MEETING_AUTH_RECOVERY_HOURS", "12")
    assert auth_recovery.recover_recent(source.name)["outcome"] == "idle"
    monkeypatch.setenv("MEETING_AUTH_RECOVERY_HOURS", "25")
    assert auth_recovery.recover_recent(source.name)["outcome"] == "requeued"
    assert credentials.probes == 1


@pytest.mark.parametrize(
    "setting,value",
    [("MEETING_AUTH_RECOVERY_HOURS", "0"), ("MODEL_AUTH_MODE", "api_key")],
)
def test_disabled_recovery_does_not_probe_or_requeue(
    source, missed, credentials, monkeypatch, setting, value
):
    monkeypatch.setenv(setting, value)
    assert auth_recovery.recover_recent(source.name)["outcome"] == "disabled"
    assert credentials.probes == 0
    assert action_item_db.get_record(missed["id"])["action_items_status"] == "failed"


@pytest.mark.parametrize(
    "change",
    [
        "action_items_status='done'",
        "action_items_status='pending'",
        "action_items_error='StageNoProgressTimeout'",
        "source_revision=source_revision+1",
        "claim_owner='v2:00000000-0000-0000-0000-000000000001',claim_until=clock_timestamp()+interval '1 hour'",
        "action_items_next_attempt_at=clock_timestamp()+interval '1 hour'",
    ],
)
def test_other_states_and_changed_sources_are_not_reopened(
    source, missed, credentials, change
):
    execute(
        f"UPDATE meeting_action_item_runs SET {change} WHERE meeting_id=%s",
        (missed["id"],),
    )
    before = action_item_db.get_record(missed["id"])
    assert auth_recovery.recover_recent(source.name)["outcome"] == "idle"
    assert action_item_db.get_record(missed["id"]) == before
    assert credentials.probes == 0


@pytest.mark.parametrize(
    "change", ["available=false", "account_key='unconfigured-account'"]
)
def test_unavailable_and_other_source_meetings_are_not_reopened(
    source, missed, credentials, change
):
    execute(f"UPDATE meeting_summaries SET {change} WHERE id=%s", (missed["id"],))
    try:
        assert auth_recovery.recover_recent(source.name)["outcome"] == "idle"
        assert credentials.probes == 0
    finally:
        execute(
            "UPDATE meeting_summaries SET available=true,account_key=%s WHERE id=%s",
            (source.account_key, missed["id"]),
        )


def test_recovery_preserves_existing_checkpoints_and_publication_ids(
    source, missed, credentials
):
    artifact = {
        "version": 2,
        "phase": "filtering",
        "published_ids": [42],
        "offset": 1,
        "items": [],
        "filter": {"candidates": {"0": {"complete": True}}},
    }
    execute(
        "UPDATE meeting_action_item_runs SET action_items_artifact=%s WHERE meeting_id=%s",
        (Json(artifact), missed["id"]),
    )
    report = auth_recovery.recover_recent(source.name)
    assert report["requeued"]["action_items"] == 1
    record = action_item_db.get_record(missed["id"])
    assert record["action_items_artifact"] == artifact
    assert record["action_items_attempts"] == 0
    assert record["action_items_error"] is None
    assert auth_recovery.recover_recent(source.name)["outcome"] == "idle"
    assert credentials.probes == 1


def test_source_is_rechecked_after_identity_verification(
    source, missed, credentials, monkeypatch
):
    def verify(provider):
        execute(
            "UPDATE meeting_action_item_runs SET source_revision=source_revision+1 WHERE meeting_id=%s",
            (missed["id"],),
        )

    monkeypatch.setattr(
        auth_recovery.BedrockProfileTokenProvider, "verify_credentials", verify
    )
    report = auth_recovery.recover_recent(source.name)
    assert report["outcome"] == "idle"
    assert action_item_db.get_record(missed["id"])["action_items_status"] == "failed"


def test_profile_auth_mode_uses_the_same_normalization_as_model_config(
    source, missed, credentials, monkeypatch
):
    monkeypatch.setenv("MODEL_AUTH_MODE", " AWS_PROFILE ")
    assert auth_recovery.recover_recent(source.name)["outcome"] == "requeued"


@pytest.mark.parametrize("stage", ["memory", "profile"])
@pytest.mark.parametrize("manual", [False, True])
def test_memory_and_profiles_resume_only_automatic_work(
    source, missed, credentials, stage, manual
):
    artifact = {"published_ids": ["saved-publication"], "offset": 1}
    controls = (
        {stage: {"request_id": "previous-manual-request", "active": False}}
        if manual
        else {}
    )
    execute(
        f"""UPDATE meeting_digestions SET transcript_status='ready',{stage}_status='failed',
        {stage}_error='BedrockAuthenticationError',{stage}_attempts=3,
        {stage}_next_attempt_at=clock_timestamp()-interval '1 second',
        {stage}_artifact=%s,manual_analysis=%s WHERE meeting_id=%s""",
        (Json(artifact), Json(controls), missed["id"]),
    )
    report = auth_recovery.recover_recent(source.name)
    assert report["requeued"][stage] == int(not manual)
    record = digestion_db.get_record(missed["id"])
    assert record[stage + "_artifact"] == artifact
    assert record[stage + "_status"] == ("failed" if manual else "pending")
    if not manual:
        assert (
            record["manual_analysis"]["work_requests"][stage]["reason"]
            == "authentication_recovered"
        )


def test_concurrent_recovery_requeues_each_stage_once(
    source, missed, credentials, monkeypatch
):
    barrier = Barrier(2)

    def verify(provider):
        barrier.wait(timeout=5)

    monkeypatch.setattr(
        auth_recovery.BedrockProfileTokenProvider, "verify_credentials", verify
    )
    env = dict(os.environ)
    with ThreadPoolExecutor(max_workers=2) as pool:
        reports = list(
            pool.map(
                lambda _: auth_recovery.recover_recent(source.name, env=env), range(2)
            )
        )
    assert (
        sum(report.get("requeued", {}).get("action_items", 0) for report in reports)
        == 1
    )


@pytest.mark.asyncio
async def test_normal_meeting_graph_recovers_after_login_without_duplicate_proposals(
    source, missed, credentials, feed, worker, monkeypatch
):
    execute(
        "UPDATE meeting_digestions SET transcript_status='ready',memory_status='done' WHERE meeting_id=%s",
        (missed["id"],),
    )
    calls = install_analysis(monkeypatch)
    credentials.valid = False
    blocked = await graph_result(source)
    assert blocked["credential_recovery"]["outcome"] == "blocked"
    assert calls == []
    assert proposal_rows(source) == []

    credentials.valid = True
    recovered = await graph_result(source)
    assert recovered["credential_recovery"]["requeued"]["action_items"] == 1
    assert len(calls) == 1
    assert len(proposal_rows(source)) == 1
    assert action_item_db.get_record(missed["id"])["action_items_status"] == "done"

    replay = await graph_result(source)
    assert replay["credential_recovery"]["outcome"] == "idle"
    assert len(calls) == 1
    assert len(proposal_rows(source)) == 1


@pytest.mark.asyncio
async def test_capture_only_graph_does_not_recover_model_work(
    source, missed, credentials, feed, worker
):
    report = await graph_result(source, digest=False)
    assert report["credential_recovery"]["outcome"] == "disabled"
    assert action_item_db.get_record(missed["id"])["action_items_status"] == "failed"
    assert credentials.probes == 0
