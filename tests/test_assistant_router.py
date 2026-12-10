import asyncio
import json
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from services.api.routers.assistant import router
from services.assistant import store
from services.assistant.runtime import Runtime
from services.assistant.oauth import TokenStore
from tests.test_assistant_gateway import NativeGateway, named


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(router, prefix="/api/assistant")
    with TestClient(app) as client:
        yield client


def test_cross_origin_cannot_start_or_read_assistant(client):
    assert (
        client.post(
            "/api/assistant/conversations", headers={"Origin": "https://evil.invalid"}
        ).status_code
        == 403
    )
    assert (
        client.get(
            "/api/assistant/config", headers={"Sec-Fetch-Site": "cross-site"}
        ).status_code
        == 403
    )
    response = client.post(
        "/api/assistant/conversations", headers={"Origin": "http://testserver"}
    )
    assert response.status_code == 200
    assert (
        client.get("/api/assistant/conversations/" + response.json()["id"]).json()[
            "messages"
        ]
        == []
    )


def test_bad_secrets_and_input_never_start_a_run(client):
    conversation = client.post("/api/assistant/conversations").json()["id"]
    for body in ["", "   ", "nul\0", "ASIA" + "X" * 16]:
        response = client.post(
            "/api/assistant/conversations/" + conversation + "/send",
            json={"request_id": str(uuid4()), "body": body},
        )
        assert response.status_code == 422
    assert store.snapshot(conversation)["turn"] is None


@pytest.mark.parametrize(
    "query", ["limit=0", "limit=21", "before_id=0", "before_id=-1"]
)
def test_history_rejects_unbounded_or_invalid_page_parameters(client, query):
    conversation = store.create()["id"]
    assert (
        client.get(f"/api/assistant/conversations/{conversation}?{query}").status_code
        == 422
    )


@pytest.mark.asyncio
async def test_confirmation_expiry_cancel_and_completed_receipt_cannot_be_replayed():
    gateway = await NativeGateway().discover()
    conversation = store.create()["id"]
    turn = str(uuid4())
    store.begin(conversation, turn, "preview")
    tool = named(gateway, "chat_create")
    pending = store.action(turn, "create", tool, {"topic": "Preview"}, True)
    store.finish(turn, "waiting_for_confirmation")
    value, execute = store.claim_action(conversation, pending["id"], False)
    assert value["status"] == "cancelled" and not execute
    assert not store.claim_action(conversation, pending["id"], True)[1]
    pending = store.action(turn, "expired", tool, {"topic": "Expired"}, True)
    from services.db import get_connection

    with get_connection() as conn, conn.cursor() as cur:
        cur.execute(
            "UPDATE assistant_actions SET expires_at=now()-interval '1 second' WHERE id=%s",
            (pending["id"],),
        )
    value, execute = store.claim_action(conversation, pending["id"], True)
    assert value["status"] == "expired" and not execute
    actual = store.action(turn, "done", tool, {"topic": "Done"}, False)
    store.finish_action(actual["id"], "completed", {"id": 1})
    value = store.finish_action(actual["id"], "failed", "late failure")
    assert value["status"] == "completed"


@pytest.mark.asyncio
async def test_apply_executes_once_without_starting_inference(monkeypatch):
    gateway = await NativeGateway().discover()
    conversation = store.create()["id"]
    turn = str(uuid4())
    store.begin(conversation, turn, "Create a room")
    tool = named(gateway, "chat_create")
    pending = store.action(turn, "create", tool, {"topic": "Confirmed room"}, True)
    store.finish(turn, "waiting_for_confirmation")
    runtime = Runtime()

    async def existing(*args, **kwargs):
        return gateway

    monkeypatch.setattr(runtime, "gateway", existing)
    await runtime.apply(conversation, pending["id"], True, "http://local/callback")
    await asyncio.gather(*runtime.tasks.values())
    receipt = store.snapshot(conversation)["actions"][0]
    assert receipt["status"] == "completed"
    await runtime.apply(conversation, pending["id"], True, "http://local/callback")
    assert not runtime.tasks
    assert json.loads(receipt["result"])["topic"] == "Confirmed room"
    await runtime.close()


def test_oauth_token_storage_uses_private_files_and_no_browser_secrets(tmp_path):
    from mcp.shared.auth import OAuthToken

    storage = TokenStore("test", tmp_path)
    asyncio.run(
        storage.set_tokens(
            OAuthToken(access_token="synthetic-test-token", token_type="Bearer")
        )
    )
    assert storage.path.stat().st_mode & 0o077 == 0
    assert storage.path.joinpath("tokens.json").stat().st_mode & 0o077 == 0
    assert asyncio.run(storage.get_tokens()).access_token == "synthetic-test-token"


@pytest.mark.asyncio
async def test_oauth_callback_rejects_forged_and_replayed_state():
    import httpx
    from services.assistant.oauth import ConnectionFlow

    app = FastAPI()
    app.include_router(router, prefix="/api/assistant")
    runtime = Runtime()
    gateway = await NativeGateway().discover()
    source = gateway.sources["chat"]
    flow = ConnectionFlow(
        source.key, source.fingerprint, "http://testserver/api/assistant/oauth/callback"
    )
    flow.state = "random-owner-state"
    runtime.flows[flow.id] = flow

    async def existing(*args, **kwargs):
        return gateway

    runtime.gateway = existing
    app.state.assistant_runtime = runtime
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        endpoint = "/api/assistant/oauth/callback"
        params = {"flow_id": flow.id, "state": "forged", "code": "fixture-code"}
        assert (await client.get(endpoint, params=params)).status_code == 400
        assert not flow.callback.done()
        params["state"] = flow.state
        assert (await client.get(endpoint, params=params)).status_code == 200
        assert flow.callback.result() == ("fixture-code", flow.state)
        assert (await client.get(endpoint, params=params)).status_code == 400


def test_oauth_logs_do_not_expose_callback_codes_or_error_credentials():
    import logging
    from services.assistant.oauth import OAuthCallbackLogFilter, PrivateOAuthErrorFilter

    record = logging.LogRecord(
        "uvicorn.access",
        logging.INFO,
        "",
        1,
        "%s %s %s %s %s",
        (
            "client",
            "GET",
            "/api/assistant/oauth/callback?code=private-code",
            "1.1",
            200,
        ),
        None,
    )
    OAuthCallbackLogFilter().filter(record)
    assert "private-code" not in record.getMessage()
    record = logging.LogRecord(
        "mcp.client.auth.oauth2",
        logging.ERROR,
        "",
        1,
        "Invalid token",
        (),
        (ValueError, ValueError("private-token"), None),
    )
    PrivateOAuthErrorFilter().filter(record)
    assert record.exc_info is None
    assert "private-token" not in record.getMessage()
