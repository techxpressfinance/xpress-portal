import logging
import time
import uuid

from jose import JWTError, jwt
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.requests import Request
from starlette.responses import Response

from app.config import JWT_SECRET_KEY
from app.logging_setup import RequestContext, query_names, redact, request_context
from app.middleware.tenant import resolve_tenant_slug

logger = logging.getLogger("xpress.access")


def _extract_user_from_request(request: Request) -> tuple[str, str]:
    """Return (user_id, role) from JWT without a DB hit. Falls back to '-' on any error."""
    auth = request.headers.get("Authorization", "")
    if not auth.startswith("Bearer "):
        return "-", "-"
    token = auth[7:]
    try:
        payload = jwt.decode(token, JWT_SECRET_KEY, algorithms=["HS256"])
        return payload.get("sub", "-"), payload.get("role", "-")
    except JWTError:
        return "-", "-"


class RequestLoggingMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        request_id = str(uuid.uuid4())[:8]
        request.state.request_id = request_id
        user_id, role = _extract_user_from_request(request)
        # Never reset: a crash is logged by the global exception handler, outside
        # this middleware, and still needs it. Each request runs in its own context.
        # The tenant is the one asked for, which login and unknown-tenant requests have too.
        request_context.set(RequestContext(request_id, resolve_tenant_slug(request) or "-", user_id))
        start = time.time()

        try:
            response = await call_next(request)
        except Exception:
            # The exception handler logs the traceback at ERROR; this is only the
            # access line, kept below ERROR so one crash is one Sentry report.
            self._log(logging.WARNING, request, 500, start, role, "-")
            raise

        status_code = response.status_code
        level = logging.ERROR if status_code >= 500 else logging.WARNING if status_code >= 400 else logging.INFO
        self._log(level, request, status_code, start, role, response.headers.get("content-length", "-"))

        response.headers["X-Request-ID"] = request_id
        return response

    @staticmethod
    def _log(level: int, request: Request, status_code: int, start: float, role: str, size: str) -> None:
        logger.log(
            level,
            "%s %s%s %s %.0fms | ip=%s role=%s size=%s ua=%s",
            request.method,
            redact(request.url.path),
            query_names(request.url.query),
            status_code,
            (time.time() - start) * 1000,
            request.headers.get("x-forwarded-for", request.client.host if request.client else "unknown"),
            role,
            size,
            request.headers.get("user-agent", "-")[:80],
        )
