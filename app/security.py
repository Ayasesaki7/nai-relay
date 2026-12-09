"""Security primitives: streaming body limit, trusted proxy IP, auth rate limit, secret redaction, and scoped CORS."""
import ipaddress
import math
import os
import re
import threading
import time
from typing import Iterable

from fastapi import Request
from starlette.responses import JSONResponse


class BodyTooLargeError(Exception):
    """Raised when an incoming request body exceeds the configured byte limit."""


class BadContentLengthError(Exception):
    """Raised when a Content-Length header is malformed or negative."""


MAIN_SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": (
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
        "img-src 'self' blob: data:; font-src 'self' data:; connect-src 'self'; "
        "media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    ),
}

MANAGE_SECURITY_HEADERS = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": (
        "default-src 'self'; style-src 'self' 'unsafe-inline'; "
        "frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    ),
}

_SECRET_PATTERNS = (
    re.compile(r"pst-[A-Za-z0-9_-]{12,}"),
    re.compile(r"Bearer\s+[A-Za-z0-9._-]{10,}", re.IGNORECASE),
    re.compile(r"sk-[A-Za-z0-9_-]{10,}"),
)


def redact_secrets(text: str, extra: Iterable[str] = ()) -> str:
    """Mask upstream PSTs, proxy sk- keys, Bearer tokens, and caller-supplied secrets."""
    if not isinstance(text, str) or not text:
        return ""
    out = text
    for secret in extra:
        if isinstance(secret, str) and len(secret) >= 8:
            out = out.replace(secret, "***")
    out = _SECRET_PATTERNS[0].sub("pst-***", out)
    out = _SECRET_PATTERNS[1].sub("Bearer ***", out)
    out = _SECRET_PATTERNS[2].sub("sk-***", out)
    return out


async def read_body_limited(request: Request, max_bytes: int) -> bytes:
    """Read request body incrementally so chunked uploads cannot exhaust memory."""
    cl_raw = request.headers.get("content-length")
    if cl_raw is not None and cl_raw.strip() != "":
        try:
            cl = int(cl_raw.strip())
        except ValueError:
            raise BadContentLengthError("Invalid Content-Length header") from None
        if cl < 0:
            raise BadContentLengthError("Invalid Content-Length header")
        if cl > max_bytes:
            raise BodyTooLargeError("Request body too large")

    buf = bytearray()
    async for chunk in request.stream():
        if not chunk:
            continue
        if len(buf) + len(chunk) > max_bytes:
            raise BodyTooLargeError("Request body too large")
        buf.extend(chunk)
    return bytes(buf)


def _trusted_proxy_networks() -> list:
    raw = os.environ.get("TRUSTED_PROXIES", "").strip()
    nets = []
    for item in raw.split(","):
        item = item.strip()
        if not item:
            continue
        try:
            nets.append(ipaddress.ip_network(item, strict=False))
        except ValueError:
            continue
    return nets


def _parse_ip(raw: str):
    host = (raw or "").strip()
    if host.startswith("[") and "]" in host:
        host = host[1:host.index("]")]
    elif host.count(":") == 1 and "." in host:
        host = host.split(":", 1)[0]
    host = host.split("%", 1)[0]
    try:
        return ipaddress.ip_address(host)
    except ValueError:
        return None


_DEFAULT_PROXY_NETWORKS = (
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("100.64.0.0/10"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("fc00::/7"),
    ipaddress.ip_network("fe80::/10"),
)


def _is_trusted_proxy(host: str, extra_nets: list) -> bool:
    if not host:
        return False
    if host in ("127.0.0.1", "::1", "testclient"):
        return True
    ip = _parse_ip(host)
    if ip is None:
        return False
    if any(ip in net for net in _DEFAULT_PROXY_NETWORKS):
        return True
    return any(ip in net for net in extra_nets)


def client_ip(request: Request) -> str:
    """Resolve client IP, honoring X-Forwarded-For only when connected via a trusted reverse proxy."""
    peer = request.client.host if request.client else ""
    extra_nets = _trusted_proxy_networks()
    if not _is_trusted_proxy(peer, extra_nets):
        return peer or "-"
    xff = request.headers.get("x-forwarded-for", "")
    if not xff:
        return peer or "-"
    hops = [h.strip() for h in xff.split(",") if h.strip()]
    valid_hops = [h for h in hops if _parse_ip(h) is not None]
    if not valid_hops:
        return peer or "-"
    for hop in reversed(valid_hops):
        if not _is_trusted_proxy(hop, extra_nets):
            return str(_parse_ip(hop))
    return str(_parse_ip(valid_hops[0]))


class AuthRateLimiter:
    """Lenient sliding-window rate limiter on repeated 401 proxy authentication failures."""

    def __init__(self, limit: int | None = None, window: float | None = None, block_seconds: float | None = None):
        self._limit = limit
        self._window = window
        self._block_seconds = block_seconds
        self._lock = threading.Lock()
        self._fails: dict[str, list[float]] = {}
        self._blocked: dict[str, float] = {}

    def _cfg(self) -> tuple[int, float, float]:
        limit = self._limit if self._limit is not None else int(os.environ.get("AUTH_FAIL_LIMIT", "20") or 20)
        window = self._window if self._window is not None else float(os.environ.get("AUTH_FAIL_WINDOW", "60") or 60)
        block = self._block_seconds if self._block_seconds is not None else float(os.environ.get("AUTH_BLOCK_SECONDS", "60") or 60)
        return max(1, limit), max(1.0, window), max(1.0, block)

    def reset(self) -> None:
        with self._lock:
            self._fails.clear()
            self._blocked.clear()

    def is_blocked(self, ip: str, now: float | None = None) -> int:
        if not ip or ip == "-":
            return 0
        t = time.monotonic() if now is None else now
        with self._lock:
            until = self._blocked.get(ip)
            if not until:
                return 0
            if until <= t:
                self._blocked.pop(ip, None)
                return 0
            return max(1, math.ceil(until - t))

    def record_failure(self, ip: str, now: float | None = None) -> bool:
        """Record a failed auth attempt. Returns True on the exact transition into blocked state."""
        if not ip or ip == "-":
            return False
        limit, window, block = self._cfg()
        t = time.monotonic() if now is None else now
        cutoff = t - window
        with self._lock:
            if len(self._fails) > 2000:
                self._prune(cutoff, t)
            until = self._blocked.get(ip)
            if until and until > t:
                return False
            self._blocked.pop(ip, None)
            ts = [x for x in self._fails.get(ip, []) if x >= cutoff]
            ts.append(t)
            if len(ts) >= limit:
                self._fails.pop(ip, None)
                self._blocked[ip] = t + block
                return True
            self._fails[ip] = ts
            return False

    def _prune(self, cutoff: float, now: float) -> None:
        stale_fails = [k for k, v in self._fails.items() if not v or v[-1] < cutoff]
        for k in stale_fails:
            self._fails.pop(k, None)
        stale_blocked = [k for k, v in self._blocked.items() if v <= now]
        for k in stale_blocked:
            self._blocked.pop(k, None)


def is_public_cors_path(path: str) -> bool:
    """Return True for NAI-compatible endpoints and health check that allow third-party web clients."""
    return (
        path == "/healthz"
        or path == "/proxy/me"
        or path.startswith("/ai/")
        or path.startswith("/user/")
    )


def allowed_internal_origins(headers: dict[str, str], scheme: str = "https") -> set[str]:
    """Compute allowed same-origin origins for internal /proxy/* endpoints."""
    domain = os.environ.get("DOMAIN", "").strip()
    host = headers.get("host", "").strip()
    if domain:
        allowed = {f"https://{domain}"}
        if host.startswith(("127.0.0.1:", "localhost:")) or host in ("127.0.0.1", "localhost"):
            allowed.add(f"{scheme}://{host}")
        return allowed
    if host:
        return {f"{scheme}://{host}"}
    return set()


class ScopedCORSMiddleware:
    """Pure ASGI middleware: '*' for NAI-compatible APIs, strict same-origin for internal /proxy/* routes."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")
        method = scope.get("method", "GET")
        req_headers = {k.decode("latin1").lower(): v.decode("latin1") for k, v in scope.get("headers", [])}
        origin = req_headers.get("origin", "").strip()

        if is_public_cors_path(path):
            cors_headers = [
                (b"access-control-allow-origin", b"*"),
                (b"access-control-allow-methods", b"GET, POST, PUT, PATCH, DELETE, OPTIONS"),
                (b"access-control-allow-headers", b"*"),
            ]
            if method == "OPTIONS":
                await send({
                    "type": "http.response.start",
                    "status": 204,
                    "headers": cors_headers + [(b"access-control-max-age", b"86400")],
                })
                await send({"type": "http.response.body", "body": b""})
                return

            async def send_public(message):
                if message["type"] == "http.response.start":
                    hdrs = list(message.get("headers", []))
                    hdrs.extend(cors_headers)
                    message = {**message, "headers": hdrs}
                await send(message)

            await self.app(scope, receive, send_public)
            return

        if path.startswith("/proxy/") and origin:
            scheme = scope.get("scheme", "https")
            allowed = allowed_internal_origins(req_headers, scheme)
            if origin not in allowed:
                resp = JSONResponse({"statusCode": 403, "message": "Cross-origin access denied"}, status_code=403)
                await resp(scope, receive, send)
                return

            cors_headers = [
                (b"access-control-allow-origin", origin.encode("latin1")),
                (b"access-control-allow-methods", b"GET, POST, PUT, PATCH, DELETE, OPTIONS"),
                (b"access-control-allow-headers", b"Authorization, Content-Type"),
                (b"vary", b"Origin"),
            ]
            if method == "OPTIONS":
                await send({
                    "type": "http.response.start",
                    "status": 204,
                    "headers": cors_headers + [(b"access-control-max-age", b"86400")],
                })
                await send({"type": "http.response.body", "body": b""})
                return

            async def send_internal(message):
                if message["type"] == "http.response.start":
                    hdrs = list(message.get("headers", []))
                    hdrs.extend(cors_headers)
                    message = {**message, "headers": hdrs}
                await send(message)

            await self.app(scope, receive, send_internal)
            return

        await self.app(scope, receive, send)
