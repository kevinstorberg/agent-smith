from __future__ import annotations

from collections.abc import Callable
from typing import Annotated, Literal

import psycopg2
from fastapi import APIRouter, HTTPException, Path, Query
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from services.config import DEVICE_NAME
from services.jobs.models.config import (
    JobConfigNotFoundError,
    create_config,
    delete_config,
    get_config,
    list_configs,
    list_configs_for_jobs,
    update_config,
)
from services.jobs.models.execution import (
    EXECUTION_SORTS,
    get_execution,
    list_executions_for_job,
)
from services.jobs.models.job import (
    JOB_SORTS,
    JobNotFoundError,
    delete_job,
    get_job,
    list_graph_jobs,
    list_jobs,
    set_schedule_enabled,
    update_job,
)
from services.api.models.shared.listing import sort_pattern
from services.jobs.devices import creation_devices, validate_config
from services.jobs.scoping import with_device_status
from services.jobs.schedule import parse_interval
from services.jobs.scheduler import execute_job
from services.jobs.service import create_job_with_default_config, validate_input_params
from services.api.routers.base import (
    delete_response,
    list_response,
    require_found,
    query_result,
    update_fields,
)

router = APIRouter()


def _with_configs(job: dict) -> dict:
    return with_device_status(job, DEVICE_NAME, configs=list_configs(job["id"]))


def _job_detail(job_id: int) -> dict:
    return _with_configs(require_found(get_job(job_id), "Job", job_id))


@router.get("")
def list_all(
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    q: Annotated[str, Query(max_length=1000)] = "",
    schedule_enabled: bool | None = None,
    sort: Annotated[str, Query(pattern=sort_pattern(JOB_SORTS))] = "updated",
):
    items, total = query_result(
        list_jobs,
        limit=limit,
        offset=offset,
        q=q,
        schedule_enabled=schedule_enabled,
        sort=sort,
    )
    return list_response(items, total)


@router.get("/{job_id}")
def get_one(job_id: int):
    return _job_detail(job_id)


@router.get("/graph/{graph_type}")
def for_graph(
    graph_type: str = Path(min_length=1, max_length=100, pattern=r"^[a-z][a-z0-9_]*$"),
):
    jobs = list_graph_jobs(graph_type)
    grouped = {job["id"]: [] for job in jobs}
    for config in list_configs_for_jobs(list(grouped)):
        grouped[config["job_id"]].append(config)
    items = [
        with_device_status(job, DEVICE_NAME, configs=grouped[job["id"]]) for job in jobs
    ]
    return list_response(items, len(items))


class JobCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1)
    schedule_config: dict
    input_params: dict
    description: str | None = None
    device_scope: Literal["all_devices", "this_device", "selected_devices"] = (
        "this_device"
    )
    allowed_devices: list[str] | None = None

    @model_validator(mode="after")
    def _valid_devices(self):
        creation_devices(self.device_scope, self.allowed_devices, DEVICE_NAME)
        return self

    @field_validator("schedule_config")
    @classmethod
    def _valid_schedule(cls, value):
        parse_interval(value)  # raises ValueError -> 422
        return value

    @field_validator("input_params")
    @classmethod
    def _valid_input_params(cls, value):
        validate_input_params(value)  # raises ValueError -> 422
        return value


@router.post("", status_code=201)
def create(body: JobCreateRequest):
    try:
        job_id = create_job_with_default_config(
            body.name,
            body.schedule_config,
            body.input_params,
            body.description,
            devices=creation_devices(
                body.device_scope, body.allowed_devices, DEVICE_NAME
            ),
        )
    except psycopg2.IntegrityError:
        raise HTTPException(
            status_code=409, detail=f"A job named '{body.name}' already exists"
        )
    return _job_detail(job_id)


class JobUpdateRequest(BaseModel):
    name: str | None = Field(None, min_length=1)
    schedule_config: dict | None = None
    input_params: dict | None = None
    description: str | None = None

    @field_validator("schedule_config")
    @classmethod
    def _valid_schedule(cls, value):
        if value is not None:
            parse_interval(value)
        return value

    @field_validator("input_params")
    @classmethod
    def _valid_input_params(cls, value):
        if value is not None:
            validate_input_params(value)  # raises ValueError -> 422
        return value


@router.put("/{job_id}")
def update(job_id: int, body: JobUpdateRequest):
    require_found(get_job(job_id), "Job", job_id)
    try:
        update_job(
            job_id,
            name=body.name,
            schedule_config=body.schedule_config,
            input_params=body.input_params,
            description=body.description,
        )
    except psycopg2.IntegrityError:
        raise HTTPException(
            status_code=409, detail=f"A job named '{body.name}' already exists"
        )
    return _job_detail(job_id)


@router.delete("/{job_id}")
def delete(job_id: int):
    require_found(get_job(job_id), "Job", job_id)
    delete_job(job_id)
    return delete_response(job_id)


class JobSchedulingRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schedule_enabled: bool = Field(strict=True)


@router.patch("/{job_id}/scheduling")
def set_scheduling(job_id: Annotated[int, Path(gt=0)], body: JobSchedulingRequest):
    try:
        job = set_schedule_enabled(job_id, body.schedule_enabled)
    except JobNotFoundError:
        raise HTTPException(status_code=404, detail=f"Job {job_id} not found") from None
    return _with_configs(job)


@router.post("/{job_id}/run-now")
async def run_now(job_id: int):
    job = require_found(get_job(job_id), "Job", job_id)
    return await execute_job(job)


@router.get("/{job_id}/executions")
def executions(
    job_id: int,
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    sort: Annotated[str, Query(pattern=sort_pattern(EXECUTION_SORTS))] = "started_desc",
):
    require_found(get_job(job_id), "Job", job_id)
    items, total = list_executions_for_job(
        job_id, limit=limit, offset=offset, sort=sort
    )
    return list_response(items, total)


@router.get("/{job_id}/executions/{execution_id}")
def execution_one(job_id: int, execution_id: int):
    execution = require_found(get_execution(execution_id), "Execution", execution_id)
    if execution["job_id"] != job_id:
        raise HTTPException(
            status_code=404,
            detail=f"Execution {execution_id} does not belong to job {job_id}",
        )
    return execution


class ConfigCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    device: str = "*"
    repo: str = "*"
    enabled: bool = Field(True, strict=True)
    exclude: bool = Field(False, strict=True)

    @model_validator(mode="after")
    def _valid_config(self):
        validate_config(self.model_dump())
        return self


def _change_config(operation: Callable[[], object]) -> None:
    try:
        operation()
    except (JobConfigNotFoundError, JobNotFoundError) as error:
        raise HTTPException(status_code=404, detail=str(error)) from None
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from None


@router.post("/{job_id}/configs", status_code=201)
def add_config(job_id: Annotated[int, Path(gt=0)], body: ConfigCreateRequest):
    require_found(get_job(job_id), "Job", job_id)
    _change_config(
        lambda: create_config(
            job_id=job_id,
            device=body.device,
            repo=body.repo,
            enabled=body.enabled,
            exclude=body.exclude,
        )
    )
    return list_configs(job_id)


class ConfigUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    device: str | None = None
    repo: str | None = None
    enabled: bool | None = Field(None, strict=True)
    exclude: bool | None = Field(None, strict=True)

    @field_validator("device", "repo", "enabled", "exclude", mode="before")
    @classmethod
    def _valid_field(cls, value, info):
        validate_config({info.field_name: value})
        return value


def _require_config_of_job(job_id: int, config_id: int) -> dict:
    config = require_found(get_config(config_id), "Config", config_id)
    if config["job_id"] != job_id:
        raise HTTPException(
            status_code=404,
            detail=f"Config {config_id} does not belong to job {job_id}",
        )
    return config


@router.patch("/{job_id}/configs/{config_id}")
def patch_config(
    job_id: Annotated[int, Path(gt=0)],
    config_id: Annotated[int, Path(gt=0)],
    body: ConfigUpdateRequest,
):
    _require_config_of_job(job_id, config_id)
    _change_config(lambda: update_config(config_id, **update_fields(body)))
    return list_configs(job_id)


@router.delete("/{job_id}/configs/{config_id}")
def remove_config(
    job_id: Annotated[int, Path(gt=0)], config_id: Annotated[int, Path(gt=0)]
):
    _require_config_of_job(job_id, config_id)
    _change_config(lambda: delete_config(config_id))
    return delete_response(config_id)
