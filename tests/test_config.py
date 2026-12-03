from __future__ import annotations

import importlib


from services.config import ALL_AGENTS, DASHBOARD_PORT, MCP_BASE
import services.config


def test_all_agents_is_nonempty_list():
    assert isinstance(ALL_AGENTS, list)
    assert len(ALL_AGENTS) > 0


def test_all_agents_contains_known_agents():
    assert "claude" in ALL_AGENTS
    assert "codex" in ALL_AGENTS
    assert "gemini" in ALL_AGENTS


def test_all_agents_are_strings():
    for agent in ALL_AGENTS:
        assert isinstance(agent, str)


def test_dashboard_port_is_digit_string():
    assert DASHBOARD_PORT.isdigit()


def test_mcp_base_format():
    assert MCP_BASE.startswith("http://localhost:")
    assert DASHBOARD_PORT in MCP_BASE


def test_tests_cannot_escape_into_the_production_environment(monkeypatch):
    monkeypatch.setenv("APP_ENV", "production")
    importlib.reload(services.config)
    assert services.config.APP_ENV == "test"
