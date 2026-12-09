import asyncio
import hashlib
import json
import os
import random
import time
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from fastapi import FastAPI, Request
from fastapi.staticfiles import StaticFiles
from starlette.responses import FileResponse, HTMLResponse, JSONResponse, Response, StreamingResponse

from . import billing, config
from . import logger as log
from .control import ControlStore
from .management import bearer, create_router
from .security import (
    AuthRateLimiter,
    BadContentLengthError,
    BodyTooLargeError,
    MAIN_SECURITY_HEADERS,
    MANAGE_SECURITY_HEADERS,
    ScopedCORSMiddleware,
    client_ip,
    read_body_limited,
    redact_secrets,
)
from .tags import TagDict, create_tag_router, keep_updated, DICT_FILE
from .usage import UsageTracker
from .userdata import UserData, create_userdata_router
from .gallery import Gallery, create_gallery_router
from .assets import Assets, create_assets_router
from .booru import Booru, create_booru_router
from .agent import AgentStore, Upstream, create_agent_router

IMAGE = config.IMAGE_UPSTREAM
API = config.API_UPSTREAM

# 白名单：只放行生图和只读的账号信息接口，其余（改密码、改 token、文本生成等）一律拒绝
# 2026-08 起 NAI 把 /user/* 挪到了 image 域名，api 域名会返回 400 "update to the image URL"
ROUTES: dict[tuple[str, str], str] = {
    ("POST", "/ai/generate-image"): IMAGE,
    ("POST", "/ai/generate-image-stream"): IMAGE,
    ("POST", "/ai/augment-image"): IMAGE,
    ("POST", "/ai/encode-vibe"): IMAGE,
    ("GET", "/ai/generate-image/suggest-tags"): IMAGE,
    ("POST", "/ai/upscale"): IMAGE,  # 2026-11 起 api 域名返回 404 "Cannot POST /ai/upscale"
    ("POST", "/ai/annotate-image"): API,
    ("GET", "/user/subscription"): IMAGE,
    ("GET", "/user/data"): IMAGE,
    ("GET", "/user/priority"): IMAGE,
    ("GET", "/user/information"): IMAGE,
}

WEB_DIR = Path(__file__).resolve().parent.parent / "web"

# 透传给客户端的响应头，其余（set-cookie、cf-*、content-encoding 等）丢掉
PASS_RESPONSE_HEADERS = ("content-type", "content-disposition")

MAX_BODY = int(config.MAX_BODY_MB * 1024 * 1024)


class GenQueue:
    """全局串行队列：同一时间只有一个生成请求在跑，前后两次之间留随机间隔。"""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._last_done = 0.0
        self.waiting = 0

    async def acquire(self) -> float:
        start = time.monotonic()
        self.waiting += 1
        try:
            await asyncio.wait_for(self._lock.acquire(), config.QUEUE_TIMEOUT)
        finally:
            self.waiting -= 1
        try:
            gap = self._last_done + config.MIN_INTERVAL + random.uniform(0, config.JITTER) - time.monotonic()
            if gap > 0:
                await asyncio.sleep(gap)
        except BaseException:
            self._lock.release()
            raise
        return time.monotonic() - start

    def release(self) -> None:
        self._last_done = time.monotonic()
        self._lock.release()


class ClosingStreamingResponse(StreamingResponse):
    """客户端中途断开时 Starlette 不会关闭 body 迭代器，这里保证一定关闭，从而释放队列。"""

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self.body_iterator.aclose()


class _AuthRateLimitMiddleware:
    """Pure ASGI middleware: blocks repeated proxy key brute-force attempts per client IP."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")
        method = scope.get("method", "GET")
        if method == "OPTIONS" or not (path.startswith("/ai/") or path.startswith("/user/") or path.startswith("/proxy/")):
            await self.app(scope, receive, send)
            return

        request = Request(scope)
        ip = client_ip(request)
        retry = auth_limiter.is_blocked(ip)
        if retry > 0:
            resp = JSONResponse(
                {"statusCode": 429, "message": f"鉴权失败次数过多，请 {retry} 秒后再试", "source": "proxy"},
                status_code=429,
                headers={"Retry-After": str(retry)},
            )
            await resp(scope, receive, send)
            return

        async def send_checked(message):
            if message["type"] == "http.response.start" and message.get("status") == 401:
                if control.identity(bearer(request)) is None:
                    if auth_limiter.record_failure(ip):
                        log.event(evt="auth_rate_limit", ip=ip, method=method, path=path)
            await send(message)

        await self.app(scope, receive, send_checked)


queue = GenQueue()
control = ControlStore(os.environ.get('CONTROL_FILE', '/app/data/control.json'), config.NAI_TOKEN, config.PROXY_KEYS)
auth_limiter = AuthRateLimiter()
usage_tracker = UsageTracker(os.environ.get('USAGE_FILE') or Path(control.path).parent / 'usage.json')
client: httpx.AsyncClient
tag_dict = TagDict(DICT_FILE)
user_data = UserData(os.environ.get('USER_DATA_DIR') or Path(control.path).parent / 'users')
gallery = Gallery(user_data.root, int(os.environ.get('GALLERY_QUOTA_MB') or 5120) << 20)
assets = Assets(user_data.root, int(os.environ.get('ASSET_QUOTA_MB') or 1024) << 20)


@asynccontextmanager
async def lifespan(app: FastAPI):
    global client
    control.load()
    log.setup()
    auth_limiter.reset()
    if not os.environ.get('USAGE_FILE'):
        usage_tracker.path = Path(control.path).parent / 'usage.json'
    usage_tracker.load_or_seed(config.LOG_DIR, control)
    client = httpx.AsyncClient(
        timeout=httpx.Timeout(config.UPSTREAM_TIMEOUT, connect=15),
        follow_redirects=False,
    )
    log.event(evt="startup", users=sorted(k['name'] for k in control.summary()['keys'] if k['enabled']))
    stop = asyncio.Event()
    updater = asyncio.create_task(keep_updated(tag_dict, stop))
    try:
        yield
    finally:
        stop.set()
        updater.cancel()
        await client.aclose()
        log.close()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(_AuthRateLimitMiddleware)
# 生图兼容接口放开 CORS 供第三方网页端使用，内部 /proxy/* 接口限制同源
app.add_middleware(ScopedCORSMiddleware)
app.include_router(create_router(control, lambda: client,
                                 lambda: {'busy': queue._lock.locked(), 'waiting': queue.waiting},
                                 usage_tracker=usage_tracker))
app.include_router(create_tag_router(control, tag_dict, lambda: client))
app.include_router(create_userdata_router(control, user_data))
app.include_router(create_gallery_router(control, gallery))
app.include_router(create_assets_router(control, assets))
app.include_router(create_booru_router(control, Booru(lambda: client, control.gelbooru_auth)))
agent_store = AgentStore(os.environ.get('AGENT_FILE') or Path(control.path).parent / 'agent.json')
app.include_router(create_agent_router(control, agent_store, Upstream(lambda: client), user_data))


def _error(status: int, message: str, **extra) -> JSONResponse:
    # 和 NAI 的错误格式保持一致，第三方工具能正常显示
    return JSONResponse({"statusCode": status, "message": message, **extra}, status_code=status)


def _client_ip(request: Request) -> str:
    return client_ip(request)


def _authenticate(request: Request) -> str | None:
    identity = control.identity(bearer(request))
    return identity['name'] if identity else None


def _extract_prompt_fields(data: dict, params: dict) -> tuple[str, str, list[str]]:
    pos = ""
    if isinstance(data.get("input"), str):
        pos = data["input"]
    elif isinstance(data.get("prompt"), str):
        pos = data["prompt"]

    neg = ""
    for candidate in (
        params.get("uc"),
        params.get("negative_prompt"),
        ((params.get("v4_negative_prompt") or {}).get("caption") or {}).get("base_caption")
        if isinstance(params.get("v4_negative_prompt"), dict) else None,
    ):
        if isinstance(candidate, str) and candidate:
            neg = candidate
            break

    chars: list[str] = []
    v4p = params.get("v4_prompt")
    if isinstance(v4p, dict):
        cap = v4p.get("caption")
        if isinstance(cap, dict) and isinstance(cap.get("char_captions"), list):
            for cc in cap["char_captions"]:
                if isinstance(cc, dict) and isinstance(cc.get("char_caption"), str) and cc["char_caption"].strip():
                    chars.append(cc["char_caption"].strip())
    if not chars and isinstance(params.get("characterPrompts"), list):
        for cp in params["characterPrompts"]:
            if isinstance(cp, dict) and cp.get("enabled", True) and isinstance(cp.get("prompt"), str) and cp["prompt"].strip():
                chars.append(cp["prompt"].strip())

    return pos, neg, chars


def _summarize(
    path: str,
    body: bytes,
    content_type: str,
    *,
    log_prompt: bool | None = None,
    user_hid_prompt: bool = False,
    subscription: dict | None = None,
) -> tuple[dict, dict | None, dict]:
    """从生图请求里抽出关键参数写日志，不记录图片 base64；按隐私设置决定是否记录提示词。"""
    if log_prompt is None:
        log_prompt = control.log_prompt_enabled if control._data is not None else config.LOG_PROMPT
    empty_cost = {"images": 0, "anlas": 0, "v5_quota": 0, "v5_images": 0, "is_v5": False}
    if "json" not in content_type or not body:
        if path in billing.BILLABLE_PATHS:
            cost = billing.estimate_request_cost(path, None, subscription)
            return {k: cost[k] for k in ("anlas", "v5_quota", "v5_images")}, None, cost
        return {}, None, empty_cost
    try:
        data = json.loads(body)
    except ValueError:
        return {}, None, empty_cost
    if not isinstance(data, dict):
        return {}, None, empty_cost
    params = data.get("parameters")
    if not isinstance(params, dict):
        params = {}

    info: dict = {}
    for k in ("model", "action", "req_type"):
        if data.get(k) is not None:
            info[k] = data[k]
    for k in ("width", "height", "steps", "scale", "sampler", "n_samples", "seed", "strength"):
        v = params.get(k, data.get(k))
        if isinstance(v, (int, float, str)):
            info[k] = v
    if isinstance(params.get("director_reference_images"), list) and params["director_reference_images"]:
        info["char_refs"] = len(params["director_reference_images"])
    if isinstance(params.get("reference_image_multiple"), list) and params["reference_image_multiple"]:
        info["vibes"] = len(params["reference_image_multiple"])

    cost = billing.estimate_request_cost(path, data, subscription) if path in billing.BILLABLE_PATHS else empty_cost
    if path in billing.BILLABLE_PATHS:
        info["anlas"] = cost["anlas"]
        info["v5_quota"] = cost["v5_quota"]
        info["v5_images"] = cost["v5_images"]

    pos, neg, chars = _extract_prompt_fields(data, params)
    has_prompt = bool(pos or neg or chars)
    if log_prompt:
        if pos:
            info["prompt"] = pos[: config.LOG_PROMPT_MAX]
        if neg:
            info["negative"] = neg[: config.LOG_PROMPT_MAX]
        if chars:
            info["char_prompts"] = " | ".join(chars)[: config.LOG_PROMPT_MAX]
    elif user_hid_prompt and has_prompt:
        info["prompt_hidden"] = True

    return info, data, cost


@app.get("/healthz")
async def healthz():
    return {"ok": True, "queue_waiting": queue.waiting}


@app.get("/proxy/me")
async def me(request: Request):
    """前端用来校验 key、显示排队状态与个人配额/隐私偏好，不会请求 NAI。"""
    identity = control.identity(bearer(request))
    if identity is None:
        return _error(401, "Invalid proxy key")
    # id 不随改名、换 key 变化，网页端用它区分各人的本地历史
    return JSONResponse(
        {
            "user": identity['name'],
            "id": identity['id'],
            "is_admin": bool(identity['owner']),
            "queue": {"busy": queue._lock.locked(), "waiting": queue.waiting},
            "preferences": {"no_log_prompt": bool(identity.get("no_log_prompt", False))},
            "log_prompt_server": control.log_prompt_enabled,
            "quota": {
                "limits": identity.get("limits"),
                "usage": usage_tracker.snapshot(identity["id"]),
            },
        },
        headers={"Cache-Control": "no-store"},
    )


@app.patch("/proxy/me/preferences")
async def update_me_preferences(request: Request):
    """允许用户修改自己的隐私偏好（如提示词不记录到日志）。"""
    identity = control.identity(bearer(request))
    if identity is None:
        return _error(401, "Invalid proxy key")
    try:
        raw = await read_body_limited(request, 4096)
    except BodyTooLargeError:
        return _error(413, "Request body too large")
    except BadContentLengthError:
        return _error(400, "Invalid Content-Length header")
    try:
        values = json.loads(raw or b"{}")
    except ValueError:
        return _error(400, "Invalid JSON")
    if not isinstance(values, dict) or set(values) - {"no_log_prompt"} or "no_log_prompt" not in values:
        return _error(400, "请求格式不对")
    try:
        prefs = control.set_user_preferences(identity["id"], no_log_prompt=values["no_log_prompt"])
    except ValueError as exc:
        return _error(400, str(exc))
    log.event(evt="user_pref", user=identity["name"], uid=identity["id"], **prefs)
    return JSONResponse({"ok": True, "preferences": prefs}, headers={"Cache-Control": "no-store"})


# 自带的网页前端；必须注册在下面的通配路由之前。
# 页面里的脚本和样式走 /static/v/<版本>/…，版本是网页文件内容的哈希：
# 更新后地址就变了，浏览器和 Cloudflare 不会继续用旧缓存（JS 里的相对 import 也跟着变）。
def _asset_version() -> str:
    digest = hashlib.sha256()
    for p in sorted(WEB_DIR.rglob("*")):
        if p.is_file():
            digest.update(p.relative_to(WEB_DIR).as_posix().encode() + b"\0" + p.read_bytes())
    return digest.hexdigest()[:12]


ASSET_VERSION = _asset_version()


def _page(name: str, headers: dict) -> HTMLResponse:
    html = (WEB_DIR / name).read_text(encoding="utf-8").replace("__V__", ASSET_VERSION)
    return HTMLResponse(html, headers=headers)


UI_COOKIE = "nai_ui"


@app.get("/", include_in_schema=False)
async def index(request: Request):
    # 新版（分页面）是默认；Cookie nai_ui=classic 时给旧版单页界面，两边页面里都有切换按钮
    name = "index.html" if request.cookies.get(UI_COOKIE) == "classic" else "studio.html"
    return _page(name, {"Cache-Control": "no-cache", "Vary": "Cookie", **MAIN_SECURITY_HEADERS})


@app.get("/static/v/{ver}/{name:path}", include_in_schema=False)
async def versioned_static(ver: str, name: str):
    # 只服务当前内容的版本。旧版本地址直接失效：文件内容变了，旧 URL 就不该再吐得出来，
    # 否则边缘缓存（immutable 一年）会把已经撤下的前端文件继续对外提供。
    if ver != ASSET_VERSION:
        return _error(404, "Not found")
    path = (WEB_DIR / name).resolve()
    if not path.is_relative_to(WEB_DIR) or not path.is_file():
        return _error(404, "Not found")
    return FileResponse(path, headers={"Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff"})


class _RevalidatedStatic(StaticFiles):
    """不带版本号的旧地址每次都向服务器确认，避免被缓存几个小时"""

    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response


app.mount("/static", _RevalidatedStatic(directory=WEB_DIR), name="static")


@app.get('/manage', include_in_schema=False)
async def manage_page():
    return _page('manage.html', MANAGE_SECURITY_HEADERS)


@app.api_route("/{full_path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
async def proxy(request: Request, full_path: str):
    t0 = time.monotonic()
    method = request.method
    path = "/" + full_path
    ip = _client_ip(request)

    identity = control.identity(bearer(request))
    user = identity['name'] if identity else None
    if user is None:
        log.event(evt="auth_fail", ip=ip, method=method, path=path)
        return _error(401, "Invalid proxy key")

    upstream = ROUTES.get((method, path))
    if upstream is None:
        log.event(evt="blocked", user=user, uid=identity['id'], ip=ip, method=method, path=path)
        return _error(403, f"{method} {path} is not allowed through this proxy")

    try:
        body = await read_body_limited(request, MAX_BODY)
    except BodyTooLargeError:
        return _error(413, "Request body too large")
    except BadContentLengthError:
        return _error(400, "Invalid Content-Length header")

    content_type = request.headers.get("content-type", "")
    user_hid_prompt = bool(identity.get("no_log_prompt", False))
    should_log_prompt = control.log_prompt_enabled and not user_hid_prompt
    sub_snapshot = control.summary().get("subscription")
    summary_info, _parsed, cost = _summarize(
        path,
        body,
        content_type,
        log_prompt=should_log_prompt,
        user_hid_prompt=user_hid_prompt,
        subscription=sub_snapshot,
    )
    base = dict(user=user, uid=identity['id'], ip=ip, method=method, path=path, **summary_info)

    finish_quota = lambda _ok: None
    if method == "POST" and path in billing.BILLABLE_PATHS:
        allowed, violation, finish_quota = usage_tracker.reserve(
            identity["id"],
            user,
            identity.get("limits"),
            cost,
            is_owner=bool(identity.get("owner")),
        )
        if not allowed:
            v = violation
            msg = f"已达到{v['period_label']}{v['metric_label']}上限（已用 {v['used']}/{v['limit']} {v['unit']}，本次预计需要 {v['need']} {v['unit']}）"
            log.event(
                evt="quota_exceeded",
                user=user,
                uid=identity["id"],
                ip=ip,
                path=path,
                period=v["period"],
                metric=v["metric"],
                used=v["used"],
                limit=v["limit"],
                need=v["need"],
            )
            return _error(429, msg, source="proxy", quota=v)

    # 不转发客户端的任何原始请求头（IP、UA、Cookie 等），全部重新构造
    headers = {
        "User-Agent": config.USER_AGENT,
        "Accept": request.headers.get("accept", "*/*"),
    }
    if content_type:
        headers["Content-Type"] = content_type
    if config.ORIGIN:
        headers["Origin"] = config.ORIGIN
        headers["Referer"] = config.ORIGIN + "/"

    wait = 0.0
    held = False
    # 只有生成类（POST /ai/*）排队；标签补全这类 GET 请求直接放行
    if method == "POST" and path.startswith("/ai/"):
        ahead = queue.waiting + (1 if queue._lock.locked() else 0)
        try:
            wait = await queue.acquire()
        except asyncio.TimeoutError:
            finish_quota(False)
            log.event(evt="queue_timeout", ahead=ahead, **base)
            return _error(503, "Proxy queue timeout, another generation is still running")
        except BaseException:
            finish_quota(False)
            raise
        held = True
        base["ahead"] = ahead

    def release() -> None:
        nonlocal held
        if held:
            held = False
            queue.release()

    current = control.identity(bearer(request))
    if current is None or current['id'] != identity['id']:
        release()
        finish_quota(False)
        return _error(401, 'Invalid proxy key')
    up_token = control.upstream_token
    headers['Authorization'] = 'Bearer ' + up_token

    url = upstream + path + (f"?{request.url.query}" if request.url.query else "")
    try:
        req = client.build_request(method, url, content=body or None, headers=headers)
        resp = await client.send(req, stream=True)
    except httpx.HTTPError as e:
        release()
        finish_quota(False)
        log.event(
            evt="upstream_error",
            wait=round(wait, 2),
            dur=round(time.monotonic() - t0, 2),
            error=redact_secrets(repr(e), [up_token]),
            **base,
        )
        return _error(502, f"Upstream error: {type(e).__name__}")
    except BaseException:
        release()
        finish_quota(False)
        raise

    out_headers = {k: v for k, v in resp.headers.items() if k.lower() in PASS_RESPONSE_HEADERS}
    if path == "/ai/generate-image-stream":
        out_headers["Cache-Control"] = "no-cache, no-transform"
        out_headers["X-Accel-Buffering"] = "no"

    # 出错的响应一般很小，读完记下来，方便排查（比如 429 并发锁、402 余额不足）
    if resp.status_code >= 400:
        try:
            content = await resp.aread()
        finally:
            await resp.aclose()
            release()
            finish_quota(False)
        err_text = redact_secrets(content[:300].decode("utf-8", "replace"), [up_token])
        log.event(
            evt="request", status=resp.status_code, wait=round(wait, 2),
            dur=round(time.monotonic() - t0, 2), error=err_text, **base,
        )
        return Response(content, status_code=resp.status_code, headers=out_headers)

    sniff_sub = method == "GET" and path == "/user/subscription" and resp.status_code == 200

    async def body_iter():
        sent = 0
        done = False
        error = None
        sub_buf = bytearray() if sniff_sub else None
        try:
            async for chunk in resp.aiter_bytes():
                sent += len(chunk)
                if sub_buf is not None and len(sub_buf) + len(chunk) <= 65536:
                    sub_buf.extend(chunk)
                yield chunk
            done = True
            if sub_buf:
                try:
                    sub_json = json.loads(sub_buf)
                    control.cache_subscription(sub_json)
                except ValueError:
                    pass
        except httpx.HTTPError as e:
            error = redact_secrets(repr(e), [up_token])
            raise
        finally:
            await resp.aclose()
            release()
            finish_quota(done and error is None and resp.status_code == 200)
            extra = {}
            if error:
                extra["error"] = error
            elif not done:
                extra["aborted"] = True  # 客户端中途断开
            log.event(
                evt="request", status=resp.status_code, wait=round(wait, 2),
                dur=round(time.monotonic() - t0, 2), bytes=sent, **extra, **base,
            )

    return ClosingStreamingResponse(body_iter(), status_code=resp.status_code, headers=out_headers)
