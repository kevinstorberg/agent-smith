"""Job config model for device/repo scoping."""

from __future__ import annotations

from contextlib import contextmanager, nullcontext

from psycopg2.extras import RealDictCursor

from services.db import get_connection
from services.api.models.base import BaseModel
from services.jobs.devices import validate_config
from services.jobs.models.job import JobNotFoundError


class JobConfigNotFoundError(LookupError):
    pass


@contextmanager
def config_change(
    *, job_id: int | None = None, config_id: int | None = None, conn=None
):
    with get_connection() if conn is None else nullcontext(conn) as connection:
        with connection.cursor() as cur:
            if config_id is not None:
                cur.execute("SELECT job_id FROM job_configs WHERE id=%s", (config_id,))
                row = cur.fetchone()
                if row is None:
                    raise JobConfigNotFoundError(
                        "Job configuration no longer exists; reload the job"
                    )
                job_id = row[0]
            # Automatic admission takes a shared lock on the same parent before reading configs.
            cur.execute(
                "SELECT id FROM background_jobs WHERE id=%s FOR UPDATE", (job_id,)
            )
            if cur.fetchone() is None:
                raise JobNotFoundError("Job no longer exists; reload the Jobs page")
            if config_id is not None:
                cur.execute(
                    "SELECT id FROM job_configs WHERE id=%s AND job_id=%s",
                    (config_id, job_id),
                )
                if cur.fetchone() is None:
                    raise JobConfigNotFoundError(
                        "Job configuration no longer exists; reload the job"
                    )
        yield connection


class JobConfigModel(BaseModel):
    """Model for job_configs table."""

    table = "job_configs"

    @classmethod
    def create(
        cls,
        job_id: int,
        device: str = "*",
        repo: str = "*",
        enabled: bool = True,
        exclude: bool = False,
        conn=None,
    ) -> int:
        cls._validate_id(job_id)
        fields = dict(device=device, repo=repo, enabled=enabled, exclude=exclude)
        validate_config(fields)
        with config_change(job_id=job_id, conn=conn) as connection:
            return super().create(conn=connection, job_id=job_id, **fields)

    @classmethod
    def update(cls, config_id: int, **fields) -> None:
        cls._validate_id(config_id)
        clean = cls._collect_fields(**fields)
        validate_config(clean)
        if clean:
            with config_change(config_id=config_id) as conn:
                cls.dynamic_update(config_id, clean, conn=conn)

    @classmethod
    def destroy(cls, config_id: int) -> None:
        cls._validate_id(config_id)
        with config_change(config_id=config_id) as conn:
            super().destroy(config_id, conn=conn)

    @classmethod
    def list_for_job(cls, job_id: int, *, conn=None) -> list[dict]:
        return cls.list_for_jobs([job_id], conn=conn)

    @classmethod
    def list_for_jobs(cls, job_ids: list[int], *, conn=None) -> list[dict]:
        for job_id in job_ids:
            cls._validate_id(job_id)
        if not job_ids:
            return []
        with get_connection() if conn is None else nullcontext(conn) as connection:
            with connection.cursor(cursor_factory=RealDictCursor) as cur:
                cur.execute(
                    f"SELECT * FROM {cls.table} WHERE job_id = ANY(%s) ORDER BY id",
                    (job_ids,),
                )
                return [cls.serialize_timestamps(dict(r)) for r in cur.fetchall()]


# Convenience exports
list_configs = JobConfigModel.list_for_job
list_configs_for_jobs = JobConfigModel.list_for_jobs
get_config = JobConfigModel.read
create_config = JobConfigModel.create
update_config = JobConfigModel.update
delete_config = JobConfigModel.destroy
