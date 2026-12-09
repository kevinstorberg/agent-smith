from __future__ import annotations

import asyncio
import logging
import json
import os
import time
from pathlib import Path
from uuid import uuid4

from mcp.client.auth import OAuthClientProvider
from mcp.shared.auth import (
    OAuthClientInformationFull,
    OAuthClientMetadata,
    OAuthToken,
    OAuthMetadata,
    ProtectedResourceMetadata,
)


class NeedsConnection(ValueError):
    pass


class TokenStore:
    def __init__(self, fingerprint: str, root: Path | None = None):
        self.path = (
            root or Path.home() / ".local/share/agent-smith/assistant-oauth"
        ) / fingerprint

    def read(self, name, model):
        path = self.path / name
        if not path.exists():
            return None
        if path.stat().st_mode & 0o077:
            raise NeedsConnection("OAuth credentials require private file permissions.")
        value = json.loads(path.read_text())
        return model.model_validate(value) if model else value

    def write(self, name, value):
        self.path.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.path, 0o700)
        tmp = self.path / str(uuid4())
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as stream:
            stream.write(
                value.model_dump_json()
                if hasattr(value, "model_dump_json")
                else json.dumps(value)
            )
        tmp.replace(self.path / name)

    async def get_tokens(self):
        saved = self.read("tokens.json", None)
        return OAuthToken.model_validate(saved["token"]) if saved else None

    async def set_tokens(self, tokens):
        self.write(
            "tokens.json",
            {
                "token": tokens.model_dump(mode="json"),
                "expires_at": time.time() + tokens.expires_in
                if tokens.expires_in is not None
                else None,
            },
        )

    def restore_context(self, context):
        saved = self.read("context.json", None)
        token = self.read("tokens.json", None)
        if saved:
            context.oauth_metadata = OAuthMetadata.model_validate(
                saved["oauth_metadata"]
            )
            if saved.get("resource_metadata"):
                context.protected_resource_metadata = (
                    ProtectedResourceMetadata.model_validate(saved["resource_metadata"])
                )
            context.auth_server_url = saved.get("auth_server_url")
        if token:
            context.token_expiry_time = token.get("expires_at")

    def save_context(self, context):
        if context.oauth_metadata:
            self.write(
                "context.json",
                {
                    "oauth_metadata": context.oauth_metadata.model_dump(mode="json"),
                    "resource_metadata": context.protected_resource_metadata.model_dump(
                        mode="json"
                    )
                    if context.protected_resource_metadata
                    else None,
                    "auth_server_url": context.auth_server_url,
                },
            )

    async def get_client_info(self):
        return self.read("client.json", OAuthClientInformationFull)

    async def set_client_info(self, client_info):
        self.write("client.json", client_info)


class ConnectionFlow:
    def __init__(self, server_key, fingerprint, callback_url):
        self.id = str(uuid4())
        self.server_key = server_key
        self.fingerprint = fingerprint
        self.callback_url = callback_url
        self.url = asyncio.get_running_loop().create_future()
        self.callback = asyncio.get_running_loop().create_future()
        self.state = None
        self.task = None
        self.status = "connecting"

    async def redirect(self, url):
        from urllib.parse import parse_qs, urlparse

        self.state = parse_qs(urlparse(url).query).get("state", [None])[0]
        if not self.state or urlparse(url).scheme not in ("https", "http"):
            raise NeedsConnection("Provider returned an invalid authorization URL.")
        if not self.url.done():
            self.url.set_result(url)

    async def receive(self):
        return await asyncio.wait_for(asyncio.shield(self.callback), 300)

    def view(self):
        return {
            "id": self.id,
            "url": self.url.result()
            if self.url.done() and self.status == "connecting"
            else None,
            "status": self.status,
        }


def auth_provider(url, fingerprint, callback_url, flow=None):
    store = TokenStore(fingerprint)
    # Discovery must not register clients or start authorization by itself.
    if flow is None and not all(
        store.path.joinpath(name).exists()
        for name in ("tokens.json", "client.json", "context.json")
    ):
        return None

    async def no_redirect(url):
        raise NeedsConnection("Connection expired; reconnect this MCP server.")

    async def no_callback():
        raise NeedsConnection("Connect this MCP server first.")

    provider = OAuthClientProvider(
        server_url=url,
        client_metadata=OAuthClientMetadata(
            redirect_uris=[callback_url],
            token_endpoint_auth_method="none",
            client_name="Agent Smith assistant",
        ),
        storage=store,
        redirect_handler=flow.redirect if flow else no_redirect,
        callback_handler=flow.receive if flow else no_callback,
        timeout=300,
    )
    # SDK sessions are short-lived; preserve verified issuer metadata and absolute
    # expiry so a restart refreshes against the original token endpoint.
    store.restore_context(provider.context)
    return provider


class OAuthCallbackLogFilter(logging.Filter):
    def filter(self, record):
        if isinstance(record.args, tuple) and len(record.args) >= 3:
            path = record.args[2]
            if isinstance(path, str) and path.startswith(
                "/api/assistant/oauth/callback?"
            ):
                record.args = (
                    *record.args[:2],
                    "/api/assistant/oauth/callback?[redacted]",
                    *record.args[3:],
                )
        return True


class PrivateOAuthErrorFilter(logging.Filter):
    def filter(self, record):
        if record.exc_info:
            record.msg = "MCP authorization failed; reconnect the server."
            record.args = ()
            record.exc_info = record.exc_text = record.stack_info = None
        return True
