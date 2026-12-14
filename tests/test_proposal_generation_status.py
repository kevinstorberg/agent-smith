from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from threading import Barrier

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from services.api.routers.proposals import router
from services.config import DEVICE_NAME
from services.jobs.models.execution import complete_execution, create_execution
from services.jobs.models.job import get_job
from services.jobs.scheduler import JobScheduler
from services.jobs.service import create_job_with_default_config
from services.proposals.generation import GENERATE_JOB_NAME, generation_status
from tests.conftest import jobs_cleanup

_clean = jobs_cleanup(GENERATE_JOB_NAME, "GENSTAT %")


def job():
    return create_job_with_default_config(
        GENERATE_JOB_NAME,
        {"days": 1},
        {"graph_type": "improve", "graph_inputs": {"project": "", "lookback_days": 7}},
    )


def test_status_is_read_only_and_reports_actual_failure_without_secrets():
    identifier = job()
    execution = create_execution(identifier)
    complete_execution(
        execution,
        "failed",
        {
            "error": "BedrockAuthenticationError: AWS_PROFILE failed private-secret-canary",
            "output": "another-private-value",
        },
    )
    app = FastAPI()
    app.include_router(router, prefix="/proposals")
    with TestClient(app) as client:
        response = client.get("/proposals/generation")
    assert response.status_code == 200
    data = response.json()
    assert data["execution_id"] == execution
    assert data["status"] == "failed" and "AWS credentials" in data["message"]
    assert (
        "private-secret-canary" not in response.text
        and "another-private-value" not in response.text
    )


@pytest.mark.parametrize("created", [0, 1])
def test_successful_zero_is_distinct_from_failure(created):
    identifier = job()
    execution = create_execution(identifier)
    complete_execution(execution, "success", {"output": f'{{"created":{created}}}'})
    data = generation_status()
    assert data["created"] == created and data["last_success_at"]
    assert data["status"] == "success"
    assert ("no new improvement" in data["message"]) == (created == 0)


def test_missing_job_has_actionable_status_and_does_not_create_one():
    data = generation_status()
    assert data["job_id"] is None and data["status"] == "unconfigured"


def test_timeout_does_not_claim_that_a_late_write_cannot_have_completed():
    identifier = job()
    execution = create_execution(identifier)
    complete_execution(execution, "timeout", {"error": "timed out after 900s"})
    data = generation_status()
    assert data["status"] == "timeout"
    assert "review the proposal list" in data["message"]
    assert "before a proposal was saved" not in data["message"]


def test_duplicate_improve_admission_is_atomic_and_device_scoped():
    identifier = job()
    barrier = Barrier(2)

    def admit():
        barrier.wait(timeout=5)
        return create_execution(identifier, device=DEVICE_NAME)

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = pool.submit(admit), pool.submit(admit)
        identifiers = [first.result(timeout=5), second.result(timeout=5)]
    assert sum(value is not None for value in identifiers) == 1
    assert create_execution(identifier, device="another-device") is not None
    current = next(value for value in identifiers if value is not None)
    complete_execution(current, "failed", {"error": "Synthetic failure"})
    assert create_execution(identifier, device=DEVICE_NAME) is not None


def test_first_daily_run_is_not_delayed_by_restarts_or_new_device(monkeypatch):
    from services.jobs import scheduler as module
    from services.db import get_connection

    identifier = job()
    with get_connection() as conn, conn.cursor() as cur:
        cur.execute(
            "UPDATE background_jobs SET created_at=now()-interval '2 days' WHERE id=%s",
            (identifier,),
        )
    definition = get_job(identifier)
    clock = [datetime.now(timezone.utc)]
    monkeypatch.setattr(module, "_utcnow", lambda: clock[0])
    monkeypatch.setattr(JobScheduler, "_eligible_jobs", lambda self: [definition])
    for _ in range(2):
        worker = JobScheduler(device_name="new-device")
        asyncio.run(worker._seed_schedule())
        assert worker._next_run[identifier] == clock[0]
        clock[0] += timedelta(hours=2)


def test_newly_eligible_overdue_job_dispatches_without_another_interval(monkeypatch):
    from services.jobs import scheduler as module

    identifier = job()
    definition = {
        **get_job(identifier),
        "created_at": (datetime.now(timezone.utc) - timedelta(days=2)).isoformat(),
    }
    monkeypatch.setattr(JobScheduler, "_eligible_jobs", lambda self: [definition])
    monkeypatch.setattr(module, "_last_run_started", lambda *args: None)
    worker = JobScheduler(device_name="new-device")
    dispatched = []
    monkeypatch.setattr(
        worker, "_dispatch", lambda definition: dispatched.append(definition["id"])
    )
    asyncio.run(worker._tick())
    assert dispatched == [identifier]
