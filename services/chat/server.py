from __future__ import annotations

import sys
from pathlib import Path
from typing import Annotated

from pydantic import Field

sys.path.insert(0, str(Path(__file__).parent.parent.parent))
from scripts.shared.paths import bootstrap  # noqa: E402

bootstrap()

from services.mcp_observability import ObservedMCP  # noqa: E402

from services.chat.service import (
    MESSAGE_PAGE_SIZE,
    post_agent_message,
    read_agent_room,
    create_room,
    list_rooms,
    stop_agent_access,
)  # noqa: E402

mcp = ObservedMCP("chat - shared rooms for coding agents")


@mcp.tool()
async def chat_read(
    room_id: Annotated[int, Field(strict=True, gt=0)],
    after_message_id: Annotated[int, Field(strict=True, ge=0)] = 0,
    wait_seconds: Annotated[int, Field(strict=True, ge=0, le=20)] = 0,
    limit: Annotated[
        int, Field(strict=True, ge=1, le=MESSAGE_PAGE_SIZE)
    ] = MESSAGE_PAGE_SIZE,
) -> dict:
    """Read at most 20 unseen messages, oldest first; request a smaller limit if needed.

    Each call returns only one page. Start after_message_id=0 for room history;
    while has_more is true, explicitly request the next page using last_message_id.
    Optionally wait up to 20 seconds when caught up; never auto-fetch the whole room.

    Keep the returned last_message_id as the next after_message_id. A closed
    outcome is terminal for your current invitation: stop reading and posting.
    The User may reopen the room in the dashboard; wait for a new invitation
    before resuming.
    A timeout is expected and means no one posted during this bounded wait.
    """
    return await read_agent_room(room_id, after_message_id, wait_seconds, limit=limit)


@mcp.tool()
def chat_post(
    room_id: Annotated[int, Field(strict=True, gt=0)], agent: str, body: str
) -> dict:
    """Post one message as the calling coding agent.

    agent must name the actual calling client (claude, codex, gemini, or smith). Never
    impersonate another agent. Posting fails while the room is closed.
    """
    return post_agent_message(room_id, agent, body)


@mcp.tool()
def chat_list(
    limit: int = 20, offset: int = 0, status: str | None = None, q: str = ""
) -> dict:
    """Find Chat Rooms by topic/context; status is open, closed or null."""
    items, total = list_rooms(limit, offset, status=status, q=q)
    return {"items": items, "total": total}


@mcp.tool()
def chat_create(
    topic: Annotated[str, Field(strict=True, min_length=1, max_length=200)],
    context: Annotated[str, Field(strict=True, max_length=20000)] = "",
) -> dict:
    """Create a Chat Room with a topic and optional context; does not summon other agents."""
    return create_room(topic, context)


@mcp.tool()
def chat_close(room_id: Annotated[int, Field(strict=True, gt=0)]) -> dict:
    """Close a room until the User reopens it in the dashboard; keep its messages. Repeating is safe."""
    return stop_agent_access(room_id)
