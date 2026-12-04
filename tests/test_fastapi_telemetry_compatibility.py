from fastapi import FastAPI
from fastapi.testclient import TestClient
from opentelemetry.sdk._logs import LoggerProvider


def test_request_logging_uses_a_compatible_opentelemetry_api():
    provider = LoggerProvider(shutdown_on_exit=False)
    app = FastAPI(
        telemetry={
            "tracing": False,
            "metrics": False,
            "logs": True,
            "logger_provider": provider,
        }
    )

    @app.get("/compatibility")
    def compatible():
        return {"ok": True}

    try:
        with TestClient(app) as client:
            response = client.get("/compatibility")
        assert response.status_code == 200
        assert response.json() == {"ok": True}
    finally:
        provider.shutdown()
