from __future__ import annotations

import asyncio
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from services.api.models.base import BaseModel
from services.api.routers.jobs import router
from services.config import DEVICE_NAME
from services.jobs import server
from services.jobs.models import config as config_model, execution as execution_model
from services.jobs.models.config import (
    create_config,
    delete_config,
    list_configs,
    update_config,
)
from services.jobs.models.execution import (
    create_execution,
    get_execution,
    list_executions_for_job,
)
from services.jobs.models.job import get_job, list_jobs
from services.jobs.scheduler import JobScheduler, execute_job
from services.jobs.service import create_job_with_default_config
from tests.conftest import jobs_cleanup
from tests.jobs.test_scheduling_runtime import database_blocked_by

_clean = jobs_cleanup("DEVICEJOBTEST %")


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(router, prefix="/api/jobs")
    return TestClient(app)


def make_job(devices=None):
    job_id = create_job_with_default_config(
        name="DEVICEJOBTEST " + uuid4().hex,
        schedule_config={"minutes": 5},
        input_params={
            "graph_type": "echo",
            "graph_inputs": {"text": "device permission proof"},
        },
        devices=["laptop", "desktop"] if devices is None else devices,
    )
    return get_job(job_id)


@pytest.mark.parametrize("entrypoint", ["rest", "mcp"])
@pytest.mark.parametrize(
    "scope,devices,expected",
    [
        ("this_device", None, [DEVICE_NAME]),
        ("all_devices", None, ["*"]),
        (
            "selected_devices",
            ["future-laptop", "unknown-desktop"],
            ["future-laptop", "unknown-desktop"],
        ),
        ("selected_devices", [], []),
    ],
)
def test_device_array_is_saved_by_both_creation_entrypoints(
    client, entrypoint, scope, devices, expected
):
    body = dict(
        name="DEVICEJOBTEST " + uuid4().hex,
        schedule_config={"minutes": 5},
        input_params={"command": "echo device-proof"},
        device_scope=scope,
    )
    if devices is not None:
        body["allowed_devices"] = devices
    if entrypoint == "rest":
        response = client.post("/api/jobs", json=body)
        assert response.status_code == 201, response.text
        job = response.json()
    else:
        job = server.job_create(**body)
    configs = list_configs(job["id"])
    assert [config["device"] for config in configs] == expected
    assert all(
        config["enabled"] and not config["exclude"] and config["repo"] == "*"
        for config in configs
    )
    detail = client.get(f"/api/jobs/{job['id']}").json()
    assert detail["device_name"] == DEVICE_NAME
    assert detail["runs_on_device"] == ("*" in expected or DEVICE_NAME in expected)


@pytest.mark.parametrize(
    "devices",
    [
        None,
        "laptop",
        ["*"],
        ["laptop", "laptop"],
        [""],
        [" laptop"],
        ["line\nbreak"],
        ["x" * 101],
        [str(i) for i in range(101)],
        [1],
        [None],
    ],
)
def test_invalid_selected_devices_are_rejected_before_creation(client, devices):
    name = "DEVICEJOBTEST " + uuid4().hex
    response = client.post(
        "/api/jobs",
        json={
            "name": name,
            "schedule_config": {"minutes": 5},
            "input_params": {"command": "echo not-run"},
            "device_scope": "selected_devices",
            "allowed_devices": devices,
        },
    )
    assert response.status_code == 422
    assert not list_jobs(q=name)[0]


def test_device_list_cannot_be_silently_ignored_by_another_scope(client):
    response = client.post(
        "/api/jobs",
        json={
            "name": "DEVICEJOBTEST contradictory",
            "schedule_config": {"minutes": 5},
            "input_params": {"command": "echo not-run"},
            "device_scope": "all_devices",
            "allowed_devices": ["laptop"],
        },
    )
    assert response.status_code == 422
    assert not list_jobs(q="DEVICEJOBTEST contradictory")[0]


@pytest.mark.parametrize("device", ["", " ", "*", "x" * 101, "line\nbreak"])
def test_invalid_runtime_identity_cannot_open_an_execution_transaction(
    monkeypatch, device
):
    monkeypatch.setattr(
        execution_model,
        "get_connection",
        lambda: pytest.fail("Database must not be accessed"),
    )
    with pytest.raises(ValueError, match="device|All devices"):
        create_execution(1, automatic=True, device=device)
    with pytest.raises(ValueError, match="device|All devices"):
        JobScheduler(device_name=device)


def test_multiple_configs_are_created_in_one_transaction(monkeypatch):
    original = config_model.JobConfigModel.create.__func__

    def fail_second(cls, *args, **kwargs):
        if kwargs["device"] == "desktop":
            raise RuntimeError("synthetic second insert failure")
        return original(cls, *args, **kwargs)

    monkeypatch.setattr(config_model.JobConfigModel, "create", classmethod(fail_second))
    with pytest.raises(RuntimeError, match="second insert"):
        make_job()
    assert not list_jobs(q="DEVICEJOBTEST")[0]


@pytest.mark.parametrize(
    "body",
    [
        {"device": ""},
        {"device": " laptop"},
        {"repo": ""},
        {"enabled": "false"},
        {"enabled": 0},
        {"enabled": None},
        {"exclude": "true"},
        {"job_id": 1},
    ],
)
def test_invalid_config_edits_are_rejected_without_changes(client, body):
    job = make_job()
    before = list_configs(job["id"])
    response = client.patch(
        f"/api/jobs/{job['id']}/configs/{before[0]['id']}", json=body
    )
    assert response.status_code == 422
    assert list_configs(job["id"]) == before
    assert get_job(job["id"]) == job


@pytest.mark.parametrize(
    "method,path",
    [
        ("post", "/api/jobs/0/configs"),
        ("patch", "/api/jobs/0/configs/1"),
        ("patch", "/api/jobs/1/configs/0"),
        ("delete", "/api/jobs/0/configs/1"),
        ("delete", "/api/jobs/1/configs/0"),
    ],
)
def test_config_paths_reject_nonpositive_ids(client, method, path):
    kwargs = {} if method == "delete" else {"json": {"enabled": False}}
    assert getattr(client, method)(path, **kwargs).status_code == 422


@pytest.mark.asyncio
async def test_manual_run_now_remains_an_explicit_override_of_device_scope():
    job = make_job(["another-device"])
    assert (await execute_job(job, automatic=True))["skipped"]
    result = await execute_job(job)
    assert result["success"] and "device permission proof" in result["output"]
    assert get_execution(result["execution_id"])["device"] == DEVICE_NAME


@pytest.mark.asyncio
async def test_automatic_execution_uses_exact_names_and_records_the_same_device():
    job = make_job()
    for device in ("laptop", "desktop"):
        result = await execute_job(job, automatic=True, device=device)
        assert result["success"] and "device permission proof" in result["output"]
        assert get_execution(result["execution_id"])["device"] == device
    for device in ("other", "Laptop", "laptop-extra"):
        assert (await execute_job(job, automatic=True, device=device))["skipped"]
    assert list_executions_for_job(job["id"])[1] == 2
    empty = make_job([])
    assert (await execute_job(empty, automatic=True, device="laptop"))["skipped"]
    assert list_executions_for_job(empty["id"])[1] == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["disable", "move", "remove", "exclude"])
async def test_live_permissions_fence_a_stale_scheduler_snapshot(monkeypatch, change):
    job = make_job(["laptop"])
    scheduler = JobScheduler(device_name="laptop")
    assert job["id"] in {row["id"] for row in scheduler._eligible_jobs()}
    config = list_configs(job["id"])[0]
    if change == "disable":
        update_config(config["id"], enabled=False)
    elif change == "move":
        update_config(config["id"], device="desktop")
    elif change == "remove":
        delete_config(config["id"])
    else:
        create_config(job["id"], device="laptop", exclude=True)
    monkeypatch.setattr(scheduler, "_eligible_jobs", lambda: [job])
    monkeypatch.setattr("services.jobs.service.has_requested_work", lambda row: True)
    await scheduler._tick()
    await asyncio.wait_for(asyncio.gather(*scheduler._inflight), timeout=3)
    assert list_executions_for_job(job["id"])[1] == 0


def test_disabling_waits_for_visible_admission_then_blocks_future_starts(monkeypatch):
    job = make_job(["laptop"])
    config_id = list_configs(job["id"])[0]["id"]
    admitted, finish_insert, changing = (
        threading.Event(),
        threading.Event(),
        threading.Event(),
    )
    pids = {}
    original_create = BaseModel.create.__func__
    original_connection = config_model.get_connection

    def hold_insert(cls, conn=None, **fields):
        if cls is execution_model.JobExecutionModel:
            pids["admission"] = conn.get_backend_pid()
            admitted.set()
            assert finish_insert.wait(3)
        return original_create(cls, conn=conn, **fields)

    @contextmanager
    def track_change():
        with original_connection() as conn:
            pids["change"] = conn.get_backend_pid()
            changing.set()
            yield conn

    monkeypatch.setattr(BaseModel, "create", classmethod(hold_insert))
    monkeypatch.setattr(config_model, "get_connection", track_change)
    with ThreadPoolExecutor(max_workers=2) as pool:
        admission = pool.submit(
            create_execution, job["id"], automatic=True, device="laptop"
        )
        try:
            assert admitted.wait(3)
            disable = pool.submit(update_config, config_id, enabled=False)
            assert changing.wait(3)
            database_blocked_by(pids["change"], pids["admission"])
        finally:
            finish_insert.set()
        execution_id = admission.result(3)
        disable.result(3)
    assert get_execution(execution_id)["status"] == "running"
    assert create_execution(job["id"], automatic=True, device="laptop") is None


def test_admission_waits_for_disabling_commit_then_creates_nothing(monkeypatch):
    job = make_job(["laptop"])
    config_id = list_configs(job["id"])[0]["id"]
    disabled, finish_commit, admitting = (
        threading.Event(),
        threading.Event(),
        threading.Event(),
    )
    pids = {}
    original_change_connection = config_model.get_connection
    original_execution_connection = execution_model.get_connection

    @contextmanager
    def hold_change():
        with original_change_connection() as conn:
            pids["change"] = conn.get_backend_pid()
            yield conn
            disabled.set()
            assert finish_commit.wait(3)

    @contextmanager
    def track_admission():
        with original_execution_connection() as conn:
            pids["admission"] = conn.get_backend_pid()
            admitting.set()
            yield conn

    monkeypatch.setattr(config_model, "get_connection", hold_change)
    monkeypatch.setattr(execution_model, "get_connection", track_admission)
    with ThreadPoolExecutor(max_workers=2) as pool:
        disable = pool.submit(update_config, config_id, enabled=False)
        try:
            assert disabled.wait(3)
            admission = pool.submit(
                create_execution, job["id"], automatic=True, device="laptop"
            )
            assert admitting.wait(3)
            database_blocked_by(pids["admission"], pids["change"])
        finally:
            finish_commit.set()
        disable.result(3)
        assert admission.result(3) is None
    assert list_executions_for_job(job["id"])[1] == 0
