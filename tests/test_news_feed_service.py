from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from threading import Event, current_thread
from time import monotonic
from uuid import uuid4

import pytest
from pydantic import ValidationError

from services.db import get_connection
from services.news_feed import service


@pytest.fixture(autouse=True)
def empty_news_feed():
    def clean():
        with get_connection() as connection, connection.cursor() as cursor:
            cursor.execute("DELETE FROM news_feed_updates")

    clean()
    yield
    clean()


def test_news_feed_initial_history_and_forward_pages():
    assert service.read_feed() == {
        "items": [],
        "next_after_id": 0,
        "next_before_id": None,
        "has_more": False,
    }
    updates = [
        service.post_user_update({"body": f"Update {index}"}) for index in range(45)
    ]
    latest = service.read_feed()
    assert latest["items"] == list(reversed(updates[-20:]))
    assert latest["has_more"] is True
    assert latest["next_after_id"] == updates[-1]["id"]
    older = service.read_feed({"before_id": latest["next_before_id"]})
    assert older["items"] == list(reversed(updates[5:25]))
    oldest = service.read_feed({"before_id": older["next_before_id"]})
    assert oldest["items"] == list(reversed(updates[:5]))
    assert oldest["has_more"] is False
    seen, cursor = [], 0
    while True:
        page = service.read_feed({"after_id": cursor})
        seen.extend(page["items"])
        cursor = page["next_after_id"]
        if not page["has_more"]:
            break
    assert seen == updates
    assert service.read_feed({"after_id": cursor})["next_after_id"] == cursor


def test_news_feed_replay_compares_normalized_content_and_author():
    request_id = str(uuid4())
    original = {
        "body": "  Found a race  ",
        "kind": "handoff",
        "project": " app ",
        "handoff_to": " Claude ",
        "request_id": request_id.upper(),
    }
    saved = service.post_agent_update({"agent": "codex", **original})
    assert saved["body"] == "Found a race"
    assert saved["project"] == "app"
    assert saved["handoff_to"] == "Claude"
    assert saved["request_id"] == request_id
    assert service.post_agent_update({"agent": "codex", **original}) == saved
    assert len(service.read_feed()["items"]) == 1
    for changes in (
        {"body": "Different"},
        {"project": "Elsewhere"},
        {"handoff_to": "Gemini"},
    ):
        with pytest.raises(service.UpdateConflict, match="different"):
            service.post_agent_update({"agent": "codex", **original, **changes})
    with pytest.raises(service.UpdateConflict):
        service.post_user_update(original)


def test_news_feed_project_filter_precedes_count_pagination_and_history():
    target = []
    for index in range(45):
        target.append(
            service.post_user_update(
                {
                    "body": f"Target {index}",
                    "project": "Agent-Smith" if index % 2 else "agent-smith",
                }
            )
        )
        service.post_user_update({"body": f"Other {index}", "project": "agent-review"})
    latest = service.read_feed({"offset": 0, "project": "  AGENT-SMITH  "})
    assert latest["total"] == 45
    assert latest["items"] == list(reversed(target[-20:]))
    bound = latest["next_after_id"] + 1
    service.post_user_update({"body": "New target", "project": "agent-smith"})
    for offset, expected in ((0, target[25:]), (20, target[5:25]), (40, target[:5])):
        page = service.read_feed(
            {"before_id": bound, "offset": offset, "project": "agent-smith"}
        )
        assert page["total"] == 45
        assert page["items"] == list(reversed(expected))
    assert service.read_feed({"offset": 0, "project": "agent-smith"})["total"] == 46
    assert service.read_feed({"offset": 0, "project": "missing"})["total"] == 0
    assert service.read_feed({"offset": 0, "project": "   "})["total"] == 91


def test_news_feed_project_filter_treats_wildcards_as_literal_names():
    target = service.post_user_update(
        {"body": "Literal project", "project": "release%_one"}
    )
    service.post_user_update({"body": "Different project", "project": "releaseXXone"})
    assert service.read_feed({"project": "release%_one"})["items"] == [target]


def test_news_feed_numbered_pages_count_rows_and_pin_history():
    assert service.read_feed({"offset": 0})["total"] == 0
    updates = [
        service.post_user_update({"body": f"Update {index}"}) for index in range(45)
    ]
    latest = service.read_feed({"offset": 0})
    assert latest["total"] == 45
    assert latest["items"] == list(reversed(updates[-20:]))
    bound = latest["next_after_id"] + 1
    service.post_user_update({"body": "Later arrival"})
    for offset, expected in (
        (0, updates[25:]),
        (20, updates[5:25]),
        (40, updates[:5]),
        (60, []),
    ):
        page = service.read_feed({"before_id": bound, "offset": offset})
        assert page["total"] == 45
        assert page["items"] == list(reversed(expected))
        assert page["has_more"] is (offset < 40)
    assert service.read_feed({"offset": 0})["total"] == 46
    assert "total" not in service.read_feed({"after_id": 0})


@pytest.mark.parametrize(
    "changes",
    [
        {"body": " "},
        {"body": "x" * 301},
        {"body": 12},
        {"body": "nul\0"},
        {"project": "nul\0"},
        {"project": "p" * 201},
        {"project": None},
        {"kind": "unknown"},
        {"kind": "handoff"},
        {"handoff_to": "codex"},
        {"kind": "handoff", "handoff_to": "nul\0"},
        {"kind": "handoff", "handoff_to": "x" * 201},
        {"request_id": "bad"},
        {"request_id": 1},
        {"author": "codex"},
    ],
)
def test_news_feed_rejects_bad_updates(changes):
    with pytest.raises(ValidationError):
        service.post_user_update({"body": "Valid", **changes})
    assert service.read_feed()["items"] == []


@pytest.mark.parametrize("character", ["x", "😀"])
@pytest.mark.parametrize("agent", [None, "codex"])
def test_news_feed_body_limit_applies_before_persistence(character, agent):
    post = service.post_user_update if agent is None else service.post_agent_update
    fields = {} if agent is None else {"agent": agent}
    request_id = str(uuid4())
    with pytest.raises(ValidationError, match="at most 300 characters"):
        post({**fields, "body": f"  {character * 301}  ", "request_id": request_id})
    assert service.read_feed()["items"] == []

    payload = {**fields, "body": f"  {character * 300}  ", "request_id": request_id}
    saved = post(payload)
    assert saved["body"] == character * 300
    assert post(payload) == saved
    assert service.read_feed()["items"] == [saved]


def test_news_feed_preserves_existing_long_posts():
    saved = service.post_user_update({"body": "Historical post"})
    legacy_body = "x" * 8000
    with get_connection() as connection, connection.cursor() as cursor:
        cursor.execute(
            "UPDATE news_feed_updates SET body = %s WHERE id = %s",
            (legacy_body, saved["id"]),
        )
    assert service.read_feed()["items"] == [{**saved, "body": legacy_body}]


@pytest.mark.parametrize(
    "query",
    [
        {"before_id": 0},
        {"after_id": -1},
        {"after_id": True},
        {"after_id": "1"},
        {"before_id": 1, "after_id": 0},
        {"limit": 0},
        {"limit": 101},
        {"limit": True},
        {"unknown": 1},
        {"offset": -1},
        {"offset": True},
        {"offset": "0"},
        {"offset": 1},
        {"offset": 0, "after_id": 0},
        {"project": True},
        {"project": 1},
        {"project": "p" * 201},
        {"project": "nul\0"},
    ],
)
def test_news_feed_rejects_bad_reads(query):
    with pytest.raises(ValidationError):
        service.read_feed(query)


@pytest.mark.parametrize("agent", ["user", "unknown", "opinion", 12])
def test_news_feed_rejects_impersonation(agent):
    with pytest.raises(ValidationError):
        service.post_agent_update({"agent": agent, "body": "Invalid author"})


@pytest.mark.parametrize("rollback", [False, True])
def test_news_feed_serializes_commit_order_and_releases_rollback_lock(
    monkeypatch, rollback
):
    inserted, release, competing = Event(), Event(), Event()
    first_pid = []

    @contextmanager
    def controlled_connection():
        with get_connection() as connection:
            name = current_thread().name
            if name.startswith("feed-second"):
                competing.set()
            if name.startswith("feed-first"):
                first_pid.append(connection.get_backend_pid())
            yield connection
            if name.startswith("feed-first"):
                inserted.set()
                assert release.wait(5), "test did not release the first transaction"
                if rollback:
                    raise RuntimeError("Deliberate rollback")

    monkeypatch.setattr(service, "get_connection", controlled_connection)
    with (
        ThreadPoolExecutor(
            max_workers=1, thread_name_prefix="feed-first"
        ) as first_pool,
        ThreadPoolExecutor(
            max_workers=1, thread_name_prefix="feed-second"
        ) as second_pool,
    ):
        first = first_pool.submit(service.post_user_update, {"body": "First"})
        assert inserted.wait(5)
        second = second_pool.submit(service.post_user_update, {"body": "Second"})
        try:
            assert competing.wait(5)
            deadline = monotonic() + 2
            while True:
                with get_connection() as connection, connection.cursor() as cursor:
                    cursor.execute(
                        "SELECT EXISTS (SELECT 1 FROM pg_locks waiting JOIN pg_locks held "
                        "ON waiting.classid=held.classid AND waiting.objid=held.objid "
                        "AND waiting.objsubid=held.objsubid "
                        "WHERE waiting.locktype='advisory' AND NOT waiting.granted AND held.pid=%s)",
                        (first_pid[0],),
                    )
                    if cursor.fetchone()[0]:
                        break
                assert monotonic() < deadline, (
                    "second post did not wait for the first transaction"
                )
                release.wait(0.01)
            assert service.read_feed({"after_id": 0})["items"] == []
            assert not second.done()
        finally:
            release.set()
        if rollback:
            with pytest.raises(RuntimeError, match="Deliberate rollback"):
                first.result(timeout=5)
            expected = [second.result(timeout=5)]
        else:
            expected = [first.result(timeout=5), second.result(timeout=5)]
            assert expected[0]["id"] < expected[1]["id"]
        assert service.read_feed({"after_id": 0})["items"] == expected


def test_news_feed_concurrent_request_replay_creates_one_update():
    update = {"body": "Once", "request_id": str(uuid4())}
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(service.post_user_update, [update] * 4))
    assert all(result == results[0] for result in results)
    assert service.read_feed()["items"] == [results[0]]


def test_news_feed_lock_wait_is_bounded():
    with get_connection() as connection, connection.cursor() as cursor:
        cursor.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))",
            (service.WRITE_LOCK,),
        )
        with ThreadPoolExecutor(max_workers=1) as pool:
            blocked = pool.submit(service.post_user_update, {"body": "Blocked"})
            with pytest.raises(service.FeedBusy, match="same request_id"):
                blocked.result(timeout=5)
    assert service.read_feed()["items"] == []
