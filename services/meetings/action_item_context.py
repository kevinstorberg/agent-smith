from __future__ import annotations

from copy import deepcopy
import json

from services.action_items.matching import digest
from services.action_items.proposal_contracts import (
    TASK_FIELDS,
    ActionItemCandidate,
    ActionItemContextTooLarge,
)

CATALOG_CHARS = 32_000
LOOKUP_HEADROOM = 20_000
LOOKUP_LIMIT = 20


def serialized_chars(value: object) -> int:
    return len(json.dumps(value, ensure_ascii=False, default=str))


class ActionItemContext:
    def __init__(self, base: dict, inventory: list[dict], *, limit: int) -> None:
        fields = TASK_FIELDS | {"id", "revision"}
        self.tasks: dict[int, dict] = {}
        for item in inventory:
            if (
                type(item.get("id")) is not int
                or item["id"] <= 0
                or type(item.get("revision")) is not int
                or item["revision"] <= 0
                or not isinstance(item.get("title"), str)
            ):
                raise ValueError(
                    "Task context requires positive IDs, revisions, and titles"
                )
            if item["id"] in self.tasks:
                raise ValueError("Task context requires unique IDs")
            task = deepcopy(
                {key: value for key, value in item.items() if key in fields}
            )
            if serialized_chars(task) > limit:
                raise ActionItemContextTooLarge(
                    "A saved task exceeds complete-comparison capacity"
                )
            self.tasks[item["id"]] = task
        self.limit = limit
        self.seen: set[int] = set()
        self.returned_chars = 0
        rows = list(self.tasks.values())
        self.data = {**base, "saved_action_items": rows, "inventory_complete": True}
        self.mode = "full"
        self.catalog = [
            {key: value for key, value in task.items() if key != "description"}
            for task in rows
        ]
        if serialized_chars(self.data) > limit:
            self.mode = "catalog"
            selected = list(self.catalog)
            if serialized_chars(selected) > CATALOG_CHARS:
                selected = selected[:LOOKUP_LIMIT]
            self.data = {
                **base,
                "saved_action_items": selected,
                "inventory_complete": False,
                "inventory_count": len(rows),
                "catalog_complete": len(selected) == len(rows),
                "details_available": True,
            }
            while selected and (
                serialized_chars(selected) > CATALOG_CHARS
                or serialized_chars(self.data) > limit - LOOKUP_HEADROOM
            ):
                selected.pop()
                self.data["catalog_complete"] = False
            if serialized_chars(self.data) > limit - LOOKUP_HEADROOM:
                raise ActionItemContextTooLarge(
                    "Meeting metadata and summary exceed analysis capacity"
                )
            if not self.data["catalog_complete"]:
                self.mode = "paged_catalog"
        self.input_chars = serialized_chars(self.data)
        self.lookup_chars = max(0, limit - self.input_chars - LOOKUP_HEADROOM)
        self.diagnostics = {
            "mode": self.mode,
            "inventory_count": len(rows),
            "completed_count": sum(task.get("status") == "completed" for task in rows),
            "input_characters": self.input_chars,
            "context_limit": limit,
            "inventory_hash": digest(rows),
        }

    def _response(self, value: dict) -> dict:
        size = serialized_chars(value)
        if self.returned_chars + size > self.lookup_chars:
            return {
                "error": "Task lookup context is full; request fewer tasks or omit unsupported updates"
            }
        self.returned_chars += size
        return value

    def read(self, task_ids: list[int]) -> dict:
        if (
            not isinstance(task_ids, list)
            or not 1 <= len(task_ids) <= LOOKUP_LIMIT
            or any(type(key) is not int or key <= 0 for key in task_ids)
            or len(set(task_ids)) != len(task_ids)
        ):
            raise ValueError("Read between one and twenty distinct positive task IDs")
        if any(key not in self.tasks for key in task_ids):
            return {"error": "Task IDs must come from the supplied catalog or search"}
        result = self._response({"items": [self.tasks[key] for key in task_ids]})
        if "items" in result:
            self.seen.update(task_ids)
        return result

    def search(self, query: str = "", offset: int = 0, limit: int = 10) -> dict:
        if not isinstance(query, str) or len(query) > 1000:
            raise ValueError("Task search requires at most 1000 characters")
        if (
            type(offset) is not int
            or offset < 0
            or type(limit) is not int
            or not 1 <= limit <= LOOKUP_LIMIT
        ):
            raise ValueError(
                "Task search requires a nonnegative offset and a limit from one to twenty"
            )
        terms = query.casefold().split()
        matches = [
            task
            for task in self.catalog
            if all(
                term
                in json.dumps(
                    self.tasks[task["id"]], ensure_ascii=False, default=str
                ).casefold()
                for term in terms
            )
        ]
        return self._response(
            {
                "items": matches[offset : offset + limit],
                "total": len(matches),
                "offset": offset,
                "has_more": offset + limit < len(matches),
            }
        )

    def validate_update(self, item: ActionItemCandidate) -> str | None:
        if (
            self.mode != "full"
            and item.action == "update"
            and item.target_id not in self.seen
        ):
            return "Read the full saved task with get_saved_action_items before proposing its update"
        return None
