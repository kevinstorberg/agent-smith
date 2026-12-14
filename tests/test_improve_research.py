from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import pytest

from services.api.models.plan import create_plan, update_plan
from services.api.models.plan_feedback import create_feedback
from services.graphs.tools.improve_research import (
    PAGE_CHARACTERS,
    RESEARCH_CALLS,
    RESEARCH_CHARACTERS,
    ResearchSession,
    build_research_tools,
)
from tests.conftest import harness_cleanup

_clean = harness_cleanup("improvetest_%")


@pytest.fixture
def research():
    now = datetime.now(timezone.utc)
    session = ResearchSession(
        "research-project", now - timedelta(days=7), now + timedelta(seconds=10)
    )
    return session, {tool.name: tool for tool in build_research_tools(session)}


def invoke(tools, tool_name, **arguments):
    return json.loads(tools[tool_name].invoke(arguments))


def test_recent_plan_pages_scope_window_status_and_keep_continuation(research):
    session, tools = research
    identifiers = {
        create_plan(
            f"improvetest selected {i}",
            "hidden body",
            project=session.project,
            status="draft",
        )
        for i in range(7)
    }
    create_plan(
        "improvetest different scope",
        "hidden",
        project="another-project",
        status="draft",
    )
    create_plan("improvetest final", "hidden", project=session.project)
    first = invoke(tools, "recent_plans")
    second = invoke(tools, "recent_plans", offset=first["next_offset"])
    assert {row["id"] for row in first["items"] + second["items"]} == identifiers
    assert len(first["items"]) == 5 and first["has_more"]
    assert not second["has_more"]
    assert all("body" not in row for row in first["items"])


def test_full_plan_and_reviews_reconstruct_from_one_frozen_revision(research):
    session, tools = research
    body = "開始" + "本文" * 8000 + "END_BODY"
    review = "FIRST_REVIEW" + "r" * 8000
    identifier = create_plan(
        "improvetest snapshot", body, project=session.project, status="draft"
    )
    create_feedback(identifier, review)
    create_feedback(identifier, "SECOND_REVIEW")
    page = invoke(tools, "get_plan", plan_id=identifier)
    first = page
    combined = page["text"]
    assert len(combined) <= PAGE_CHARACTERS
    update_plan(identifier, body="Changed live body after capture")
    while page["next_offset"] is not None:
        page = invoke(
            tools,
            "get_plan",
            plan_id=identifier,
            offset=page["next_offset"],
            revision=page["revision"],
        )
        assert page["revision"] == first["revision"]
        combined += page["text"]
    assert body in combined and review in combined and "SECOND_REVIEW" in combined
    assert "Changed live body" not in combined
    assert len(combined) == first["total_characters"]
    assert session.characters <= RESEARCH_CHARACTERS


def test_continuation_requires_matching_revision_and_errors_are_recoverable(research):
    session, tools = research
    identifier = create_plan(
        "improvetest revision", "x" * 20_000, project=session.project, status="draft"
    )
    assert (
        "offset 0" in invoke(tools, "get_plan", plan_id=identifier, offset=1)["error"]
    )
    page = invoke(tools, "get_plan", plan_id=identifier)
    assert (
        "revision differs"
        in invoke(tools, "get_plan", plan_id=identifier, offset=1, revision="wrong")[
            "error"
        ]
    )
    assert "text" in invoke(
        tools,
        "get_plan",
        plan_id=identifier,
        offset=page["next_offset"],
        revision=page["revision"],
    )


def test_memory_discovery_is_scoped_bounded_and_does_not_require_catalog(
    research, monkeypatch
):
    from services.memory import db

    session, tools = research
    calls = []

    def search(query, **kwargs):
        calls.append(kwargs)
        return [
            {
                "id": str(i),
                "content": "m" * 4000,
                "repo": session.project,
                "created_at": session.before.isoformat(),
            }
            for i in range(12)
        ] + [
            {
                "id": "old",
                "content": "old",
                "created_at": (session.since - timedelta(days=1)).isoformat(),
            }
        ]

    monkeypatch.setattr(db, "search", search)
    monkeypatch.setattr(
        db,
        "iter_recent_memories",
        lambda **kwargs: pytest.fail("Exhaustive catalog scan"),
    )
    result = invoke(tools, "search_memories", query="engineering patterns")
    assert calls == [{"repo": session.project, "limit": 50, "record_access": False}]
    assert len(result["items"]) == 5
    assert all(
        len(row["excerpt"]) == 1000 and row["total_characters"] == 4000
        for row in result["items"]
    )
    assert "not exhaustive" in result["coverage"]


def test_research_budget_stops_reads_before_external_work(research, monkeypatch):
    from services.api.models.plan import PlanModel

    session, tools = research
    calls = []
    monkeypatch.setattr(
        PlanModel,
        "recent_drafts",
        lambda **kwargs: calls.append(kwargs) or {"items": []},
    )
    for _ in range(RESEARCH_CALLS):
        invoke(tools, "recent_plans")
    assert "budget reached" in invoke(tools, "recent_plans")["error"]
    assert len(calls) == RESEARCH_CALLS
    assert session.calls == RESEARCH_CALLS


def test_research_character_budget_never_returns_oversized_data(research, monkeypatch):
    from services.api.models.plan import PlanModel

    session, tools = research
    monkeypatch.setattr(
        PlanModel,
        "recent_drafts",
        lambda **kwargs: {"items": ["x" * RESEARCH_CHARACTERS]},
    )
    assert "text budget" in invoke(tools, "recent_plans")["error"]
    assert session.characters == 0


def test_recent_draft_query_finds_body_matches_without_returning_document(research):
    session, tools = research
    identifier = create_plan(
        "improvetest ordinary title",
        "Find this hidden uniquephrase",
        project=session.project,
        status="draft",
    )
    result = invoke(tools, "recent_plans", query="uniquephrase")
    assert [row["id"] for row in result["items"]] == [identifier]
    assert "body" not in result["items"][0]


def test_invalid_source_identifiers_are_recoverable_before_storage(
    research, monkeypatch
):
    from services.memory import db
    from services.jobs.models import job

    _, tools = research
    monkeypatch.setattr(
        db,
        "get",
        lambda *args, **kwargs: pytest.fail(
            "Invalid memory identifier reached storage"
        ),
    )
    monkeypatch.setattr(
        job,
        "get_job",
        lambda *args, **kwargs: pytest.fail("Invalid job identifier reached storage"),
    )
    assert "UUID" in invoke(tools, "get_memory", memory_id="not-a-memory")["error"]
    assert "positive integer" in invoke(tools, "get_background_job", job_id=0)["error"]
    assert (
        "nonblank"
        in invoke(tools, "get_harness_item", item_type="rule", name=" ")["error"]
    )


def test_memory_search_can_skip_access_writes(monkeypatch):
    from services.memory import db

    rows = [{"id": "one", "content": "Synthetic", "repo": None, "tags": []}]
    monkeypatch.setattr(db, "_new_retriever", lambda: object())
    monkeypatch.setattr(db, "_ranked_rows", lambda retriever, query: rows)
    monkeypatch.setattr(
        db,
        "_record_access",
        lambda rows: pytest.fail("Read-only research must not mark memories accessed"),
    )
    assert db.search("synthetic", limit=1, record_access=False)[0]["id"] == "one"


def test_harness_reads_distinguish_shared_and_project_versions(research):
    from services.api.models.shared.harness import upsert_item

    session, tools = research
    for project, body in (
        (None, "Shared instruction"),
        (session.project, "Project instruction"),
    ):
        upsert_item(
            "rule",
            "improvetest_scoped",
            content={"body": body, "metadata": {}},
            project=project,
        )
    shared = invoke(
        tools, "get_harness_item", item_type="rule", name="improvetest_scoped"
    )
    scoped = invoke(
        tools,
        "get_harness_item",
        item_type="rule",
        name="improvetest_scoped",
        project=session.project,
    )
    assert shared["text"] == "Shared instruction"
    assert scoped["text"] == "Project instruction"


@pytest.mark.asyncio
async def test_model_limit_reaches_the_real_agent_and_stops_repeated_reads(monkeypatch):
    from langchain_core.messages import AIMessage
    from langchain.agents.middleware.model_call_limit import ModelCallLimitExceededError
    from services.graphs.library import improve
    from services.memory import db
    from tests.test_full_grader_context import install_models

    replies = [
        AIMessage(
            content="",
            tool_calls=[
                {
                    "name": "recent_plans",
                    "args": {},
                    "id": f"read-{i}",
                    "type": "tool_call",
                }
            ],
        )
        for i in range(improve.MAX_MODEL_CALLS + 1)
    ]
    model, _ = install_models(monkeypatch, main_replies=replies)
    monkeypatch.setattr(
        improve,
        "_load_selected_rules",
        lambda: [("Synthetic", "Read only relevant evidence.")],
    )
    monkeypatch.setattr(db, "search", lambda *args, **kwargs: [])
    with pytest.raises(ModelCallLimitExceededError):
        await improve.build_graph().ainvoke({"project": "", "lookback_days": 7})
    assert len(model.seen) == improve.MAX_MODEL_CALLS


@pytest.mark.asyncio
async def test_tool_limit_stops_an_oversized_parallel_read_burst(monkeypatch):
    from langchain_core.messages import AIMessage
    from langchain.agents.middleware.tool_call_limit import ToolCallLimitExceededError
    from services.graphs.library import improve
    from services.memory import db
    from tests.test_full_grader_context import install_models

    calls = [
        {"name": "recent_plans", "args": {}, "id": f"burst-{i}", "type": "tool_call"}
        for i in range(RESEARCH_CALLS + 2)
    ]
    install_models(monkeypatch, main_replies=[AIMessage(content="", tool_calls=calls)])
    monkeypatch.setattr(
        improve,
        "_load_selected_rules",
        lambda: [("Synthetic", "Use bounded research.")],
    )
    monkeypatch.setattr(db, "search", lambda *args, **kwargs: [])
    with pytest.raises(ToolCallLimitExceededError):
        await improve.build_graph().ainvoke({"project": "", "lookback_days": 7})
