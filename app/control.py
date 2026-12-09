"""Private runtime credentials, preferences, and quota configuration persisted atomically."""
import copy
import hmac
import json
import os
import re
import secrets
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

from . import config

LIMIT_PERIODS = ('daily', 'monthly', 'total')
LIMIT_METRICS = ('images', 'anlas', 'v5_quota')
MAX_LIMIT = 10_000_000


def now():
    return datetime.now(timezone.utc).isoformat()


def masked(value):
    return value[:4] + '…' + value[-4:]


def empty_limits():
    return {p: {m: 0 for m in LIMIT_METRICS} for p in LIMIT_PERIODS}


def has_any_limit(limits):
    return any((limits or {}).get(p, {}).get(m, 0) > 0 for p in LIMIT_PERIODS for m in LIMIT_METRICS)


def normalize_limits(raw, *, strict=False):
    out = empty_limits()
    if raw is None:
        return out
    if not isinstance(raw, dict):
        if strict:
            raise ValueError('限额格式不对')
        return out
    if strict and (set(raw) - set(LIMIT_PERIODS)):
        raise ValueError('不支持的限额周期')
    for p in LIMIT_PERIODS:
        sec = raw.get(p)
        if sec is None:
            continue
        if not isinstance(sec, dict):
            if strict:
                raise ValueError(f'{p} 限额格式不对')
            continue
        if strict and (set(sec) - set(LIMIT_METRICS)):
            raise ValueError(f'{p} 包含不支持的限额指标')
        for m in LIMIT_METRICS:
            val = sec.get(m, 0)
            if val is None or val == '':
                val = 0
            if isinstance(val, bool) or not isinstance(val, int) or not 0 <= val <= MAX_LIMIT:
                if strict:
                    raise ValueError(f'限额数值需为 0–{MAX_LIMIT} 的整数')
                val = 0
            out[p][m] = val
    return out


class ControlStore:
    def __init__(self, path, token, keys):
        self.path = Path(path)
        self.seed_token, self.seed_keys = token, keys
        self._lock = threading.RLock()
        self._data = None
        self._last_sub_cache = 0.0

    def load(self):
        with self._lock:
            if self.path.exists():
                data = json.loads(self.path.read_text(encoding='utf-8'))
                rows = data['keys']
                if (data.get('version') != 1 or not data.get('upstream_token') or
                    not any(r['owner'] and r['enabled'] for r in rows) or
                    len({r['key'] for r in rows}) != len(rows)):
                    raise RuntimeError('管理配置无效，请从备份恢复；不会重置现有 Key')
                for row in rows:
                    row['no_log_prompt'] = bool(row.get('no_log_prompt', False))
                    row['limits'] = normalize_limits(row.get('limits'))
                data['default_limits'] = normalize_limits(data.get('default_limits'))
                if 'log_prompt' in data and not isinstance(data['log_prompt'], bool):
                    data.pop('log_prompt', None)
                try:
                    self.path.chmod(0o600)
                except OSError:
                    pass
                self._data = data
                return
            owner = next((key for key, name in self.seed_keys.items() if name == 'me'), next(iter(self.seed_keys)))
            rows = [dict(id=secrets.token_hex(12), name=name, key=key, enabled=True,
                         owner=key == owner, created_at=now(), no_log_prompt=False,
                         limits=empty_limits()) for key, name in self.seed_keys.items()]
            self._commit(dict(version=1, revision=1, upstream_token=self.seed_token, subscription=None,
                              default_limits=empty_limits(), keys=rows))

    def _commit(self, data):
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd, name = tempfile.mkstemp(dir=self.path.parent, prefix='.control-')
        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as stream:
                try:
                    os.chmod(name, 0o600)
                except OSError:
                    pass
                json.dump(data, stream, ensure_ascii=False)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(name, self.path)
            self._data = data
        finally:
            if os.path.exists(name):
                os.unlink(name)

    def identity(self, token):
        if not isinstance(token, str) or not token:
            return None
        with self._lock:
            found = None
            for row in self._data['keys']:
                if hmac.compare_digest(row['key'].encode(), token.encode()) and row['enabled']:
                    found = {
                        'id': row['id'],
                        'name': row['name'],
                        'owner': row['owner'],
                        'no_log_prompt': bool(row.get('no_log_prompt', False)),
                        'limits': copy.deepcopy(normalize_limits(row.get('limits'))),
                    }
            return found

    @property
    def upstream_token(self):
        with self._lock:
            return self._data['upstream_token']

    @property
    def log_prompt_enabled(self):
        with self._lock:
            val = (self._data or {}).get('log_prompt')
            return val if isinstance(val, bool) else config.LOG_PROMPT

    def set_log_prompt(self, enabled):
        if type(enabled) is not bool:
            raise ValueError('log_prompt 必须是布尔值')
        with self._lock:
            data = copy.deepcopy(self._data)
            data['log_prompt'] = enabled
            data['revision'] += 1
            self._commit(data)
            return enabled

    def set_user_preferences(self, user_id, *, no_log_prompt=None):
        with self._lock:
            data = copy.deepcopy(self._data)
            row = next((r for r in data['keys'] if r['id'] == user_id and r['enabled']), None)
            if row is None:
                raise ValueError('用户不存在')
            if no_log_prompt is not None:
                if type(no_log_prompt) is not bool:
                    raise ValueError('no_log_prompt 必须是布尔值')
                row['no_log_prompt'] = no_log_prompt
            data['revision'] += 1
            self._commit(data)
            return {'no_log_prompt': bool(row.get('no_log_prompt', False))}

    def set_limits(self, key_id, limits):
        norm = normalize_limits(limits, strict=True)
        with self._lock:
            data = copy.deepcopy(self._data)
            row = next((r for r in data['keys'] if r['id'] == key_id), None)
            if row is None:
                raise ValueError('Key 不存在')
            if row['owner'] and has_any_limit(norm):
                raise ValueError('管理 Key 不设使用限制')
            row['limits'] = norm
            data['revision'] += 1
            self._commit(data)
            return copy.deepcopy(norm)

    def set_default_limits(self, limits, apply_all=False):
        norm = normalize_limits(limits, strict=True)
        with self._lock:
            data = copy.deepcopy(self._data)
            data['default_limits'] = norm
            if apply_all:
                for row in data['keys']:
                    if not row['owner']:
                        row['limits'] = copy.deepcopy(norm)
            data['revision'] += 1
            self._commit(data)
            return copy.deepcopy(norm)

    def cache_subscription(self, subscription):
        if not isinstance(subscription, dict) or not isinstance(subscription.get('tier'), int):
            return
        clean = {k: subscription.get(k) for k in ('tier', 'active', 'trainingStepsLeft', 'usage')}
        with self._lock:
            if not self._data:
                return
            prev = self._data.get('subscription') or {}
            prev_clean = {k: prev.get(k) for k in ('tier', 'active', 'trainingStepsLeft', 'usage')}
            now_mono = time.monotonic()
            if prev_clean == clean and (now_mono - self._last_sub_cache) < 60.0:
                return
            data = copy.deepcopy(self._data)
            data['subscription'] = {**clean, 'checked_at': now()}
            self._commit(data)
            self._last_sub_cache = now_mono

    def gelbooru_auth(self):
        with self._lock:
            saved = (self._data or {}).get('gelbooru')
            if isinstance(saved, dict) and saved.get('api_key') and saved.get('user_id'):
                return {'api_key': saved['api_key'], 'user_id': saved['user_id']}
        key = os.environ.get('GELBOORU_API_KEY', '').strip()
        user = os.environ.get('GELBOORU_USER_ID', '').strip()
        return {'api_key': key, 'user_id': user} if key and user else None

    def gelbooru_summary(self):
        with self._lock:
            saved = (self._data or {}).get('gelbooru')
            if isinstance(saved, dict) and saved.get('api_key') and saved.get('user_id'):
                return {'configured': True, 'source': 'panel', 'user_id': saved['user_id'],
                        'key_masked': masked(saved['api_key'])}
        key = os.environ.get('GELBOORU_API_KEY', '').strip()
        user = os.environ.get('GELBOORU_USER_ID', '').strip()
        if key and user:
            return {'configured': True, 'source': 'env', 'user_id': user, 'key_masked': masked(key)}
        return {'configured': False, 'source': None, 'user_id': None, 'key_masked': None}

    def set_gelbooru(self, user_id, api_key):
        with self._lock:
            data = copy.deepcopy(self._data)
            uid = (user_id or '').strip() if isinstance(user_id, str) else ''
            key = (api_key or '').strip() if isinstance(api_key, str) else ''
            if not uid and not key:
                data.pop('gelbooru', None)
            else:
                if not re.fullmatch(r'[A-Za-z0-9_-]{1,40}', uid):
                    raise ValueError('User ID 格式不对（一般为纯数字）')
                if not re.fullmatch(r'[A-Za-z0-9_-]{8,256}', key):
                    raise ValueError('API Key 格式不对（需为 8–256 位字母、数字、下划线或短横线）')
                data['gelbooru'] = {'user_id': uid, 'api_key': key, 'updated_at': now()}
            data['revision'] += 1
            self._commit(data)
            return self.gelbooru_summary()

    def summary(self):
        with self._lock:
            return dict(
                revision=self._data['revision'],
                upstream=masked(self._data['upstream_token']),
                subscription=copy.deepcopy(self._data['subscription']),
                log_prompt=self.log_prompt_enabled,
                default_limits=copy.deepcopy(normalize_limits(self._data.get('default_limits'))),
                gelbooru=self.gelbooru_summary(),
                keys=[
                    {
                        **{k: r[k] for k in ['id', 'name', 'enabled', 'owner', 'created_at']},
                        'masked': masked(r['key']),
                        'no_log_prompt': bool(r.get('no_log_prompt', False)),
                        'limits': copy.deepcopy(normalize_limits(r.get('limits'))),
                    }
                    for r in self._data['keys']
                ],
            )

    def upstream(self, token, subscription):
        with self._lock:
            data = copy.deepcopy(self._data)
            data.update(upstream_token=token, subscription={**subscription, 'checked_at': now()})
            data['revision'] += 1
            self._commit(data)
            self._last_sub_cache = time.monotonic()

    def key(self, key_id):
        with self._lock:
            return next(r['key'] for r in self._data['keys'] if r['id'] == key_id)

    def change(self, action, values, key_id=None):
        with self._lock:
            data = copy.deepcopy(self._data)
            rows = data['keys']
            row = next((r for r in rows if r['id'] == key_id), None)
            if action != 'create' and row is None:
                raise ValueError('Key 不存在')
            if row and row['owner'] and (action in ['delete', 'rotate'] or values.get('enabled') is False):
                raise ValueError('不能停用、删除或轮换管理 Key，避免失去管理入口')
            if action == 'create':
                if len(rows) >= 200:
                    raise ValueError('最多支持 200 个 Key')
                init_limits = normalize_limits(values['limits'], strict=True) if 'limits' in values else copy.deepcopy(normalize_limits(data.get('default_limits')))
                row = dict(id=secrets.token_hex(12), name='', key='', enabled=True, owner=False,
                           created_at=now(), no_log_prompt=False, limits=init_limits)
                rows.append(row)
            if action in ['create', 'edit'] and ('name' in values or action == 'create'):
                if not isinstance(values.get('name'), str):
                    raise ValueError('名称必须是文字')
                name = values['name'].strip()
                if not 1 <= len(name) <= 40 or any(ord(c) < 32 for c in name):
                    raise ValueError('名称需为 1–40 个字符')
                if any(r['id'] != row['id'] and r['name'].casefold() == name.casefold() for r in rows):
                    raise ValueError('名称已存在')
                row['name'] = name
            if action in ['create', 'rotate']:
                key = values.get('key') or 'sk-' + secrets.token_urlsafe(32)
                if not isinstance(key, str) or not re.fullmatch(r'[A-Za-z0-9_-]{10,128}', key):
                    raise ValueError('自定义 Key 需为 10–128 位字母、数字、下划线或短横线')
                if any(r['key'] == key and r['id'] != row['id'] for r in rows):
                    raise ValueError('Key 已存在')
                row['key'] = key
            if 'enabled' in values:
                if type(values['enabled']) is not bool:
                    raise ValueError('enabled 必须是布尔值')
                row['enabled'] = values['enabled']
            if action == 'edit' and 'limits' in values:
                norm = normalize_limits(values['limits'], strict=True)
                if row['owner'] and has_any_limit(norm):
                    raise ValueError('管理 Key 不设使用限制')
                row['limits'] = norm
            if action == 'delete':
                rows.remove(row)
            data['revision'] += 1
            self._commit(data)
            return dict(id=row['id'], name=row['name'], **({'key': row['key']} if action in ['create', 'rotate'] else {}))
