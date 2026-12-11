from __future__ import annotations

import json
from uuid import uuid4

import pytest
from langchain_core.messages import AIMessage, ToolMessage

from services.action_items import db
from services.assistant import store
from services.assistant.graph import run
from tests.test_action_items import action_items_empty as action_items_empty
from tests.test_assistant_gateway import NativeGateway, ScriptedModel, named


def call(name, call_id, **args):
    return AIMessage(
        content="", tool_calls=[{"name": name, "id": call_id, "args": args}]
    )


def conversation(body="Update the requested item"):
    key, turn = store.create()["id"], str(uuid4())
    store.begin(key, turn, body)
    return key, turn


@pytest.mark.asyncio
async def test_observed_commentary_artifact_dispatches_only_known_wrappers(
    action_items_empty,
):
    task = db.create({"title": "Current target"})
    gateway = await NativeGateway().discover()
    get, update = (
        named(gateway, "action_item_get"),
        named(gateway, "action_item_update"),
    )
    key, turn = conversation()
    await run(
        gateway,
        key,
        turn,
        model=ScriptedModel(
            [
                call(
                    "search_mcp_tools<|channel|>commentary",
                    "search",
                    query="action_item_update",
                ),
                call("get_mcp_tool<|channel|>commentary", "schema", key=get.key),
                call(
                    "call_mcp_tool<|channel|>commentary",
                    "read",
                    key=get.key,
                    arguments={"item_id": task["id"]},
                ),
                call(
                    "call_mcp_tool<|channel|>commentary",
                    "update",
                    key=update.key,
                    arguments={
                        "item_id": task["id"],
                        "changes": {
                            "expected_revision": task["revision"],
                            "is_priority": True,
                        },
                    },
                ),
                AIMessage(content="Marked Priority."),
            ]
        ),
    )
    assert db.get(task["id"])["is_priority"] is True
    snapshot = store.snapshot(key)
    assert snapshot["turn"]["status"] == "completed"
    calls = [c for m in snapshot["messages"] for c in m["data"].get("tool_calls", [])]
    assert calls[0]["name"] == "search_mcp_tools"
    assert (
        snapshot["messages"][1]["data"]["additional_kwargs"]["raw_tool_names"]["search"]
        == "search_mcp_tools<|channel|>commentary"
    )


@pytest.mark.asyncio
async def test_prior_turn_task_read_cannot_authorize_a_new_update(action_items_empty):
    task = db.create({"title": "Unrelated historical task"})
    gateway = await NativeGateway().discover()
    get, update = (
        named(gateway, "action_item_get"),
        named(gateway, "action_item_update"),
    )
    key, turn = conversation("Old request")
    store.append(
        key,
        [
            call(
                "call_mcp_tool",
                "old-read",
                key=get.key,
                arguments={"item_id": task["id"]},
            ),
            ToolMessage(
                content=json.dumps({"status": "completed", "result": task}),
                tool_call_id="old-read",
            ),
        ],
    )
    store.finish(turn, "completed")
    turn = str(uuid4())
    store.begin(key, turn, "Edit a different proposed item")
    await run(
        gateway,
        key,
        turn,
        model=ScriptedModel(
            [
                call(
                    "call_mcp_tool",
                    "wrong-target",
                    key=update.key,
                    arguments={
                        "item_id": task["id"],
                        "changes": {
                            "title": "Wrong replacement",
                            "expected_revision": task["revision"],
                        },
                    },
                ),
                AIMessage(content="I need to read the requested proposal first."),
            ]
        ),
    )
    assert db.get(task["id"])["title"] == task["title"]
    assert store.snapshot(key)["actions"] == []
    assert "current request" in store.history(key)[0][-2].content


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name",
    [
        "call_mcp_tool<|channel|>analysis",
        "unknown<|channel|>commentary",
        "call_mcp_tool<|channel|>commentary trailing",
    ],
)
async def test_unrecognized_names_are_not_reinterpreted(action_items_empty, name):
    gateway = await NativeGateway().discover()
    key, turn = conversation()
    await run(
        gateway,
        key,
        turn,
        model=ScriptedModel(
            [call(name, "bad"), AIMessage(content="No operation executed.")]
        ),
    )
    result = json.loads(store.history(key)[0][-2].content)
    assert result["status"] == "not_executed"
    assert "call_mcp_tool" in result["message"]
    assert store.snapshot(key)["actions"] == []


@pytest.mark.asyncio
async def test_multiple_grounded_updates_fit_existing_turn_budget(action_items_empty):
    tasks = [db.create({"title": f"Requested task {i}"}) for i in range(2)]
    gateway = await NativeGateway().discover()
    get, update = (
        named(gateway, "action_item_get"),
        named(gateway, "action_item_update"),
    )
    key, turn = conversation("Mark these two requested tasks Priority")
    replies = []
    for task in tasks:
        replies.extend(
            [
                call(
                    "call_mcp_tool",
                    f"read-{task['id']}",
                    key=get.key,
                    arguments={"item_id": task["id"]},
                ),
                call(
                    "call_mcp_tool",
                    f"write-{task['id']}",
                    key=update.key,
                    arguments={
                        "item_id": task["id"],
                        "changes": {
                            "expected_revision": task["revision"],
                            "is_priority": True,
                        },
                    },
                ),
            ]
        )
    await run(
        gateway,
        key,
        turn,
        model=ScriptedModel([*replies, AIMessage(content="Both marked Priority.")]),
    )
    assert all(db.get(task["id"])["is_priority"] for task in tasks)
    assert store.snapshot(key)["turn"]["status"] == "completed"


@pytest.mark.asyncio
async def test_twelve_independently_read_targets_can_be_updated_in_two_batches(
    action_items_empty,
):
    tasks = [db.create({"title": f"Requested batch task {i}"}) for i in range(12)]
    gateway = await NativeGateway().discover()
    get, update = (
        named(gateway, "action_item_get"),
        named(gateway, "action_item_update"),
    )
    key, turn = conversation("Mark all twelve requested tasks Priority")
    reads, writes = [], []
    for task in tasks:
        reads.extend(
            call(
                "call_mcp_tool",
                f"read-{task['id']}",
                key=get.key,
                arguments={"item_id": task["id"]},
            ).tool_calls
        )
        writes.extend(
            call(
                "call_mcp_tool",
                f"write-{task['id']}",
                key=update.key,
                arguments={
                    "item_id": task["id"],
                    "changes": {
                        "expected_revision": task["revision"],
                        "is_priority": True,
                    },
                },
            ).tool_calls
        )
    await run(
        gateway,
        key,
        turn,
        model=ScriptedModel(
            [
                AIMessage(content="", tool_calls=reads),
                AIMessage(content="", tool_calls=writes),
                AIMessage(content="All twelve marked Priority."),
            ]
        ),
    )
    assert all(db.get(task["id"])["is_priority"] for task in tasks)
    assert len(store.snapshot(key)["actions"]) == 24


@pytest.mark.asyncio
async def test_failed_native_read_does_not_grant_target_authority(action_items_empty):
    gateway = await NativeGateway().discover()
    get, update = (
        named(gateway, "action_item_get"),
        named(gateway, "action_item_update"),
    )
    key, turn = conversation()
    await run(
        gateway,
        key,
        turn,
        model=ScriptedModel(
            [
                call(
                    "call_mcp_tool",
                    "missing",
                    key=get.key,
                    arguments={"item_id": 99999999},
                ),
                call(
                    "call_mcp_tool",
                    "invalid",
                    key=update.key,
                    arguments={
                        "item_id": 99999999,
                        "changes": {"expected_revision": 1, "is_priority": True},
                    },
                ),
                AIMessage(content="The requested saved task could not be found."),
            ]
        ),
    )
    snapshot = store.snapshot(key)
    assert len(snapshot["actions"]) == 1
    assert snapshot["actions"][0]["status"] == "failed"
    assert db.list_items()["total"] == 0


@pytest.mark.asyncio
async def test_revision_conflict_can_reread_and_correct_without_ambiguous_retry(
    action_items_empty,
):
    task = db.create({"title": "Requested target"})
    gateway = await NativeGateway().discover()
    get, update = (
        named(gateway, "action_item_get"),
        named(gateway, "action_item_update"),
    )
    invoke = gateway.invoke
    changed = False

    async def concurrent_edit(tool, args):
        nonlocal changed
        if tool.name == "action_item_update" and not changed:
            changed = True
            db.update(
                task["id"], {"expected_revision": 1, "description": "New manual notes"}
            )
        return await invoke(tool, args)

    gateway.invoke = concurrent_edit
    key, turn = conversation()
    replies = []
    for revision in (1, 2):
        replies.extend(
            [
                call(
                    "call_mcp_tool",
                    f"read-{revision}",
                    key=get.key,
                    arguments={"item_id": task["id"]},
                ),
                call(
                    "call_mcp_tool",
                    f"write-{revision}",
                    key=update.key,
                    arguments={
                        "item_id": task["id"],
                        "changes": {"expected_revision": revision, "is_priority": True},
                    },
                ),
            ]
        )
    await run(
        gateway,
        key,
        turn,
        model=ScriptedModel(
            [*replies, AIMessage(content="Marked Priority using current state.")]
        ),
    )
    current = db.get(task["id"])
    assert current["revision"] == 3 and current["is_priority"]
    assert current["description"] == "New manual notes"
    snapshot = store.snapshot(key)
    assert snapshot["turn"]["status"] == "completed"
    assert sorted(a["status"] for a in snapshot["actions"]) == [
        "completed",
        "completed",
        "completed",
        "failed",
    ]
