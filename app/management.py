import asyncio
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import re

import httpx
from fastapi import APIRouter, HTTPException, Request
from starlette.responses import JSONResponse

from . import config


def bearer(request):
    token = request.headers.get('authorization', '').strip()
    return token[7:].strip() if token[:7].lower() == 'bearer ' else token


_LOG_LINE = re.compile(r'^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s+(\{.*\})$')
_GEN_PATHS = {'/ai/generate-image', '/ai/generate-image-stream'}
_TOOL_PATHS = {'/ai/upscale', '/ai/augment-image', '/ai/encode-vibe', '/ai/annotate-image'}


def _empty_bucket():
    return {
        'gen_ok': 0, 'gen_err': 0, 'images': 0,
        'tool_ok': 0, 'tool_err': 0,
        'agent_ok': 0, 'agent_err': 0,
        'dur_sum': 0.0, 'dur_n': 0, 'last_at': '',
    }


def _finalize_bucket(b):
    total_ok = b['gen_ok'] + b['tool_ok'] + b['agent_ok']
    total_err = b['gen_err'] + b['tool_err'] + b['agent_err']
    total = total_ok + total_err
    return {
        'gen_ok': b['gen_ok'], 'gen_err': b['gen_err'], 'images': b['images'],
        'tool_ok': b['tool_ok'], 'tool_err': b['tool_err'],
        'agent_ok': b['agent_ok'], 'agent_err': b['agent_err'],
        'total_ok': total_ok, 'total_err': total_err,
        'fail_rate': round(total_err / total, 4) if total else 0.0,
        'avg_dur': round(b['dur_sum'] / b['dur_n'], 2) if b['dur_n'] else 0.0,
        'last_at': b['last_at'],
    }


def summarize_usage(log_dir, now_dt=None):
    """解析 logs/proxy.log* 汇总今日 / 近 7 天 / 全部的按人统计与近期错误。"""
    now_dt = now_dt or datetime.now()
    today_start = now_dt.replace(hour=0, minute=0, second=0, microsecond=0)
    week_start = today_start - timedelta(days=6)
    windows = {k: {'total': _empty_bucket(), 'users': {}} for k in ('today', 'week', 'all')}
    recent_errors = []
    files = []
    root = Path(log_dir)
    if root.is_dir():
        files = sorted(
            [p for p in root.iterdir() if p.is_file() and (p.name == 'proxy.log' or p.name.startswith('proxy.log.'))],
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )[:35]
        files.reverse()  # 按时间顺序遍历，便于 last_at 与 recent_errors 保持先后

    def bump(win, user, kind, ok, dur, images, ts):
        for bucket in (win['total'], win['users'].setdefault(user, _empty_bucket())):
            bucket[f'{kind}_{"ok" if ok else "err"}'] += 1
            if ok and images:
                bucket['images'] += images
            if isinstance(dur, (int, float)) and dur >= 0:
                bucket['dur_sum'] += float(dur)
                bucket['dur_n'] += 1
            if ts > bucket['last_at']:
                bucket['last_at'] = ts

    for path in files:
        try:
            with path.open('r', encoding='utf-8', errors='replace') as fh:
                for raw in fh:
                    m = _LOG_LINE.match(raw.strip())
                    if not m:
                        continue
                    ts, payload = m.group(1), m.group(2)
                    try:
                        ev = json.loads(payload)
                        dt = datetime.strptime(ts, '%Y-%m-%d %H:%M:%S')
                    except ValueError:
                        continue
                    evt = ev.get('evt')
                    user = ev.get('user')
                    if not isinstance(user, str) or not user:
                        continue
                    kind = None
                    ok = False
                    images = 0
                    if evt == 'request' and ev.get('method') == 'POST':
                        p = ev.get('path') or ''
                        if p in _GEN_PATHS:
                            kind = 'gen'
                            ok = ev.get('status') == 200 and not ev.get('aborted') and not ev.get('error')
                            ns = ev.get('n_samples')
                            images = ns if isinstance(ns, int) and 1 <= ns <= 16 else 1
                        elif p in _TOOL_PATHS:
                            kind = 'tool'
                            ok = ev.get('status') == 200 and not ev.get('aborted') and not ev.get('error')
                    elif evt == 'agent':
                        kind = 'agent'
                        ok = ev.get('status') == 'ok'
                    else:
                        continue
                    dur = ev.get('dur')
                    bump(windows['all'], user, kind, ok, dur, images, ts)
                    if dt >= week_start:
                        bump(windows['week'], user, kind, ok, dur, images, ts)
                    if dt >= today_start:
                        bump(windows['today'], user, kind, ok, dur, images, ts)
                    if not ok:
                        recent_errors.append({
                            'time': ts, 'user': user, 'kind': kind,
                            'path': ev.get('path') or (f'agent:{ev.get("model", "")}' if kind == 'agent' else ''),
                            'status': ev.get('status'),
                            'error': str(ev.get('error') or ('客户端中断' if ev.get('aborted') else ''))[:160],
                        })
                        if len(recent_errors) > 12:
                            recent_errors.pop(0)
        except OSError:
            continue

    out = {}
    for k, w in windows.items():
        users = [{'user': u, **_finalize_bucket(b)} for u, b in w['users'].items()]
        users.sort(key=lambda x: (x['gen_ok'] + x['tool_ok'] + x['agent_ok'], x['last_at']), reverse=True)
        out[k] = {'total': _finalize_bucket(w['total']), 'users': users}
    return {'windows': out, 'recent_errors': list(reversed(recent_errors)), 'generated_at': now_dt.strftime('%Y-%m-%d %H:%M:%S')}


def create_router(store, get_client, get_queue):
    router = APIRouter(prefix='/proxy/manage')
    upstream_lock = asyncio.Lock()

    def owner(request):
        user = store.identity(bearer(request))
        if not user:
            raise HTTPException(401, '中转 Key 无效或已停用')
        if not user['owner']:
            raise HTTPException(403, '此 Key 没有管理权限')
        origin = request.headers.get('origin')
        host = request.headers.get('host', '')
        domain = os.environ.get('DOMAIN', '')
        allowed = {'https://' + domain} if domain else {str(request.base_url).rstrip('/')}
        if host.startswith(('127.0.0.1:', 'localhost:')):
            allowed.add(str(request.base_url).rstrip('/'))
        if ((origin and origin not in allowed) or
            request.headers.get('sec-fetch-site') in ['cross-site', 'same-site'] or
            (request.method != 'GET' and not origin)):
            raise HTTPException(403, '管理操作只能从本站提交，请刷新页面后重试')
        return user

    async def body(request, allowed):
        raw = await request.body()
        if len(raw) > 4096:
            raise HTTPException(413, '请求过大')
        try:
            values = json.loads(raw or b'{}')
        except ValueError:
            raise HTTPException(400, '无效 JSON')
        if not isinstance(values, dict) or set(values) - set(allowed):
            raise HTTPException(400, '不支持的字段')
        return values

    def reply(value):
        return JSONResponse(value, headers={'Cache-Control': 'no-store'})

    async def verify(token):
        headers = {'Authorization': 'Bearer ' + token, 'User-Agent': config.USER_AGENT,
                   'Origin': config.ORIGIN, 'Referer': config.ORIGIN + '/'}
        try:
            response = await get_client().get(config.IMAGE_UPSTREAM + '/user/subscription', headers=headers)
            if response.status_code != 200:
                raise HTTPException(400, f'PST 验证失败（NAI HTTP {response.status_code}），原配置保持不变')
            result = response.json()
            if not isinstance(result.get('tier'), int):
                raise ValueError('unexpected subscription')
            return {k: result.get(k) for k in ['tier', 'active', 'trainingStepsLeft', 'usage']}
        except (httpx.HTTPError, ValueError, AttributeError):
            raise HTTPException(502, '暂时无法验证 NAI 账户，原配置保持不变') from None

    @router.get('')
    async def summary(request: Request):
        user = owner(request)
        return reply({**store.summary(), 'current_id': user['id'], 'queue': get_queue()})

    @router.post('/upstream')
    @router.post('/upstream/check')
    async def upstream(request: Request):
        owner(request)
        values = await body(request, ['token'])
        async with upstream_lock:
            token = values.get('token') if not request.url.path.endswith('/check') else store.upstream_token
            if not isinstance(token, str) or not re.fullmatch(r'pst-[A-Za-z0-9_-]{20,256}', token):
                raise HTTPException(400, '请输入完整的 pst- 开头的官方 Token')
            subscription = await verify(token)
            store.upstream(token, subscription)
            return reply({'ok': True, 'subscription': subscription, 'upstream': store.summary()['upstream']})

    @router.post('/keys')
    async def create(request: Request):
        owner(request)
        return reply(change('create', await body(request, ['name', 'key'])))

    def change(action, values, key_id=None):
        try:
            return store.change(action, values, key_id)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from None

    @router.get('/keys/{key_id}/secret')
    async def reveal(key_id: str, request: Request):
        owner(request)
        try:
            return reply({'key': store.key(key_id)})
        except StopIteration:
            raise HTTPException(404, 'Key 不存在') from None

    @router.patch('/keys/{key_id}')
    async def edit(key_id: str, request: Request):
        owner(request)
        return reply(change('edit', await body(request, ['name', 'enabled']), key_id))

    @router.post('/keys/{key_id}/rotate')
    async def rotate(key_id: str, request: Request):
        owner(request)
        return reply(change('rotate', await body(request, ['key']), key_id))

    @router.delete('/keys/{key_id}')
    async def delete(key_id: str, request: Request):
        owner(request)
        return reply(change('delete', await body(request, []), key_id))

    @router.get('/stats')
    async def stats(request: Request):
        owner(request)
        return reply(await asyncio.to_thread(summarize_usage, config.LOG_DIR))

    @router.post('/booru')
    async def booru_config(request: Request):
        owner(request)
        values = await body(request, ['user_id', 'api_key'])
        try:
            summary_out = store.set_gelbooru(values.get('user_id', ''), values.get('api_key', ''))
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from None
        return reply({'ok': True, 'gelbooru': summary_out})

    return router
