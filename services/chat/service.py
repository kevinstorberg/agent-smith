from __future__ import annotations

import asyncio
from datetime import datetime
from typing import Any

from psycopg2.extras import RealDictCursor

from scripts.shared.agents import POSTING_AGENTS
from services.chat.participants import find_participant
from services.db import get_connection
from services.feed_pagination import FEED_PAGE_SIZE, validate_feed_limit
from services.api.models.shared.listing import search_pattern, sort_clause

CHAT_SORTS = {
    "updated": "updated_at DESC, id DESC",
    "newest": "created_at DESC, id DESC",
    "name": "lower(topic), id",
}

MAX_TOPIC_LENGTH = 200
MAX_CONTEXT_LENGTH = 20_000
MAX_MESSAGE_LENGTH = 8_000
MAX_WAIT_SECONDS = 20
MESSAGE_PAGE_SIZE = FEED_PAGE_SIZE
READ_POLL_INTERVAL_SECONDS = 1.0


class ChatRoomNotFoundError(LookupError):
    pass


class ChatRoomClosedError(RuntimeError):
    pass


def _positive_id(value: int, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ValueError(f"{field} must be a positive integer")
    return value


def _non_negative_id(value: int, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"{field} must be a non-negative integer")
    return value


def _bounded_text(value: str, field: str, maximum: int, *, required: bool) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{field} must be a string")
    cleaned = value.strip()
    if required and not cleaned:
        raise ValueError(f"{field} must not be empty")
    if len(cleaned) > maximum:
        raise ValueError(f"{field} must be {maximum} characters or fewer")
    return cleaned


def _serialize(row: dict[str, Any]) -> dict[str, Any]:
    result = dict(row)
    for field in ("created_at", "updated_at", "closed_at"):
        value = result.get(field)
        if isinstance(value, datetime):
            result[field] = value.isoformat()
    return result


def _room_view(row: dict[str, Any]) -> dict[str, Any]:
    room = _serialize(row)
    room["state"] = "closed" if room.get("closed_at") else "open"
    return room


def create_room(topic: str, context: str = "") -> dict[str, Any]:
    clean_topic = _bounded_text(topic, "topic", MAX_TOPIC_LENGTH, required=True)
    clean_context = _bounded_text(
        context, "context", MAX_CONTEXT_LENGTH, required=False
    )
    with get_connection() as conn:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                """
                INSERT INTO chat_rooms (topic, context)
                VALUES (%s, %s)
                RETURNING *
                """,
                (clean_topic, clean_context),
            )
            room = cur.fetchone()
    assert room and room["id"] > 0, "chat room insert returned no id"
    return _room_view(dict(room))


def list_rooms(
    limit: int = 50,
    offset: int = 0,
    *,
    q: str | None = None,
    status: str | None = None,
    sort: str = "updated",
) -> tuple[list[dict[str, Any]], int]:
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 100:
        raise ValueError("limit must be an integer between 1 and 100")
    _non_negative_id(offset, "offset")
    if status not in (None, "", "open", "closed"):
        raise ValueError("Chat status must be open, closed, or empty")
    clauses, params = [], []
    pattern = search_pattern(q)
    if pattern is not None:
        clauses.append("(topic ILIKE %s OR context ILIKE %s)")
        params.extend([pattern, pattern])
    if status:
        clauses.append("closed_at IS " + ("NULL" if status == "open" else "NOT NULL"))
    where = "WHERE " + " AND ".join(clauses) if clauses else ""
    order = sort_clause(sort, CHAT_SORTS)
    with get_connection() as conn:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(f"SELECT COUNT(*) AS count FROM chat_rooms {where}", params)
            total = cur.fetchone()["count"]
            cur.execute(
                f"""
                SELECT * FROM chat_rooms {where}
                ORDER BY {order}
                LIMIT %s OFFSET %s
                """,
                (*params, limit, offset),
            )
            rooms = [_room_view(dict(row)) for row in cur.fetchall()]
    return rooms, total


def update_room(room_id: int, topic: str, context: str = "") -> dict[str, Any]:
    _positive_id(room_id, "room_id")
    clean_topic = _bounded_text(topic, "topic", MAX_TOPIC_LENGTH, required=True)
    clean_context = _bounded_text(
        context, "context", MAX_CONTEXT_LENGTH, required=False
    )
    with get_connection() as conn:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                """
                UPDATE chat_rooms
                SET topic = %s, context = %s, updated_at = now()
                WHERE id = %s
                RETURNING *
                """,
                (clean_topic, clean_context, room_id),
            )
            room = cur.fetchone()
    if not room:
        raise ChatRoomNotFoundError(f"Chat room not found: {room_id}")
    return _room_view(dict(room))


def delete_room(room_id: int) -> None:
    _positive_id(room_id, "room_id")
    with get_connection() as conn:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            # Messages go with the room via the FK's ON DELETE CASCADE.
            cur.execute("DELETE FROM chat_rooms WHERE id = %s RETURNING id", (room_id,))
            deleted = cur.fetchone()
    if not deleted:
        raise ChatRoomNotFoundError(f"Chat room not found: {room_id}")


def _require_room(cur, room_id: int) -> dict[str, Any]:
    cur.execute("SELECT * FROM chat_rooms WHERE id = %s", (room_id,))
    row = cur.fetchone()
    if not row:
        raise ChatRoomNotFoundError(f"Chat room not found: {room_id}")
    return dict(row)


def _message_page(
    cur, room_id: int, after_message_id: int, limit: int = MESSAGE_PAGE_SIZE
) -> tuple[list[dict[str, Any]], bool]:
    cur.execute(
        """
        SELECT * FROM chat_messages
        WHERE room_id = %s AND id > %s
        ORDER BY id
        LIMIT %s
        """,
        (room_id, after_message_id, limit + 1),
    )
    rows = [dict(row) for row in cur.fetchall()]
    has_more = len(rows) > limit
    return [_serialize(row) for row in rows[:limit]], has_more


def get_message_page(
    room_id: int,
    *,
    before_id: int | None = None,
    offset: int = 0,
    limit: int = MESSAGE_PAGE_SIZE,
) -> dict[str, Any]:
    _positive_id(room_id, "room_id")
    _non_negative_id(offset, "offset")
    validate_feed_limit(limit)
    if before_id is not None:
        _positive_id(before_id, "before_id")
    if offset and before_id is None:
        raise ValueError("before_id is required for a numbered history page")
    bound = "AND m.id < %s" if before_id is not None else ""
    parameters = (before_id,) if before_id is not None else ()
    with get_connection() as conn:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            # Counts and rows use the same anchored snapshot, including during concurrent arrivals.
            cur.execute(
                f"""SELECT row_to_json(r) AS room, counts.total, page.*
                    FROM chat_rooms r
                    CROSS JOIN LATERAL
                      (SELECT count(*) AS total FROM chat_messages m
                       WHERE m.room_id = r.id {bound}) counts
                    LEFT JOIN LATERAL
                      (SELECT m.* FROM chat_messages m WHERE m.room_id = r.id {bound}
                       ORDER BY m.id DESC LIMIT %s OFFSET %s) page ON true
                    WHERE r.id = %s ORDER BY page.id DESC""",
                (*parameters, *parameters, limit + 1, offset, room_id),
            )
            rows = cur.fetchall()
    if not rows:
        raise ChatRoomNotFoundError(f"Chat room not found: {room_id}")
    room = _room_view(rows[0]["room"])
    total = rows[0]["total"]
    messages = [
        _serialize(
            {key: value for key, value in row.items() if key not in {"room", "total"}}
        )
        for row in rows
        if row["id"] is not None
    ]
    items = messages[:limit]
    return {
        "room": room,
        "items": items,
        "total": total,
        "next_after_id": items[0]["id"] if items else 0,
        "next_before_id": items[-1]["id"] if items else None,
        "has_more": len(messages) > limit,
    }


def get_room(room_id: int, after_message_id: int = 0) -> dict[str, Any]:
    _positive_id(room_id, "room_id")
    _non_negative_id(after_message_id, "after_message_id")
    with get_connection() as conn:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            room = _require_room(cur, room_id)
            messages, has_more = _message_page(cur, room_id, after_message_id)
    last_message_id = messages[-1]["id"] if messages else after_message_id
    return {
        "room": _room_view(room),
        "messages": messages,
        "last_message_id": last_message_id,
        "has_more": has_more,
    }


def _post_message(room_id: int, author: str, body: str) -> dict[str, Any]:
    _positive_id(room_id, "room_id")
    clean_body = _bounded_text(body, "body", MAX_MESSAGE_LENGTH, required=True)
    with get_connection() as conn:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                """
                SELECT * FROM chat_rooms
                WHERE id = %s
                FOR UPDATE
                """,
                (room_id,),
            )
            room = cur.fetchone()
            if not room:
                raise ChatRoomNotFoundError(f"Chat room not found: {room_id}")
            if room["closed_at"] is not None:
                raise ChatRoomClosedError(f"Chat room {room_id} is closed")
            cur.execute(
                """
                INSERT INTO chat_messages (room_id, author, body)
                VALUES (%s, %s, %s)
                RETURNING *
                """,
                (room_id, author, clean_body),
            )
            message = cur.fetchone()
            cur.execute(
                "UPDATE chat_rooms SET updated_at = now() WHERE id = %s", (room_id,)
            )
    result = _serialize(dict(message))
    assert result["id"] > 0 and result["room_id"] == room_id, (
        "chat message insert failed"
    )
    return result


def post_user_message(room_id: int, body: str) -> dict[str, Any]:
    return _post_message(room_id, "user", body)


def post_agent_message(room_id: int, agent: str, body: str) -> dict[str, Any]:
    if agent not in POSTING_AGENTS:
        raise ValueError(
            f"agent must be one of {', '.join(sorted(POSTING_AGENTS))}; got {agent!r}"
        )
    return _post_message(room_id, agent, body)


def post_graph_message(room_id: int, author: str, body: str) -> dict[str, Any]:
    # AI participants may only post under a name registered in the participant
    # registry, which already rejects reserved identities (user/claude/codex/
    # gemini). The MCP chat_post surface (post_agent_message) stays the only
    # path for real coding-agent authors.
    participant = find_participant(author)
    return _post_message(room_id, participant.name, body)


def _set_room_closed(room_id: int, *, closed: bool) -> dict[str, Any]:
    _positive_id(room_id, "room_id")
    with get_connection() as conn:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                """
                UPDATE chat_rooms
                SET closed_at = CASE WHEN %s THEN COALESCE(closed_at, now()) ELSE NULL END,
                    updated_at = CASE WHEN (closed_at IS NOT NULL) != %s THEN now() ELSE updated_at END
                WHERE id = %s
                RETURNING *
                """,
                (closed, closed, room_id),
            )
            room = cur.fetchone()
    if not room:
        raise ChatRoomNotFoundError(f"Chat room not found: {room_id}")
    result = _room_view(dict(room))
    assert result["state"] == ("closed" if closed else "open"), (
        "chat room state change failed"
    )
    return result


def stop_agent_access(room_id: int) -> dict[str, Any]:
    return _set_room_closed(room_id, closed=True)


def reopen_room(room_id: int) -> dict[str, Any]:
    return _set_room_closed(room_id, closed=False)


def _agent_snapshot(room_id: int, after_message_id: int, limit: int) -> dict[str, Any]:
    with get_connection() as conn:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            room = _require_room(cur, room_id)
            room_view = _room_view(room)
            if room_view["state"] == "closed":
                return {
                    "room": room_view,
                    "messages": [],
                    "last_message_id": after_message_id,
                    "has_more": False,
                    "outcome": "closed",
                }
            messages, has_more = _message_page(cur, room_id, after_message_id, limit)
    return {
        "room": room_view,
        "messages": messages,
        "last_message_id": messages[-1]["id"] if messages else after_message_id,
        "has_more": has_more,
        "outcome": "messages" if messages else "snapshot",
    }


async def read_agent_room(
    room_id: int,
    after_message_id: int = 0,
    wait_seconds: int = 0,
    *,
    limit: int = MESSAGE_PAGE_SIZE,
    poll_interval: float = READ_POLL_INTERVAL_SECONDS,
) -> dict[str, Any]:
    _positive_id(room_id, "room_id")
    _non_negative_id(after_message_id, "after_message_id")
    validate_feed_limit(limit)
    if isinstance(wait_seconds, bool) or not isinstance(wait_seconds, int):
        raise ValueError("wait_seconds must be an integer")
    if not 0 <= wait_seconds <= MAX_WAIT_SECONDS:
        raise ValueError(f"wait_seconds must be between 0 and {MAX_WAIT_SECONDS}")
    if poll_interval < 0:
        raise ValueError("poll_interval must be non-negative")

    loop = asyncio.get_running_loop()
    deadline = loop.time() + wait_seconds
    while True:
        result = await asyncio.to_thread(
            _agent_snapshot, room_id, after_message_id, limit
        )
        if result["outcome"] in {"messages", "closed"} or wait_seconds == 0:
            return result

        remaining = deadline - loop.time()
        if remaining <= 0:
            result["outcome"] = "timeout"
            result["wait_seconds"] = wait_seconds
            return result
        await asyncio.sleep(min(poll_interval, remaining))
