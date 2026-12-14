"""Background job scheduler: a pure-asyncio interval loop that runs shell-command or in-process graph jobs.

The scheduler is a single long-lived asyncio task started from the FastAPI
lifespan. Because it is created with ``asyncio.create_task`` inside the running
uvicorn event loop, the job coroutine always runs in a context that has a
current event loop — this avoids the APScheduler "no current event loop in
worker thread" trap by construction.

Each due job is dispatched as its own task, so a slow job never blocks the poll
loop or other jobs, and a job already in flight is skipped rather than run
concurrently with itself. Blocking psycopg2 calls are pushed off the event loop
with ``asyncio.to_thread``.

Scope: interval scheduling only, no retry. A job runs exactly one of a shell
command (``input_params.command``) or an in-process LangGraph workflow
(``input_params.graph_type`` + ``graph_inputs``). Jobs are gated by their
job_configs device/repo scoping (see ``services.jobs.scoping``).
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import signal
import time
from datetime import datetime, timedelta, timezone

from services.config import (
    DEVICE_NAME,
    JOB_MAX_OUTPUT_BYTES,
    JOB_POLL_INTERVAL,
)
from services.jobs.models.execution import (
    JobExecutionModel,
    complete_execution,
    create_execution,
    reconcile_running_executions,
)
from services.jobs.models.job import list_jobs
from services.jobs.devices import validate_device
from services.jobs.schedule import parse_interval
from services.jobs.scoping import job_runs_on_device
from services.observability import (
    action_operation,
    billable_operation,
    current_trigger,
    trigger_context,
    work_decision,
)

log = logging.getLogger("jobs.scheduler")

# How often (seconds) to emit a repeat "still failing" summary while an identical
# tick failure persists. Bounds outage log volume independent of poll frequency.
TICK_ERROR_LOG_INTERVAL_SECONDS = 60.0


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _last_run_started(job_id: int, device: str) -> datetime | None:
    """When this device last started the job; runs a shutdown interrupted don't count."""
    latest = JobExecutionModel.latest(
        job_id, device=device, exclude_status="interrupted"
    )
    return datetime.fromisoformat(latest["started_at"]) if latest else None


def _truncate(data: bytes, limit: int) -> str:
    text = data.decode("utf-8", errors="replace")
    if len(text) > limit:
        return text[:limit] + f"\n...[truncated {len(text) - limit} chars]"
    return text


def _kill_process_group(proc: asyncio.subprocess.Process) -> None:
    """SIGKILL the whole process group of a subprocess started with
    ``start_new_session=True``, so commands that fork children don't leak."""
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


async def _pump(stream: asyncio.StreamReader | None, buf: bytearray) -> None:
    """Accumulate a stream into ``buf`` as it arrives, so output captured so far
    survives a kill — unlike communicate(), which discards partial reads on cancel."""
    if stream is None:
        return
    while True:
        chunk = await stream.read(8192)
        if not chunk:
            return
        buf.extend(chunk)


# The single home for the job_executions result contract. Any new runner must
# record through _record_failure / _record_cancelled, not re-inline this dict.
def _job_result(
    start: float,
    *,
    success: bool,
    output: str = "",
    error: str = "",
    exit_code: int | None = None,
) -> dict:
    return {
        "success": success,
        "output": output,
        "error": error,
        "duration_seconds": round(time.monotonic() - start, 3),
        "exit_code": exit_code,
    }


async def _record_failure(
    exec_id: int, job_id: int, start: float, exc: Exception, kind: str
) -> dict:
    """Record the (identical across runners) generic-failure path."""
    log.exception("job %s %s raised", job_id, kind)
    result = _job_result(start, success=False, error=f"{type(exc).__name__}: {exc}")
    await asyncio.to_thread(complete_execution, exec_id, status="failed", result=result)
    return result


def _record_cancelled(exec_id: int, start: float, output: str = "") -> None:
    """Record a scheduler-shutdown cancellation. Synchronous on purpose: the row
    must be finalized before the CancelledError re-propagates, and an ``await``
    here could itself be cancelled (``complete_execution`` is a sync DB write)."""
    result = _job_result(
        start, success=False, output=output, error="cancelled (scheduler shutdown)"
    )
    complete_execution(exec_id, status="interrupted", result=result)


async def execute_job(
    job: dict, *, automatic: bool = False, device: str | None = None
) -> dict:
    """Run a job once, recording a ``job_executions`` row.

    A job is either a shell command or an in-process graph run (see module
    docstring). Never raises for a bad definition/timeout/error — those are
    recorded as a failed/timeout execution so the scheduler loop is never
    crashed. Cancellation (scheduler shutdown) is recorded as 'interrupted'
    and re-raised. Returns the result dict.
    """
    job_id = job["id"]
    params = job.get("input_params") or {}
    command = params.get("command")
    graph_type = params.get("graph_type")
    exec_id = await asyncio.to_thread(
        create_execution,
        job_id=job_id,
        status="running",
        automatic=automatic,
        device=device,
    )
    if exec_id is None:
        if automatic:
            log.info("job %s automatic start skipped", job_id)
            return {"success": True, "skipped": True}
        log.warning("job %s manual start rejected: job is not active", job_id)
        return {
            **_job_result(
                time.monotonic(),
                success=False,
                error=f"Job {job_id} is not active, not permitted, or already running. Review its status before running it.",
            ),
            "skipped": True,
        }

    with (
        trigger_context(
            trigger="job.scheduled" if automatic else "job.manual",
            origin=current_trigger().get("trigger", "unknown"),
            job_id=job_id,
            execution_id=exec_id,
            device=device or DEVICE_NAME,
        ),
        action_operation("jobs", "run", owner="job") as operation,
    ):
        work_decision("job_started")
        # Defense in depth for rows created before validate_input_params existed.
        if bool(command) == bool(graph_type):
            result = _job_result(
                time.monotonic(),
                success=False,
                error="input_params requires exactly one of 'command' or 'graph_type'",
            )
            await asyncio.to_thread(
                complete_execution, exec_id, status="failed", result=result
            )
        elif command:
            result = await _run_command_job(exec_id, job_id, command, params)
        else:
            result = await _run_graph_job(exec_id, job_id, graph_type, params)
        work_decision(
            "job_finished", outcome="success" if result.get("success") else "failed"
        )
        operation.finish("success" if result.get("success") else "failed")
    return {**result, "execution_id": exec_id}


async def _run_command_job(
    exec_id: int, job_id: int, command: str, params: dict
) -> dict:
    start = time.monotonic()
    proc: asyncio.subprocess.Process | None = None
    out_buf, err_buf = bytearray(), bytearray()
    event = None
    with contextlib.ExitStack() as operations:
        try:
            from services.jobs.service import execution_timeout

            timeout = execution_timeout("", params)
            event = operations.enter_context(
                billable_operation(
                    "command",
                    "subprocess",
                    job_id=job_id,
                    execution_id=exec_id,
                    stage="command_job",
                )
            )
            proc = await asyncio.create_subprocess_shell(
                command,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                start_new_session=True,
            )
            pumps = asyncio.gather(
                _pump(proc.stdout, out_buf), _pump(proc.stderr, err_buf)
            )
            try:
                await asyncio.wait_for(proc.wait(), timeout=timeout)
                await pumps
            except asyncio.TimeoutError:
                _kill_process_group(proc)
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(pumps, timeout=5)
                error = f"timed out after {timeout}s"
                if err_buf.strip():
                    error += "\n--- partial stderr ---\n" + _truncate(
                        bytes(err_buf), JOB_MAX_OUTPUT_BYTES
                    )
                result = _job_result(
                    start,
                    success=False,
                    output=_truncate(bytes(out_buf), JOB_MAX_OUTPUT_BYTES),
                    error=error,
                )
                await asyncio.to_thread(
                    complete_execution, exec_id, status="timeout", result=result
                )
                event.finish("timeout", exit_code=proc.returncode)
                return result

            exit_code = proc.returncode
            result = _job_result(
                start,
                success=exit_code == 0,
                output=_truncate(bytes(out_buf), JOB_MAX_OUTPUT_BYTES),
                error=_truncate(bytes(err_buf), JOB_MAX_OUTPUT_BYTES),
                exit_code=exit_code,
            )
            await asyncio.to_thread(
                complete_execution,
                exec_id,
                status="success" if exit_code == 0 else "failed",
                result=result,
            )
            event.finish("success" if exit_code == 0 else "failed", exit_code=exit_code)
            return result
        except asyncio.CancelledError:
            if proc is not None:
                _kill_process_group(proc)
            _record_cancelled(
                exec_id, start, output=_truncate(bytes(out_buf), JOB_MAX_OUTPUT_BYTES)
            )
            raise
        except Exception as exc:  # noqa: BLE001 - job failures must not crash the scheduler
            result = await _record_failure(exec_id, job_id, start, exc, "execution")
            if event is not None:
                event.finish("failed", error=exc)
            return result


async def _run_graph_job(
    exec_id: int, job_id: int, graph_type: str, params: dict
) -> dict:
    """Run a LangGraph workflow in-process, mirroring the subprocess result contract."""
    # Lazy import: the scheduler must stay usable without the graphs/LLM stack loaded.
    from services.graphs.runtime import dispatch

    graph_inputs = params.get("graph_inputs") or {}
    start = time.monotonic()
    try:
        from services.jobs.service import execution_timeout

        timeout = execution_timeout(graph_type, params)
        try:
            output = await asyncio.wait_for(
                dispatch(graph_type, graph_inputs), timeout=timeout
            )
        except asyncio.TimeoutError:
            result = _job_result(
                start, success=False, error=f"timed out after {timeout}s"
            )
            await asyncio.to_thread(
                complete_execution, exec_id, status="timeout", result=result
            )
            return result

        result = _job_result(
            start,
            success=True,
            output=_truncate(output.encode("utf-8"), JOB_MAX_OUTPUT_BYTES),
        )
        await asyncio.to_thread(
            complete_execution, exec_id, status="success", result=result
        )
        return result
    except asyncio.CancelledError:
        _record_cancelled(exec_id, start)
        raise
    except Exception as exc:  # noqa: BLE001 - graph failures must not crash the scheduler
        return await _record_failure(exec_id, job_id, start, exc, "graph execution")


class JobScheduler:
    """Polls for due interval jobs and dispatches each as its own task."""

    def __init__(
        self, poll_interval: float | None = None, device_name: str | None = None
    ) -> None:
        self.poll_interval = float(
            poll_interval if poll_interval is not None else JOB_POLL_INTERVAL
        )
        self.device_name = device_name if device_name is not None else DEVICE_NAME
        validate_device(self.device_name, allow_all=False)
        self._next_run: dict[int, datetime] = {}
        self._task: asyncio.Task | None = None
        self._stopped = asyncio.Event()
        self._running: set[int] = set()  # job ids currently executing (overlap guard)
        self._inflight: set[asyncio.Task] = set()  # in-flight execution tasks
        # Collapse repeated identical tick failures (e.g. a DB that is unreachable
        # every poll) into one full traceback plus time-throttled summaries, so a
        # down dependency can't flood the logs with one line per poll forever. The
        # throttle is by wall-clock, not tick count, so the log volume of an outage
        # is bounded regardless of how fast the loop polls.
        self._last_tick_error: str | None = None
        self._tick_error_streak: int = 0
        self._tick_error_last_log: float = 0.0
        self._tick_error_log_interval: float = TICK_ERROR_LOG_INTERVAL_SECONDS

    async def start(self) -> None:
        self._stopped.clear()
        interrupted = await asyncio.to_thread(
            reconcile_running_executions, self.device_name
        )
        if interrupted:
            log.warning(
                "reconciled %d execution(s) left running at startup", interrupted
            )
        await self._seed_schedule()
        self._task = asyncio.create_task(self._run(), name="job-scheduler")

    async def stop(self) -> None:
        self._stopped.set()
        if self._task:
            await self._task
            self._task = None
        # Cancel any in-flight job executions so shutdown is prompt; each kills
        # its own subprocess group and records an 'interrupted' execution.
        for task in list(self._inflight):
            task.cancel()
        if self._inflight:
            await asyncio.gather(*self._inflight, return_exceptions=True)

    def _eligible_jobs(self) -> list[dict]:
        # Only jobs whose job_configs scope them to this device are eligible.
        jobs, _ = list_jobs(limit=1000, offset=0)
        return [
            j
            for j in jobs
            if j["schedule_enabled"] and job_runs_on_device(j["id"], self.device_name)
        ]

    async def _seed_schedule(self) -> None:
        # Resume from each job's last run: seeding every job at now + interval let routine
        # restarts (./run.sh replaces a running instance) postpone interval jobs indefinitely.
        now = _utcnow()
        for job in await asyncio.to_thread(self._eligible_jobs):
            try:
                interval = parse_interval(job["schedule_config"])
            except ValueError:
                log.error(
                    "skipping job %s: invalid schedule_config %r",
                    job.get("id"),
                    job.get("schedule_config"),
                )
                continue
            self._next_run[job["id"]] = await self._initial_due(job, interval, now)

    async def _initial_due(
        self, job: dict, interval: timedelta, now: datetime
    ) -> datetime:
        last_run = await asyncio.to_thread(
            _last_run_started, job["id"], self.device_name
        )
        anchor = last_run or datetime.fromisoformat(job["created_at"])
        return max(anchor + interval, now)

    def _dispatch(self, job: dict) -> None:
        job_id = job["id"]
        if job_id in self._running:
            log.warning("job %s still running; skipping this interval", job_id)
            return
        self._running.add(job_id)
        task = asyncio.create_task(
            execute_job(job, automatic=True, device=self.device_name),
            name=f"job-{job_id}",
        )
        self._inflight.add(task)

        def _done(t: asyncio.Task) -> None:
            self._inflight.discard(t)
            self._running.discard(job_id)

        task.add_done_callback(_done)

    def _note_tick_error(self, exc: Exception) -> None:
        """Log a failed tick, collapsing an unchanging failure into one traceback
        plus throttled one-line repeats so a down dependency can't flood the logs."""
        signature = f"{type(exc).__name__}: {exc}".splitlines()[0]
        if signature == self._last_tick_error:
            self._tick_error_streak += 1
            log.warning(
                "scheduler tick still failing (%dx): %s",
                self._tick_error_streak,
                signature,
            )
        else:
            self._last_tick_error = signature
            self._tick_error_streak = 1
            log.exception("scheduler tick failed")

    def _note_tick_ok(self) -> None:
        """Announce recovery after a failure streak and reset the throttle state."""
        if self._last_tick_error is not None:
            log.info(
                "scheduler tick recovered after %d failure(s)", self._tick_error_streak
            )
            self._last_tick_error = None
            self._tick_error_streak = 0

    async def _run(self) -> None:
        while not self._stopped.is_set():
            try:
                await self._tick()
                self._note_tick_ok()
            except Exception as exc:  # noqa: BLE001 - one bad tick must not kill the loop
                self._note_tick_error(exc)
            try:
                await asyncio.wait_for(self._stopped.wait(), timeout=self.poll_interval)
            except asyncio.TimeoutError:
                pass

    async def _tick(self) -> None:
        from services.jobs.service import has_requested_work

        now = _utcnow()
        for job in await asyncio.to_thread(self._eligible_jobs):
            job_id = job["id"]
            if job_id in self._running:
                continue
            try:
                interval = parse_interval(job["schedule_config"])
            except ValueError:
                continue
            next_run = self._next_run.get(job_id)
            try:
                requested = await asyncio.to_thread(has_requested_work, job)
            except Exception as error:
                log.warning(
                    "job %s requested-work check failed: %s",
                    job_id,
                    type(error).__name__,
                )
                requested = False
            if next_run is None:
                next_run = (
                    now if requested else await self._initial_due(job, interval, now)
                )
                self._next_run[job_id] = next_run
            if next_run <= now or requested:
                self._next_run[job_id] = now + interval
                self._dispatch(job)
