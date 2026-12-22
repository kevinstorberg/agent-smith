from __future__ import annotations

from typing import Annotated, Literal, Self
from uuid import UUID

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)

from scripts.shared.agents import POSTING_AGENTS
from services.feed_pagination import FEED_PAGE_SIZE

MAX_BODY_LENGTH = 300
MAX_LABEL_LENGTH = 200
Kind = Literal["progress", "discovery", "claim", "handoff", "completed"]


def _reject_nul(value: str) -> str:
    if "\0" in value:
        raise ValueError("News feed text cannot contain NUL characters")
    return value


Body = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=MAX_BODY_LENGTH),
    AfterValidator(_reject_nul),
]
Label = Annotated[
    str,
    StringConstraints(strip_whitespace=True, max_length=MAX_LABEL_LENGTH),
    AfterValidator(_reject_nul),
]


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class ReadFeed(Contract):
    before_id: Annotated[int, Field(gt=0)] | None = None
    after_id: Annotated[int, Field(ge=0)] | None = None
    limit: Annotated[int, Field(ge=1, le=FEED_PAGE_SIZE)] = FEED_PAGE_SIZE

    @model_validator(mode="after")
    def one_direction(self) -> Self:
        if self.before_id is not None and self.after_id is not None:
            raise ValueError("before_id and after_id cannot be combined")
        return self


class ReadFeedPage(ReadFeed):
    offset: Annotated[int, Field(ge=0)] | None = None
    project: Label | None = None

    @field_validator("project")
    @classmethod
    def empty_project_means_all(cls, value: str | None) -> str | None:
        return value or None

    @model_validator(mode="after")
    def pinned_page(self) -> Self:
        if self.offset is not None and self.after_id is not None:
            raise ValueError("offset and after_id cannot be combined")
        if self.offset and self.before_id is None:
            raise ValueError("before_id is required for a numbered history page")
        return self


class PostUpdate(Contract):
    body: Body = Field(
        description=(
            f"A concise update of at most {MAX_BODY_LENGTH} characters after trimming "
            "surrounding whitespace. Summarize the outcome and link to details; "
            "do not split a long report across multiple posts."
        )
    )
    kind: Kind = "progress"
    project: Label = ""
    handoff_to: Label = ""
    request_id: str | None = None

    @field_validator("request_id")
    @classmethod
    def normalize_request_id(cls, value: str | None) -> str | None:
        if value is None:
            return None
        try:
            return str(UUID(value))
        except ValueError:
            raise ValueError("request_id must be a UUID string") from None

    @model_validator(mode="after")
    def handoff_requires_recipient(self) -> Self:
        if self.kind == "handoff" and not self.handoff_to:
            raise ValueError("handoff_to is required for a handoff")
        if self.kind != "handoff" and self.handoff_to:
            raise ValueError("handoff_to is only allowed for a handoff")
        return self


class AgentPostUpdate(PostUpdate):
    agent: str

    @field_validator("agent")
    @classmethod
    def calling_agent(cls, value: str) -> str:
        if value not in POSTING_AGENTS:
            raise ValueError(
                f"agent must be one of {', '.join(sorted(POSTING_AGENTS))}"
            )
        return value
