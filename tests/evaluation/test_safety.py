import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

from scripts.shared.automated_tests import PaidModelCallBlocked

ROOT = Path(__file__).resolve().parents[2]


def test_direct_judge_is_denied_before_metric_construction(monkeypatch):
    from evals.shared import judge

    monkeypatch.setattr(
        judge, "GEval", lambda **kwargs: pytest.fail("Judge constructed a live metric")
    )
    with pytest.raises(PaidModelCallBlocked):
        judge.evaluate(
            "synthetic", "synthetic", judge_prompt="synthetic", rule_content="synthetic"
        )


def test_deepeval_cannot_reload_device_dotenv_or_start_telemetry(tmp_path):
    (tmp_path / ".env").write_text("UNEXPECTED_DEVICE_CREDENTIAL=synthetic-canary\n")
    code = """
import json, os, socket
assert os.environ['DEEPEVAL_DISABLE_DOTENV'] == '1'
def reject_network(*args, **kwargs):
    raise AssertionError('SDK attempted external network access during test setup')
socket.getaddrinfo = reject_network
socket.socket.connect = reject_network
import deepeval
from deepeval.telemetry.client import NoopBackend, get_backend, telemetry_opt_out
assert 'UNEXPECTED_DEVICE_CREDENTIAL' not in os.environ
assert telemetry_opt_out()
assert isinstance(get_backend(), NoopBackend)
print(json.dumps({'device_dotenv_loaded': False, 'telemetry': 'disabled'}))
"""
    env = {**os.environ, "PYTHONPATH": str(ROOT)}
    result = subprocess.run(
        [sys.executable, "-c", code],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {
        "device_dotenv_loaded": False,
        "telemetry": "disabled",
    }


def test_deepeval_pytest_plugin_is_opt_in(pytestconfig):
    assert pytestconfig.pluginmanager.is_blocked("deepeval")
