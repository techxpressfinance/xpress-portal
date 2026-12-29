"""Error tracking (Sentry). Inert unless SENTRY_DSN is set.

What is reported: unhandled exceptions in requests, anything logged at ERROR
(which covers failed scheduler jobs, background tasks and email sends — they log
rather than raise), and startup failures.

This portal holds borrowers' identity and financial details, so events are
scrubbed before they leave: no request bodies, cookies, headers or query
strings, no local variables from stack frames, and no user identity beyond the
internal user id.
"""
from __future__ import annotations

import logging

from app.config import APP_RELEASE, ENVIRONMENT, SENTRY_DSN, SENTRY_TRACES_SAMPLE_RATE
from app.logging_setup import redact, request_context

logger = logging.getLogger(__name__)


def _redact_all(value):
    """Redact every string in an event: a URL can turn up in the log message, its
    parameters, the exception text, the transaction name or a traced call."""
    if isinstance(value, str):
        return redact(value)
    if isinstance(value, dict):
        # Tracing records an outgoing call's query string under its own key.
        return {k: _redact_all(v) for k, v in value.items() if k != "http.query"}
    if isinstance(value, (list, tuple)):
        return [_redact_all(v) for v in value]
    return value


def _scrub(event, _hint):
    request = event.get("request")
    if request:
        for key in ("data", "cookies", "headers", "query_string", "env"):
            request.pop(key, None)
    # Log breadcrumbs carry request paths and recipient addresses.
    event.pop("breadcrumbs", None)
    user = event.get("user")
    if user:
        event["user"] = {"id": user.get("id")} if user.get("id") else {}
    ctx = request_context.get()
    if ctx:
        event["tags"] = {**(event.get("tags") or {}), "request_id": ctx.request_id, "tenant": ctx.tenant}
    return _redact_all(event)


def _git_commit() -> str | None:
    """The deployed commit, so an error can be tied to the release that caused it."""
    import subprocess
    from pathlib import Path

    try:
        out = subprocess.run(
            ["git", "rev-parse", "--short", "HEAD"],
            cwd=Path(__file__).resolve().parent, capture_output=True, text=True, timeout=5,
        )
        return out.stdout.strip() or None
    except Exception:
        return None


def init_error_tracking() -> bool:
    if not SENTRY_DSN:
        return False
    try:
        import sentry_sdk
        from sentry_sdk.integrations.logging import LoggingIntegration
    except ImportError:
        logger.warning("SENTRY_DSN is set but sentry-sdk is not installed — error tracking is OFF")
        return False

    sentry_sdk.init(
        dsn=SENTRY_DSN,
        environment=ENVIRONMENT,
        release=APP_RELEASE or _git_commit(),
        send_default_pii=False,
        include_local_variables=False,
        max_request_body_size="never",
        traces_sample_rate=SENTRY_TRACES_SAMPLE_RATE,
        before_send=_scrub,
        before_send_transaction=_scrub,
        integrations=[LoggingIntegration(level=None, event_level=logging.ERROR)],
    )
    logger.info("Error tracking enabled (environment=%s)", ENVIRONMENT)
    return True
