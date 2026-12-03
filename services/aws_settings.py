from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass

PROFILE_CREDENTIAL_PROVIDERS = frozenset(
    {
        "assume-role",
        "assume-role-with-web-identity",
        "sso",
        "shared-credentials-file",
        "login",
        "custom-process",
        "config-file",
    }
)


@dataclass(frozen=True)
class AwsSettings:
    profile: str
    account_id: str
    region: str

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> AwsSettings:
        profile = env.get("AWS_PROFILE", "")
        account = env.get("AWS_ACCOUNT_ID", "")
        region = env.get("AWS_REGION", "")
        if (
            not profile
            or profile != profile.strip()
            or len(profile) > 256
            or any(ord(c) < 32 for c in profile)
        ):
            raise ValueError("AWS_PROFILE must name an explicit AWS credential profile")
        if not re.fullmatch(r"[0-9]{12}", account):
            raise ValueError("AWS_ACCOUNT_ID must be the expected 12-digit AWS account")
        if not re.fullmatch(r"[a-z]{2}(?:-[a-z]+)+-[0-9]+", region):
            raise ValueError("AWS_REGION must be an AWS region")
        return cls(profile, account, region)


def restrict_credential_providers(session) -> None:
    resolver = session.get_component("credential_provider")
    for provider in tuple(resolver.providers):
        if provider.METHOD not in PROFILE_CREDENTIAL_PROVIDERS:
            resolver.remove(provider.METHOD)
