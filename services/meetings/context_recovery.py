from __future__ import annotations

import os
from datetime import datetime, timezone
from collections.abc import Mapping

from psycopg2.extras import Json

from services.meetings import action_item_db, db
from services.meetings.action_item_analysis import prepare_action_item_context
from services.meetings.action_item_trace import CONTEXT_POLICY, append_event
from services.meetings.config import auth_recovery_window
from services.meetings.digestion import configured_sources
from services.observability import work_decision

BATCH_LIMIT = 20
_RECENT = """m.available AND (m.provider,m.account_key) IN %s
    AND coalesce(m.meeting_start,m.provider_created_at,m.first_seen_at) BETWEEN %s AND %s"""
_ELIGIBLE = (
    _RECENT
    + """ AND r.action_items_status='failed'
    AND r.action_items_error='ActionItemContextTooLarge'
    AND r.source_revision=m.revision AND r.source_hash=m.content_hash
    AND (r.claim_until IS NULL OR r.claim_until<=clock_timestamp())
    AND NOT (r.action_items_artifact ? 'items')
    AND coalesce(r.action_items_artifact->'context_recovery'->>'policy','')<>%s"""
)


def _candidates(params: tuple) -> list[dict]:
    with db._cursor() as cur:
        cur.execute(
            f"""SELECT r.meeting_id::text, row_to_json(m) AS snapshot
            FROM meeting_action_item_runs r JOIN meeting_summaries m ON m.id=r.meeting_id
            WHERE {_ELIGIBLE} ORDER BY r.created_at,r.meeting_id LIMIT %s""",
            (*params, CONTEXT_POLICY, BATCH_LIMIT),
        )
        return [dict(row) for row in cur.fetchall()]


def _requeue(candidate: dict, params: tuple) -> bool:
    key, snapshot = candidate["meeting_id"], candidate["snapshot"]
    with db._cursor() as cur:
        cur.execute("SELECT id FROM meeting_summaries WHERE id=%s FOR SHARE", (key,))
        if cur.fetchone() is None:
            return False
        cur.execute(
            f"""SELECT r.* FROM meeting_action_item_runs r
            JOIN meeting_summaries m ON m.id=r.meeting_id
            WHERE r.meeting_id=%s AND {_ELIGIBLE}
            AND m.revision=%s AND m.content_hash=%s FOR UPDATE OF r""",
            (
                key,
                *params,
                CONTEXT_POLICY,
                snapshot["revision"],
                snapshot["content_hash"],
            ),
        )
        row = cur.fetchone()
        if row is None:
            return False
        artifact = append_event(
            row["action_items_artifact"],
            "recovered",
            attempt=0,
            previous_attempts=row["action_items_attempts"],
            policy=CONTEXT_POLICY,
        )
        artifact["context_recovery"] = {
            "policy": CONTEXT_POLICY,
            "require_full_context": True,
            "source_hash": snapshot["content_hash"],
            "previous_attempts": row["action_items_attempts"],
            "previous_error": row["action_items_error"],
            "previous_failure_at": row["updated_at"].isoformat(),
        }
        cur.execute(
            """UPDATE meeting_action_item_runs SET action_items_status='pending',
            action_items_attempts=0,action_items_error=NULL,
            action_items_next_attempt_at=clock_timestamp(),action_items_artifact=%s,
            claim_owner=NULL,claim_until=NULL,updated_at=clock_timestamp() WHERE meeting_id=%s""",
            (Json(artifact), key),
        )
        return True


def _backlog(params: tuple) -> dict:
    with db._cursor() as cur:
        cur.execute(
            f"""SELECT r.meeting_id::text,r.action_items_error AS error_type,
            r.action_items_attempts AS attempts,r.updated_at, count(*) OVER() AS total
            FROM meeting_action_item_runs r JOIN meeting_summaries m ON m.id=r.meeting_id
            WHERE {_RECENT} AND r.action_items_status='failed'
            ORDER BY r.updated_at DESC,r.meeting_id LIMIT %s""",
            (*params, BATCH_LIMIT),
        )
        rows = [dict(row) for row in cur.fetchall()]
    total = rows[0]["total"] if rows else 0
    return {
        "count": total,
        "items": [
            db._serialize({key: value for key, value in row.items() if key != "total"})
            for row in rows
        ],
        "has_more": total > len(rows),
    }


def recover_recent(
    source: str | None = None, *, env: Mapping[str, str] | None = None
) -> dict:
    env = dict(os.environ if env is None else env)
    window = auth_recovery_window(env)
    report = {
        "outcome": "idle",
        "window_hours": window.total_seconds() / 3600,
        "policy": CONTEXT_POLICY,
        "requeued": 0,
        "deferred": 0,
        "backlog": {"count": 0, "items": [], "has_more": False},
    }
    if not window:
        return {**report, "outcome": "disabled"}
    identities = tuple(configured_sources(source, env=env))
    if not identities:
        return report
    now = datetime.now(timezone.utc)
    params = (identities, now - window, now)
    candidates = _candidates(params)
    if candidates:
        inventory, projects = action_item_db.inventory()
        for candidate in candidates:
            try:
                _, context = prepare_action_item_context(
                    candidate["snapshot"], inventory, [], projects
                )
            except ValueError:
                report["deferred"] += 1
                continue
            if context.mode != "full":
                report["deferred"] += 1
                continue
            report["requeued"] += int(_requeue(candidate, params))
    report["backlog"] = _backlog(params)
    report["outcome"] = (
        "requeued"
        if report["requeued"]
        else "deferred"
        if report["deferred"]
        else "idle"
    )
    if report["requeued"] or report["backlog"]["count"]:
        work_decision(
            "context_recovery",
            count=report["requeued"],
            reason=CONTEXT_POLICY,
            stage_status="failed" if report["backlog"]["count"] else "pending",
        )
    return report
