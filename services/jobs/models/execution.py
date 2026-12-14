"""Job execution model for tracking execution history."""

from __future__ import annotations

from psycopg2.extras import Json, RealDictCursor

from services.config import DEVICE_NAME
from services.db import get_connection
from services.api.models.base import BaseModel
from services.api.models.shared.listing import bidirectional_sorts, sort_clause
from services.jobs.models.config import list_configs
from services.jobs.devices import validate_device
from services.jobs.scoping import job_targets


EXECUTION_SORTS = bidirectional_sorts(
    {
        ("status_asc", "status_desc"): ("lower(status)",),
        ("started_asc", "started_desc"): ("started_at",),
        ("completed_asc", "completed_desc"): ("completed_at",),
        ("exit_asc", "exit_desc"): (
            "CASE WHEN jsonb_typeof(result->'exit_code') = 'number' THEN (result->>'exit_code')::numeric END",
        ),
    }
)


class JobExecutionModel(BaseModel):
    """Model for job_executions table."""

    table = "job_executions"
    json_fields = {"result"}

    @classmethod
    def create(
        cls,
        job_id: int,
        status: str = "running",
        device: str | None = None,
        *,
        automatic: bool = False,
    ) -> int | None:
        """Create a new job execution, tagged with the device that ran it."""
        cls._validate_id(job_id)
        device_name = DEVICE_NAME if device is None else device
        validate_device(device_name, allow_all=False)
        with get_connection() as conn:
            # Eligibility cannot change before an admitted execution is visible in history.
            with conn.cursor() as cur:
                cur.execute(
                    """SELECT id, input_params FROM background_jobs
                    WHERE id=%s AND state='active' AND (%s OR schedule_enabled) FOR UPDATE""",
                    (job_id, not automatic),
                )
                job = cur.fetchone()
                if job is None:
                    return None
                if job[1].get("graph_type") == "improve":
                    cur.execute(
                        "SELECT id FROM job_executions WHERE job_id=%s AND device=%s AND status='running' LIMIT 1",
                        (job_id, device_name),
                    )
                    if cur.fetchone() is not None:
                        return None
            if automatic and not job_targets(
                list_configs(job_id, conn=conn), device_name
            ):
                return None
            return super().create(
                conn=conn, job_id=job_id, status=status, device=device_name
            )

    @classmethod
    def latest(
        cls,
        job_id: int,
        *,
        device: str | None = None,
        status: str | None = None,
        exclude_status: str | None = None,
    ) -> dict | None:
        cls._validate_id(job_id)
        clauses, params = ["job_id=%s"], [job_id]
        for name, value in (("device", device), ("status", status)):
            if value is not None:
                clauses.append(f"{name}=%s")
                params.append(value)
        if exclude_status is not None:
            clauses.append("status!=%s")
            params.append(exclude_status)
        with (
            get_connection() as conn,
            conn.cursor(cursor_factory=RealDictCursor) as cur,
        ):
            cur.execute("SET LOCAL statement_timeout='5s'")
            cur.execute(
                f"SELECT * FROM {cls.table} WHERE {' AND '.join(clauses)} ORDER BY started_at DESC,id DESC LIMIT 1",
                params,
            )
            row = cur.fetchone()
        return cls.serialize_timestamps(dict(row)) if row else None

    @classmethod
    def complete(
        cls,
        execution_id: int,
        status: str,
        result: dict,
    ) -> None:
        """Complete an execution with results."""
        cls._validate_id(execution_id)
        with get_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    f"""UPDATE {cls.table} SET
                        status = %s,
                        completed_at = now(),
                        result = %s
                    WHERE id = %s""",
                    (status, Json(result), execution_id),
                )

    @classmethod
    def list_for_job(
        cls,
        job_id: int,
        limit: int = 50,
        offset: int = 0,
        *,
        sort: str = "started_desc",
    ) -> tuple[list[dict], int]:
        cls._validate_id(job_id)
        if type(limit) is not int or limit < 1 or type(offset) is not int or offset < 0:
            raise ValueError("Execution limit must be positive and offset nonnegative")
        order = sort_clause(sort, EXECUTION_SORTS)
        with get_connection() as conn:
            with conn.cursor(cursor_factory=RealDictCursor) as cur:
                cur.execute(
                    f"SELECT COUNT(*) as cnt FROM {cls.table} WHERE job_id = %s",
                    (job_id,),
                )
                total = cur.fetchone()["cnt"]
                cur.execute(
                    f"""SELECT * FROM {cls.table}
                    WHERE job_id = %s
                    ORDER BY {order}
                    LIMIT %s OFFSET %s""",
                    (job_id, limit, offset),
                )
                items = [cls.serialize_timestamps(dict(r)) for r in cur.fetchall()]
        return items, total

    @classmethod
    def mark_running_interrupted(cls, device: str | None = None) -> int:
        """Mark this device's executions stuck in 'running' as interrupted.

        Called on startup: an execution left 'running' means the app stopped
        mid-run, so its true outcome is unknown — reconcile it loudly rather
        than leaving an ambiguous row forever. Scoped to the local device so a
        second scheduler sharing the database never touches another device's
        genuinely in-flight runs. Returns the number reconciled.
        """
        dev = device or DEVICE_NAME
        with get_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    f"""UPDATE {cls.table}
                    SET status = 'interrupted', completed_at = now()
                    WHERE status = 'running' AND device = %s
                    RETURNING id""",
                    (dev,),
                )
                return len(cur.fetchall())


# Convenience exports
create_execution = JobExecutionModel.create
get_execution = JobExecutionModel.read
complete_execution = JobExecutionModel.complete
list_executions_for_job = JobExecutionModel.list_for_job
reconcile_running_executions = JobExecutionModel.mark_running_interrupted
