"""Log lines and Sentry events: traceable to a request, and free of secrets."""
import io
import logging
import re
import threading

import httpx
import pytest
import sentry_sdk
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
from sentry_sdk.integrations.logging import LoggingIntegration
from sentry_sdk.transport import Transport

from app import main
from app.logging_setup import ContextFormatter, redact
from app.middleware.logging import RequestLoggingMiddleware
from app.observability import _scrub
from app.services import email
from app.services.auth import create_access_token

SECRET = "s3cretTokenValue123"


@pytest.fixture
def output():
    """Everything the root logger writes, through the app's own formatter."""
    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    handler.setFormatter(ContextFormatter("%(levelname)s [%(context)s] %(name)s: %(message)s"))
    root = logging.getLogger()
    level = root.level
    root.addHandler(handler)
    root.setLevel(logging.INFO)
    yield stream
    root.removeHandler(handler)
    root.setLevel(level)


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(main, "ENVIRONMENT", "production")
    app = FastAPI()
    app.add_exception_handler(Exception, main._global_exception_handler)
    app.add_middleware(RequestLoggingMiddleware)

    @app.get("/api/public/apply/{token}")
    def apply(token: str):
        logging.getLogger("app.test").info("inside the endpoint")
        return {}

    @app.get("/api/public/track/{token}")
    def unavailable(token: str):
        return JSONResponse(status_code=503, content={})

    @app.get("/boom")
    def boom():
        raise RuntimeError(f"no answer from https://api.example.com/x?guid={SECRET}")

    return TestClient(app, raise_server_exceptions=False)


@pytest.fixture
def sentry_events():
    events = []

    class Capture(Transport):
        def capture_envelope(self, envelope):
            events.extend(i.payload.json for i in envelope.items if i.headers.get("type") in ("event", "transaction"))

    with sentry_sdk.isolation_scope():
        sentry_sdk.init(
            dsn="https://key@sentry.invalid/1", transport=Capture, send_default_pii=False,
            include_local_variables=False, max_request_body_size="never", traces_sample_rate=1.0,
            before_send=_scrub, before_send_transaction=_scrub,
            integrations=[LoggingIntegration(level=None, event_level=logging.ERROR)],
        )
        yield events
        sentry_sdk.init()


@pytest.mark.parametrize("text", [
    f"GET /api/public/apply/{SECRET}/profile/sign",
    f"https://portal.example.com/track/{SECRET}",
    f"/setup-account?token={SECRET}&redirect=/x",
    f"POST https://flow.example.com/invoke?sp=run&sig={SECRET}",
    f"for url 'https://abr.example.com/x?searchString=1&authenticationGuid={SECRET}'",
    f"connected to rediss://default:{SECRET}@cache.example.com:6379/0",
])
def test_redact_removes_secrets(text):
    assert SECRET not in redact(text)


def test_redact_leaves_ordinary_text_alone():
    text = "PATCH /api/applications/42 200 | stored s3://bucket/a.pdf, status=approved"
    assert redact(text) == text


def test_every_line_of_a_request_carries_its_id_tenant_and_user(client, output):
    token = create_access_token("user-1", "broker", "tenant-1")
    response = client.get(
        f"/api/public/apply/{SECRET}?q=Jane+Citizen",
        headers={"Authorization": f"Bearer {token}", "X-Tenant-Slug": "acme"},
    )
    prefix = f"[req={response.headers['X-Request-ID']} tenant=acme user=user-1]"
    lines = [line for line in output.getvalue().splitlines() if "xpress.access" in line or "app.test" in line]
    assert len(lines) == 2 and all(prefix in line for line in lines)
    assert "/api/public/apply/[token]?q 200" in output.getvalue()
    assert SECRET not in output.getvalue() and "Jane" not in output.getvalue()


def test_a_crash_is_traceable_and_redacted(client, output):
    response = client.get("/boom")
    request_id = response.headers["X-Request-ID"]
    text = output.getvalue()
    assert re.search(rf"WARNING \[req={request_id} .*xpress\.access: GET /boom 500", text)
    assert re.search(rf"ERROR \[req={request_id} .*Unhandled exception on GET /boom", text)
    assert "RuntimeError" in text and SECRET not in text


def test_outgoing_request_urls_are_not_logged(output):
    with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(200))) as http:
        http.get(f"https://abr.example.com/x?guid={SECRET}")
    assert "abr.example.com" not in output.getvalue()


def test_email_thread_keeps_the_request_context(client, output, monkeypatch):
    from app.logging_setup import RequestContext, request_context

    done = threading.Event()

    def send(*_args):
        logging.getLogger("app.email").warning("send failed")
        done.set()

    monkeypatch.setattr(email, "_send_email", send)
    reset = request_context.set(RequestContext("abc12345", "acme", "user-1"))
    try:
        email._send_async("someone@example.com", "subject", "body")
    finally:
        request_context.reset(reset)
    assert done.wait(5)
    assert "[req=abc12345 tenant=acme user=user-1] app.email: send failed" in output.getvalue()


def test_sentry_events_hold_no_secrets_and_one_report_per_crash(client, sentry_events):
    handled = client.get(f"/api/public/track/{SECRET}?token={SECRET}")
    crashed = client.get("/boom")
    errors = [e for e in sentry_events if e.get("type") != "transaction"]
    assert [e["tags"]["request_id"] for e in errors] == [
        handled.headers["X-Request-ID"], crashed.headers["X-Request-ID"],
    ]
    assert len(sentry_events) > len(errors)  # traces were captured too
    assert SECRET not in str(sentry_events)
