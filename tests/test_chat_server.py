from __future__ import annotations

import asyncio

from services.chat.server import mcp


def test_chat_server_exposes_room_lifecycle_without_deletion():
    tools = asyncio.run(mcp.list_tools())
    assert {tool.name for tool in tools} == {
        "chat_read",
        "chat_post",
        "chat_list",
        "chat_create",
        "chat_close",
    }
