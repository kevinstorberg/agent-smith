from __future__ import annotations

from pathlib import Path

from services.config import ALL_AGENTS, MCP_BASE

MCP_SERVERS = [
    (
        "action-items",
        f"{MCP_BASE}/mcp/action-items/",
        "Create and manage a shared to-do list",
    ),
    (
        "profiles",
        f"{MCP_BASE}/mcp/profiles/",
        "Find profiles and manage per-person discussion topics",
    ),
    (
        "memory",
        f"{MCP_BASE}/mcp/memory/",
        "Store and search observations, learnings, and context",
    ),
    (
        "plans",
        f"{MCP_BASE}/mcp/plans/",
        "Save and retrieve implementation plans and strategies",
    ),
    (
        "harness",
        f"{MCP_BASE}/mcp/harness/",
        "Manage rules, skills, tools, hooks, and agents",
    ),
    ("evals", f"{MCP_BASE}/mcp/evals/", "Manage evaluation suites and scenarios"),
    ("graphs", f"{MCP_BASE}/mcp/graphs/", "Run hardcoded LangGraph workflows by type"),
    (
        "jobs",
        f"{MCP_BASE}/mcp/jobs/",
        "Manage background jobs, scheduling, and execution history",
    ),
    ("chat", f"{MCP_BASE}/mcp/chat/", "Read and post messages in shared Chat Rooms"),
    (
        "news-feed",
        f"{MCP_BASE}/mcp/news-feed/",
        "Share progress, discoveries, ownership, and handoffs in the News Feed",
    ),
    (
        "meetings",
        f"{MCP_BASE}/mcp/meetings/",
        "Read imported meeting summaries and synchronization status",
    ),
]


def seed_mcp_servers() -> None:
    from services.api.models.tool import get_tool
    from services.api.models.shared.harness import create_item

    for name, url, description in MCP_SERVERS:
        if get_tool(name):
            continue
        create_item(
            "tool",
            name,
            content={"body": "", "metadata": {"url": url, "description": description}},
            agents=ALL_AGENTS,
        )


def seed_news_feed_skill() -> None:
    from services.api.models.skill import get_skill
    from services.api.models.shared.harness import create_item

    if get_skill("news-feed"):
        return
    path = (
        Path(__file__).resolve().parents[1]
        / "news_feed"
        / "skills"
        / "news-feed"
        / "SKILL.md"
    )
    create_item(
        "skill",
        "news-feed",
        content={"body": path.read_text(encoding="utf-8"), "metadata": {}},
        agents=ALL_AGENTS,
    )


def seed_all() -> None:
    seed_mcp_servers()
    seed_news_feed_skill()
