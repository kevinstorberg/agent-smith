from __future__ import annotations

import json

import pytest

from services.graphs import agents
from services.meetings.action_item_analysis import (
    ActionItemContextTooLarge,
    analyze_action_items,
    prepare_action_item_context,
)
from services.meetings.action_item_context import CATALOG_CHARS, serialized_chars
from tests.test_meeting_action_item_analysis import SNAPSHOT, TASK, model as model
from tests.test_meeting_memory_agent import call


@pytest.mark.asyncio
async def test_catalog_can_read_twelve_update_targets_without_increasing_model_budget(
    model,
):
    summary = "Morgan confirmed reports 1 through 12 are complete."
    inventory = [
        {
            **TASK,
            "id": i,
            "title": f"Report {i}",
            "description": "Keep these manual notes. " * 50,
        }
        for i in range(1, 202)
    ]
    updates = [
        {
            "action": "update",
            "target_id": i,
            "expected_revision": 2,
            "changes": {"status": "completed"},
            "rationale": "The reports were explicitly completed",
            "evidence": [{"segment_id": "summary-0", "quote": summary}],
        }
        for i in range(1, 13)
    ]
    instance = model(
        call("get_saved_action_items", task_ids=list(range(1, 13))),
        call("stage_action_items", items=updates),
    )
    result = await analyze_action_items(
        {**SNAPSHOT, "summary_text": summary}, inventory, [], ["Work"]
    )
    data = json.loads(instance.seen[0][1].content.split("\n", 1)[1])
    assert data["inventory_complete"] is False
    assert len(result["items"]) == 12
    assert len(instance.seen) == 2
    assert inventory[0]["description"] in str(instance.seen[1])


@pytest.mark.asyncio
async def test_catalog_update_requires_full_details_before_staging(model):
    inventory = [
        {**TASK, "id": i, "description": "Manual notes. " * 100} for i in range(1, 202)
    ]
    update = {
        "action": "update",
        "target_id": 7,
        "expected_revision": 2,
        "changes": {"status": "completed"},
        "rationale": "The report was completed",
        "evidence": [
            {
                "segment_id": "summary-0",
                "quote": "Morgan confirmed the report is complete.",
            }
        ],
    }
    instance = model(
        call("stage_action_items", items=[update]),
        call("get_saved_action_items", task_ids=[7]),
        call("stage_action_items", items=[update]),
    )
    result = await analyze_action_items(SNAPSHOT, inventory, [], ["Work"])
    assert "Read the full saved task" in str(instance.seen[1])
    assert len(instance.seen) == 3
    assert result["items"][0]["target_id"] == 7


@pytest.mark.asyncio
async def test_paged_catalog_search_finds_a_target_outside_initial_page(model):
    inventory = [
        {
            **TASK,
            "id": i,
            "title": f"Archived report {i}",
            "description": "Manual notes. " * 20,
        }
        for i in range(1, 1001)
    ]
    inventory[-1]["title"] = "Needle report"
    update = {
        "action": "update",
        "target_id": 1000,
        "expected_revision": 2,
        "changes": {"status": "completed"},
        "rationale": "The report was completed",
        "evidence": [
            {
                "segment_id": "summary-0",
                "quote": "Morgan confirmed the report is complete.",
            }
        ],
    }
    instance = model(
        call("search_saved_action_items", query="needle"),
        call("get_saved_action_items", task_ids=[1000]),
        call("stage_action_items", items=[update]),
    )
    result = await analyze_action_items(SNAPSHOT, inventory, [], ["Work"])
    data = json.loads(instance.seen[0][1].content.split("\n", 1)[1])
    assert data["catalog_complete"] is False
    assert len(data["saved_action_items"]) <= 20
    assert result["items"][0]["target_id"] == 1000


def test_lookup_never_truncates_a_task_or_exceeds_cumulative_budget():
    inventory = [{**TASK, "id": i, "description": "x" * 8000} for i in range(1, 41)]
    _, prepared = prepare_action_item_context(SNAPSHOT, inventory, [], ["Work"])
    assert "error" in prepared.read(list(range(1, 21)))
    assert prepared.seen == set()
    result = prepared.read([1])
    assert result["items"][0]["description"] == inventory[0]["description"]
    assert prepared.seen == {1}
    for i in range(2, 41):
        prepared.read([i])
    assert prepared.input_chars + prepared.returned_chars < 120_000
    assert serialized_chars(prepared.data) <= 120_000


def test_trimming_initial_catalog_preserves_searchable_identities():
    inventory = [
        {**TASK, "id": i, "title": f"Task {i} " + "x" * 3000, "description": "y" * 8000}
        for i in range(1, 41)
    ]
    inventory[19]["title"] = "Needle " + inventory[19]["title"]
    _, prepared = prepare_action_item_context(SNAPSHOT, inventory, [], ["Work"])
    assert serialized_chars(prepared.data["saved_action_items"]) <= CATALOG_CHARS
    assert 20 not in {item["id"] for item in prepared.data["saved_action_items"]}
    assert prepared.search("needle")["items"][0]["id"] == 20
    assert prepared.read([20])["items"][0]["description"] == "y" * 8000


@pytest.mark.parametrize("ids", [[], [True], [0], [-1], [1, 1], list(range(1, 22))])
def test_lookup_rejects_invalid_ids_without_consuming_context(ids):
    _, prepared = prepare_action_item_context(SNAPSHOT, [TASK], [], ["Work"])
    with pytest.raises(ValueError, match="distinct positive task IDs"):
        prepared.read(ids)
    assert prepared.returned_chars == 0 and prepared.seen == set()


@pytest.mark.asyncio
async def test_recovered_generation_refuses_catalog_mode_before_model_creation(
    monkeypatch,
):
    monkeypatch.setattr(
        agents,
        "build_chat_model",
        lambda *args, **kwargs: pytest.fail(
            "No inferred replay through a new model path"
        ),
    )
    inventory = [
        {**TASK, "id": i, "description": "manual notes " * 100} for i in range(1, 202)
    ]
    with pytest.raises(
        ActionItemContextTooLarge, match="Recovered generation requires"
    ):
        await analyze_action_items(
            SNAPSHOT, inventory, [], ["Work"], require_full_context=True
        )
