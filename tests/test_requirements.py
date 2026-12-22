from pathlib import Path

import pytest

from scripts.shared.requirements import requirements_snapshot


def test_recursive_manifest_reads_includes_and_detects_nested_changes(tmp_path):
    manifest = tmp_path / "requirements.txt"
    common = tmp_path / "requirements-common.txt"
    nested = tmp_path / "versions.txt"
    manifest.write_text("-r requirements-common.txt\napplication==1\n")
    common.write_text("--requirement=versions.txt\ncommon>=2 # explanation\n")
    nested.write_text("# pinned version\nruff==0.17.8\n")
    before = requirements_snapshot(manifest)
    assert before.requirements == ("ruff==0.17.8", "common>=2", "application==1")
    assert before.files == (manifest, common, nested)
    assert requirements_snapshot(manifest) == before
    nested.write_text("ruff==0.17.9\n")
    assert requirements_snapshot(manifest).fingerprint != before.fingerprint


def test_shared_include_is_read_once_and_quoted_paths_are_supported(tmp_path):
    manifest = tmp_path / "requirements.txt"
    common = tmp_path / "common requirements.txt"
    common.write_text("example==1\n")
    manifest.write_text(
        '-r "common requirements.txt"\n--requirement "common requirements.txt"\n'
    )
    assert requirements_snapshot(manifest).requirements == ("example==1",)


@pytest.mark.parametrize(
    "include", ["-r requirements.txt", "--requirement=requirements.txt"]
)
def test_cyclic_includes_fail_with_diagnostics(tmp_path, include):
    manifest = tmp_path / "requirements.txt"
    manifest.write_text(include)
    with pytest.raises(ValueError, match="cycle"):
        requirements_snapshot(manifest)


@pytest.mark.parametrize(
    "directive",
    [
        "-r https://example.invalid/requirements.txt",
        "--index-url https://example.invalid",
        "-c constraints.txt",
        "package==1 \\",
    ],
)
def test_unsupported_inputs_fail_before_pip(tmp_path, directive):
    manifest = tmp_path / "requirements.txt"
    manifest.write_text(directive)
    with pytest.raises(ValueError, match="Requirements|requirements"):
        requirements_snapshot(manifest)


def test_missing_and_escaping_includes_are_rejected(tmp_path):
    manifest = tmp_path / "requirements.txt"
    manifest.write_text("-r missing.txt")
    with pytest.raises(FileNotFoundError):
        requirements_snapshot(manifest)
    manifest.write_text("-r ../outside.txt")
    with pytest.raises(ValueError, match="escapes"):
        requirements_snapshot(manifest)


def test_repository_manifests_keep_conflicting_dependencies_in_separate_environments():
    from scripts.shared import requirements

    root = Path(requirements.__file__).resolve().parents[2]
    application = requirements_snapshot(root / "requirements.txt")
    evaluations = requirements_snapshot(root / "requirements-evals.txt")
    assert "transformers>=5.25.0,<6.0" in application.requirements
    assert not any(line.startswith("deepeval") for line in application.requirements)
    assert "deepeval>=4.3.7,<5.0" in evaluations.requirements
    assert not any(
        line.startswith(
            ("transformers", "sentence-transformers", "langchain-huggingface")
        )
        for line in evaluations.requirements
    )
