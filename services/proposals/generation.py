from __future__ import annotations

import json

from services.config import DEVICE_NAME
from services.jobs.models.execution import JobExecutionModel
from services.jobs.models.job import get_job_by_name
from services.jobs.scoping import with_device_status

GENERATE_JOB_NAME = "improvement-proposals"


def generation_status() -> dict:
    job = get_job_by_name(GENERATE_JOB_NAME)
    if job is None:
        return {
            "job_id": None,
            "device_name": DEVICE_NAME,
            "status": "unconfigured",
            "message": "Create an improvement-proposals job in Jobs to enable generation.",
            "execution_id": None,
            "last_success_at": None,
        }
    scoped = with_device_status(job, DEVICE_NAME)
    latest = JobExecutionModel.latest(job["id"])
    success = JobExecutionModel.latest(job["id"], status="success")
    result = {
        "job_id": job["id"],
        "device_name": DEVICE_NAME,
        "runs_on_device": scoped["runs_on_device"],
        "schedule_enabled": job["schedule_enabled"],
        "status": "idle",
        "message": "Generation has not run yet.",
        "execution_id": None,
        "last_success_at": success["completed_at"] if success else None,
    }
    if latest is None:
        return result
    result.update(
        {key: latest[key] for key in ("status", "started_at", "completed_at", "device")}
    )
    result["execution_id"] = latest["id"]
    receipt = latest.get("result") or {}
    error = str(receipt.get("error") or "")
    messages = {
        "running": "Reviewing recent evidence for a harness improvement.",
        "timeout": "Generation timed out; review the proposal list and job history before retrying.",
        "interrupted": "Generation stopped when its worker shut down.",
        "failed": "Generation failed; open job history for details.",
    }
    result["message"] = messages.get(
        latest["status"], "Generation finished; open job history for details."
    )
    if latest["status"] == "failed":
        if "Authentication" in error or "credentials" in error.lower():
            result["message"] = (
                "AWS credentials are unavailable; refresh the worker device's configured AWS profile."
            )
        elif "ModelOutputTruncatedError" in error:
            result["message"] = (
                "The model response reached its output limit; no proposal was saved."
            )
        elif "Memory source changed" in error:
            result["message"] = (
                "Memory evidence changed during generation; no proposal was saved."
            )
    if latest["status"] == "success":
        try:
            output = json.loads(receipt.get("output") or "null")
        except (ValueError, TypeError):
            output = None
        created = output.get("created") if isinstance(output, dict) else None
        if type(created) is int and created >= 0:
            result["created"] = created
            result["message"] = (
                f"Generation completed: {created} new proposal(s)."
                if created
                else "Review completed; no new improvement met the proposal criteria."
            )
    return result
