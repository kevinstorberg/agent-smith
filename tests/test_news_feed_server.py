from __future__ import annotations

import json
from uuid import uuid4

from fastapi import FastAPI
import httpx
from mcp.server.fastmcp.exceptions import ToolError
from mcp.types import LATEST_PROTOCOL_VERSION
import pytest

from scripts.shared.operation_logging import tool_action
from services.api.app import MCP_SERVERS, app
from services.api.routers.news_feed import router
from services.news_feed.server import create_server, mcp
from tests.test_news_feed_service import empty_news_feed as empty_news_feed


@pytest.mark.asyncio
async def test_news_feed_actual_mounted_mcp_and_rest_round_trip():
    assert mcp in MCP_SERVERS
    assert any(getattr(route, "path", None) == "/mcp/news-feed" for route in app.routes)
    server = create_server()
    server.settings.stateless_http = True
    server.settings.streamable_http_path = "/"
    application = FastAPI()
    application.include_router(router, prefix="/api/news-feed")
    application.mount("/mcp/news-feed", server.streamable_http_app())
    async with (
        server.session_manager.run(),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=application),
            base_url="http://127.0.0.1:7654",
        ) as client,
    ):

        async def rpc(method, params):
            response = await client.post(
                "/mcp/news-feed/",
                headers={"Accept": "application/json, text/event-stream"},
                json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
            )
            assert response.status_code == 200
            event = (
                response.json()
                if response.headers["content-type"].startswith("application/json")
                else json.loads(
                    next(
                        line[5:].strip()
                        for line in response.text.splitlines()
                        if line.startswith("data:")
                    )
                )
            )
            assert "error" not in event
            assert not event["result"].get("isError"), event["result"]
            return event["result"]

        await rpc(
            "initialize",
            {
                "protocolVersion": LATEST_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "news-feed-tests", "version": "1"},
            },
        )
        tools = (await rpc("tools/list", {}))["tools"]
        assert {tool["name"] for tool in tools} == {"news_feed_read", "news_feed_post"}
        assert all(
            tool["inputSchema"]["additionalProperties"] is False for tool in tools
        )
        post_tool = next(tool for tool in tools if tool["name"] == "news_feed_post")
        assert post_tool["inputSchema"]["properties"]["body"]["maxLength"] == 300
        user = (
            await client.post("/api/news-feed", json={"body": "Please coordinate"})
        ).json()
        read = await rpc("tools/call", {"name": "news_feed_read", "arguments": {}})
        assert read["structuredContent"]["items"] == [user]
        payload = {
            "agent": "codex",
            "body": "I will handle this",
            "kind": "claim",
            "request_id": str(uuid4()),
        }
        posted = (
            await rpc("tools/call", {"name": "news_feed_post", "arguments": payload})
        )["structuredContent"]
        assert posted["author"] == "codex"
        assert (await client.get(f"/api/news-feed?after_id={user['id']}")).json()[
            "items"
        ] == [posted]
        replayed = (
            await rpc("tools/call", {"name": "news_feed_post", "arguments": payload})
        )["structuredContent"]
        assert replayed == posted


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name,arguments",
    [
        ("news_feed_read", {"limit": "20"}),
        ("news_feed_read", {"after_id": True}),
        ("news_feed_read", {"before_id": 1, "after_id": 0}),
        ("news_feed_read", {"unknown": 1}),
        ("news_feed_read", {"offset": 0}),
        ("news_feed_read", {"project": "agent-smith"}),
        ("news_feed_post", {"agent": "user", "body": "Invalid"}),
        ("news_feed_post", {"agent": "codex", "body": 123}),
        ("news_feed_post", {"agent": "codex", "body": "Valid", "author": "user"}),
        ("news_feed_post", {"agent": "codex", "body": "Valid", "kind": "handoff"}),
    ],
)
async def test_news_feed_mcp_strict_validation(name, arguments):
    with pytest.raises(ToolError):
        await mcp.call_tool(name, arguments)


@pytest.mark.asyncio
@pytest.mark.parametrize("character", ["x", "😀"])
async def test_news_feed_mcp_body_limit(character):
    from services.news_feed.service import read_feed

    with pytest.raises(ToolError, match="at most 300 characters"):
        await mcp.call_tool(
            "news_feed_post", {"agent": "codex", "body": character * 301}
        )
    assert read_feed()["items"] == []

    await mcp.call_tool(
        "news_feed_post", {"agent": "codex", "body": f" {character * 300} "}
    )
    assert [item["body"] for item in read_feed()["items"]] == [character * 300]


@pytest.mark.asyncio
async def test_news_feed_mcp_reports_idempotency_conflict():
    arguments = {"agent": "codex", "body": "Original", "request_id": str(uuid4())}
    await mcp.call_tool("news_feed_post", arguments)
    with pytest.raises(ToolError, match="different news feed update"):
        await mcp.call_tool("news_feed_post", {**arguments, "body": "Changed"})


def test_news_feed_operation_logging():
    assert tool_action("news-feed", "news_feed_read") == ("news-feed", "read")
    assert tool_action("news-feed", "news_feed_post") == ("news-feed", "create")
