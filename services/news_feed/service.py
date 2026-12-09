from __future__ import annotations

from typing import Any
from uuid import uuid4

from psycopg2.errors import LockNotAvailable, QueryCanceled
from psycopg2.extras import RealDictCursor

from services.db import get_connection
from services.news_feed.contracts import (
    AgentPostUpdate,
    PostUpdate,
    ReadFeed,
    ReadFeedPage,
)

WRITE_LOCK = "agent-smith:news-feed:post"
_CONTENT_FIELDS = ("author", "body", "kind", "project", "handoff_to")


class UpdateConflict(RuntimeError):
    pass


class FeedBusy(RuntimeError):
    pass


def _serialize(row: dict[str, Any]) -> dict[str, Any]:
    result = dict(row)
    result["created_at"] = result["created_at"].isoformat()
    result["request_id"] = str(result["request_id"])
    return result


def read_feed(query: ReadFeed | dict[str, Any] | None = None) -> dict[str, Any]:
    query = ReadFeedPage.model_validate(
        query.model_dump()
        if isinstance(query, ReadFeed)
        else ({} if query is None else query)
    )
    clauses, parameters = [], []
    order = "DESC"
    if query.before_id is not None:
        clauses.append("id < %s")
        parameters.append(query.before_id)
    elif query.after_id is not None:
        clauses.append("id > %s")
        parameters.append(query.after_id)
        order = "ASC"
    if query.project is not None:
        clauses.append("lower(project) = lower(%s)")
        parameters.append(query.project)
    condition = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    with (
        get_connection() as connection,
        connection.cursor(cursor_factory=RealDictCursor) as cursor,
    ):
        if query.offset is None:
            cursor.execute(
                f"SELECT * FROM news_feed_updates {condition} ORDER BY id {order} LIMIT %s",
                (*parameters, query.limit + 1),
            )
        else:
            # One statement keeps the total and rows on the same database snapshot.
            cursor.execute(
                f"""SELECT page.*, counts.total FROM
                    (SELECT count(*) AS total FROM news_feed_updates {condition}) counts
                    LEFT JOIN LATERAL
                    (SELECT * FROM news_feed_updates {condition}
                     ORDER BY id {order} LIMIT %s OFFSET %s) page ON true""",
                (*parameters, *parameters, query.limit + 1, query.offset),
            )
        rows = cursor.fetchall()
    total = rows[0]["total"] if query.offset is not None else None
    if total is not None:
        rows = [
            {key: value for key, value in row.items() if key != "total"}
            for row in rows
            if row["id"] is not None
        ]
    items = [_serialize(row) for row in rows[: query.limit]]
    return {
        "items": items,
        "next_after_id": max(
            (item["id"] for item in items), default=query.after_id or 0
        ),
        "next_before_id": min((item["id"] for item in items), default=None),
        "has_more": len(rows) > query.limit,
        **({"total": total} if total is not None else {}),
    }


def _post_update(author: str, update: PostUpdate) -> dict[str, Any]:
    content = {"author": author, **update.model_dump(exclude={"request_id"})}
    request_id = update.request_id or str(uuid4())
    try:
        with (
            get_connection() as connection,
            connection.cursor(cursor_factory=RealDictCursor) as cursor,
        ):
            cursor.execute("SET LOCAL lock_timeout = '3s'")
            cursor.execute("SET LOCAL statement_timeout = '5s'")
            # Allocate IDs only after preceding writes commit, so forward readers cannot skip late commits.
            cursor.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (WRITE_LOCK,)
            )
            cursor.execute(
                "SELECT * FROM news_feed_updates WHERE request_id = %s", (request_id,)
            )
            existing = cursor.fetchone()
            if existing:
                if any(existing[field] != content[field] for field in _CONTENT_FIELDS):
                    raise UpdateConflict(
                        "request_id already belongs to a different news feed update"
                    )
                return _serialize(existing)
            cursor.execute(
                """INSERT INTO news_feed_updates (author, body, kind, project, handoff_to, request_id, created_at)
                   VALUES (%s, %s, %s, %s, %s, %s, statement_timestamp()) RETURNING *""",
                (*(content[field] for field in _CONTENT_FIELDS), request_id),
            )
            result = _serialize(cursor.fetchone())
    except (LockNotAvailable, QueryCanceled):
        raise FeedBusy("News feed is busy; retry with the same request_id") from None
    return result


def post_user_update(update: PostUpdate | dict[str, Any]) -> dict[str, Any]:
    return _post_update("user", PostUpdate.model_validate(update))


def post_agent_update(update: AgentPostUpdate | dict[str, Any]) -> dict[str, Any]:
    parsed = AgentPostUpdate.model_validate(update)
    return _post_update(
        parsed.agent, PostUpdate.model_validate(parsed.model_dump(exclude={"agent"}))
    )
