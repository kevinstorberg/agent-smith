from __future__ import annotations

import asyncio

import pytest

from services.chat.service import (
    ChatRoomClosedError,
    ChatRoomNotFoundError,
    create_room,
    delete_room,
    get_room,
    list_rooms,
    post_agent_message,
    post_graph_message,
    post_user_message,
    read_agent_room,
    reopen_room,
    stop_agent_access,
    update_room,
)
from services.db import get_connection


@pytest.fixture(autouse=True)
def _clean_chat_rooms():
    def clean() -> None:
        with get_connection() as conn:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM chat_rooms")

    clean()
    yield
    clean()


def test_room_and_cursor_round_trip():
    room = create_room("Pick an indexing strategy", "Prefer the smallest safe change.")
    first = post_user_message(room["id"], "What would you change?")
    second = post_agent_message(
        room["id"], "codex", "I would extend the current index."
    )

    result = get_room(room["id"], after_message_id=first["id"])

    assert result["room"]["state"] == "open"
    assert [message["id"] for message in result["messages"]] == [second["id"]]
    assert result["last_message_id"] == second["id"]
    assert result["has_more"] is False


def test_list_rooms_reports_total_and_newest_activity_first():
    first = create_room("First")
    second = create_room("Second")
    post_user_message(first["id"], "Bump the older room")

    rooms, total = list_rooms()

    assert total == 2
    assert [room["id"] for room in rooms] == [first["id"], second["id"]]


def test_closed_room_rejects_new_messages():
    room = create_room("Stop semantics")

    stopped = stop_agent_access(room["id"])
    stopped_again = stop_agent_access(room["id"])

    assert stopped["state"] == "closed"
    assert stopped_again["closed_at"] == stopped["closed_at"]
    with pytest.raises(ChatRoomClosedError, match="closed"):
        post_agent_message(room["id"], "claude", "This must not be stored")
    with pytest.raises(ChatRoomClosedError, match="closed"):
        post_user_message(room["id"], "Neither should this")
    assert get_room(room["id"])["messages"] == []


def test_reopen_preserves_history_and_restores_posts_and_cursor_reads():
    room = create_room("Resume this room", "Keep this context")
    first = post_user_message(room["id"], "Original message")
    stop_agent_access(room["id"])
    assert asyncio.run(read_agent_room(room["id"], first["id"]))["outcome"] == "closed"

    reopened = reopen_room(room["id"])
    assert reopened["id"] == room["id"]
    assert reopened["state"] == "open" and reopened["closed_at"] is None
    assert reopened["topic"] == room["topic"] and reopened["context"] == room["context"]
    assert get_room(room["id"])["messages"] == [first]
    assert reopen_room(room["id"]) == reopened
    second = post_agent_message(room["id"], "codex", "Continuing after reopening")
    third = post_user_message(room["id"], "We can continue")
    result = asyncio.run(read_agent_room(room["id"], first["id"]))
    assert result["outcome"] == "messages"
    assert result["messages"] == [second, third]
    assert result["last_message_id"] == third["id"] > first["id"]


def test_reopen_is_idempotent_for_an_open_room_and_missing_rooms_stay_missing():
    room = create_room("Already open")
    assert reopen_room(room["id"]) == room
    with pytest.raises(ChatRoomNotFoundError, match="not found"):
        reopen_room(2_000_000_000)
    for invalid in (0, -1, True):
        with pytest.raises(ValueError, match="positive integer"):
            reopen_room(invalid)


def test_agent_read_returns_messages_then_terminal_closed_state():
    room = create_room("Agent polling")
    message = post_user_message(room["id"], "Please review this.")

    available = asyncio.run(read_agent_room(room["id"], wait_seconds=0))
    assert available["outcome"] == "messages"
    assert available["last_message_id"] == message["id"]

    stop_agent_access(room["id"])
    closed = asyncio.run(read_agent_room(room["id"], message["id"], wait_seconds=0))
    assert closed["outcome"] == "closed"
    assert closed["messages"] == []


def test_agent_read_times_out_with_bounded_wait(monkeypatch):
    room = create_room("Quiet room")
    clock = iter((0.0, 0.0, 1.0))

    class FakeLoop:
        def time(self):
            return next(clock)

    async def no_sleep(_seconds):
        return None

    monkeypatch.setattr(asyncio, "get_running_loop", lambda: FakeLoop())
    monkeypatch.setattr(asyncio, "sleep", no_sleep)

    result = asyncio.run(read_agent_room(room["id"], wait_seconds=1))

    assert result["outcome"] == "timeout"
    assert result["wait_seconds"] == 1


@pytest.mark.parametrize("agent", ["user", "opinion", "unknown"])
def test_agent_post_rejects_unknown_or_impersonated_agent(agent):
    room = create_room("Identity boundary")
    with pytest.raises(ValueError, match="agent must be one of"):
        post_agent_message(room["id"], agent, "Hello")


@pytest.fixture
def _participants_env(monkeypatch):
    monkeypatch.delenv("CHAT_MODEL_IDS", raising=False)
    monkeypatch.setenv("CHAT_MODEL_NAMES", "Kimi,Qwen")
    monkeypatch.setenv("CHAT_KIMI_MODEL_ID", "us.moonshotai.kimi-k3")
    monkeypatch.setenv("CHAT_QWEN_MODEL_ID", "qwen.qwen3-max")


def test_graph_post_stores_registered_participant_author(_participants_env):
    room = create_room("AI participant round trip")
    message = post_graph_message(room["id"], "kimi", "Hello from the registry.")

    assert message["author"] == "Kimi"
    stored = get_room(room["id"])["messages"]
    assert [m["author"] for m in stored] == ["Kimi"]


@pytest.mark.parametrize("author", ["user", "claude", "codex", "gemini", "Bard", ""])
def test_graph_post_rejects_unregistered_or_reserved_authors(_participants_env, author):
    room = create_room("Graph identity boundary")
    with pytest.raises(ValueError):
        post_graph_message(room["id"], author, "Must not be stored")
    assert get_room(room["id"])["messages"] == []


def test_graph_post_rejects_closed_room(_participants_env):
    room = create_room("Closed to AI too")
    stop_agent_access(room["id"])
    with pytest.raises(ChatRoomClosedError, match="closed"):
        post_graph_message(room["id"], "Kimi", "This must not be stored")


def test_update_room_changes_topic_and_context_even_when_closed():
    room = create_room("Old topic", "Old context")
    stop_agent_access(room["id"])

    updated = update_room(room["id"], "New topic", "New context")

    assert updated["topic"] == "New topic"
    assert updated["context"] == "New context"
    assert updated["state"] == "closed"
    assert get_room(room["id"])["room"]["topic"] == "New topic"


def test_update_room_validates_topic_and_room():
    room = create_room("Valid")
    with pytest.raises(ValueError, match="topic must not be empty"):
        update_room(room["id"], "   ")
    with pytest.raises(ChatRoomNotFoundError, match="Chat room not found"):
        update_room(2_000_000_000, "Anything")


def test_delete_room_removes_room_and_transcript():
    room = create_room("Doomed")
    post_user_message(room["id"], "This message goes with the room")

    delete_room(room["id"])

    with pytest.raises(ChatRoomNotFoundError, match="Chat room not found"):
        get_room(room["id"])
    with get_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT COUNT(*) FROM chat_messages WHERE room_id = %s", (room["id"],)
            )
            assert cur.fetchone()[0] == 0


def test_delete_room_requires_an_existing_room():
    with pytest.raises(ChatRoomNotFoundError, match="Chat room not found"):
        delete_room(2_000_000_000)


def test_missing_room_fails_clearly():
    with pytest.raises(ChatRoomNotFoundError, match="Chat room not found"):
        get_room(2_000_000_000)


@pytest.mark.parametrize(
    ("operation", "message"),
    [
        (lambda: create_room("   "), "topic must not be empty"),
        (lambda: get_room(0), "room_id must be a positive integer"),
        (
            lambda: asyncio.run(read_agent_room(1, wait_seconds=21)),
            "wait_seconds must be between 0 and 20",
        ),
    ],
)
def test_boundary_validation(operation, message):
    with pytest.raises(ValueError, match=message):
        operation()
