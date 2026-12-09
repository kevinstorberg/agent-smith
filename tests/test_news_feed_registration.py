from __future__ import annotations

from pathlib import Path

import pytest

from scripts.shared import fs
from scripts.shared.agents import AGENT_TARGETS
from services.api.models.harness_config import update_config
from services.api.models.shared import harness
from services.api.models.skill import get_skill
from services.api.models.tool import get_tool
from services.config import ALL_AGENTS
from services.db import seed
from tests.conftest import clean_harness_rows
from tests.test_action_items_registration import (
    assert_seed_discovery_sync_preserves_custom_settings,
)


@pytest.fixture(autouse=True)
def isolated_news_feed_harness(monkeypatch):
    clean_harness_rows("news-feed")
    monkeypatch.setattr(
        seed,
        "MCP_SERVERS",
        [entry for entry in seed.MCP_SERVERS if entry[0] == "news-feed"],
    )
    yield
    clean_harness_rows("news-feed")


@pytest.mark.parametrize("agent", list(AGENT_TARGETS))
def test_news_feed_mcp_is_discovered_and_synced_for_every_client(
    agent, tmp_path, monkeypatch
):
    assert_seed_discovery_sync_preserves_custom_settings(
        "news-feed", agent, tmp_path, monkeypatch
    )


@pytest.mark.parametrize("agent", list(AGENT_TARGETS))
def test_news_feed_skill_reaches_each_client_destination(agent, tmp_path, monkeypatch):
    seed.seed_all()
    skill = get_skill("news-feed")
    assert set(skill["agents"]) == set(ALL_AGENTS)
    assert set(get_tool("news-feed")["agents"]) == set(ALL_AGENTS)
    canonical = (
        Path(__file__).resolve().parents[1]
        / "services/news_feed/skills/news-feed/SKILL.md"
    )
    assert skill["content"]["body"] == canonical.read_text(encoding="utf-8")
    original_list = harness.list_items_full
    monkeypatch.setattr(
        harness,
        "list_items_full",
        lambda kind: [
            row
            for row in original_list(kind)
            if kind == "skill" and row["name"] == "news-feed"
        ],
    )
    destination = tmp_path / agent / "skills"
    monkeypatch.setitem(AGENT_TARGETS[agent], "skills_dir", str(destination))

    fs.sync_skills(agent, False, "news-feed-test", destinations={"*"})

    assert (destination / "news-feed/SKILL.md").read_text(encoding="utf-8") == skill[
        "content"
    ]["body"]


def test_news_feed_seed_preserves_custom_content_assignment_and_disabled_config():
    seed.seed_all()
    initial = get_skill("news-feed")
    seed.seed_all()
    assert get_skill("news-feed") == initial
    changed_id = harness.update_content(
        "skill",
        initial["id"],
        {"body": "Custom coordination instructions", "metadata": {}},
    )
    harness.update_metadata("skill", changed_id, agents=["codex"], enabled=False)
    changed = harness.get_item_by_id("skill", changed_id)
    update_config(changed["configs"][0]["id"], enabled=False, agents=["codex"])
    before = harness.get_item_by_id("skill", changed_id)

    seed.seed_all()

    assert get_skill("news-feed")["id"] == changed_id
    assert harness.get_item_by_id("skill", changed_id) == before
