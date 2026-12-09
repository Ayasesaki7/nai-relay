import asyncio
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import re

import httpx
from fastapi import APIRouter, HTTPException, Request
from starlette.responses import JSONResponse

from . import billing, config
from . import logger as log
from .security import BadContentLengthError, BodyTooLargeError, read_body_limited, redact_secrets


def bearer(request):
    token = request.headers.get('authorization', '').strip()
    return token[7:].strip() if token[:7].lower() == 'bearer ' else token


_LOG_LINE = re.compile(r'^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s+(\{.*\})$')
_GEN_PATHS = {'/ai/generate-image', '/ai/generate-image-stream'}
_TOOL_PATHS = {'/ai/upscale', '/ai/augment-image', '/ai/encode-vibe', '/ai/annotate-image'}
_ERR_EVENTS = {'auth_fail', 'auth_rate_limit', 'blocked', 'queue_timeout', 'upstream_error', 'quota_exceeded'}


def _empty_bucket():
    return {
        'gen_ok': 0, 'gen_err': 0, 'images': 0,
        'anlas': 0, 'v5_quota': 0, 'v5_images': 0,
        'tool_ok': 0, 'tool_err': 0,
        'agent_ok': 0, 'agent_err': 0,
        'quota_blocked': 0,
        'dur_sum': 0.0, 'dur_n': 0, 'last_at': '',
    }


def _finalize_bucket(b):
    total_ok = b['gen_ok'] + b['tool_ok'] + b['agent_ok']
    total_err = b['gen_err'] + b['tool_err'] + b['agent_err']
    total = total_ok + total_err
    return {
        'gen_ok': b['gen_ok'], 'gen_err': b['gen_err'], 'images': b['images'],
        'anlas': b['anlas'], 'v5_quota': b['v5_quota'], 'v5_images': b['v5_images'],
        'tool_ok': b['tool_ok'], 'tool_err': b['tool_err'],
        'agent_ok': b['agent_ok'], 'agent_err': b['agent_err'],
        'quota_blocked': b['quota_blocked'],
        'total_ok': total_ok, 'total_err': total_err,
        'fail_rate': round(total_err / total, 4) if total else 0.0,
        'avg_dur': round(b['dur_sum'] / b['dur_n'], 2) if b['dur_n'] else 0.0,
        'last_at': b['last_at'],
    }


def _log_files(log_dir):
    root = Path(log_dir)
    if not root.is_dir():
        return []
    return sorted(
        [p for p in root.iterdir() if p.is_file() and (p.name == 'proxy.log' or p.name.startswith('proxy.log.'))],
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )[:35]


def _resolve_user_map(store):
    if store is None:
        return {}, None
    try:
        s = store.summary()
        return {k['id']: k['name'] for k in s.get('keys', [])}, s.get('subscription')
    except Exception:
        return {}, None


def summarize_usage(log_dir, now_dt=None, store=None):
    """解析 logs/proxy.log* 汇总今日 / 近 7 天 / 本月 / 全部的按人统计（含 Anlas 与 V5 额度）与近期错误。"""
    now_dt = now_dt or datetime.now()
    today_start = now_dt.replace(hour=0, minute=0, second=0, microsecond=0)
    week_start = today_start - timedelta(days=6)
    month_start = today_start.replace(day=1)
    windows = {k: {'total': _empty_bucket(), 'users': {}} for k in ('today', 'week', 'month', 'all')}
    recent_errors = []
    files = _log_files(log_dir)
    files.reverse()  # 按时间顺序遍历，便于 last_at 与 recent_errors 保持先后
    uid_to_name, cached_sub = _resolve_user_map(store)

    def bump(win, user, kind, ok, dur, images, anlas, v5_quota, v5_images, ts):
        for bucket in (win['total'], win['users'].setdefault(user, _empty_bucket())):
            bucket[f'{kind}_{"ok" if ok else "err"}'] += 1
            if ok:
                if images:
                    bucket['images'] += images
                if anlas:
                    bucket['anlas'] += anlas
                if v5_quota:
                    bucket['v5_quota'] += v5_quota
                if v5_images:
                    bucket['v5_images'] += v5_images
            if isinstance(dur, (int, float)) and dur >= 0:
                bucket['dur_sum'] += float(dur)
                bucket['dur_n'] += 1
            if ts > bucket['last_at']:
                bucket['last_at'] = ts

    def bump_blocked(win, user, ts):
        for bucket in (win['total'], win['users'].setdefault(user, _empty_bucket())):
            bucket['quota_blocked'] += 1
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
                    raw_user = ev.get('user')
                    uid = ev.get('uid')
                    user = uid_to_name.get(uid) if isinstance(uid, str) and uid in uid_to_name else raw_user
                    if not isinstance(user, str) or not user:
                        continue

                    if evt == 'quota_exceeded':
                        bump_blocked(windows['all'], user, ts)
                        if dt >= month_start:
                            bump_blocked(windows['month'], user, ts)
                        if dt >= week_start:
                            bump_blocked(windows['week'], user, ts)
                        if dt >= today_start:
                            bump_blocked(windows['today'], user, ts)
                        recent_errors.append({
                            'time': ts, 'user': user, 'kind': 'quota',
                            'path': ev.get('path') or '',
                            'status': 429,
                            'error': f"超限：{ev.get('period', '')} {ev.get('metric', '')} ({ev.get('used', 0)}/{ev.get('limit', 0)})",
                        })
                        if len(recent_errors) > 15:
                            recent_errors.pop(0)
                        continue

                    kind = None
                    ok = False
                    images = 0
                    anlas = 0
                    v5_quota = 0
                    v5_images = 0
                    if evt == 'request' and ev.get('method') == 'POST':
                        p = ev.get('path') or ''
                        if p in _GEN_PATHS:
                            kind = 'gen'
                            ok = ev.get('status') == 200 and not ev.get('aborted') and not ev.get('error')
                            ns = ev.get('n_samples')
                            images = ns if isinstance(ns, int) and 1 <= ns <= 16 else 1
                            if ok:
                                if ev.get('anlas') is not None:
                                    anlas = max(0, int(ev.get('anlas') or 0))
                                    v5_quota = max(0, int(ev.get('v5_quota') or 0))
                                    v5_images = max(0, int(ev.get('v5_images') or 0))
                                else:
                                    cost = billing.estimate_from_log_event(ev, cached_sub)
                                    anlas, v5_quota, v5_images = cost['anlas'], cost['v5_quota'], cost['v5_images']
                        elif p in _TOOL_PATHS:
                            kind = 'tool'
                            ok = ev.get('status') == 200 and not ev.get('aborted') and not ev.get('error')
                            if ok:
                                if ev.get('anlas') is not None:
                                    anlas = max(0, int(ev.get('anlas') or 0))
                                    v5_quota = max(0, int(ev.get('v5_quota') or 0))
                                    v5_images = max(0, int(ev.get('v5_images') or 0))
                                else:
                                    cost = billing.estimate_from_log_event(ev, cached_sub)
                                    anlas, v5_quota, v5_images = cost['anlas'], cost['v5_quota'], cost['v5_images']
                    elif evt == 'agent':
                        kind = 'agent'
                        ok = ev.get('status') == 'ok'
                    else:
                        continue
                    dur = ev.get('dur')
                    bump(windows['all'], user, kind, ok, dur, images, anlas, v5_quota, v5_images, ts)
                    if dt >= month_start:
                        bump(windows['month'], user, kind, ok, dur, images, anlas, v5_quota, v5_images, ts)
                    if dt >= week_start:
                        bump(windows['week'], user, kind, ok, dur, images, anlas, v5_quota, v5_images, ts)
                    if dt >= today_start:
                        bump(windows['today'], user, kind, ok, dur, images, anlas, v5_quota, v5_images, ts)
                    if not ok:
                        recent_errors.append({
                            'time': ts, 'user': user, 'kind': kind,
                            'path': ev.get('path') or (f'agent:{ev.get("model", "")}' if kind == 'agent' else ''),
                            'status': ev.get('status'),
                            'error': redact_secrets(str(ev.get('error') or ('客户端中断' if ev.get('aborted') else '')))[:160],
                        })
                        if len(recent_errors) > 15:
                            recent_errors.pop(0)
        except OSError:
            continue

    out = {}
    for k, w in windows.items():
        users = [{'user': u, **_finalize_bucket(b)} for u, b in w['users'].items()]
        users.sort(key=lambda x: (x['gen_ok'] + x['tool_ok'] + x['agent_ok'], x['last_at']), reverse=True)
        out[k] = {'total': _finalize_bucket(w['total']), 'users': users}
    return {'windows': out, 'recent_errors': list(reversed(recent_errors)), 'generated_at': now_dt.strftime('%Y-%m-%d %H:%M:%S')}


def _is_error_event(ev: dict) -> bool:
    evt = ev.get('evt')
    if evt in _ERR_EVENTS:
        return True
    if evt == 'request':
        return ev.get('status') != 200 or bool(ev.get('aborted')) or bool(ev.get('error'))
    if evt == 'agent':
        return ev.get('status') != 'ok'
    return False


def query_logs(log_dir, *, limit: int = 100, evt: str = '', user: str = '', q: str = '', only_err: bool = False, store=None):
    """按时间倒序筛选近期结构化日志条目（用于管理面板在线排查）。"""
    limit = max(1, min(int(limit or 100), 300))
    evt_filter = {x.strip() for x in (evt or '').split(',') if x.strip()}
    user_filter = (user or '').strip()
    q_filter = (q or '').strip().casefold()
    uid_to_name, _ = _resolve_user_map(store)

    items = []
    for path in _log_files(log_dir):
        try:
            lines = path.read_text(encoding='utf-8', errors='replace').splitlines()
        except OSError:
            continue
        for raw in reversed(lines):
            m = _LOG_LINE.match(raw.strip())
            if not m:
                continue
            ts, payload = m.group(1), m.group(2)
            try:
                ev = json.loads(payload)
            except ValueError:
                continue
            if not isinstance(ev, dict):
                continue
            ev_evt = ev.get('evt') or ''
            if evt_filter and ev_evt not in evt_filter:
                continue
            uid = ev.get('uid')
            resolved_user = uid_to_name.get(uid) if isinstance(uid, str) and uid in uid_to_name else (ev.get('user') or ev.get('admin') or '')
            if user_filter and resolved_user != user_filter:
                continue
            if only_err and not _is_error_event(ev):
                continue
            if ev.get('error'):
                ev['error'] = redact_secrets(str(ev['error']))
            if q_filter:
                hay = json.dumps(ev, ensure_ascii=False).casefold()
                if q_filter not in hay and q_filter not in resolved_user.casefold():
                    continue
            item = {
                'time': ts,
                'evt': ev_evt,
                'user': resolved_user,
                'ip': ev.get('ip'),
                'method': ev.get('method'),
                'path': ev.get('path'),
                'model': ev.get('model'),
                'action': ev.get('action'),
                'req_type': ev.get('req_type'),
                'width': ev.get('width'),
                'height': ev.get('height'),
                'steps': ev.get('steps'),
                'n_samples': ev.get('n_samples'),
                'anlas': ev.get('anlas'),
                'v5_quota': ev.get('v5_quota'),
                'status': ev.get('status'),
                'dur': ev.get('dur'),
                'wait': ev.get('wait'),
                'aborted': ev.get('aborted'),
                'prompt_hidden': ev.get('prompt_hidden'),
                'prompt': ev.get('prompt'),
                'negative': ev.get('negative'),
                'char_prompts': ev.get('char_prompts'),
                'error': ev.get('error'),
                'target': ev.get('target') or ev.get('target_id'),
                'period': ev.get('period'),
                'metric': ev.get('metric'),
                'used': ev.get('used'),
                'limit': ev.get('limit'),
            }
            items.append({k: v for k, v in item.items() if v is not None})
            if len(items) >= limit:
                return {'items': items}
    return {'items': items}


def create_router(store, get_client, get_queue, usage_tracker=None):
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
        try:
            raw = await read_body_limited(request, 8192)
        except BodyTooLargeError:
            raise HTTPException(413, '请求过大') from None
        except BadContentLengthError:
            raise HTTPException(400, '请求格式不对') from None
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
        quotas = usage_tracker.all_snapshots() if usage_tracker else {}
        return reply({**store.summary(), 'current_id': user['id'], 'queue': get_queue(), 'quotas': quotas})

    @router.post('/upstream')
    @router.post('/upstream/check')
    async def upstream(request: Request):
        admin = owner(request)
        values = await body(request, ['token'])
        is_check = request.url.path.endswith('/check')
        async with upstream_lock:
            token = values.get('token') if not is_check else store.upstream_token
            if not isinstance(token, str) or not re.fullmatch(r'pst-[A-Za-z0-9_-]{20,256}', token):
                raise HTTPException(400, '请输入完整的 pst- 开头的官方 Token')
            subscription = await verify(token)
            store.upstream(token, subscription)
            if not is_check:
                log.event(evt='manage', admin=admin['name'], action='upstream_update')
            return reply({'ok': True, 'subscription': subscription, 'upstream': store.summary()['upstream']})

    @router.post('/keys')
    async def create(request: Request):
        admin = owner(request)
        res = change('create', await body(request, ['name', 'key', 'limits']))
        log.event(evt='manage', admin=admin['name'], action='key_create', target=res['name'])
        return reply(res)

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
        admin = owner(request)
        values = await body(request, ['name', 'enabled', 'limits'])
        res = change('edit', values, key_id)
        log.event(evt='manage', admin=admin['name'], action='key_edit', target_id=key_id, target=res['name'])
        return reply(res)

    @router.post('/keys/{key_id}/rotate')
    async def rotate(key_id: str, request: Request):
        admin = owner(request)
        res = change('rotate', await body(request, ['key']), key_id)
        log.event(evt='manage', admin=admin['name'], action='key_rotate', target_id=key_id, target=res['name'])
        return reply(res)

    @router.delete('/keys/{key_id}')
    async def delete(key_id: str, request: Request):
        admin = owner(request)
        res = change('delete', await body(request, []), key_id)
        log.event(evt='manage', admin=admin['name'], action='key_delete', target_id=key_id, target=res['name'])
        return reply(res)

    @router.post('/keys/{key_id}/quota/reset')
    async def reset_quota(key_id: str, request: Request):
        admin = owner(request)
        values = await body(request, ['periods'])
        if not any(k['id'] == key_id for k in store.summary()['keys']):
            raise HTTPException(404, 'Key 不存在')
        periods = values.get('periods')
        if periods is not None and (not isinstance(periods, list) or any(p not in ('daily', 'monthly', 'total') for p in periods)):
            raise HTTPException(400, '周期参数不对')
        quota = usage_tracker.reset_user(key_id, periods) if usage_tracker else {}
        log.event(evt='manage', admin=admin['name'], action='quota_reset', target_id=key_id)
        return reply({'ok': True, 'quota': quota})

    @router.post('/quotas/default')
    async def default_quotas(request: Request):
        admin = owner(request)
        values = await body(request, ['limits', 'apply_all'])
        apply_all = values.get('apply_all', False)
        if type(apply_all) is not bool:
            raise HTTPException(400, 'apply_all 必须是布尔值')
        try:
            saved = store.set_default_limits(values.get('limits'), apply_all=apply_all)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from None
        log.event(evt='manage', admin=admin['name'], action='default_limits', apply_all=apply_all)
        return reply({'ok': True, 'default_limits': saved, 'keys': store.summary()['keys']})

    @router.post('/logging')
    async def logging_config(request: Request):
        admin = owner(request)
        values = await body(request, ['log_prompt'])
        try:
            enabled = store.set_log_prompt(values.get('log_prompt'))
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from None
        log.event(evt='manage', admin=admin['name'], action='set_log_prompt', log_prompt=enabled)
        return reply({'ok': True, 'log_prompt': enabled})

    @router.get('/stats')
    async def stats(request: Request):
        owner(request)
        return reply(await asyncio.to_thread(summarize_usage, config.LOG_DIR, None, store))

    @router.get('/logs')
    async def logs(request: Request, limit: int = 100, evt: str = '', user: str = '', q: str = '', only_err: bool = False):
        owner(request)
        return reply(await asyncio.to_thread(query_logs, config.LOG_DIR, limit=limit, evt=evt, user=user, q=q, only_err=only_err, store=store))

    @router.post('/booru')
    async def booru_config(request: Request):
        admin = owner(request)
        values = await body(request, ['user_id', 'api_key'])
        try:
            summary_out = store.set_gelbooru(values.get('user_id', ''), values.get('api_key', ''))
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from None
        log.event(evt='manage', admin=admin['name'], action='booru_config', configured=summary_out['configured'])
        return reply({'ok': True, 'gelbooru': summary_out})

    return router
