from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
import socket
from uuid import uuid4

from langchain_core.messages import (
    HumanMessage,
    messages_from_dict,
    messages_to_dict,
)
from psycopg2.extras import Json, RealDictCursor

from services.assistant.privacy import bounded_result, sanitize
from services.assistant.context import visible_text
from services.db import get_connection

DEVICE = hashlib.sha256(f"{socket.gethostname()}:{Path.home()}".encode()).hexdigest()


@contextmanager
def cursor():
    with get_connection() as conn, conn.cursor(cursor_factory=RealDictCursor) as cur:
        yield cur


def view(row):
    return json.loads(json.dumps(dict(row), default=str)) if row else None


def create():
    with cursor() as cur:
        cur.execute(
            "INSERT INTO assistant_conversations(id) VALUES (%s) RETURNING id",
            (str(uuid4()),),
        )
        return view(cur.fetchone())


def _lock(cur, conversation_id):
    cur.execute(
        "SELECT id FROM assistant_conversations WHERE id=%s FOR UPDATE",
        (conversation_id,),
    )
    row = cur.fetchone()
    if row is None:
        raise ValueError("Conversation not found; start a new conversation.")
    return row


def append(conversation_id, messages):
    data = sanitize(messages_to_dict(messages))
    with cursor() as cur:
        _lock(cur, conversation_id)
        cur.execute(
            "UPDATE assistant_conversations SET messages=messages || %s::jsonb WHERE id=%s",
            (Json(data), conversation_id),
        )


def snapshot(conversation_id, *, limit=None, before_id=None):
    with cursor() as cur:
        row = _lock(cur, conversation_id)
        cur.execute(
            "UPDATE assistant_turns SET status='interrupted', error='Execution interrupted; inspect receipts before retrying.' WHERE conversation_id=%s AND status='running' AND lease_until<now()",
            (conversation_id,),
        )
        cur.execute(
            "UPDATE assistant_actions a SET status='uncertain', result='Execution interrupted; do not retry without checking current state.' FROM assistant_turns t WHERE a.turn_id=t.id AND t.conversation_id=%s AND a.status='executing' AND t.lease_until<now()",
            (conversation_id,),
        )
        cur.execute(
            "UPDATE assistant_actions a SET status='expired', result='Confirmation expired; request a fresh preview.' FROM assistant_turns t WHERE a.turn_id=t.id AND t.conversation_id=%s AND a.status='pending' AND a.expires_at<now()",
            (conversation_id,),
        )
        cur.execute(
            "UPDATE assistant_turns t SET status='completed' WHERE t.conversation_id=%s AND t.status='waiting_for_confirmation' AND NOT EXISTS(SELECT 1 FROM assistant_actions a WHERE a.turn_id=t.id AND a.status IN ('pending','executing'))",
            (conversation_id,),
        )
        cur.execute(
            "SELECT * FROM assistant_turns WHERE conversation_id=%s ORDER BY created_at DESC LIMIT 1",
            (conversation_id,),
        )
        turn = view(cur.fetchone())
        cur.execute(
            "SELECT a.* FROM assistant_actions a JOIN assistant_turns t ON t.id=a.turn_id WHERE t.conversation_id=%s ORDER BY (a.status IN ('pending','executing','uncertain')) DESC,a.created_at DESC LIMIT 60",
            (conversation_id,),
        )
        actions = [view(action) for action in cur.fetchall()]
        if limit is None:
            cur.execute(
                "SELECT messages FROM assistant_conversations WHERE id=%s",
                (conversation_id,),
            )
            messages = cur.fetchone()["messages"]
            page = None
        else:
            messages, page = _message_page(cur, conversation_id, limit, before_id)
            cur.execute(
                """
                WITH entries AS (
                    SELECT item, ordinal,
                           max(ordinal) FILTER (WHERE item->>'type'='human') OVER (ORDER BY ordinal) AS owner
                    FROM assistant_conversations c,
                         jsonb_array_elements(c.messages) WITH ORDINALITY e(item,ordinal)
                    WHERE c.id=%s
                ), calls AS (
                    SELECT call->>'id' AS call_id, min(owner) AS owner
                    FROM entries, jsonb_array_elements(coalesce(item->'data'->'tool_calls','[]')) call
                    GROUP BY call->>'id' HAVING count(*)=1
                )
                SELECT call_id, owner FROM calls WHERE call_id=ANY(%s)
            """,
                (conversation_id, [action["call_id"] for action in actions]),
            )
            owners = {item["call_id"]: item["owner"] for item in cur.fetchall()}
            for action in actions:
                action["message_id"] = owners.get(action["call_id"])
    result = {
        "id": str(row["id"]),
        "messages": messages,
        "turn": turn,
        "actions": actions,
    }
    if page is not None:
        result["page"] = page
    return result


def _message_page(cur, conversation_id, limit, before_id):
    if not 1 <= limit <= 20 or (before_id is not None and before_id < 1):
        raise ValueError("Use 1–20 messages and a positive history cursor.")
    cur.execute(
        """
        WITH entries AS (
            SELECT item, ordinal FROM assistant_conversations c,
                 jsonb_array_elements(c.messages) WITH ORDINALITY e(item,ordinal)
            WHERE c.id=%s
        ), visible AS (
            SELECT item,ordinal,row_number() OVER (ORDER BY ordinal) AS position
            FROM entries WHERE
                (item->>'type'='human' AND NOT coalesce(item->'data'->>'content','') LIKE 'Confirmed MCP action receipt:%%')
                OR (item->>'type'='ai' AND jsonb_array_length(coalesce(item->'data'->'tool_calls','[]'))=0
                    AND item->'data'->>'content'<>'')
        ), selected AS (
            SELECT * FROM visible WHERE (%s::bigint IS NULL OR ordinal<%s)
            ORDER BY ordinal DESC LIMIT %s
        )
        SELECT coalesce(jsonb_agg(jsonb_build_object('id',ordinal,'type',item->>'type',
                    'data',jsonb_build_object('content',item->'data'->'content','id',item->'data'->'id'))
                    ORDER BY ordinal),'[]') AS messages,
               (SELECT count(*) FROM visible) AS total, min(position) AS first, max(position) AS last,
               min(ordinal) AS oldest
        FROM selected
    """,
        (conversation_id, before_id, before_id, limit),
    )
    row = cur.fetchone()
    messages = row["messages"]
    for message in messages:
        if message["type"] == "ai":
            message["data"]["content"] = (
                visible_text(message["data"]["content"])
                or "No final answer was returned for this reply."
            )
    return messages, {
        "limit": limit,
        "total": row["total"],
        "first": row["first"] or 0,
        "last": row["last"] or 0,
        "before_id": row["oldest"] if row["first"] and row["first"] > 1 else None,
    }


def begin(conversation_id, request_id, body):
    with cursor() as cur:
        _lock(cur, conversation_id)
        cur.execute("SELECT * FROM assistant_turns WHERE id=%s", (request_id,))
        existing = cur.fetchone()
        if existing:
            if (
                str(existing["conversation_id"]) != conversation_id
                or existing["body"] != body
            ):
                raise ValueError("This request ID already belongs to different input.")
            return False
        cur.execute(
            "SELECT id FROM assistant_turns WHERE conversation_id=%s AND status='running'",
            (conversation_id,),
        )
        if cur.fetchone():
            raise ValueError("A reply is already running; wait or stop it first.")
        cur.execute(
            "INSERT INTO assistant_turns(id,conversation_id,body,status,device) VALUES (%s,%s,%s,'running',%s)",
            (request_id, conversation_id, body, DEVICE),
        )
        data = sanitize(messages_to_dict([HumanMessage(content=body, id=request_id)]))
        cur.execute(
            "UPDATE assistant_conversations SET messages=messages || %s::jsonb WHERE id=%s",
            (Json(data), conversation_id),
        )
        return True


def history(conversation_id):
    with cursor() as cur:
        cur.execute(
            """
            SELECT jsonb_array_length(messages) AS total,
                   CASE WHEN messages='[]'::jsonb THEN '[]'::jsonb ELSE
                   jsonb_path_query_array(messages,
                       ('$[' || greatest(jsonb_array_length(messages)-200,0)::text || ' to last]')::jsonpath)
                   END AS messages
            FROM assistant_conversations WHERE id=%s
        """,
            (conversation_id,),
        )
        row = cur.fetchone()
        if row is None:
            raise ValueError("Conversation not found; start a new conversation.")
    return messages_from_dict(row["messages"]), row["total"] > 200


def context_receipts(conversation_id, turn_id):
    with cursor() as cur:
        cur.execute(
            """
            SELECT a.id,a.turn_id,left(a.name,160) AS name,a.status FROM assistant_actions a
            JOIN assistant_turns t ON t.id=a.turn_id WHERE t.conversation_id=%s
            ORDER BY (t.id=%s OR a.status IN ('pending','executing','uncertain')) DESC,a.created_at DESC LIMIT 60
        """,
            (conversation_id, turn_id),
        )
        return [view(row) for row in cur.fetchall()]


def stop(conversation_id):
    with cursor() as cur:
        _lock(cur, conversation_id)
        cur.execute(
            "UPDATE assistant_turns SET stop_requested=true WHERE conversation_id=%s AND status='running'",
            (conversation_id,),
        )
        cur.execute(
            "UPDATE assistant_actions a SET status='cancelled',result='Cancelled before execution.' FROM assistant_turns t WHERE a.turn_id=t.id AND t.conversation_id=%s AND a.status='pending'",
            (conversation_id,),
        )


def stopped(turn_id):
    with cursor() as cur:
        cur.execute(
            "SELECT stop_requested FROM assistant_turns WHERE id=%s", (turn_id,)
        )
        return cur.fetchone()["stop_requested"]


def finish(turn_id, status, error=None):
    with cursor() as cur:
        cur.execute(
            "UPDATE assistant_turns SET status=%s,error=%s WHERE id=%s",
            (status, error, turn_id),
        )


def action(turn_id, call_id, tool, args, pending):
    with cursor() as cur:
        cur.execute(
            "INSERT INTO assistant_actions(id,turn_id,call_id,tool_key,server_key,fingerprint,name,arguments,status) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING *",
            (
                str(uuid4()),
                turn_id,
                call_id,
                tool.key,
                tool.source.key,
                tool.source.fingerprint,
                tool.source.name + ": " + tool.name,
                Json(args),
                "pending" if pending else "executing",
            ),
        )
        return view(cur.fetchone())


def finish_action(action_id, status, result):
    with cursor() as cur:
        cur.execute(
            "UPDATE assistant_actions SET status=%s,result=%s WHERE id=%s AND status='executing' RETURNING *",
            (status, bounded_result(result), action_id),
        )
        row = cur.fetchone()
        if row is None:
            cur.execute("SELECT * FROM assistant_actions WHERE id=%s", (action_id,))
            row = cur.fetchone()
        return view(row)


def claim_action(conversation_id, action_id, apply):
    with cursor() as cur:
        _lock(cur, conversation_id)
        cur.execute(
            "SELECT a.*,t.device FROM assistant_actions a JOIN assistant_turns t ON t.id=a.turn_id WHERE a.id=%s AND t.conversation_id=%s FOR UPDATE OF a,t",
            (action_id, conversation_id),
        )
        row = cur.fetchone()
        if row is None:
            raise ValueError("Action not found.")
        if row["device"] != DEVICE:
            raise ValueError("Apply this action on the device where it was proposed.")
        if row["status"] != "pending":
            return view(row), False
        cur.execute(
            "SELECT expires_at>now() AS valid FROM assistant_actions WHERE id=%s",
            (action_id,),
        )
        valid = cur.fetchone()["valid"]
        status = (
            "executing" if apply and valid else "expired" if not valid else "cancelled"
        )
        cur.execute(
            "UPDATE assistant_actions SET status=%s WHERE id=%s RETURNING *",
            (status, action_id),
        )
        # The execution lease is only active during actual work, never while waiting.
        if status == "executing":
            cur.execute(
                "SELECT id FROM assistant_turns WHERE conversation_id=%s AND status='running'",
                (conversation_id,),
            )
            if cur.fetchone():
                raise ValueError(
                    "Wait for the running reply before applying this action."
                )
            cur.execute(
                "UPDATE assistant_turns SET status='running',stop_requested=false,lease_until=now()+interval '60 seconds' WHERE id=%s",
                (row["turn_id"],),
            )
        return {**view(row), "status": status}, status == "executing"
