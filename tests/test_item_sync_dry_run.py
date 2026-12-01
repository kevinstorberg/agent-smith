from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sys

import pytest

from scripts.shared import agents, fs, hook_utils, mcp_utils, paths
from scripts.shared.file_ownership import BACKUP_SUFFIX, publish_files
from services import db
from services.api.models import agent as agent_model
from services.api.models import hook as hook_model
from services.api.models import tool as tool_model
from services.api.models.hook import HookSettings
from services.api.models.shared import harness


CASES = [
    ("rule", False),
    ("rule", True),
    ("skill", False),
    ("tool", False),
    ("hook", False),
    ("agent", False),
]


def tree_snapshot(root: Path) -> dict:
    result = {}
    for path in sorted(root.rglob("*")):
        stat = path.stat()
        result[str(path.relative_to(root))] = (
            path.read_bytes() if path.is_file() else None,
            stat.st_mode,
            stat.st_mtime_ns,
            stat.st_ino,
        )
    return result


@pytest.fixture
def deployment(tmp_path, monkeypatch):
    dest = tmp_path / "client"
    cfg = {
        **agents.AGENT_TARGETS["claude"],
        "rules_file": str(dest / "CLAUDE.md"),
        "rules_dir": str(dest / "rules"),
        "skills_dir": str(dest / "skills"),
        "agents_dir": str(dest / "agents"),
        "mcp_file": str(dest / "mcp.json"),
        "hooks_file": str(dest / "settings.json"),
    }
    targets = {"claude": cfg}
    for module in (agents, hook_utils, mcp_utils):
        monkeypatch.setattr(module, "AGENT_TARGETS", targets)
    monkeypatch.setattr(mcp_utils, "REPO_ROOT", tmp_path)
    initial = {
        "rules/manual.md": "manual rule\n",
        "skills/manual/SKILL.md": "manual skill\n",
        "agents/manual.md": "manual agent\n",
        "mcp.json": json.dumps(
            {
                "keep": True,
                "mcpServers": {"manual": {"url": "https://manual.invalid/mcp"}},
            }
        ),
        "settings.json": json.dumps({"keep": True, "hooks": {"Manual": []}}),
    }
    publish_files(
        dest,
        "claude:rules-file",
        {"CLAUDE.md": "existing rules\n"},
        write=fs.atomic_write,
    )
    for relative, content in initial.items():
        path = dest / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
    monkeypatch.setattr(db, "init_db", lambda: None)
    monkeypatch.setattr(paths, "bootstrap", lambda: None)
    monkeypatch.setenv("DEVICE_NAME", "preview-test")
    monkeypatch.setattr(sys, "path", list(sys.path))
    spec = importlib.util.spec_from_file_location(
        "item_sync_preview_cli", Path(__file__).resolve().parents[1] / "scripts/sync.py"
    )
    cli = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cli)
    return dest, cli


def configure_item(monkeypatch, item_type: str, clone: bool) -> None:
    item = {
        "id": 17,
        "name": "selected",
        "agents": ["claude"],
        "clone_as_skill": clone,
        "configs": [
            {
                "device": "*",
                "repo": "*",
                "agents": ["claude"],
                "enabled": True,
                "exclude": False,
            }
        ],
        "content": {
            "body": "selected content\n",
            "metadata": {"files": {"references/note.txt": "reference content\n"}},
        },
    }
    monkeypatch.setattr(harness, "get_item_by_id", lambda kind, identifier: item)
    monkeypatch.setattr(
        harness, "list_items_full", lambda kind: [item] if kind == item_type else []
    )
    monkeypatch.setattr(
        "services.api.models.harness_config.list_configs", lambda *args: item["configs"]
    )
    monkeypatch.setattr(
        tool_model,
        "collect_tools_from_db",
        lambda agent: {"selected": {"url": "https://selected.invalid/mcp"}},
    )
    monkeypatch.setattr(
        hook_model, "collect_hook_settings_from_db", lambda agent: HookSettings({}, [])
    )
    monkeypatch.setattr(
        agent_model,
        "collect_agents_from_db",
        lambda agent: {"selected": {"body": "selected agent\n", "metadata": {}}},
    )


@pytest.mark.parametrize("invalid", [None, "false", 0, 1])
def test_per_item_rejects_nonboolean_preview_before_reading_or_publishing(
    deployment, monkeypatch, invalid
):
    dest, _ = deployment
    before = tree_snapshot(dest)

    def forbidden_read(*args):
        pytest.fail("invalid dry_run reached the database")

    monkeypatch.setattr(harness, "get_item_by_id", forbidden_read)

    with pytest.raises(ValueError, match="dry_run must be a boolean"):
        fs.sync_item("rule", 17, dry_run=invalid)

    assert tree_snapshot(dest) == before


@pytest.mark.parametrize(("item_type", "clone"), CASES)
def test_per_item_cli_dry_run_preserves_deployment_tree(
    deployment, monkeypatch, capsys, item_type, clone
):
    dest, cli = deployment
    configure_item(monkeypatch, item_type, clone)
    before = tree_snapshot(dest)
    monkeypatch.setattr(
        sys,
        "argv",
        ["sync.py", "--dry-run", "--item-type", item_type, "--item-id", "17"],
    )

    assert cli.main() == 0

    assert tree_snapshot(dest) == before
    output = capsys.readouterr().out
    assert "would" in output.lower()
    assert "Would sync" in output


@pytest.mark.parametrize(("item_type", "clone"), CASES)
def test_per_item_default_still_publishes_to_temporary_targets(
    deployment, monkeypatch, item_type, clone
):
    dest, _ = deployment
    configure_item(monkeypatch, item_type, clone)

    result = fs.sync_item(item_type, 17, "preview-test")

    assert result["success"] is True
    assert result["message"].startswith("Synced to ")
    assert (dest / "rules/manual.md").read_text() == "manual rule\n"
    assert (dest / "skills/manual/SKILL.md").read_text() == "manual skill\n"
    assert (dest / "agents/manual.md").read_text() == "manual agent\n"
    if item_type == "rule":
        assert (dest / "rules/selected.md").read_text() == "selected content\n"
        if clone:
            assert (
                dest / "skills/selected/SKILL.md"
            ).read_text() == "selected content\n"
    elif item_type == "skill":
        assert (dest / "skills/selected/SKILL.md").read_text() == "selected content\n"
        assert (
            dest / "skills/selected/references/note.txt"
        ).read_text() == "reference content\n"
    elif item_type == "tool":
        assert (
            json.loads((dest / "mcp.json").read_text())["mcpServers"]["selected"]["url"]
            == "https://selected.invalid/mcp"
        )
    elif item_type == "hook":
        assert json.loads((dest / "settings.json").read_text())["hooks"] == {}
    else:
        assert (dest / "agents/selected.md").read_text() == "selected agent\n"


def test_full_sync_collision_names_take_over_for_the_same_env(
    deployment, monkeypatch, capsys
):
    from services.config import APP_ENV

    dest, cli = deployment
    configure_item(monkeypatch, "rule", False)
    (dest / "rules/selected.md").write_text("local edit\n")
    before = tree_snapshot(dest)
    monkeypatch.setattr(sys, "argv", ["sync.py"])

    assert cli.main() == 1

    assert tree_snapshot(dest) == before
    error = capsys.readouterr().err
    assert "Collision at" in error
    assert f"./sync.sh --env {APP_ENV} --dry-run --take-over" in error


def test_full_sync_take_over_previews_then_backs_up_every_conflict(
    deployment, monkeypatch, capsys
):
    dest, cli = deployment
    configure_item(monkeypatch, "rule", True)
    conflicts = ["rules/selected.md", "skills/selected/SKILL.md", "agents/selected.md"]
    for relative in conflicts:
        (dest / relative).parent.mkdir(parents=True, exist_ok=True)
        (dest / relative).write_text("local edit\n")
    before = tree_snapshot(dest)

    monkeypatch.setattr(sys, "argv", ["sync.py", "--dry-run", "--take-over"])
    assert cli.main() == 0
    assert tree_snapshot(dest) == before
    assert capsys.readouterr().out.count("would back up local file") == len(conflicts)

    monkeypatch.setattr(sys, "argv", ["sync.py", "--take-over"])
    assert cli.main() == 0
    for relative in conflicts:
        assert (dest / f"{relative}{BACKUP_SUFFIX}").read_text() == "local edit\n"
        assert (dest / relative).read_text() != "local edit\n"


def test_take_over_is_rejected_for_single_item_sync(deployment, monkeypatch):
    _, cli = deployment
    monkeypatch.setattr(
        sys,
        "argv",
        ["sync.py", "--take-over", "--item-type", "rule", "--item-id", "17"],
    )
    with pytest.raises(SystemExit) as rejection:
        cli.main()
    assert rejection.value.code == 2
