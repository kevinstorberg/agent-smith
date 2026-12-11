from __future__ import annotations

import asyncio
import time

from langchain_core.messages import HumanMessage

from services.assistant import store
from services.assistant.gateway import Gateway
from services.assistant.graph import execute_action, run
from services.assistant.oauth import ConnectionFlow
from services.assistant.privacy import bounded_result
from services.assistant.outcomes import UNCERTAIN


class Runtime:
    def __init__(self):
        self.tasks = {}
        self.flows = {}
        self.catalog = None
        self.catalog_at = 0
        self.lock = asyncio.Lock()
        self.session_locks = {}

    async def gateway(self, callback_url, refresh=False):
        async with self.lock:
            if (
                refresh
                or self.catalog is None
                or time.monotonic() - self.catalog_at > 60
            ):
                gateway = Gateway(callback_url)
                gateway.session_locks = self.session_locks
                self.catalog = await gateway.discover()
                self.catalog_at = time.monotonic()
            return self.catalog

    def start(self, conversation_id, coroutine):
        task = asyncio.create_task(coroutine)
        self.tasks[conversation_id] = task

        def done(finished):
            if self.tasks.get(conversation_id) is finished:
                self.tasks.pop(conversation_id, None)
            if not finished.cancelled():
                finished.exception()

        task.add_done_callback(done)

    async def send(self, conversation_id, request_id, body, confirm_all, callback_url):
        await asyncio.to_thread(store.snapshot, conversation_id, limit=20)
        if not await asyncio.to_thread(store.begin, conversation_id, request_id, body):
            return

        async def reply():
            try:
                gateway = await self.gateway(callback_url)
                await run(gateway, conversation_id, request_id, confirm_all)
            except BaseException as error:
                await asyncio.to_thread(
                    store.finish,
                    request_id,
                    "cancelled"
                    if isinstance(error, asyncio.CancelledError)
                    else "failed",
                    "Unable to connect; check device model and MCP settings.",
                )

        self.start(conversation_id, reply())

    async def apply(self, conversation_id, action_id, apply, callback_url):
        gateway = await self.gateway(callback_url, refresh=True) if apply else None
        receipt, execute = await asyncio.to_thread(
            store.claim_action, conversation_id, action_id, apply
        )
        if not execute:
            return receipt

        async def execute_pending():
            status, error_message = "completed", None
            execution_started = False
            try:
                key = receipt["tool_key"]
                tool = gateway.tools.get(key)
                if tool is None or tool.source.fingerprint != receipt["fingerprint"]:
                    raise ValueError(
                        "MCP configuration changed; request a fresh preview."
                    )
                self.catalog_at = 0
                execution_started = True
                result = await execute_action(
                    gateway, tool, receipt["arguments"], receipt
                )
                if result["status"] != "completed":
                    status, error_message = "failed", result.get("message", UNCERTAIN)
                await asyncio.to_thread(
                    store.append,
                    conversation_id,
                    [
                        HumanMessage(
                            content="Confirmed MCP action receipt: "
                            + bounded_result(result)
                        )
                    ],
                )
            except BaseException as error:
                status = (
                    "cancelled"
                    if isinstance(error, asyncio.CancelledError)
                    else "failed"
                )
                await asyncio.to_thread(
                    store.finish_action,
                    action_id,
                    "uncertain"
                    if execution_started or status == "cancelled"
                    else "failed",
                    "Apply interrupted or configuration changed; inspect current state before retrying.",
                )
                error_message = (
                    UNCERTAIN
                    if execution_started
                    else "Nothing executed; refresh tools and request a fresh preview."
                )
            finally:
                await asyncio.to_thread(
                    store.finish, receipt["turn_id"], status, error_message
                )

        self.start(conversation_id, execute_pending())
        return receipt

    async def stop(self, conversation_id):
        await asyncio.to_thread(store.stop, conversation_id)
        task = self.tasks.get(conversation_id)
        if task:
            task.cancel()

    async def connect(self, server_key, callback_url):
        gateway = await self.gateway(callback_url)
        source = gateway.sources.get(server_key)
        if source is None or source.native or not source.config.get("url"):
            raise ValueError(
                "Only an existing external HTTP MCP server can be connected."
            )
        self.flows = {
            key: value
            for key, value in self.flows.items()
            if value.task and not value.task.done()
        }
        for flow in self.flows.values():
            if flow.fingerprint == source.fingerprint:
                return flow.view()
        if len(self.flows) >= 4:
            raise ValueError(
                "Finish or wait for existing connections before connecting another server."
            )
        flow = ConnectionFlow(server_key, source.fingerprint, callback_url)
        flow.callback_url = callback_url + "?flow_id=" + flow.id
        self.flows[flow.id] = flow

        async def authorize():
            try:
                fresh = (await gateway.read_sources()).get(server_key)
                if fresh is None or fresh.fingerprint != flow.fingerprint:
                    raise ValueError("Server configuration changed.")
                async with asyncio.timeout(300):
                    connected = Gateway(flow.callback_url)
                    connected.session_locks = self.session_locks
                    async with connected.session(source, flow) as client:
                        await client.list_tools()
                flow.status = "connected"
                self.catalog_at = 0
                if not flow.url.done():
                    flow.url.set_result(None)
            except BaseException:
                flow.status = (
                    "failed — check server configuration and try Connect again"
                )
                if not flow.url.done():
                    flow.url.set_result(None)

        flow.task = asyncio.create_task(authorize())
        try:
            await asyncio.wait_for(asyncio.shield(flow.url), 15)
        except TimeoutError:
            pass
        return flow.view()

    async def close(self):
        tasks = [
            *self.tasks.values(),
            *(flow.task for flow in self.flows.values() if flow.task),
        ]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
