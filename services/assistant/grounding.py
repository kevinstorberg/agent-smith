from __future__ import annotations


def native_action_items(tool) -> bool:
    return bool(
        tool.source.native and tool.source.native.name.split(" - ")[0] == "action-items"
    )


def require_current_read(tool, args: dict, reads: dict) -> None:
    if not native_action_items(tool):
        return
    if tool.name == "action_item_update":
        observed = reads.get(f"task:{args['item_id']}")
        if observed is None or observed != args["changes"]["expected_revision"]:
            raise ValueError(
                "Read this saved task with action_item_get in the current request before updating its current revision; historical task IDs do not identify a requested proposal."
            )
    elif (
        tool.name == "action_item_proposal_approve"
        and f"proposal:{args['proposal_id']}" not in reads
    ):
        raise ValueError(
            "Read this proposal with action_item_proposal_get in the current request before approving it; a proposal ID is not a saved task ID."
        )


def record_read(tool, args: dict, result: dict, reads: dict) -> None:
    if not native_action_items(tool):
        return
    read = {
        "action_item_get": ("task", "item_id"),
        "action_item_proposal_get": ("proposal", "proposal_id"),
    }.get(tool.name)
    if read is None:
        if tool.name == "action_item_update":
            reads.pop(f"task:{args['item_id']}", None)
        elif tool.name == "action_item_proposal_approve":
            reads.pop(f"proposal:{args['proposal_id']}", None)
            value = result.get("result")
            if isinstance(value, dict):
                applied = value.get("applied_ref") or {}
                reads.pop(f"task:{applied.get('action_item_id')}", None)
        return
    kind, argument = read
    key = f"{kind}:{args[argument]}"
    reads.pop(key, None)
    value = result.get("result")
    if (
        result.get("status") != "completed"
        or not isinstance(value, dict)
        or type(value.get("id")) is not int
        or value["id"] != args[argument]
    ):
        return
    if kind == "task":
        revision = value.get("revision")
        if type(revision) is int and revision > 0:
            reads[key] = revision
    elif value.get("status") == "pending":
        reads[key] = True
