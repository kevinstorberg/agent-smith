from __future__ import annotations

import json

from fastapi import FastAPI
from fastapi.testclient import TestClient
from mcp.server.fastmcp.exceptions import ToolError
import pytest

from services.api.routers.chat import router
from services.chat import service as chat
from services.chat.server import mcp as chat_mcp
from services.news_feed.server import mcp as feed_mcp
from services.news_feed.service import post_agent_update
from tests.test_chat_service import _clean_chat_rooms as _clean_chat_rooms
from tests.test_news_feed_service import empty_news_feed as empty_news_feed


async def structured_call(server, name, arguments):
    result = await server.call_tool(name, arguments)
    return result[1] if isinstance(result, tuple) else json.loads(result[0].text)


def test_chat_dashboard_opens_latest_twenty_and_pins_older_pages():
    room = chat.create_room("Bounded history")
    messages = [chat.post_user_message(room["id"], f"Message {i}") for i in range(45)]
    app = FastAPI()
    app.include_router(router, prefix="/chat")
    with TestClient(app) as client:
        path = f"/chat/{room['id']}/messages"
        latest = client.get(path).json()
        assert latest["items"] == list(reversed(messages[-20:]))
        assert latest["total"] == 45 and latest["has_more"]
        anchor = latest["next_after_id"] + 1
        chat.post_user_message(room["id"], "Arrived while browsing")
        middle = client.get(path, params={"before_id": anchor, "offset": 20}).json()
        oldest = client.get(path, params={"before_id": anchor, "offset": 40}).json()
        assert middle["items"] == list(reversed(messages[5:25]))
        assert oldest["items"] == list(reversed(messages[:5]))
        assert middle["total"] == oldest["total"] == 45
        assert middle["has_more"] and not oldest["has_more"]
        assert client.get(path).json()["total"] == 46
        for params in (
            {"offset": 20},
            {"limit": 21},
            {"limit": 0},
            {"before_id": 0},
            {"offset": -1},
        ):
            assert client.get(path, params=params).status_code == 422
        assert len(client.get(path, params={"limit": 3}).json()["items"]) == 3
        assert client.get("/chat/2000000000/messages").status_code == 404


def test_chat_dashboard_empty_and_closed_history_are_bounded():
    room = chat.create_room("Empty room")
    empty = chat.get_message_page(room["id"])
    assert empty["items"] == [] and empty["total"] == 0
    assert empty["next_after_id"] == 0 and empty["next_before_id"] is None
    assert not empty["has_more"]
    message = chat.post_user_message(room["id"], "Keep readable")
    chat.stop_agent_access(room["id"])
    assert chat.get_message_page(room["id"])["items"] == [message]
    for limit in (True, "20", 0, 21):
        with pytest.raises(ValueError, match="limit"):
            chat.get_message_page(room["id"], limit=limit)


@pytest.mark.asyncio
async def test_chat_mcp_pages_twenty_twenty_five_and_allows_smaller_reads():
    room = chat.create_room("Agent pages")
    messages = [chat.post_user_message(room["id"], f"Message {i}") for i in range(45)]
    cursor, seen = 0, []
    for size in (20, 20, 5):
        page = await structured_call(
            chat_mcp, "chat_read", {"room_id": room["id"], "after_message_id": cursor}
        )
        assert len(page["messages"]) == size
        seen.extend(page["messages"])
        cursor = page["last_message_id"]
        assert page["has_more"] == (size == 20)
    assert seen == messages
    smaller = await structured_call(
        chat_mcp, "chat_read", {"room_id": room["id"], "limit": 3}
    )
    assert smaller["messages"] == messages[:3] and smaller["has_more"]
    empty = await structured_call(
        chat_mcp, "chat_read", {"room_id": room["id"], "after_message_id": cursor}
    )
    assert empty["messages"] == [] and empty["last_message_id"] == cursor
    chat.stop_agent_access(room["id"])
    closed = await structured_call(chat_mcp, "chat_read", {"room_id": room["id"]})
    assert closed["messages"] == [] and closed["outcome"] == "closed"
    tool = next(t for t in await chat_mcp.list_tools() if t.name == "chat_read")
    assert tool.inputSchema["properties"]["limit"]["maximum"] == 20


@pytest.mark.asyncio
async def test_news_feed_mcp_pages_twenty_twenty_five_in_both_directions():
    entries = [
        post_agent_update({"agent": "codex", "body": f"Update {i}"}) for i in range(45)
    ]
    latest = await structured_call(feed_mcp, "news_feed_read", {})
    assert latest["items"] == list(reversed(entries[-20:]))
    assert latest["has_more"]
    before = await structured_call(
        feed_mcp, "news_feed_read", {"before_id": latest["next_before_id"]}
    )
    assert before["items"] == list(reversed(entries[5:25]))
    cursor, seen = 0, []
    for size in (20, 20, 5):
        page = await structured_call(feed_mcp, "news_feed_read", {"after_id": cursor})
        assert len(page["items"]) == size
        seen.extend(page["items"])
        cursor = page["next_after_id"]
        assert page["has_more"] == (size == 20)
    assert seen == entries
    smaller = await structured_call(feed_mcp, "news_feed_read", {"limit": 2})
    assert smaller["items"] == list(reversed(entries[-2:]))
    tool = next(t for t in await feed_mcp.list_tools() if t.name == "news_feed_read")
    assert tool.inputSchema["properties"]["limit"]["maximum"] == 20


@pytest.mark.asyncio
@pytest.mark.parametrize("limit", [0, 21, 100, True, "20"])
async def test_chat_and_news_feed_mcp_reject_oversized_or_invalid_pages(limit):
    room = chat.create_room("Strict read limits")
    for server, name, arguments in (
        (chat_mcp, "chat_read", {"room_id": room["id"], "limit": limit}),
        (feed_mcp, "news_feed_read", {"limit": limit}),
    ):
        with pytest.raises(ToolError):
            await server.call_tool(name, arguments)
