import asyncio
import json
import time
from uuid import uuid4

import pytest
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

from services.assistant import store
from services.assistant.context import INPUT_BYTES, input_size, model_context
from services.assistant.graph import SYSTEM, TOOLS, run
from services.assistant.runtime import Runtime
from tests.test_assistant_gateway import NativeGateway, ScriptedModel, named
from tests.test_action_items import action_items_empty as action_items_empty


@pytest.mark.parametrize("count", [0, 1, 47, 500])
def test_history_loads_only_a_bounded_suffix_without_rewriting_archive(count):
    conversation = store.create()["id"]
    messages = [
        HumanMessage(content=f"Request {index}: " + "x" * 5000)
        for index in range(count)
    ]
    store.append(conversation, messages)
    started = time.monotonic()
    history, omitted = store.history(conversation)
    elapsed = time.monotonic() - started
    assert len(history) == min(count, 200)
    assert omitted == (count > 200)
    if count:
        assert history[-1].content == messages[-1].content
    assert len(store.snapshot(conversation)["messages"]) == count
    print(
        f"Bounded history: archive={count} messages, returned={len(history)}, seconds={elapsed:.4f}"
    )


def test_page_counts_only_visible_messages_and_keeps_old_cursor_stable():
    conversation = store.create()["id"]
    for index in range(25):
        store.append(
            conversation,
            [
                HumanMessage(content=f"Owner {index}"),
                AIMessage(
                    content="<reasoning>private reasoning</reasoning>Searching",
                    tool_calls=[{"id": f"call-{index}", "name": "fixture", "args": {}}],
                ),
                ToolMessage(
                    content="PRIVATE_TOOL_PAYLOAD" * 1000, tool_call_id=f"call-{index}"
                ),
                AIMessage(
                    content=f"<reasoning>private reasoning</reasoning>**Answer {index}**"
                ),
            ],
        )
    store.append(
        conversation, [HumanMessage(content="Confirmed MCP action receipt: INTERNAL")]
    )
    latest = store.snapshot(conversation, limit=20)
    assert len(latest["messages"]) == 20
    assert latest["page"]["total"] == 50
    assert latest["page"]["first"] == 31 and latest["page"]["last"] == 50
    assert "PRIVATE_TOOL_PAYLOAD" not in json.dumps(latest)
    assert "reasoning" not in json.dumps(latest)
    before = latest["page"]["before_id"]
    older = store.snapshot(conversation, limit=20, before_id=before)
    store.append(conversation, [HumanMessage(content="Newest appended request")])
    repeated = store.snapshot(conversation, limit=20, before_id=before)
    assert repeated["messages"] == older["messages"]
    assert repeated["page"]["total"] == 51
    assert repeated["page"]["first"] == 11 and repeated["page"]["last"] == 30
    earliest = store.snapshot(
        conversation, limit=20, before_id=older["page"]["before_id"]
    )
    assert len(earliest["messages"]) == 10 and earliest["page"]["before_id"] is None
    assert len(store.snapshot(conversation)["messages"]) == 102


@pytest.mark.asyncio
async def test_old_oversized_conversation_continues_with_bounded_prompt_and_one_mutation(
    action_items_empty,
):
    gateway = await NativeGateway().discover()
    conversation = store.create()["id"]
    history = []
    for index in range(80):
        history.extend(
            [
                HumanMessage(content=f"Archived request {index}"),
                AIMessage(
                    content="",
                    tool_calls=[
                        {
                            "id": f"old-{index}",
                            "name": "search_mcp_tools",
                            "args": {"query": "fixture"},
                        }
                    ],
                ),
                ToolMessage(
                    content="historical catalog " * 1000, tool_call_id=f"old-{index}"
                ),
                AIMessage(content="Earlier answer."),
            ]
        )
    store.append(conversation, history)
    archived = store.snapshot(conversation)["messages"]
    turn = str(uuid4())
    assert store.begin(conversation, turn, "Create one new item")
    tool = named(gateway, "action_item_create")

    class CheckingModel(ScriptedModel):
        async def ainvoke(self, messages):
            assert input_size(messages, TOOLS) <= INPUT_BYTES
            assert "Create one new item" in [message.content for message in messages]
            assert messages[0].type == "system" and messages[1].type == "human"
            return await super().ainvoke(messages)

    model = CheckingModel(
        [
            AIMessage(
                content="<reasoning>private</reasoning>",
                tool_calls=[
                    {
                        "id": "create-once",
                        "name": "call_mcp_tool",
                        "args": {
                            "key": tool.key,
                            "arguments": {"title": "Only once after trimming"},
                        },
                    }
                ],
            ),
            AIMessage(content="<reasoning>private</reasoning>**Created.**"),
        ]
    )
    await run(gateway, conversation, turn, model=model)
    state = store.snapshot(conversation)
    assert state["turn"]["status"] == "completed"
    assert state["messages"][: len(archived)] == archived
    assert state["messages"][-1]["data"]["content"] == "**Created.**"
    assert len(state["actions"]) == 1 and state["actions"][0]["status"] == "completed"
    assert not store.begin(conversation, turn, "Create one new item")
    page = store.snapshot(conversation, limit=20)
    owner = next(
        message for message in page["messages"] if message["data"].get("id") == turn
    )
    assert page["actions"][0]["message_id"] == owner["id"]


def test_protocol_repair_does_not_shift_pagination_ordinals():
    conversation = store.create()["id"]
    store.append(
        conversation,
        [
            HumanMessage(content="Old request"),
            AIMessage(
                content="",
                tool_calls=[{"id": "missing", "name": "fixture", "args": {}}],
            ),
            HumanMessage(content="Current request"),
        ],
    )
    before = store.snapshot(conversation, limit=20)
    messages, omitted = store.history(conversation)
    prompt = model_context(messages, SYSTEM, TOOLS, archive_omitted=omitted)
    assert any(
        isinstance(message, ToolMessage) and message.tool_call_id == "missing"
        for message in prompt
    )
    assert store.snapshot(conversation, limit=20)["messages"] == before["messages"]
    assert len(store.snapshot(conversation)["messages"]) == 3


@pytest.mark.asyncio
async def test_old_confirmation_applies_once_after_history_window_moves(monkeypatch):
    gateway = await NativeGateway().discover()
    conversation = store.create()["id"]
    turn = str(uuid4())
    store.begin(conversation, turn, "Create a room")
    tool = named(gateway, "chat_create")
    receipt = store.action(
        turn, "pending-room", tool, {"topic": "Still confirmed"}, True
    )
    store.finish(turn, "waiting_for_confirmation")
    store.append(
        conversation, [HumanMessage(content=f"Later {index}") for index in range(205)]
    )
    assert all(
        message.content != "Create a room" for message in store.history(conversation)[0]
    )
    assert store.context_receipts(conversation, str(uuid4()))[0]["id"] == receipt["id"]
    runtime = Runtime()

    async def existing(*args, **kwargs):
        return gateway

    monkeypatch.setattr(runtime, "gateway", existing)
    await runtime.apply(conversation, receipt["id"], True, "http://fixture/callback")
    await asyncio.gather(*runtime.tasks.values())
    assert store.snapshot(conversation)["actions"][0]["status"] == "completed"
    await runtime.apply(conversation, receipt["id"], True, "http://fixture/callback")
    assert not runtime.tasks
    await runtime.close()


@pytest.mark.asyncio
async def test_invalid_tool_arguments_can_be_corrected_without_replaying_a_mutation(
    action_items_empty,
):
    gateway = await NativeGateway().discover()
    conversation = store.create()["id"]
    turn = str(uuid4())
    store.begin(conversation, turn, "Create one item")
    tool = named(gateway, "action_item_create")
    model = ScriptedModel(
        [
            AIMessage(
                content="",
                tool_calls=[
                    {
                        "id": "invalid",
                        "name": "call_mcp_tool",
                        "args": {"key": tool.key, "arguments": {}},
                    }
                ],
            ),
            AIMessage(
                content="",
                tool_calls=[
                    {
                        "id": "corrected",
                        "name": "call_mcp_tool",
                        "args": {
                            "key": tool.key,
                            "arguments": {"title": "Corrected once"},
                        },
                    }
                ],
            ),
            AIMessage(content="Created."),
        ]
    )
    await run(gateway, conversation, turn, model=model)
    state = store.snapshot(conversation)
    assert state["turn"]["status"] == "completed"
    assert len(state["actions"]) == 1
    assert state["actions"][0]["call_id"] == "corrected"
    error = next(
        message["data"]["content"]
        for message in state["messages"]
        if message["type"] == "tool"
    )
    assert "Invalid arguments" in error
