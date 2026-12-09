import asyncio
from functools import partial
from urllib.parse import parse_qs, urlparse

import httpx
import pytest
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from mcp.server.fastmcp import FastMCP

from services.assistant import gateway as gateway_module, oauth
from services.assistant.gateway import Gateway, Source


@pytest.mark.asyncio
async def test_actual_sdk_oauth_pkce_and_authenticated_mcp_http(tmp_path, monkeypatch):
    origin = "http://127.0.0.1:9009"
    mcp = FastMCP("oauth-fixture", stateless_http=True, streamable_http_path="/")

    @mcp.tool()
    def echo(text: str) -> str:
        return text

    app = FastAPI()
    registrations = []
    exchanges = []

    @app.middleware("http")
    async def challenge(request, next):
        if (
            request.url.path.startswith("/mcp")
            and request.headers.get("authorization") != "Bearer fixture-access"
        ):
            return JSONResponse(
                {},
                status_code=401,
                headers={
                    "WWW-Authenticate": f'Bearer resource_metadata="{origin}/.well-known/oauth-protected-resource"'
                },
            )
        return await next(request)

    @app.get("/.well-known/oauth-protected-resource")
    def resource():
        return {"resource": origin + "/mcp", "authorization_servers": [origin]}

    @app.get("/.well-known/oauth-authorization-server")
    def metadata():
        return {
            "issuer": origin,
            "authorization_endpoint": origin + "/authorize",
            "token_endpoint": origin + "/token",
            "registration_endpoint": origin + "/register",
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "token_endpoint_auth_methods_supported": ["none"],
            "code_challenge_methods_supported": ["S256"],
        }

    @app.post("/register")
    async def register(request: Request):
        body = await request.json()
        registrations.append(body)
        return {**body, "client_id": "fixture-client"}

    @app.post("/token")
    async def token(request: Request):
        body = parse_qs((await request.body()).decode())
        exchanges.append(body)
        return {
            "access_token": "fixture-access",
            "token_type": "Bearer",
            "refresh_token": "fixture-refresh",
            "expires_in": 3600,
        }

    app.mount("/mcp", mcp.streamable_http_app())

    def clients(headers=None, timeout=None, auth=None):
        return httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            headers=headers,
            timeout=timeout,
            auth=auth,
            follow_redirects=True,
        )

    monkeypatch.setattr(
        gateway_module,
        "streamablehttp_client",
        partial(gateway_module.streamablehttp_client, httpx_client_factory=clients),
    )
    storage_class = oauth.TokenStore
    monkeypatch.setattr(
        oauth, "TokenStore", lambda fingerprint: storage_class(fingerprint, tmp_path)
    )
    gateway = Gateway(origin + "/callback")
    source = Source("test", "test", {"url": origin + "/mcp/"}, "test", None)
    flow = oauth.ConnectionFlow("test", "test", origin + "/callback")
    async with mcp.session_manager.run():

        async def connect():
            async with gateway.session(source, flow) as client:
                return (
                    (await client.call_tool("echo", {"text": "authenticated fixture"}))
                    .content[0]
                    .text
                )

        task = asyncio.create_task(connect())
        try:
            url = await asyncio.wait_for(asyncio.shield(flow.url), 5)
            query = parse_qs(urlparse(url).query)
            assert query["code_challenge_method"] == ["S256"]
            assert query["state"] == [flow.state]
            flow.callback.set_result(("fixture-code", flow.state))
            assert await asyncio.wait_for(task, 5) == "authenticated fixture"
            assert len(registrations) == 1
            assert exchanges[0]["code_verifier"][0]
            async with gateway.session(source) as client:
                assert (await client.list_tools()).tools[0].name == "echo"
            assert len(registrations) == 1
            # Recreate the provider as after a restart, with an expired saved token.
            storage = storage_class("test", tmp_path)
            saved = storage.read("tokens.json", None)
            saved["expires_at"] = 1
            storage.write("tokens.json", saved)
            async with gateway.session(source) as client:
                assert (await client.list_tools()).tools[0].name == "echo"
            assert exchanges[-1]["grant_type"] == ["refresh_token"]
            assert len(registrations) == 1
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
