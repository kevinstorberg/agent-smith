from __future__ import annotations

import os

import pytest

from scripts.shared.env import env_prefix, expand_env, load_dotenv, read_env_file


@pytest.mark.parametrize(
    ("name", "prefix"),
    [
        ("opinion_grader", "OPINION_GRADER"),
        ("Kimi K3", "KIMI_K3"),
        ("qwen3-coder.480b", "QWEN3_CODER_480B"),
        ("  chat__Kimi  ", "CHAT_KIMI"),
    ],
)
def test_env_prefix_normalizes_names(name, prefix):
    assert env_prefix(name) == prefix


@pytest.mark.parametrize("name", ["", "!!!", " - "])
def test_env_prefix_rejects_names_without_letters_or_digits(name):
    with pytest.raises(ValueError, match="no letters or digits"):
        env_prefix(name)


def test_read_env_file_preserves_values_without_exporting_them(tmp_path):
    path = tmp_path / ".env"
    path.write_text("# comment\n\nQ='quoted'\nX=1\n")
    assert read_env_file(path) == {"Q": "quoted", "X": "1"}


def test_read_env_file_rejects_duplicates_without_echoing_secrets(tmp_path):
    path = tmp_path / ".env"
    path.write_text("TOKEN=PRIVATE_FIRST\nTOKEN=PRIVATE_SECOND\n")
    with pytest.raises(ValueError, match="Duplicate setting TOKEN") as error:
        read_env_file(path)
    assert "PRIVATE" not in str(error.value)


def test_load_dotenv_does_not_read_device_credentials_during_tests(
    tmp_path, monkeypatch
):
    monkeypatch.delenv("DEVICE_SECRET", raising=False)
    (tmp_path / ".env").write_text("DEVICE_SECRET=PRIVATE\n")
    (tmp_path / ".env.production").write_text("DEVICE_SECRET=PRIVATE_LEGACY\n")
    load_dotenv(tmp_path)
    assert "DEVICE_SECRET" not in os.environ
    assert os.environ["APP_ENV"] == "test"


def test_load_dotenv_missing_file(tmp_path):
    load_dotenv(tmp_path)


def test_expand_env_string(monkeypatch: object):
    monkeypatch.setenv("TOKEN", "abc123")
    assert expand_env("Bearer ${TOKEN}") == "Bearer abc123"


def test_expand_env_unset_passes_through():
    assert expand_env("${DEFINITELY_NOT_SET_XYZ}") == "${DEFINITELY_NOT_SET_XYZ}"


def test_expand_env_dict(monkeypatch: object):
    monkeypatch.setenv("V", "val")
    result = expand_env({"key": "${V}", "nested": {"inner": "${V}"}})
    assert result == {"key": "val", "nested": {"inner": "val"}}


def test_expand_env_list(monkeypatch: object):
    monkeypatch.setenv("V", "x")
    assert expand_env(["${V}", "literal"]) == ["x", "literal"]


def test_expand_env_non_string():
    assert expand_env(42) == 42
    assert expand_env(None) is None


def test_expand_env_extra_supplies_tokens():
    assert (
        expand_env("${REPO_ROOT}/x", extra={"REPO_ROOT": "/host/repo"})
        == "/host/repo/x"
    )


def test_expand_env_extra_takes_precedence_over_environ(monkeypatch: object):
    monkeypatch.setenv("REPO_ROOT", "/app")
    assert expand_env("${REPO_ROOT}", extra={"REPO_ROOT": "/host/repo"}) == "/host/repo"


def test_expand_env_extra_recurses(monkeypatch: object):
    monkeypatch.delenv("REPO_ROOT", raising=False)
    result = expand_env(
        {"hooks": [{"command": "${REPO_ROOT}/run --x ${MISSING}"}]},
        extra={"REPO_ROOT": "/host/repo"},
    )
    assert result == {"hooks": [{"command": "/host/repo/run --x ${MISSING}"}]}


@pytest.mark.parametrize(
    "raw,expected",
    [
        ("'\"quoted-secret\"'", '"quoted-secret"'),
        ("\"'quoted-secret'\"", "'quoted-secret'"),
        ('literal-secret"', 'literal-secret"'),
    ],
)
def test_env_parser_preserves_literal_credential_characters(tmp_path, raw, expected):
    path = tmp_path / ".env"
    path.write_text(f"TOKEN={raw}\n")
    assert read_env_file(path)["TOKEN"] == expected


def test_env_parser_rejects_unclosed_quotes_without_exposing_value(tmp_path):
    path = tmp_path / ".env"
    path.write_text('TOKEN="PRIVATE_SECRET\n')
    with pytest.raises(ValueError, match="Unclosed quoted value for TOKEN") as failure:
        read_env_file(path)
    assert "PRIVATE" not in str(failure.value)
