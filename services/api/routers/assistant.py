from __future__ import annotations

import asyncio
from urllib.parse import urlparse
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, ConfigDict, Field

from services.assistant import store
from services.assistant.privacy import require_private_input
from services.assistant.runtime import Runtime
from services.graphs.model_config import BedrockProfileAuth, load_model_config


def same_origin(request: Request, response: Response):
    response.headers["Cache-Control"] = "no-store"
    response.headers["Referrer-Policy"] = "no-referrer"
    if request.url.path.endswith("/oauth/callback"):
        return
    origin = request.headers.get("origin")
    expected = urlparse(str(request.base_url))
    if (
        origin and origin != f"{expected.scheme}://{expected.netloc}"
    ) or request.headers.get("sec-fetch-site") == "cross-site":
        raise HTTPException(403, "Open the assistant from this Agent Smith dashboard.")


router = APIRouter(dependencies=[Depends(same_origin)])


def runtime(request):
    if not hasattr(request.app.state, "assistant_runtime"):
        request.app.state.assistant_runtime = Runtime()
    return request.app.state.assistant_runtime


def callback_url(request):
    return str(request.base_url).rstrip("/") + "/api/assistant/oauth/callback"


class Send(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    request_id: str
    body: str = Field(min_length=1, max_length=8000)
    confirm_all: bool = False


class Decision(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    apply: bool


async def checked(operation):
    try:
        return await operation
    except ValueError as error:
        raise HTTPException(409, str(error)) from None


@router.get("/config")
def config():
    try:
        model = load_model_config("assistant")
        auth = model.authentication
        return {
            "model": model.model_id,
            "region": model.region,
            "profile": auth.profile_name
            if isinstance(auth, BedrockProfileAuth)
            else "configured API key",
            "account": auth.expected_account_id
            if isinstance(auth, BedrockProfileAuth)
            else None,
        }
    except ValueError:
        raise HTTPException(
            409,
            "Configure this device's MODEL_PRESET and AWS settings before sending a message.",
        ) from None


@router.get("/tools")
async def tools(request: Request, refresh: bool = False):
    gateway = await checked(runtime(request).gateway(callback_url(request), refresh))
    return {"servers": gateway.statuses, "tool_count": len(gateway.tools)}


@router.post("/conversations")
async def create():
    return await asyncio.to_thread(store.create)


@router.get("/conversations/{conversation_id}")
async def get(
    conversation_id: UUID,
    limit: int = Query(20, ge=1, le=20),
    before_id: int | None = Query(None, ge=1),
):
    return await conversation_snapshot(conversation_id, limit, before_id)


async def conversation_snapshot(conversation_id, limit=20, before_id=None):
    return await checked(
        asyncio.to_thread(
            store.snapshot, str(conversation_id), limit=limit, before_id=before_id
        )
    )


@router.post("/conversations/{conversation_id}/send")
async def send(conversation_id: UUID, body: Send, request: Request):
    try:
        UUID(body.request_id)
        if not body.body.strip() or "\0" in body.body:
            raise ValueError()
        require_private_input(body.body)
    except ValueError:
        raise HTTPException(
            422,
            "Use a request UUID and a nonblank message without credentials or NUL characters.",
        ) from None
    await checked(
        runtime(request).send(
            str(conversation_id),
            body.request_id,
            body.body,
            body.confirm_all,
            callback_url(request),
        )
    )
    return await conversation_snapshot(conversation_id)


@router.post("/conversations/{conversation_id}/stop")
async def stop(conversation_id: UUID, request: Request):
    await checked(runtime(request).stop(str(conversation_id)))
    return await conversation_snapshot(conversation_id)


@router.post("/conversations/{conversation_id}/actions/{action_id}")
async def apply(
    conversation_id: UUID, action_id: UUID, body: Decision, request: Request
):
    await checked(
        runtime(request).apply(
            str(conversation_id), str(action_id), body.apply, callback_url(request)
        )
    )
    return await conversation_snapshot(conversation_id)


@router.post("/connect/{server_key}")
async def connect(server_key: str, request: Request):
    return await checked(runtime(request).connect(server_key, callback_url(request)))


@router.get("/connections/{flow_id}")
def connection(flow_id: UUID, request: Request):
    flow = runtime(request).flows.get(str(flow_id))
    if flow is None:
        raise HTTPException(404, "Connection expired; start Connect again.")
    return flow.view()


@router.get("/oauth/callback", response_class=HTMLResponse)
async def callback(
    request: Request, flow_id: str, state: str = "", code: str = "", error: str = ""
):
    flow = runtime(request).flows.get(flow_id)
    if flow is None or not flow.state or state != flow.state or flow.callback.done():
        raise HTTPException(
            400, "Connection expired or state invalid; start Connect again."
        )
    gateway = await runtime(request).gateway(callback_url(request))
    fresh = (await gateway.read_sources()).get(flow.server_key)
    if fresh is None or fresh.fingerprint != flow.fingerprint:
        raise HTTPException(409, "Server settings changed; reconnect.")
    if error or not code:
        flow.task.cancel()
        return "<p>Connection declined; close this tab and return to Agent Smith.</p>"
    flow.callback.set_result((code, state))
    return HTMLResponse(
        "<p>Authorization received; close this tab and refresh tools in Agent Smith.</p>",
        headers={"Referrer-Policy": "no-referrer", "Cache-Control": "no-store"},
    )
