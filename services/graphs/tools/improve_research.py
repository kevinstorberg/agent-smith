from __future__ import annotations

import hashlib
import json
from datetime import datetime
from functools import wraps
from threading import RLock
from uuid import UUID

from langchain_core.tools import tool

PAGE_CHARACTERS = 12_000
RESEARCH_CALLS = 12
RESEARCH_CHARACTERS = 64_000


class ResearchReadRejected(ValueError):
    pass


class ResearchSession:
    def __init__(self, project: str | None, since: datetime, before: datetime):
        if project is not None and (
            not isinstance(project, str) or not project.strip() or len(project) > 200
        ):
            raise ValueError(
                "project must be nonblank text up to 200 characters or None"
            )
        if (
            any(
                not isinstance(value, datetime) or value.utcoffset() is None
                for value in (since, before)
            )
            or since > before
        ):
            raise ValueError(
                "Research requires ordered timezone-aware lookback boundaries"
            )
        self.project = project
        self.since = since
        self.before = before
        self.calls = 0
        self.characters = 0
        self.lock = RLock()
        self.documents: dict[tuple[str, str], str] = {}

    def tool(self, function):
        @wraps(function)
        def bounded(*args, **kwargs):
            with self.lock:
                if (
                    self.calls >= RESEARCH_CALLS
                    or self.characters >= RESEARCH_CHARACTERS
                ):
                    return json.dumps(
                        {
                            "error": "Research budget reached; conclude using captured evidence or file your single proposal."
                        }
                    )
                self.calls += 1
                try:
                    result = function(*args, **kwargs)
                except ResearchReadRejected as error:
                    result = {"error": str(error)}
                text = json.dumps(result, default=str, ensure_ascii=False)
                if self.characters + len(text) > RESEARCH_CHARACTERS:
                    return json.dumps(
                        {
                            "error": "Research text budget reached; conclude using captured evidence or file your single proposal."
                        }
                    )
                self.characters += len(text)
                return text

        result = tool(bounded)
        result.handle_validation_error = (
            "Read rejected: check the tool's argument types and limits."
        )
        return result

    def page(
        self, source: str, identifier: str, load, offset: int, revision: str
    ) -> dict:
        if type(offset) is not int or offset < 0:
            raise ResearchReadRejected("offset must be a nonnegative integer")
        key = (source, str(identifier))
        if offset and (key not in self.documents or not revision):
            raise ResearchReadRejected(
                "Start at offset 0, then pass the returned revision for continuation"
            )
        if key not in self.documents:
            self.documents[key] = load()
        text = self.documents[key]
        digest = hashlib.sha256(text.encode()).hexdigest()
        if revision and revision != digest:
            raise ResearchReadRejected(
                "Source revision differs; restart this document at offset 0"
            )
        if offset > len(text):
            raise ResearchReadRejected("offset exceeds the document length")
        size = min(
            PAGE_CHARACTERS, max(0, RESEARCH_CHARACTERS - self.characters - 1000)
        )
        if size == 0:
            raise ResearchReadRejected(
                "Research text budget reached; conclude from captured evidence"
            )
        end = min(len(text), offset + size)
        return {
            "source": source,
            "id": str(identifier),
            "text": text[offset:end],
            "offset": offset,
            "next_offset": end if end < len(text) else None,
            "total_characters": len(text),
            "revision": digest,
            "snapshot": True,
        }


def _pagination(limit: int, offset: int) -> None:
    if (
        type(limit) is not int
        or not 1 <= limit <= 20
        or type(offset) is not int
        or not 0 <= offset <= 10_000
    ):
        raise ResearchReadRejected("Use limit 1-20 and offset 0-10000")


def _page_rows(rows: list[dict], limit: int, offset: int) -> dict:
    _pagination(limit, offset)
    return {
        "items": rows[offset : offset + limit],
        "has_more": offset + limit < len(rows),
        "next_offset": offset + limit if offset + limit < len(rows) else None,
    }


def build_research_tools(session: ResearchSession) -> list:
    @session.tool
    def recent_plans(query: str = "", limit: int = 5, offset: int = 0) -> dict:
        """Page recent draft plan metadata, optionally matching words in title/body; use get_plan to read plans and reviews."""
        from services.api.models.plan import PlanModel

        _pagination(limit, offset)
        if (
            not isinstance(query, str)
            or len(query) > 1000
            or query
            and not query.strip()
            or len(query.split()) > 10
        ):
            raise ResearchReadRejected(
                "query must contain at most 1000 characters and 10 words"
            )
        return PlanModel.recent_drafts(
            project=session.project,
            since=session.since,
            before=session.before,
            query=query,
            limit=limit,
            offset=offset,
        )

    @session.tool
    def get_plan(plan_id: int, offset: int = 0, revision: str = "") -> dict:
        """Read exact pages of one recent draft plus all second-opinion reviews; continue with next_offset and revision."""
        from psycopg2.extras import RealDictCursor
        from services.db import get_connection

        if type(plan_id) is not int or plan_id < 1:
            raise ResearchReadRejected("plan_id must be a positive integer")

        def load():
            with (
                get_connection() as conn,
                conn.cursor(cursor_factory=RealDictCursor) as cur,
            ):
                cur.execute("SET LOCAL statement_timeout='5s'")
                cur.execute(
                    "SELECT p.*, COALESCE((SELECT json_agg(f.body ORDER BY f.created_at,f.id) "
                    "FROM plan_feedback f WHERE f.plan_id=p.id),'[]') AS reviews "
                    "FROM plans p WHERE p.id=%s AND p.status='draft' "
                    "AND COALESCE(p.updated_at,p.created_at) BETWEEN %s AND %s "
                    "AND (%s IS NULL OR p.project=%s)",
                    (
                        plan_id,
                        session.since,
                        session.before,
                        session.project,
                        session.project,
                    ),
                )
                row = cur.fetchone()
            if row is None:
                raise ResearchReadRejected(
                    "No draft plan in this scope/window; refresh recent_plans"
                )
            text = f"# {row['title']}\n{row['body']}"
            for review in row["reviews"]:
                text += f"\n\n## Second-opinion review\n{review}"
            return text

        return session.page("plan", str(plan_id), load, offset, revision)

    @session.tool
    def search_memories(query: str, limit: int = 5) -> dict:
        """Search at most 50 semantic candidates, returning recent memory excerpts; coverage is not exhaustive; get_memory reads full pages."""
        from services.memory.db import search
        from services.memory.backends import metadata_datetime

        _pagination(limit, 0)
        if not isinstance(query, str) or not query.strip() or len(query) > 1000:
            raise ResearchReadRejected("query must contain 1-1000 nonblank characters")
        candidates = search(query, repo=session.project, limit=50, record_access=False)
        selected = [
            row
            for row in candidates
            if row.get("updated_at") or row.get("created_at")
            if session.since
            <= metadata_datetime(
                row.get("updated_at") or row["created_at"], "changed_at"
            )
            <= session.before
        ][:limit]
        return {
            "items": [
                {
                    "id": row["id"],
                    "excerpt": row["content"][:1000],
                    "total_characters": len(row["content"]),
                    "repo": row.get("repo"),
                }
                for row in selected
            ],
            "coverage": "recent matches among at most 50 semantic candidates, not exhaustive",
        }

    @session.tool
    def get_memory(memory_id: str, offset: int = 0, revision: str = "") -> dict:
        """Read exact pages of a recent memory snapshot; continue with next_offset and revision."""
        from services.memory.db import get
        from services.memory.backends import metadata_datetime

        try:
            memory_id = str(UUID(memory_id))
        except (ValueError, TypeError, AttributeError):
            raise ResearchReadRejected("memory_id must be a UUID") from None

        def load():
            row = get(memory_id, record_access=False)
            if row is None or session.project and row.get("repo") != session.project:
                raise ResearchReadRejected("No memory in this scope")
            changed = row.get("updated_at") or row.get("created_at")
            if (
                not changed
                or not session.since
                <= metadata_datetime(changed, "changed_at")
                <= session.before
            ):
                raise ResearchReadRejected(
                    "Memory is outside the captured lookback window"
                )
            return row["content"]

        return session.page("memory", memory_id, load, offset, revision)

    @session.tool
    def list_harness_items(item_type: str, limit: int = 20, offset: int = 0) -> dict:
        """Page current rules, skills or hooks metadata; read a selected item with get_harness_item before editing it."""
        from services.api.models.shared.harness import list_items_summary

        _pagination(limit, offset)
        if item_type not in ("rule", "skill", "hook"):
            raise ResearchReadRejected("item_type must be rule, skill, or hook")
        rows = list_items_summary(item_type, project=session.project)
        return _page_rows(
            [
                {k: row[k] for k in ("name", "project", "enabled", "version")}
                for row in rows
            ],
            limit,
            offset,
        )

    @session.tool
    def get_harness_item(
        item_type: str,
        name: str,
        project: str | None = None,
        offset: int = 0,
        revision: str = "",
    ) -> dict:
        """Read exact pages of a current item; pass its project from list_harness_items, or omit for shared items."""
        from services.api.models.shared.harness import get_item

        if item_type not in ("rule", "skill", "hook"):
            raise ResearchReadRejected("item_type must be rule, skill, or hook")
        if not isinstance(name, str) or not name.strip() or len(name) > 200:
            raise ResearchReadRejected("name must contain 1-200 nonblank characters")
        if session.project and project not in (None, session.project):
            raise ResearchReadRejected("Harness project is outside this research scope")

        def load():
            row = get_item(item_type, name, project=project)
            if row is None:
                raise ResearchReadRejected("Harness item not found")
            return row["content"]["body"]

        result = session.page(
            item_type, json.dumps([project, name]), load, offset, revision
        )
        return {**result, "name": name, "project": project}

    @session.tool
    def list_background_jobs(limit: int = 20, offset: int = 0) -> dict:
        """Page background job metadata; fetch one definition through get_background_job before proposing an update."""
        from services.jobs.models.job import list_jobs

        _pagination(limit, offset)
        rows, total = list_jobs(limit=limit, offset=offset)
        return {
            "items": [
                {k: row[k] for k in ("id", "name", "schedule_enabled")} for row in rows
            ],
            "has_more": offset + len(rows) < total,
            "next_offset": offset + len(rows) if offset + len(rows) < total else None,
        }

    @session.tool
    def get_background_job(job_id: int, offset: int = 0, revision: str = "") -> dict:
        """Read exact pages of one background job definition."""
        from services.jobs.models.job import get_job

        if type(job_id) is not int or job_id < 1:
            raise ResearchReadRejected("job_id must be a positive integer")

        def load():
            row = get_job(job_id)
            if row is None:
                raise ResearchReadRejected("Background job not found")
            return json.dumps(
                {
                    k: row[k]
                    for k in (
                        "name",
                        "description",
                        "schedule_config",
                        "input_params",
                        "version",
                    )
                },
                default=str,
            )

        return session.page("job", str(job_id), load, offset, revision)

    return [
        recent_plans,
        get_plan,
        search_memories,
        get_memory,
        list_harness_items,
        get_harness_item,
        list_background_jobs,
        get_background_job,
    ]
