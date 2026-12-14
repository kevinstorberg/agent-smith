"""Native proposal persistence through bounded discovery with fake models and retrieval."""

from __future__ import annotations

import asyncio
import json

import pytest

from services.api.models.plan import create_plan
from services.api.models.plan_feedback import create_feedback
from services.api.models.proposal import get_proposal
from services.api.models.shared.harness import get_item, get_item_by_id, upsert_item
from services.config import ALL_AGENTS
from services.db import get_connection
from services.graphs.runtime import GraphContractError, dispatch
from tests.conftest import harness_cleanup

RULE_BODY = "## Improve Test Rule\n* **The Rule:** Be specific."
FAKE_RULES = [("DRY", "## DRY\n* **Your Process:**\n    1. Search existing code.")]
INPUTS = {"project": "", "lookback_days": 7}

_clean = harness_cleanup("improvetest_%")


@pytest.fixture(autouse=True)
def _clean_rows():
    yield
    with get_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "DELETE FROM improvement_proposals WHERE target_name LIKE 'improvetest_%'"
            )
            cur.execute("DELETE FROM plans WHERE title LIKE 'improvetest %'")


def _patch_llm_stack(
    monkeypatch, *, file_calls: list[dict], rubric_result: str = "satisfied"
):
    """Fake rules, retrieval, and curator. The fake agent invokes the real
    file_proposal tool with each entry in file_calls, then reports rubric_result."""
    from services.graphs.library import improve

    from services.memory import db

    monkeypatch.setattr(improve, "_load_selected_rules", lambda: FAKE_RULES)
    monkeypatch.setattr(db, "search", lambda *args, **kwargs: [])
    monkeypatch.setattr(
        db,
        "iter_recent_memories",
        lambda *args, **kwargs: (_ for _ in ()).throw(
            AssertionError("Exhaustive memory scan is forbidden")
        ),
    )

    captured: dict = {}

    class _FakeAgent:
        async def ainvoke(self, payload, config=None):
            captured["payload"] = payload
            tool = captured["tools_by_name"]["file_proposal"]
            captured["tool_results"] = [tool.invoke(call) for call in file_calls]
            captured["on_evaluation"](
                {"result": rubric_result, "explanation": "graded"}
            )

            class _Reply:
                content = "Filed proposals." if file_calls else "Nothing met the bar."

            return {"messages": [_Reply()]}

    def _fake_create_rubric_agent(**kwargs):
        captured["on_evaluation"] = kwargs["on_evaluation"]
        captured["tools_by_name"] = {t.name: t for t in kwargs["tools"]}
        captured["system_prompt"] = kwargs["system_prompt"]
        return _FakeAgent()

    monkeypatch.setattr(improve, "create_rubric_agent", _fake_create_rubric_agent)
    return captured


def test_improve_files_and_persists_a_proposal(monkeypatch):
    upsert_item(
        "rule",
        "improvetest_rule",
        content={"body": RULE_BODY, "metadata": {}},
        agents=ALL_AGENTS,
    )
    draft_id = create_plan(
        "improvetest plan",
        "The improvetest_rule keeps being misapplied; clarify step 1.",
        status="draft",
    )
    create_feedback(draft_id, "Risk: step 1 is ambiguous; add a worked example.")

    captured = _patch_llm_stack(
        monkeypatch,
        file_calls=[
            {
                "target_kind": "rule",
                "action": "update",
                "target_name": "improvetest_rule",
                "title": "Clarify step 1 of improvetest_rule",
                "rationale": "Plan 1 shows the rule is repeatedly misapplied.",
                "evidence": [
                    {"source": "plan", "id": "1", "note": "misapplication report"}
                ],
                "body": RULE_BODY + "\n* **Clarified:** step 1 means X.",
            }
        ],
    )

    summary = json.loads(asyncio.run(dispatch("improve", INPUTS)))

    assert summary["created"] == 1
    assert summary["skipped_duplicates"] == 0
    [proposal_id] = summary["proposal_ids"]

    proposal = get_proposal(proposal_id)
    assert proposal["status"] == "pending"
    assert proposal["base_version"] == 1
    proposed_row = get_item_by_id("rule", proposal["proposed_item_id"])
    assert proposed_row["state"] == "proposed" and proposed_row["version"] is None
    assert (
        get_item("rule", "improvetest_rule")["version"] == 1
    )  # untouched until approval

    # The agent received curator findings, inventory, and the persona prompt.
    message = captured["payload"]["messages"][0].content
    assert "Captured discovery" in message
    assert "improvetest plan" in message
    assert "get_plan" in captured["tools_by_name"]
    assert "Pragmatic Engineer" in captured["system_prompt"]
    assert "Staged proposal" in captured["tool_results"][0]


def test_improve_zero_proposals_is_a_valid_success(monkeypatch):
    _patch_llm_stack(monkeypatch, file_calls=[])

    summary = json.loads(asyncio.run(dispatch("improve", INPUTS)))

    assert summary == {"created": 0, "skipped_duplicates": 0, "proposal_ids": []}


def test_source_failure_does_not_become_a_successful_empty_review(monkeypatch):
    from services.memory import db

    captured = _patch_llm_stack(monkeypatch, file_calls=[])

    def fail(*args, **kwargs):
        raise ValueError("Synthetic malformed source timestamp")

    monkeypatch.setattr(db, "search", fail)
    with pytest.raises(ValueError, match="malformed source timestamp"):
        asyncio.run(dispatch("improve", INPUTS))
    assert "payload" not in captured


def test_improve_terminal_rubric_failure_raises(monkeypatch):
    _patch_llm_stack(monkeypatch, file_calls=[], rubric_result="grader_error")

    with pytest.raises(GraphContractError, match="grader_error"):
        asyncio.run(dispatch("improve", INPUTS))


def test_improve_requires_curator_rules():
    with pytest.raises(ValueError, match="curator"):
        asyncio.run(dispatch("improve", INPUTS))


def test_file_proposal_tool_returns_errors_instead_of_raising(monkeypatch):
    captured = _patch_llm_stack(
        monkeypatch,
        file_calls=[
            {
                "target_kind": "rule",
                "action": "update",
                "target_name": "improvetest_ghost",
                "title": "Edit a rule that does not exist",
                "rationale": "Should bounce back to the agent.",
                "body": "## whatever",
            }
        ],
    )

    summary = json.loads(asyncio.run(dispatch("improve", INPUTS)))

    assert summary["created"] == 0
    assert "Proposal rejected" in captured["tool_results"][0]
    assert "does not exist" in captured["tool_results"][0]


def test_file_proposal_tool_enforces_limit_and_dedups_in_run():
    from services.graphs.tools.improve_tools import build_file_proposal_tool

    upsert_item(
        "rule",
        "improvetest_limit",
        content={"body": RULE_BODY, "metadata": {}},
        agents=ALL_AGENTS,
    )
    collector: dict = {}
    tool = build_file_proposal_tool(collector, max_proposals=1)
    call = {
        "target_kind": "rule",
        "action": "update",
        "target_name": "improvetest_limit",
        "title": "t",
        "rationale": "r",
        "body": RULE_BODY + " changed",
    }

    assert "Staged proposal" in tool.invoke(call)
    # Identical re-filing lands on the same fingerprint — still one staged.
    assert len(collector) == 1
    assert "limit reached" in tool.invoke(
        {**call, "body": RULE_BODY + " changed differently"}
    )


def test_improve_caps_file_proposal_tool_at_one(monkeypatch):
    """The graph binds file_proposal with a hard cap of one proposal per run."""
    from services.graphs.tools import improve_tools

    captured_caps: list[int] = []
    real = improve_tools.build_file_proposal_tool

    def _spy(collector, max_proposals):
        captured_caps.append(max_proposals)
        return real(collector, max_proposals)

    monkeypatch.setattr(improve_tools, "build_file_proposal_tool", _spy)
    _patch_llm_stack(monkeypatch, file_calls=[])

    asyncio.run(dispatch("improve", INPUTS))

    assert captured_caps == [1]


def test_large_corpus_generates_without_reader_map_calls_or_catalog_scan(monkeypatch):
    from services.api.routers.proposals import list_all
    from services.graphs import model_factory

    for number in range(55):
        create_plan(f"improvetest large {number}", "x" * 30_000, status="draft")
    upsert_item(
        "rule",
        "improvetest_large",
        content={"body": RULE_BODY, "metadata": {}},
        agents=ALL_AGENTS,
    )
    captured = _patch_llm_stack(
        monkeypatch,
        file_calls=[
            {
                "target_kind": "rule",
                "action": "update",
                "target_name": "improvetest_large",
                "title": "Clarify repeated mistakes",
                "rationale": "A small reviewable change",
                "evidence": [{"source": "plan", "id": "1", "note": "pattern"}],
                "body": RULE_BODY + " A clear additional sentence.",
            }
        ],
    )
    monkeypatch.setattr(
        model_factory,
        "build_chat_model",
        lambda role: (_ for _ in ()).throw(
            AssertionError("Only the faked curator should run")
        ),
    )
    summary = json.loads(asyncio.run(dispatch("improve", INPUTS)))
    assert summary["created"] == 1
    message = captured["payload"]["messages"][0].content
    assert len(message) < 12_000
    assert '"has_more": true' in message
    assert "not an exhaustive corpus review" in message
    assert any(
        row["id"] == summary["proposal_ids"][0]
        for row in list_all(status="pending", limit=100, offset=0)["items"]
    )
