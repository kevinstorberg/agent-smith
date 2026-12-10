from __future__ import annotations

from collections.abc import Callable
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request

from services.news_feed.contracts import PostUpdate
from services.feed_pagination import FEED_PAGE_SIZE
from services.news_feed.service import (
    FeedBusy,
    UpdateConflict,
    post_user_update,
    read_feed,
)

router = APIRouter()


def _call(operation: Callable[..., Any], *args: Any) -> Any:
    try:
        return operation(*args)
    except UpdateConflict as error:
        raise HTTPException(409, str(error)) from None
    except FeedBusy as error:
        raise HTTPException(503, str(error)) from None
    except ValueError as error:
        raise HTTPException(422, str(error)) from None


@router.get("")
def read(
    request: Request,
    before_id: int | None = Query(None, gt=0),
    after_id: int | None = Query(None, ge=0),
    limit: int = Query(FEED_PAGE_SIZE, ge=1, le=FEED_PAGE_SIZE),
    offset: int | None = Query(None, ge=0),
    project: str | None = Query(None),
) -> dict[str, Any]:
    unknown = set(request.query_params) - {
        "before_id",
        "after_id",
        "limit",
        "offset",
        "project",
    }
    if unknown:
        raise HTTPException(
            422, f"Unknown news feed parameters: {', '.join(sorted(unknown))}"
        )
    for name, value in request.query_params.multi_items():
        if name != "project" and (not value.isascii() or not value.isdecimal()):
            raise HTTPException(422, f"{name} must be an integer")
    return _call(
        read_feed,
        {
            "before_id": before_id,
            "after_id": after_id,
            "limit": limit,
            "offset": offset,
            "project": project,
        },
    )


@router.post("", status_code=201)
def post(body: PostUpdate) -> dict[str, Any]:
    return _call(post_user_update, body)
