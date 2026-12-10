import json

import pytest
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

from services.assistant.context import (
    ContextBudgetError,
    input_size,
    model_context,
    normalized_answer,
    visible_text,
)
from services.assistant.gateway import Capability, Gateway, Source
from services.assistant.privacy import bounded_result


@pytest.mark.parametrize(
    ("content", "expected"),
    [
        ("<reasoning>private</reasoning>**Done.**", "**Done.**"),
        ("A<reasoning>x</reasoning>B<think>y</think>C", "ABC"),
        ("Ready.<reasoning>unfinished", "Ready."),
        ("<reasoning>outer<think>inner</think>outer</reasoning>Final", "Final"),
        ("<REASONING mode='low'>hidden</REASONING>Answer", "Answer"),
        (
            [
                {"type": "reasoning", "text": "private"},
                {"type": "text", "text": "Visible"},
            ],
            "Visible",
        ),
        (
            [
                {"type": "thinking", "thinking": "private"},
                {"type": "output_text", "text": "Visible"},
            ],
            "Visible",
        ),
        (
            "- **One**\n- Two\n\n```python\nx = 1\n```",
            "- **One**\n- Two\n\n```python\nx = 1\n```",
        ),
    ],
)
def test_answer_projection_hides_reasoning_and_preserves_markdown(content, expected):
    assert visible_text(content) == expected


def test_answer_normalization_preserves_tool_calls_and_usage():
    message = AIMessage(
        content="<reasoning>private</reasoning>Searching.",
        tool_calls=[
            {
                "id": "one",
                "name": "search_mcp_tools",
                "args": {"query": "action_item_proposal"},
            }
        ],
        usage_metadata={"input_tokens": 10, "output_tokens": 2, "total_tokens": 12},
        additional_kwargs={"reasoning_content": "private"},
    )
    result = normalized_answer(message)
    assert result.content == "Searching."
    assert result.tool_calls == message.tool_calls
    assert result.usage_metadata == message.usage_metadata
    assert result.additional_kwargs == {}
    assert "private" in message.content


@pytest.mark.parametrize(
    "text", ['quote"\\' * 5000, "東京🙂" * 5000], ids=["escaped", "unicode"]
)
def test_large_results_remain_valid_bounded_json(text):
    encoded = bounded_result({"large": text}, 2000)
    assert len(encoded.encode("utf-8")) <= 2000
    assert json.loads(encoded)["truncated"] is True
    assert "narrower query" in json.loads(encoded)["message"]


def test_tool_search_prioritizes_names_without_serializing_large_schemas():
    gateway = Gateway()
    source = Source("native", "action-items", {}, "fixture", None)
    correct = Capability(
        "proposal",
        source,
        "action_item_proposal_list",
        "List proposed action items.",
        {"type": "object"},
    )
    unrelated = Capability(
        "teams",
        Source("teams", "microsoft_teams", {}, "fixture", None),
        "list-mail-rules",
        "Rules and action items in proposals.",
        {"description": "x" * 50000},
    )
    gateway.tools = {tool.key: tool for tool in [unrelated, correct]}
    for query in [
        "action_item_proposal",
        "action item proposals",
        "ACTION_ITEM_PROPOSAL_LIST",
    ]:
        result = gateway.search(query)
        assert result["tools"][0]["key"] == "proposal"
        assert len(json.dumps(result)) < 2000
        assert "inputSchema" not in result["tools"][0]
    assert gateway.describe("proposal")["inputSchema"] == correct.schema
    with pytest.raises(ValueError, match="too large"):
        gateway.describe("teams")
    assert gateway.search("zzzznonexistent")["tools"] == []
    with pytest.raises(ValueError, match="Search"):
        gateway.search(" ")


def test_window_keeps_latest_owner_and_whole_call_result_groups_without_mutation():
    messages = []
    for index in range(20):
        messages.extend(
            [
                HumanMessage(content=f"Old {index}"),
                AIMessage(
                    content="",
                    tool_calls=[
                        {"id": str(index), "name": "fixture", "args": {"value": index}}
                    ],
                ),
                ToolMessage(content="東京" * 2000, tool_call_id=str(index)),
                AIMessage(content="Finished."),
            ]
        )
    messages.extend(
        [
            HumanMessage(content="Latest owner instruction"),
            AIMessage(
                content="<reasoning>hidden</reasoning>",
                tool_calls=[
                    {"id": "current", "name": "fixture", "args": {"value": 99}}
                ],
            ),
            ToolMessage(content="Current result", tool_call_id="current"),
        ]
    )
    original = [message.model_dump() for message in messages]
    result = model_context(
        messages, "system", [], [{"id": "saved", "status": "completed"}], budget=12000
    )
    assert input_size(result, []) <= 12000
    assert result[0].type == "system" and result[1].type == "human"
    assert "Latest owner instruction" in [message.content for message in result]
    assert "saved" in result[0].content and "omitted" in result[0].content
    assert result[-2].tool_calls[0]["id"] == result[-1].tool_call_id == "current"
    for index, message in enumerate(result):
        if isinstance(message, AIMessage) and message.tool_calls:
            assert [
                m.tool_call_id
                for m in result[index + 1 : index + 1 + len(message.tool_calls)]
            ] == [call["id"] for call in message.tool_calls]
    assert [message.model_dump() for message in messages] == original


def test_missing_results_are_repaired_ephemerally_and_orphans_excluded():
    messages = [
        ToolMessage(content="Orphan", tool_call_id="orphan"),
        HumanMessage(content="Earlier request"),
        AIMessage(
            content="", tool_calls=[{"id": "missing", "name": "fixture", "args": {}}]
        ),
        HumanMessage(content="New owner request"),
    ]
    result = model_context(messages, "system", [])
    assert result[1].type == "human"
    assert not any(message.content == "Orphan" for message in result)
    repaired = next(message for message in result if isinstance(message, ToolMessage))
    assert repaired.tool_call_id == "missing" and "not executed" in repaired.content
    assert len(messages) == 4


def test_required_unicode_request_is_budgeted_in_bytes_with_specific_failure():
    with pytest.raises(ContextBudgetError, match="too large"):
        model_context([HumanMessage(content="🙂" * 1000)], "system", [], budget=2000)


def test_selected_schema_survives_the_model_window_whole_above_preview_limit():
    schema = {
        "inputSchema": {
            "type": "object",
            "properties": {
                "body": {"type": "string", "description": "field context " * 1000}
            },
        }
    }
    content = json.dumps(schema)
    messages = [
        HumanMessage(content="Use this tool"),
        AIMessage(
            content="",
            tool_calls=[
                {"id": "schema", "name": "get_mcp_tool", "args": {"key": "selected"}}
            ],
        ),
        ToolMessage(content=content, tool_call_id="schema", name="get_mcp_tool"),
    ]
    prompt = model_context(messages, "system", [])
    assert prompt[-1].content == content
    assert json.loads(prompt[-1].content) == schema


@pytest.mark.parametrize("status", ["completed", "uncertain"])
def test_interrupted_calls_keep_authoritative_receipts_in_short_conversations(status):
    messages = [
        HumanMessage(content="Create one item"),
        AIMessage(
            content="",
            tool_calls=[
                {
                    "id": "interrupted",
                    "name": "call_mcp_tool",
                    "args": {"key": "create", "arguments": {"title": "Only once"}},
                }
            ],
        ),
        HumanMessage(content="What happened?"),
    ]
    receipt = {"id": "durable-outcome", "name": "Create item", "status": status}
    prompt = model_context(messages, "system", [], [receipt])
    assert "durable-outcome" in prompt[0].content
    assert status in prompt[0].content
    assert "omitted automatically" not in prompt[0].content
    assert any(
        isinstance(message, ToolMessage) and message.tool_call_id == "interrupted"
        for message in prompt
    )


@pytest.mark.parametrize(
    "value",
    [None, 4, {}, [], "x" * 501],
    ids=["null", "number", "object", "array", "oversized"],
)
def test_malformed_discovery_arguments_return_recoverable_validation_errors(value):
    gateway = Gateway()
    with pytest.raises(ValueError):
        gateway.search(value)
    with pytest.raises(ValueError):
        gateway.describe(value)
    with pytest.raises(ValueError):
        gateway.prepare(value, {}, "fixture")
