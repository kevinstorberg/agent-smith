from __future__ import annotations

from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

from services.api.app import app
from services.news_feed import service
from tests.test_news_feed_service import empty_news_feed as empty_news_feed


@pytest.fixture
def client():
    return TestClient(app)


def test_news_feed_user_post_and_replay(client):
    payload = {
        "body": "  Starting the work  ",
        "kind": "claim",
        "request_id": str(uuid4()),
    }
    response = client.post("/api/news-feed", json=payload)
    assert response.status_code == 201
    saved = response.json()
    assert saved["author"] == "user"
    assert saved["body"] == "Starting the work"
    assert client.get("/api/news-feed").json()["items"] == [saved]
    assert client.post("/api/news-feed", json=payload).json() == saved
    assert (
        client.post("/api/news-feed", json={**payload, "kind": "completed"}).status_code
        == 409
    )


@pytest.mark.parametrize(
    "payload",
    [
        {"body": "Valid", "author": "codex"},
        {"body": "Valid", "agent": "codex"},
        {"body": " "},
        {"body": 1},
        {"body": "nul\0"},
        {"body": "x" * 301},
        {"body": "Valid", "kind": "handoff"},
        {"body": "Valid", "request_id": False},
    ],
)
def test_news_feed_rest_rejects_invalid_posts(client, payload):
    assert client.post("/api/news-feed", json=payload).status_code == 422
    assert client.get("/api/news-feed").json()["items"] == []


@pytest.mark.parametrize("character", ["x", "😀"])
def test_news_feed_rest_body_limit(client, character):
    response = client.post("/api/news-feed", json={"body": character * 301})
    assert response.status_code == 422
    assert response.json()["detail"][0]["ctx"]["max_length"] == 300
    assert client.get("/api/news-feed").json()["items"] == []

    response = client.post("/api/news-feed", json={"body": f" {character * 300} "})
    assert response.status_code == 201
    assert response.json()["body"] == character * 300
    assert client.get("/api/news-feed").json()["items"] == [response.json()]


@pytest.mark.parametrize(
    "query",
    [
        "limit=0",
        "limit=101",
        "after_id=-1",
        "before_id=0",
        "after_id=true",
        "after_id=1.0",
        "limit=2.0",
        "before_id=1&after_id=0",
        "offset=1",
        "offset=-1",
        "offset=true",
        "offset=0&after_id=0",
        "project=nul%00",
        "project=" + "p" * 201,
    ],
)
def test_news_feed_rest_rejects_invalid_queries(client, query):
    assert client.get(f"/api/news-feed?{query}").status_code == 422


def test_news_feed_rest_history_and_busy_response(client, monkeypatch):
    one = client.post("/api/news-feed", json={"body": "One"}).json()
    two = client.post("/api/news-feed", json={"body": "Two"}).json()
    assert client.get(f"/api/news-feed?before_id={two['id']}").json()["items"] == [one]
    assert client.get(f"/api/news-feed?after_id={one['id']}").json()["items"] == [two]

    def busy(*args):
        raise service.FeedBusy("Please retry")

    monkeypatch.setattr("services.api.routers.news_feed.post_user_update", busy)
    response = client.post("/api/news-feed", json={"body": "Later"})
    assert response.status_code == 503
    assert response.json()["detail"] == "Please retry"


def test_news_feed_rest_numbered_page_metadata(client):
    updates = [
        client.post("/api/news-feed", json={"body": f"Update {index}"}).json()
        for index in range(25)
    ]
    latest = client.get("/api/news-feed?offset=0").json()
    assert latest["total"] == 25
    assert len(latest["items"]) == 20
    bound = updates[-1]["id"] + 1
    older = client.get(f"/api/news-feed?before_id={bound}&offset=20").json()
    assert older["total"] == 25
    assert older["items"] == list(reversed(updates[:5]))
    assert older["has_more"] is False


def test_news_feed_project_filter_reaches_rest_page_and_total(client):
    target = [
        service.post_user_update({"body": f"Target {index}", "project": "agent-smith"})
        for index in range(25)
    ]
    for index in range(25):
        service.post_user_update({"body": f"Other {index}", "project": "other"})
    response = client.get(
        "/api/news-feed", params={"project": " AGENT-SMITH ", "offset": 0}
    )
    assert response.status_code == 200
    page = response.json()
    assert page["total"] == 25
    assert page["items"] == list(reversed(target[-20:]))
    older = client.get(
        "/api/news-feed",
        params={
            "project": "agent-smith",
            "offset": 20,
            "before_id": target[-1]["id"] + 1,
        },
    )
    assert older.status_code == 200
    assert older.json()["total"] == 25
    assert older.json()["items"] == list(reversed(target[:5]))
    assert client.get("/api/news-feed?project=missing&offset=0").json()["items"] == []
    assert client.get("/api/news-feed?project=%20%20&offset=0").json()["total"] == 50
