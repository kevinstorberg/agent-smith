from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timezone

from services.graphs.bedrock_auth import (
    BedrockAuthenticationError,
    BedrockProfileTokenProvider,
)
from services.graphs.model_config import BedrockProfileAuth, load_model_config
from services.meetings import db, work_requests
from services.meetings.config import auth_recovery_window
from services.meetings.digestion import configured_sources


@dataclass(frozen=True)
class _Stage:
    name: str
    table: str

    def eligibility(self) -> str:
        common = f"""m.available AND (m.provider,m.account_key) IN %s
            AND coalesce(m.meeting_start,m.provider_created_at,m.first_seen_at) BETWEEN %s AND %s
            AND r.{self.name}_status='failed'
            AND r.{self.name}_error='BedrockAuthenticationError'
            AND r.{self.name}_next_attempt_at<=clock_timestamp()
            AND (r.claim_until IS NULL OR r.claim_until<=clock_timestamp())"""
        if self.name == "action_items":
            return (
                common
                + " AND r.source_revision=m.revision AND r.source_hash=m.content_hash"
            )
        return (
            common
            + f""" AND r.transcript_status='ready'
            AND (r.profile_claim_until IS NULL OR r.profile_claim_until<=clock_timestamp())
            AND NOT (r.manual_analysis ? '{self.name}')
            AND (r.{self.name}_artifact->'input_snapshot'->>'revision' IS NULL
                OR r.{self.name}_artifact->'input_snapshot'->>'revision'=m.revision::text)"""
        )


_STAGES = (
    _Stage("memory", "meeting_digestions"),
    _Stage("profile", "meeting_digestions"),
    _Stage("action_items", "meeting_action_item_runs"),
)


def _has_recoverable(params: tuple) -> bool:
    with db._cursor() as cur:
        for stage in _STAGES:
            cur.execute(
                f"""SELECT EXISTS (SELECT 1 FROM {stage.table} r
                JOIN meeting_summaries m ON m.id=r.meeting_id
                WHERE {stage.eligibility()}) AS found""",
                params,
            )
            if cur.fetchone()["found"]:
                return True
    return False


def _requeue(params: tuple) -> dict[str, int]:
    counts = {}
    with db._cursor() as cur:
        for stage in _STAGES:
            extra_timestamp = (
                f",{stage.name}_updated_at=clock_timestamp()"
                if stage.name != "action_items"
                else ""
            )
            # Retain publication receipts and checkpoints; the normal leased worker resumes them.
            cur.execute(
                f"""UPDATE {stage.table} r SET {stage.name}_status='pending',
                {stage.name}_attempts=0,{stage.name}_error=NULL,
                {stage.name}_next_attempt_at=clock_timestamp(),updated_at=clock_timestamp(){extra_timestamp}
                FROM meeting_summaries m WHERE m.id=r.meeting_id AND {stage.eligibility()}
                RETURNING r.meeting_id""",
                params,
            )
            rows = cur.fetchall()
            counts[stage.name] = len(rows)
            if stage.name in work_requests.STAGES:
                for row in rows:
                    work_requests.request(
                        cur,
                        str(row["meeting_id"]),
                        (stage.name,),
                        "authentication_recovered",
                    )
    return counts


def recover_recent(
    source: str | None = None, *, env: Mapping[str, str] | None = None
) -> dict:
    env = dict(os.environ if env is None else env)
    window = auth_recovery_window(env)
    report = {"outcome": "idle", "window_hours": window.total_seconds() / 3600}
    if (
        not window
        or env.get("MODEL_AUTH_MODE", "aws_profile").strip().lower() != "aws_profile"
    ):
        return {**report, "outcome": "disabled"}
    identities = tuple(configured_sources(source, env=dict(env)))
    if not identities:
        return report
    # SNAPSHOT: polling must not move the meeting-age cutoff while AWS verification is in flight.
    now = datetime.now(timezone.utc)
    params = (identities, now - window, now)
    if not _has_recoverable(params):
        return report
    config = load_model_config("meeting_action_items", env=env)
    assert isinstance(config.authentication, BedrockProfileAuth)
    try:
        BedrockProfileTokenProvider(
            config.authentication, config.server_url
        ).verify_credentials()
    except BedrockAuthenticationError:
        return {
            **report,
            "outcome": "blocked",
            "error_type": "BedrockAuthenticationError",
        }
    counts = _requeue(params)
    return {
        **report,
        "outcome": "requeued" if any(counts.values()) else "idle",
        "requeued": counts,
    }
