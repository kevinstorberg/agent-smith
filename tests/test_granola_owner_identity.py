from dataclasses import replace
import json

import pytest
from psycopg2.extras import Json

from services.db import get_connection
from services.meetings import digestion, digestion_db, management_db
from services.meetings.participants import (
    email_participant,
    meeting_participants,
    speaker_key,
)
from services.meetings.types import TranscriptPage, TranscriptSegment
from tests.test_meeting_participants import segment, snapshot
from tests.test_meeting_profiles_associations import (
    profiles as profiles,
    store_people,
    stored_state,
    summary,
)
from tests.test_meeting_profiles_db import ready_meeting
from tests.test_meeting_sync import source as source
from tests.test_meeting_transcript_capture import (
    enroll,
    pending as pending,
    provider as provider,
)
from tests.test_meetings_router import client as client


def granola_snapshot(owner=None):
    return {
        **snapshot(),
        "provider": "granola",
        "metadata": {
            "owner": owner
            if owner is not None
            else {"name": "Morgan", "email": " Morgan@Example.test "},
        },
    }


def test_granola_me_resolves_to_each_note_owner_without_rewriting_speaker_metadata():
    segments = [
        segment(0, source="microphone", attribution="me"),
        segment(1, source="microphone", attribution="me", name="Me"),
        segment(2, source="speaker", attribution="them"),
        segment(3, source="microphone"),
    ]
    original = [dict(s["speaker"]) for s in segments]
    person = meeting_participants(granola_snapshot(), segments)[0]
    assert person == {
        **email_participant("morgan@example.test", "Morgan"),
        "identity_source": "granola_owner",
        "segment_ids": ["segment-0", "segment-1"],
    }
    other = meeting_participants(
        granola_snapshot({"name": "Riley", "email": "riley@example.test"}), segments
    )[0]
    assert other["id"] != person["id"] and other["email"] == "riley@example.test"
    assert [s["speaker"] for s in segments] == original


@pytest.mark.parametrize(
    "meeting",
    [
        granola_snapshot({}),
        granola_snapshot({"name": "Morgan"}),
        granola_snapshot({"name": "Morgan", "email": "invalid"}),
        {**granola_snapshot(), "provider": "other"},
    ],
)
def test_granola_me_requires_a_verified_note_owner_email_and_provider(meeting):
    assert (
        meeting_participants(
            meeting, [segment(0, source="microphone", attribution="me")]
        )
        == []
    )


def test_granola_owner_does_not_override_explicit_speakers_or_manual_assignments():
    segments = [
        segment(0, source="microphone", attribution="me"),
        segment(
            1,
            source="microphone",
            attribution="me",
            name="Riley",
            email="riley@example.test",
        ),
        segment(2, source="microphone", attribution="me", name="Riley"),
    ]
    meeting = {
        **granola_snapshot(),
        "manual_participants": [
            {
                "name": "Guest",
                "email": "guest@example.test",
                "speaker_key": speaker_key(segments[0]["speaker"]),
            },
        ],
    }
    people = meeting_participants(meeting, segments)
    assert [p["display_name"] for p in people] == ["Guest", "Riley", "Riley"]
    assert people[0]["identity_source"] == "manual_assignment"
    assert all(p["identity_source"] != "granola_owner" for p in people)


def test_explicit_granola_me_takes_precedence_over_historical_model_guesses():
    meeting = {
        **granola_snapshot(),
        "statement_attributions": [
            {
                "segment_id": "segment-0",
                "name": "Wrong",
                "email": "wrong@example.test",
                "confidence": "high",
            },
        ],
    }
    assert (
        meeting_participants(
            meeting, [segment(0, source="microphone", attribution="me")]
        )[0]["email"]
        == "morgan@example.test"
    )


def test_granola_me_uses_captured_owner_instead_of_a_later_note_owner():
    meeting = {
        **granola_snapshot({"name": "Riley", "email": "riley@example.test"}),
        "transcript_metadata": {
            "owner": {"name": "Morgan", "email": "morgan@example.test"}
        },
    }
    segments = [segment(0, source="microphone", attribution="me")]
    assert meeting_participants(meeting, segments)[0]["email"] == "morgan@example.test"
    assert meeting_participants({**meeting, "transcript_metadata": {}}, segments) == []


@pytest.mark.asyncio
async def test_imported_granola_me_is_identified_without_mutating_or_recapturing_transcript(
    pending, provider, monkeypatch
):
    config, _, summary = pending
    config = replace(config, provider="granola")
    summary = replace(
        summary, metadata={"owner": {"name": "Morgan", "email": "morgan@example.test"}}
    )
    monkeypatch.setenv(
        "MEETING_SOURCES_JSON",
        json.dumps(
            {
                config.name: {
                    "provider": "granola",
                    "account_key": config.account_key,
                    "api_key_env": "MEETING_SYNC_TEST_KEY",
                }
            }
        ),
    )
    meeting_id = enroll(config, summary)
    provider.summary = summary
    raw = TranscriptSegment(
        "I will send the checklist.", {"source": "microphone", "attribution": "me"}
    )
    provider.pages = {
        None: TranscriptPage(
            (
                raw,
                TranscriptSegment(
                    "Thanks.", {"source": "speaker", "attribution": "them"}
                ),
            ),
            None,
        )
    }

    assert (await digestion.capture_transcripts(config.name))["outcome"] == "ready"
    stored = digestion_db.get_record(meeting_id)
    imported = digestion_db.get_transcript(meeting_id)["items"]
    assert imported[0]["effective_speaker"]["email"] == "morgan@example.test"
    assert imported[0]["effective_speaker"]["display_name"] == "Morgan"
    assert imported[0]["effective_speaker"]["source"] == "granola_owner"
    assert imported[1]["effective_speaker"] is None
    assert (
        imported[0]["speaker"]
        == stored["transcript"]["segments"][0]["speaker"]
        == raw.speaker
    )
    speakers = management_db.get_participants(meeting_id)["speakers"]
    assert (
        next(s for s in speakers if s["attribution"] == "me")["effective_speaker"][
            "email"
        ]
        == "morgan@example.test"
    )
    assert (await digestion.capture_transcripts(config.name))["outcome"] == "idle"
    assert provider.page_calls == [None]


def test_granola_me_uses_captured_owner_across_transcript_participants_and_profiles(
    client, source, profiles
):
    meeting_id = ready_meeting(source)
    owner, later_owner = profiles("Morgan"), profiles("Riley")
    segment = {
        "id": "segment-0",
        "speaker": {"source": "microphone", "attribution": "me"},
        "text": "I will send it.",
    }
    store_people(meeting_id, segments=[segment])
    with get_connection() as conn, conn.cursor() as cur:
        cur.execute(
            "UPDATE meeting_summaries SET provider='granola',metadata=%s WHERE id=%s",
            (
                Json(
                    {
                        "owner": {
                            "name": later_owner["display_name"],
                            "email": later_owner["email"],
                        }
                    }
                ),
                meeting_id,
            ),
        )
        cur.execute(
            "UPDATE meeting_digestions SET snapshot=%s WHERE meeting_id=%s",
            (
                Json(
                    {
                        "metadata": {
                            "owner": {
                                "name": owner["display_name"],
                                "email": owner["email"],
                            }
                        }
                    }
                ),
                meeting_id,
            ),
        )
    before = stored_state(meeting_id)
    transcript = client.get(f"/api/meetings/{meeting_id}/transcript").json()
    participants = client.get(f"/api/meetings/{meeting_id}/participants").json()
    assert transcript["items"][0]["effective_speaker"]["profile_id"] == owner["id"]
    assert participants["speakers"][0]["effective_speaker"]["profile_id"] == owner["id"]
    assert client.get(f"/api/meetings/{meeting_id}/profiles").json()["items"] == [
        summary(owner)
    ]
    assert stored_state(meeting_id) == before
