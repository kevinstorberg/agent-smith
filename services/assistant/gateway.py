from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass
import hashlib
import json
import os
import re
from pathlib import Path
from urllib.parse import urlparse

import jsonschema
from mcp import ClientSession, StdioServerParameters
from mcp.client.sse import sse_client
from mcp.client.stdio import stdio_client, get_default_environment
from mcp.client.streamable_http import streamablehttp_client
from mcp.types import Implementation

from scripts.shared.env import expand_env, env_references
from scripts.shared.agents import AGENT_TARGETS
from scripts.shared.claude_repo_scope import resolve_repo
from scripts.shared.paths import REPO_ROOT
from scripts.shared.mcp_utils import _local_tool_environment, unusable_env_references
from services.assistant.oauth import auth_provider
from services.assistant.privacy import sanitize, require_private_input
from services.assistant.outcomes import NotAppliedError, native_failure
from services.config import DASHBOARD_PORT, DEVICE_NAME
from services.api.models.shared.sync import resolve_sync_targets
from services.mcp_registry import native_servers
from services.mcp_contracts import ContractMCP


def fingerprint(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, default=str).encode()
    ).hexdigest()


def _search_words(value):
    words = set(re.findall(r"\w+", value.casefold().replace("_", " ")))
    return words | {word[:-1] for word in words if len(word) > 3 and word.endswith("s")}


def source_enabled(record, device, roots):
    targets = {
        target
        for agent in AGENT_TARGETS
        for target in resolve_sync_targets(record, agent, device)
    }
    return any(
        target == "*" or Path(target).expanduser().resolve() in roots
        for target in targets
    )


def unpack(result):
    if isinstance(result, tuple):
        return result[1]
    if hasattr(result, "isError") and result.isError:
        raise ValueError(
            "MCP tool reported an error; inspect its current state before trying again."
        )
    if getattr(result, "structuredContent", None) is not None:
        return result.structuredContent
    blocks = getattr(result, "content", result)
    values = [getattr(block, "text", "") for block in blocks]
    if len(values) == 1:
        try:
            return json.loads(values[0])
        except (ValueError, TypeError):
            return values[0]
    return values


@dataclass
class Source:
    key: str
    name: str
    config: dict
    fingerprint: str
    native: object | None


@dataclass
class Capability:
    key: str
    source: Source
    name: str
    description: str
    schema: dict

    def view(self):
        schema = json.loads(json.dumps(self.schema))
        if self.name in ("chat_post", "news_feed_post") and self.source.native:
            schema.get("properties", {}).pop("agent", None)
            schema["required"] = [
                key for key in schema.get("required", []) if key != "agent"
            ]
        return sanitize(
            {
                "key": self.key,
                "server": self.source.name,
                "name": self.name,
                "description": self.description,
                "inputSchema": schema,
            }
        )


class Gateway:
    def __init__(
        self, callback_url="http://127.0.0.1:7654/api/assistant/oauth/callback"
    ):
        self.session_locks = {}
        self.callback_url = callback_url
        self.sources = {}
        self.tools = {}
        self.statuses = []

    async def read_sources(self):
        native = native_servers()
        records = unpack(
            await native["harness"].call_tool(
                "harness_list", {"item_type": "tool", "project": "agent-smith"}
            )
        )
        if isinstance(records, dict) and set(records) == {"result"}:
            records = records["result"]
        if not isinstance(records, list) or not all(
            isinstance(row, dict) for row in records
        ):
            raise ValueError("Harness MCP returned an invalid tool catalog.")
        sources = {}
        scope = resolve_repo(str(REPO_ROOT), (Path(REPO_ROOT.anchor),))
        roots = {REPO_ROOT}
        if scope:
            roots.add(Path(scope["canonical_root"]))
        for row in records:
            if not source_enabled(row, DEVICE_NAME, roots):
                continue
            config = row.get("content", {}).get("metadata", {})
            references = env_references(config)
            if references:
                try:
                    environ = _local_tool_environment(config)
                except (OSError, ValueError):
                    environ = {}
                resolved_environment = {name: environ.get(name) for name in references}
            else:
                resolved_environment = {}
            missing_environment = any(
                not value for value in resolved_environment.values()
            )
            digest = fingerprint(
                {
                    "id": row["id"],
                    "version": row["version"],
                    "config": config,
                    "scopes": row["configs"],
                    "environment": resolved_environment,
                }
            )
            key = str(row["id"])
            local = None
            try:
                url = urlparse(config.get("url", ""))
                is_local = url.hostname in (
                    "localhost",
                    "127.0.0.1",
                    "::1",
                ) and url.port == int(DASHBOARD_PORT)
            except ValueError:
                is_local = False
            if not missing_environment and is_local:
                candidate = native.get(url.path.strip("/").removeprefix("mcp/"))
                if candidate and candidate.settings.auth is None:
                    local = candidate
            sources[key] = Source(key, row["name"], config, digest, local)
        return sources

    @asynccontextmanager
    async def session(self, source, flow=None):
        lock = self.session_locks.setdefault(source.fingerprint, asyncio.Lock())
        async with lock:
            async with self._session(source, flow) as client:
                yield client

    @asynccontextmanager
    async def _session(self, source, flow=None):
        raw = source.config
        environ = _local_tool_environment(raw)
        missing = unusable_env_references(raw, environ, {})
        if missing:
            raise ValueError(
                "Missing device environment settings: " + ", ".join(missing)
            )
        config = expand_env(raw, environ)
        if config.get("url"):
            allowed = {"url", "type", "transport", "headers", "description"}
            if set(config) - allowed:
                raise ValueError(
                    "Unsupported MCP configuration fields; review server settings."
                )
            auth = auth_provider(
                config["url"], source.fingerprint, self.callback_url, flow
            )
            transport = config.get("type", config.get("transport", "http"))
            factory = sse_client if transport == "sse" else streamablehttp_client
            if transport not in ("http", "streamable-http", "streamable_http", "sse"):
                raise ValueError("Unsupported MCP transport.")
            async with factory(
                config["url"], headers=config.get("headers"), auth=auth
            ) as streams:
                async with ClientSession(
                    streams[0],
                    streams[1],
                    client_info=Implementation(name="smith", version="1"),
                ) as client:
                    await client.initialize()
                    try:
                        yield client
                    finally:
                        if auth:
                            auth.context.storage.save_context(auth.context)
        elif config.get("command"):
            if set(config) - {
                "command",
                "args",
                "env",
                "type",
                "transport",
                "description",
                "cwd",
            }:
                raise ValueError("Unsupported stdio MCP configuration fields.")
            if config.get("type", "stdio") != "stdio":
                raise ValueError("Command-based MCP servers must use stdio.")
            params = StdioServerParameters(
                command=config["command"],
                args=config.get("args", []),
                env={**get_default_environment(), **config.get("env", {})},
                cwd=config.get("cwd"),
            )
            # External stderr can contain credentials; never relay it into application logs.
            with open(os.devnull, "w") as errors:
                async with stdio_client(params, errlog=errors) as streams:
                    async with ClientSession(
                        *streams, client_info=Implementation(name="smith", version="1")
                    ) as client:
                        await client.initialize()
                        yield client
        else:
            raise ValueError("MCP server needs a URL or command.")

    async def discover(self):
        self.sources = await self.read_sources()
        self.tools = {}
        self.statuses = []
        semaphore = asyncio.Semaphore(4)

        async def collect(source):
            async with semaphore:
                try:
                    async with asyncio.timeout(10):
                        if source.native:
                            tools = await source.native.list_tools()
                        else:
                            async with self.session(source) as client:
                                tools = []
                                cursor = None
                                for _ in range(20):
                                    page = await client.list_tools(cursor=cursor)
                                    tools.extend(page.tools)
                                    cursor = page.nextCursor
                                    if not cursor:
                                        break
                                else:
                                    raise ValueError(
                                        "Tool listing exceeded its page limit; narrow the MCP server configuration."
                                    )
                    for tool in tools:
                        key = (
                            "tool_"
                            + fingerprint(
                                [
                                    source.key,
                                    source.fingerprint,
                                    tool.name,
                                    tool.inputSchema,
                                ]
                            )[:24]
                        )
                        self.tools[key] = Capability(
                            key,
                            source,
                            tool.name,
                            (tool.description or "")[:4000],
                            tool.inputSchema,
                        )
                    status = "ready"
                except Exception:
                    status = "unavailable — check configuration or connect"
                self.statuses.append(
                    {"key": source.key, "name": source.name, "status": status}
                )

        await asyncio.gather(*(collect(source) for source in self.sources.values()))
        self.statuses.sort(key=lambda row: row["name"].casefold())
        return self

    def search(self, query):
        if not isinstance(query, str) or len(query) > 500:
            raise ValueError("Use a tool search string within 500 characters.")
        words = _search_words(query)
        if not words:
            raise ValueError("Search for a tool name or capability.")

        def score(tool):
            name = _search_words(tool.name)
            text = _search_words(tool.description + " " + tool.source.name)
            return (
                (100 if words <= name else 0)
                + 10 * len(words & name)
                + len(words & text)
            )

        ranked = sorted(
            self.tools.values(), key=lambda tool: (-score(tool), tool.name, tool.key)
        )
        return {
            "tools": [
                {
                    "key": tool.key,
                    "server": tool.source.name,
                    "name": tool.name,
                    "description": tool.description[:240],
                }
                for tool in ranked
                if score(tool) > 0
            ][:8],
            "message": "Use get_mcp_tool with the selected key for its exact input schema before calling it.",
        }

    def describe(self, key):
        if not isinstance(key, str) or key not in self.tools:
            raise ValueError("Unknown or changed tool; search again.")
        result = self.tools[key].view()
        if len(json.dumps(result, ensure_ascii=False).encode("utf-8")) > 20000:
            raise ValueError(
                "This tool's schema is too large for the assistant; use its MCP server directly."
            )
        return result

    def prepare(self, key, arguments, request_id):
        if not isinstance(key, str) or key not in self.tools:
            raise ValueError("Unknown or changed tool; search again.")
        tool = self.tools[key]
        if not isinstance(arguments, dict) or len(json.dumps(arguments)) > 40000:
            raise ValueError(
                "Tool arguments must be an object within 40000 characters."
            )
        require_private_input(arguments)
        args = dict(arguments)
        if tool.source.native and tool.name in ("chat_post", "news_feed_post"):
            if "agent" in args:
                raise ValueError("The assistant posts only as smith; omit agent.")
            args["agent"] = "smith"
        if "request_id" in tool.schema.get("properties", {}) and not args.get(
            "request_id"
        ):
            args["request_id"] = request_id

        def check_refs(value):
            if isinstance(value, dict):
                if "$ref" in value and not value["$ref"].startswith("#/"):
                    raise ValueError("Remote schema references are unsupported.")
                for child in value.values():
                    check_refs(child)
            elif isinstance(value, list):
                for child in value:
                    check_refs(child)

        check_refs(tool.schema)
        try:
            jsonschema.Draft202012Validator(tool.schema).validate(args)
        except jsonschema.ValidationError as error:
            field = ".".join(str(part) for part in error.absolute_path) or "(root)"
            raise ValueError(
                f"Invalid arguments for {tool.name}: {field} violates {error.validator}. Fetch the schema and correct the arguments."
            ) from None
        if isinstance(tool.source.native, ContractMCP):
            try:
                tool.source.native.validate_arguments(tool.name, args)
            except ValueError as error:
                raise ValueError(
                    f"Invalid arguments for {tool.name}; nothing was executed. {sanitize(str(error))}"
                ) from None
        return tool, args

    def needs_confirmation(self, tool, confirm_all=False):
        if not tool.source.native:
            return True
        server = tool.source.native.name.split(" - ")[0]
        safe_reads = {
            "memory": {"memory_search", "memory_list"},
            "plans": {"get", "search"},
            "profiles": {
                "profile_list",
                "profile_get",
                "profile_topic_list",
                "profile_topic_get",
            },
            "meetings": {
                "meeting_list",
                "meeting_get",
                "meeting_search",
                "meeting_sync_status",
            },
            "evals": {"eval_suite_list", "eval_suite_get"},
            "jobs": {"job_list", "job_get", "job_list_executions"},
            "harness": {"harness_list", "harness_get"},
            "chat": {"chat_read", "chat_list"},
            "news-feed": {"news_feed_read"},
            "action-items": {
                "action_item_list",
                "action_item_get",
                "action_item_project_list",
                "action_item_queue_list",
                "action_item_epic_list",
                "action_item_proposal_list",
                "action_item_proposal_get",
            },
        }
        safe_writes = {
            "chat": {"chat_create", "chat_close", "chat_post"},
            "news-feed": {"news_feed_post"},
            "action-items": {
                "action_item_create",
                "action_item_update",
                "action_item_move",
                "action_item_project_create",
                "action_item_queue_move",
                "action_item_epic_create",
                "action_item_epic_rename",
                "action_item_set_epic",
                "action_item_proposal_approve",
                "action_item_proposal_reject",
            },
        }
        return tool.name not in safe_reads.get(server, set()) and (
            confirm_all or tool.name not in safe_writes.get(server, set())
        )

    async def invoke(self, tool, args):
        async with asyncio.timeout(45):
            try:
                fresh = (await self.read_sources()).get(tool.source.key)
            except Exception:
                raise NotAppliedError(
                    "configuration_unavailable",
                    "MCP configuration could not be verified; nothing was executed. Refresh tools before trying again.",
                ) from None
            if fresh is None or fresh.fingerprint != tool.source.fingerprint:
                raise NotAppliedError(
                    "configuration_changed",
                    "MCP configuration changed; nothing was executed. Refresh tools and start a new request.",
                )
            if tool.source.native:
                try:
                    return sanitize(
                        unpack(await tool.source.native.call_tool(tool.name, args))
                    )
                except Exception as error:
                    failure = native_failure(tool, error)
                    if failure:
                        raise failure from None
                    raise
            async with self.session(tool.source) as client:
                return sanitize(unpack(await client.call_tool(tool.name, args)))
