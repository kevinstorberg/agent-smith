from __future__ import annotations

import os
from pathlib import Path

import pytest

from scripts.shared.env import env_prefix, expand_env, load_dotenv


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


def test_load_dotenv_reads_file(tmp_path: Path, monkeypatch: object):
    monkeypatch.delenv("MY_TEST_VAR", raising=False)
    (tmp_path / ".env.test").write_text("MY_TEST_VAR=hello\n")
    load_dotenv(tmp_path)
    assert os.environ["MY_TEST_VAR"] == "hello"


def test_load_dotenv_skips_comments_and_blanks(tmp_path: Path, monkeypatch: object):
    monkeypatch.delenv("X", raising=False)
    (tmp_path / ".env.test").write_text("# comment\n\n  \nX=1\n")
    load_dotenv(tmp_path)
    assert os.environ["X"] == "1"


def test_load_dotenv_does_not_override(tmp_path: Path, monkeypatch: object):
    monkeypatch.setenv("EXISTING", "original")
    (tmp_path / ".env.test").write_text("EXISTING=overwritten\n")
    load_dotenv(tmp_path)
    assert os.environ["EXISTING"] == "original"


def test_load_dotenv_strips_quotes(tmp_path: Path, monkeypatch: object):
    monkeypatch.delenv("Q", raising=False)
    (tmp_path / ".env.test").write_text("Q='quoted'\n")
    load_dotenv(tmp_path)
    assert os.environ["Q"] == "quoted"


def test_load_dotenv_missing_file(tmp_path: Path):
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
