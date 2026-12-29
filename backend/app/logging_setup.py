"""Process-wide logging: one line format, request context, and redaction.

Every line names the request, tenant and user it belongs to, so the lines of one
failing request can be pulled out by the id the browser got in X-Request-ID.

Links and URLs here carry credentials (apply/tracking tokens, the ABR GUID, the
Power Automate signature), so secrets are stripped from the finished text of each
line, tracebacks included, rather than trusting every call site to remember.
"""
from __future__ import annotations

import logging
import re
from contextvars import ContextVar
from dataclasses import dataclass


@dataclass(frozen=True)
class RequestContext:
    request_id: str
    tenant: str
    user: str


request_context: ContextVar[RequestContext | None] = ContextVar("request_context", default=None)


_REDACTIONS = (
    # user:password@ in connection URLs
    (re.compile(r"(://)[^/\s@\"']+@"), r"\1[redacted]@"),
    # the whole query string of any absolute URL
    (re.compile(r"(https?://[^\s?\"'<>]+)\?[^\s\"'<>]+"), r"\1?[redacted]"),
    # no-login links, API and portal form alike
    (re.compile(r"(/(?:apply|track)/)[^/\s?#\"'<>]+"), r"\1[token]"),
    # credentials in a bare query string
    (
        re.compile(r"\b([\w-]*(?:token|guid|sig|signature|secret|password|api_?key))=[\w.~%+/-]{8,}", re.IGNORECASE),
        r"\1=[redacted]",
    ),
)


def redact(text: str) -> str:
    for pattern, replacement in _REDACTIONS:
        text = pattern.sub(replacement, text)
    return text


def query_names(query: str) -> str:
    """A query string for the log: which parameters were sent, never their values
    (they hold tokens, and the names people type into search)."""
    names = [part.split("=", 1)[0] for part in query.split("&") if "=" in part]
    return "?" + "&".join(names) if names else ""


class ContextFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        ctx = request_context.get()
        record.context = f"req={ctx.request_id} tenant={ctx.tenant} user={ctx.user}" if ctx else "-"
        return redact(super().format(record))


def configure_logging() -> None:
    handler = logging.StreamHandler()
    handler.setFormatter(ContextFormatter(
        "%(asctime)s %(levelname)-8s [%(context)s] %(name)s: %(message)s", datefmt="%Y-%m-%dT%H:%M:%S",
    ))
    logging.basicConfig(level=logging.INFO, handlers=[handler])

    # These log each outgoing URL at INFO, credentials and all.
    for name in ("httpx", "httpcore"):
        logging.getLogger(name).setLevel(logging.WARNING)

    # Uvicorn has set up its own handlers by the time the app is imported. Its
    # access log repeats ours with raw URLs; its other lines (crash tracebacks
    # among them) should go through the formatter above. Done here rather than
    # with --no-access-log because the systemd unit is maintained by hand.
    logging.getLogger("uvicorn.access").disabled = True
    uvicorn_logger = logging.getLogger("uvicorn")
    uvicorn_logger.handlers.clear()
    uvicorn_logger.propagate = True
