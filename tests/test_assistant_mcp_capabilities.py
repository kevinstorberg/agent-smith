import json

import pytest
from mcp.server.fastmcp.exceptions import ToolError

from services.action_items import db, proposals
from services.action_items.server import mcp
from services.chat.server import mcp as chat
from scripts.shared.agents import AGENT_TARGETS, POSTING_AGENTS
from tests.test_action_item_proposals import (
    candidate,
    empty_task_proposals as empty_task_proposals,
    source as source,
    source_factory as source_factory,
)
from tests.test_action_item_epics import epic
from tests.test_action_item_proposal_placement import placement, parent_and_position


async def invoke(server, name, **arguments):
    result = await server.call_tool(name, arguments)
    return result[1] if isinstance(result, tuple) else json.loads(result[0].text)


@pytest.mark.asyncio
async def test_mcp_conversion_preserves_epic_completion_and_replay(
    source, empty_task_proposals
):
    destination = epic("Assistant work")
    pending = proposals.stage_and_persist(source, candidate())
    detail = await invoke(mcp, "action_item_proposal_get", proposal_id=pending["id"])
    assert detail["id"] == pending["id"] and "current_target" in detail
    page = await invoke(mcp, "action_item_proposal_list")
    assert page["total"] == 1
    arguments = {
        "proposal_id": pending["id"],
        "complete": True,
        **placement(destination),
    }
    approved = await invoke(mcp, "action_item_proposal_approve", **arguments)
    replay = await invoke(mcp, "action_item_proposal_approve", **arguments)
    assert approved == replay
    item = db.get(approved["applied_ref"]["action_item_id"])
    assert item["status"] == "completed"
    assert parent_and_position(item["id"]) == (destination["id"], None)
    with pytest.raises(ToolError):
        await invoke(
            mcp, "action_item_proposal_approve", **{**arguments, "complete": "true"}
        )
    with pytest.raises(ToolError):
        await invoke(
            mcp, "action_item_proposal_approve", **{**arguments, "unexpected": True}
        )


@pytest.mark.asyncio
async def test_chat_lifecycle_and_truthful_builtin_identity():
    assert "smith" in POSTING_AGENTS and "smith" not in AGENT_TARGETS
    room = await invoke(chat, "chat_create", topic="Assistant lifecycle")
    message = await invoke(
        chat, "chat_post", room_id=room["id"], agent="smith", body="Created through MCP"
    )
    assert message["author"] == "smith"
    listing = await invoke(chat, "chat_list", q="Assistant lifecycle")
    assert room["id"] in [item["id"] for item in listing["items"]]
    closed = await invoke(chat, "chat_close", room_id=room["id"])
    assert closed["state"] == "closed"
    assert (await invoke(chat, "chat_close", room_id=room["id"])) == closed
    with pytest.raises(ToolError):
        await invoke(
            chat, "chat_post", room_id=room["id"], agent="smith", body="Too late"
        )
