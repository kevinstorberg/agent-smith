from types import SimpleNamespace

import pytest

from evals.shared import runner


def records(caplog):
    return [
        record.billable_event
        for record in caplog.records
        if hasattr(record, "billable_event")
    ]


@pytest.fixture
def scripted_runner(monkeypatch, caplog):
    import anthropic
    import google.generativeai as genai
    import openai

    monkeypatch.setattr(runner, "require_model_calls_allowed", lambda: None)
    monkeypatch.setattr(runner, "_load_rules_context", lambda: "PRIVATE_SYSTEM")
    for key in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY"):
        monkeypatch.setenv(key, "fake-key")

    def install(provider, failure=None, fail_at="iteration"):
        calls = []

        def started(phase):
            assert [record["phase"] for record in records(caplog)] == ["START"]
            calls.append(phase)
            if failure is not None and fail_at == phase:
                raise failure

        def texts():
            started("iteration")
            yield "PRIVATE_REPLY"
            yield None
            yield " tail"

        class Stream:
            def __enter__(self):
                started("enter")
                return self

            def __exit__(self, *_):
                started("close")

            @property
            def text_stream(self):
                return texts()

            def __iter__(self):
                return (
                    SimpleNamespace(
                        choices=[SimpleNamespace(delta=SimpleNamespace(content=text))]
                    )
                    for text in texts()
                )

        def create(**kwargs):
            started("create")
            calls.append(kwargs)
            return Stream()

        if provider == "anthropic":
            monkeypatch.setattr(
                anthropic,
                "Anthropic",
                lambda **_: SimpleNamespace(messages=SimpleNamespace(stream=create)),
            )
            model = "claude-test"
        elif provider == "openai":
            monkeypatch.setattr(
                openai,
                "OpenAI",
                lambda **_: SimpleNamespace(
                    chat=SimpleNamespace(completions=SimpleNamespace(create=create))
                ),
            )
            model = "gpt-test"
        else:

            def generate(prompt, **kwargs):
                started("create")
                calls.append({"prompt": prompt, **kwargs})
                return (SimpleNamespace(text=text) for text in texts())

            monkeypatch.setattr(genai, "configure", lambda **_: None)
            monkeypatch.setattr(
                genai,
                "GenerativeModel",
                lambda *_, **__: SimpleNamespace(generate_content=generate),
            )
            model = "gemini-test"
        return model, calls

    return install
