from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

import pytest

from scripts import setup


@pytest.fixture
def preparation(tmp_path, monkeypatch):
    events = []
    monkeypatch.setattr(setup, "ROOT", tmp_path)
    monkeypatch.setattr(setup.sys, "argv", ["setup"])
    monkeypatch.setattr(setup.sys, "version_info", (3, 13, 1))

    @contextmanager
    def lock(_, name):
        events.append(("lock", name))
        yield
        events.append(("unlock", name))

    def prepare(name):
        events.append(("prepare", name))
        return str(tmp_path / name / "bin/python")

    monkeypatch.setattr(setup, "instance_lock", lock)
    monkeypatch.setattr(setup, "prepare_environment", prepare)
    monkeypatch.setattr(
        setup, "install_frontend", lambda **_: events.append("frontend")
    )
    return events


def test_setup_verifies_evaluations_before_authorizing_legacy_application_migration(
    preparation, monkeypatch
):
    def install(_, python, **options):
        preparation.append(("install", Path(python).parent.parent.name, options))

    monkeypatch.setattr(setup, "ensure_backend_dependencies", install)
    setup.main()
    assert preparation == [
        ("lock", "production"),
        ("lock", "development"),
        ("prepare", ".venv-evals"),
        (
            "install",
            ".venv-evals",
            {"upgrade": False, "manifest": "requirements-evals.txt"},
        ),
        ("prepare", ".venv"),
        ("install", ".venv", {"upgrade": False, "migrate_legacy": True}),
        "frontend",
        ("unlock", "development"),
        ("unlock", "production"),
    ]


def test_failed_eval_preparation_leaves_application_environment_untouched(
    preparation, monkeypatch
):
    def fail(*_, **__):
        raise RuntimeError("Evaluation import failed")

    monkeypatch.setattr(setup, "ensure_backend_dependencies", fail)
    with pytest.raises(RuntimeError, match="Evaluation import failed"):
        setup.main()
    assert ("prepare", ".venv") not in preparation
    assert "frontend" not in preparation


def test_preparation_creates_private_environment_with_shared_identity_validation(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(setup, "ROOT", tmp_path)
    created = []
    monkeypatch.setattr(
        setup.venv,
        "EnvBuilder",
        lambda **_: SimpleNamespace(create=lambda directory: created.append(directory)),
    )
    monkeypatch.setattr(
        setup,
        "environment_identity",
        lambda _: {"prefix": str(tmp_path / ".venv-evals")},
    )
    assert setup.prepare_environment(".venv-evals") == str(
        tmp_path / ".venv-evals/bin/python"
    )
    assert created == [tmp_path / ".venv-evals"]


def test_preparation_rejects_symlinked_environment_before_mutation(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(setup, "ROOT", tmp_path)
    destination = tmp_path / "unrelated"
    destination.mkdir()
    (tmp_path / ".venv").symlink_to(destination, target_is_directory=True)
    monkeypatch.setattr(
        setup.venv,
        "EnvBuilder",
        lambda **_: pytest.fail("Must not create through alias"),
    )
    with pytest.raises(RuntimeError, match="symbolic link"):
        setup.prepare_environment(".venv")


def test_preparation_rejects_interpreter_for_another_environment(tmp_path, monkeypatch):
    monkeypatch.setattr(setup, "ROOT", tmp_path)
    python = tmp_path / ".venv/bin/python"
    python.parent.mkdir(parents=True)
    python.write_text("marker")
    monkeypatch.setattr(
        setup, "environment_identity", lambda _: {"prefix": str(tmp_path / "other")}
    )
    with pytest.raises(RuntimeError, match="does not belong"):
        setup.prepare_environment(".venv")
