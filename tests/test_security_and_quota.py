import asyncio
import base64
import json
import os
import struct
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

OWNER, MEMBER = 'owner10425', 'member-test-key-12345'
os.environ.update(NAI_TOKEN='pst-synthetic-' + 'x' * 24, PROXY_KEYS=f'me:{OWNER},friend:{MEMBER}', DOMAIN='nai.test')
os.environ.setdefault('LOG_DIR', tempfile.mkdtemp())
os.environ.setdefault('TAG_DICT_URL', '')
os.environ.setdefault('TAG_DICT_FILE', str(Path(tempfile.mkdtemp()) / 'tags.sqlite'))

import httpx
from fastapi import Request

from app import agent as a
from app import billing
from app import main as m
from app.control import ControlStore
from app.management import query_logs, summarize_usage
from app.security import AuthRateLimiter, client_ip, redact_secrets
from app.usage import UsageTracker


def _fake_png_b64(width: int, height: int) -> str:
    ihdr = struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0)
    raw = b'\x89PNG\r\n\x1a\n' + struct.pack('>I', 13) + b'IHDR' + ihdr + b'\x00\x00\x00\x00'
    return base64.b64encode(raw).decode()


class BillingAndSecurityUnitTests(unittest.TestCase):
    def test_billing_matches_nai_js_rules(self):
        opus_sub = {'tier': 3, 'active': True, 'usage': {'percent': 80, 'isNegative': False}}
        opus_exhausted = {'tier': 3, 'active': True, 'usage': {'percent': 0, 'isNegative': True}}
        no_sub = {'tier': 0, 'active': False}

        # V4.5 1MP 28 steps Opus free for 1st sample, paid for 2nd+
        c1 = billing.estimate_request_cost('/ai/generate-image', {
            'model': 'nai-diffusion-4-5-full',
            'action': 'generate',
            'parameters': {'width': 832, 'height': 1216, 'steps': 28, 'n_samples': 1},
        }, opus_sub)
        self.assertEqual((c1['images'], c1['anlas'], c1['v5_quota']), (1, 0, 0))

        # V5 1MP 28 steps with active Opus allowance consumes 1 v5_quota, 0 anlas
        c2 = billing.estimate_request_cost('/ai/generate-image-stream', {
            'model': 'nai-diffusion-5-full',
            'action': 'generate',
            'parameters': {
                'params_version': 4, 'width': 832, 'height': 1216, 'steps': 28, 'n_samples': 2,
                'director_reference_images': ['img1'],
            },
        }, opus_sub)
        self.assertEqual(c2['images'], 2)
        self.assertEqual(c2['v5_quota'], 1)
        self.assertEqual(c2['v5_images'], 2)
        # 1 paid sample (29 * 1.5 -> ceil 44? Wait: 2.9518e-6 * 1011712 + 5.7533e-7 * 1011712 * 28 = 19.29 -> 20 * 1.5 = 30) + 1*5*2 = 40
        self.assertEqual(c2['anlas'], 30 + 10)

        # V5 when allowance exhausted (isNegative=True) charges full n_samples and 0 v5_quota
        c3 = billing.estimate_request_cost('/ai/generate-image', {
            'model': 'nai-diffusion-5-full',
            'action': 'generate',
            'parameters': {'params_version': 4, 'width': 832, 'height': 1216, 'steps': 28, 'n_samples': 1},
        }, opus_exhausted)
        self.assertEqual((c3['anlas'], c3['v5_quota'], c3['v5_images']), (30, 0, 1))

        # Non-Opus upscale & Opus <=640x640 free
        png_small = _fake_png_b64(512, 512)
        png_big = _fake_png_b64(1024, 1024)
        self.assertEqual(billing.estimate_request_cost('/ai/upscale', {'image': png_small}, opus_sub)['anlas'], 0)
        self.assertEqual(billing.estimate_request_cost('/ai/upscale', {'image': png_big}, opus_sub)['anlas'], 1)
        self.assertEqual(billing.estimate_request_cost('/ai/upscale', {'image': png_small}, no_sub)['anlas'], 1)

        # encode-vibe always 2 Anlas; bg-removal always paid
        self.assertEqual(billing.estimate_request_cost('/ai/encode-vibe', {}, opus_sub)['anlas'], 2)
        bg = billing.estimate_request_cost('/ai/augment-image', {'req_type': 'bg-removal', 'width': 512, 'height': 512}, opus_sub)
        self.assertGreater(bg['anlas'], 5)
        lineart = billing.estimate_request_cost('/ai/augment-image', {'req_type': 'lineart', 'width': 512, 'height': 512}, opus_sub)
        self.assertEqual(lineart['anlas'], 0)

    def test_client_ip_trust_boundary(self):
        def req(peer, xff=''):
            headers = [(b'x-forwarded-for', xff.encode())] if xff else []
            return Request({'type': 'http', 'headers': headers, 'client': (peer, 12345)})

        self.assertEqual(client_ip(req('172.18.0.3', '203.0.113.9, 10.0.0.2')), '203.0.113.9')
        self.assertEqual(client_ip(req('127.0.0.1', '198.51.100.7')), '198.51.100.7')
        # Direct connection from untrusted public IP must ignore spoofed X-Forwarded-For
        self.assertEqual(client_ip(req('198.51.100.42', '127.0.0.1, 8.8.8.8')), '198.51.100.42')

    def test_auth_rate_limiter_and_secret_redaction(self):
        lim = AuthRateLimiter(limit=5, window=60, block_seconds=30)
        for i in range(4):
            self.assertFalse(lim.record_failure('1.2.3.4', now=100.0 + i))
            self.assertEqual(lim.is_blocked('1.2.3.4', now=100.0 + i), 0)
        self.assertTrue(lim.record_failure('1.2.3.4', now=105.0))
        self.assertGreater(lim.is_blocked('1.2.3.4', now=110.0), 0)
        self.assertEqual(lim.is_blocked('1.2.3.4', now=140.0), 0)

        masked = redact_secrets('bad pst-abcdef1234567890 and Bearer sk-secretkey99999999', ['my-custom-secret-token'])
        self.assertNotIn('pst-abcdef1234567890', masked)
        self.assertNotIn('sk-secretkey99999999', masked)
        self.assertNotIn('my-custom-secret-token', masked)

    def test_manage_html_no_hardcoded_personal_domain(self):
        html = (Path(__file__).resolve().parent.parent / 'web' / 'manage.html').read_text(encoding='utf-8')
        self.assertNotIn('abysesaki.top', html)


class SecurityAndQuotaAsyncTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.logdir = Path(self.directory.name) / 'logs'
        self.logdir.mkdir()
        self._old_log_dir = m.config.LOG_DIR
        m.config.LOG_DIR = str(self.logdir)
        self.addCleanup(setattr, m.config, 'LOG_DIR', self._old_log_dir)

        m.control.path = Path(self.directory.name) / 'control.json'
        m.control.seed_token, m.control.seed_keys = 'pst-synthetic-' + 'x' * 24, {OWNER: 'me', MEMBER: 'friend'}
        m.usage_tracker.path = Path(self.directory.name) / 'usage.json'
        self.life = m.lifespan(m.app)
        await self.life.__aenter__()
        await m.client.aclose()
        m.config.MIN_INTERVAL, m.config.JITTER = 0, 0
        self.calls = []

        async def upstream(request):
            self.calls.append(request)
            if request.url.path == '/user/subscription':
                return httpx.Response(200, json={
                    'tier': 3,
                    'active': True,
                    'trainingStepsLeft': {'fixedTrainingStepsLeft': 10000, 'purchasedTrainingSteps': 500},
                    'usage': {'percent': 88, 'isNegative': False},
                })
            return httpx.Response(200, content=b'synthetic-image')

        m.client = httpx.AsyncClient(transport=httpx.MockTransport(upstream))
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=m.app), base_url='https://nai.test')

    async def asyncTearDown(self):
        await self.client.aclose()
        await self.life.__aexit__(None, None, None)

    def admin_headers(self):
        return {'Authorization': 'Bearer ' + OWNER, 'Origin': 'https://nai.test'}

    async def test_prompt_privacy_opt_out_and_admin_toggle(self):
        # Enable global prompt logging via manage API
        r = await self.client.post('/proxy/manage/logging', json={'log_prompt': True}, headers=self.admin_headers())
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()['log_prompt'])

        # Friend has privacy off initially -> prompt is logged
        r1 = await self.client.post('/ai/generate-image', json={
            'model': 'nai-diffusion-4-5-full',
            'input': 'public prompt secret1',
            'parameters': {'width': 832, 'height': 1216, 'steps': 23, 'n_samples': 1, 'uc': 'public neg'},
        }, headers={'Authorization': 'Bearer ' + MEMBER})
        self.assertEqual(r1.status_code, 200)

        # Friend enables personal privacy opt-out
        pref = await self.client.patch('/proxy/me/preferences', json={'no_log_prompt': True},
                                       headers={'Authorization': 'Bearer ' + MEMBER, 'Origin': 'https://nai.test'})
        self.assertEqual(pref.status_code, 200)
        self.assertTrue(pref.json()['preferences']['no_log_prompt'])

        me = (await self.client.get('/proxy/me', headers={'Authorization': 'Bearer ' + MEMBER})).json()
        self.assertTrue(me['preferences']['no_log_prompt'])
        self.assertTrue(me['log_prompt_server'])

        # Subsequent generation + director tool must NOT log any prompt text
        r2 = await self.client.post('/ai/generate-image', json={
            'model': 'nai-diffusion-5-full',
            'input': 'TOP_SECRET_POSITIVE_PROMPT',
            'parameters': {
                'params_version': 4, 'width': 832, 'height': 1216, 'steps': 23, 'n_samples': 1,
                'uc': 'TOP_SECRET_NEGATIVE_PROMPT',
                'v4_prompt': {'caption': {'base_caption': 'TOP_SECRET_POSITIVE_PROMPT',
                                          'char_captions': [{'char_caption': 'TOP_SECRET_CHAR_PROMPT', 'centers': []}]}},
            },
        }, headers={'Authorization': 'Bearer ' + MEMBER})
        self.assertEqual(r2.status_code, 200)

        r3 = await self.client.post('/ai/augment-image', json={
            'req_type': 'colorize', 'width': 512, 'height': 512, 'prompt': 'TOP_SECRET_DIRECTOR_PROMPT',
        }, headers={'Authorization': 'Bearer ' + MEMBER})
        self.assertEqual(r3.status_code, 200)

        log_text = (self.logdir / 'proxy.log').read_text(encoding='utf-8')
        self.assertIn('public prompt secret1', log_text)
        self.assertNotIn('TOP_SECRET_POSITIVE_PROMPT', log_text)
        self.assertNotIn('TOP_SECRET_NEGATIVE_PROMPT', log_text)
        self.assertNotIn('TOP_SECRET_CHAR_PROMPT', log_text)
        self.assertNotIn('TOP_SECRET_DIRECTOR_PROMPT', log_text)
        self.assertIn('"prompt_hidden":true', log_text)

        # Online log query respects privacy and supports filtering
        logs = (await self.client.get('/proxy/manage/logs?evt=request&user=friend', headers=self.admin_headers())).json()['items']
        self.assertEqual(len(logs), 3)
        self.assertTrue(logs[0].get('prompt_hidden'))
        self.assertEqual(logs[1].get('model'), 'nai-diffusion-5-full')

    async def test_custom_limits_anlas_v5_and_reset(self):
        # Warm subscription cache passively via GET /user/subscription
        sub_resp = await self.client.get('/user/subscription', headers={'Authorization': 'Bearer ' + MEMBER})
        self.assertEqual(sub_resp.status_code, 200)

        friend_id = m.control.identity(MEMBER)['id']
        # Limit friend to 2 images/day, 30 Anlas/month, 1 V5 quota total
        upd = await self.client.patch(f'/proxy/manage/keys/{friend_id}', json={
            'limits': {
                'daily': {'images': 2, 'anlas': 0, 'v5_quota': 0},
                'monthly': {'images': 0, 'anlas': 30, 'v5_quota': 0},
                'total': {'images': 0, 'anlas': 0, 'v5_quota': 1},
            },
        }, headers=self.admin_headers())
        self.assertEqual(upd.status_code, 200, upd.text)

        # Cannot set limits on admin key
        owner_id = m.control.identity(OWNER)['id']
        bad_owner = await self.client.patch(f'/proxy/manage/keys/{owner_id}', json={
            'limits': {'daily': {'images': 1, 'anlas': 0, 'v5_quota': 0}},
        }, headers=self.admin_headers())
        self.assertEqual(bad_owner.status_code, 400)

        # 1st V5 generation (1 image, Opus active -> 0 Anlas, 1 v5_quota) succeeds
        g1 = await self.client.post('/ai/generate-image', json={
            'model': 'nai-diffusion-5-full',
            'parameters': {'params_version': 4, 'width': 832, 'height': 1216, 'steps': 28, 'n_samples': 1},
        }, headers={'Authorization': 'Bearer ' + MEMBER})
        self.assertEqual(g1.status_code, 200)

        # 2nd V5 generation hits total v5_quota limit (1) BEFORE calling upstream
        calls_before = len(self.calls)
        g2 = await self.client.post('/ai/generate-image', json={
            'model': 'nai-diffusion-5-full',
            'parameters': {'params_version': 4, 'width': 832, 'height': 1216, 'steps': 28, 'n_samples': 1},
        }, headers={'Authorization': 'Bearer ' + MEMBER})
        self.assertEqual(g2.status_code, 429)
        self.assertEqual(g2.json().get('source'), 'proxy')
        self.assertEqual(len(self.calls), calls_before)

        # V4.5 generation (1 image, 0 Anlas) succeeds and reaches daily image limit (2/2)
        g3 = await self.client.post('/ai/generate-image', json={
            'model': 'nai-diffusion-4-5-full',
            'parameters': {'width': 832, 'height': 1216, 'steps': 28, 'n_samples': 1},
        }, headers={'Authorization': 'Bearer ' + MEMBER})
        self.assertEqual(g3.status_code, 200)

        # Next V4.5 exceeds daily images limit (2)
        g4 = await self.client.post('/ai/generate-image', json={
            'model': 'nai-diffusion-4-5-full',
            'parameters': {'width': 832, 'height': 1216, 'steps': 28, 'n_samples': 1},
        }, headers={'Authorization': 'Bearer ' + MEMBER})
        self.assertEqual(g4.status_code, 429)

        # Admin is never blocked by quota limits
        g_admin = await self.client.post('/ai/generate-image', json={
            'model': 'nai-diffusion-5-full',
            'parameters': {'params_version': 4, 'width': 832, 'height': 1216, 'steps': 28, 'n_samples': 2},
        }, headers={'Authorization': 'Bearer ' + OWNER})
        self.assertEqual(g_admin.status_code, 200)

        # Admin stats report Anlas, V5 quota, and quota_blocked across windows including 'month'
        stats = (await self.client.get('/proxy/manage/stats', headers=self.admin_headers())).json()
        today_tot = stats['windows']['today']['total']
        self.assertEqual(today_tot['images'], 4)  # 1 + 1 (friend) + 2 (admin)
        self.assertGreater(today_tot['anlas'], 0)
        self.assertEqual(today_tot['v5_quota'], 2)
        self.assertEqual(today_tot['quota_blocked'], 2)
        self.assertIn('month', stats['windows'])

        # UsageTracker persists across reload
        reloaded = UsageTracker(m.usage_tracker.path)
        reloaded.load_or_seed()
        self.assertEqual(reloaded.snapshot(friend_id)['total']['v5_quota'], 1)

        # Admin resets friend's quota counters
        rst = await self.client.post(f'/proxy/manage/keys/{friend_id}/quota/reset', json={}, headers=self.admin_headers())
        self.assertEqual(rst.status_code, 200)
        self.assertEqual(rst.json()['quota']['daily']['images'], 0)

        # Default limits apply to newly created keys
        dl = await self.client.post('/proxy/manage/quotas/default', json={
            'limits': {'daily': {'images': 5, 'anlas': 50, 'v5_quota': 3}},
            'apply_all': False,
        }, headers=self.admin_headers())
        self.assertEqual(dl.status_code, 200)
        created = await self.client.post('/proxy/manage/keys', json={'name': 'newbie'}, headers=self.admin_headers())
        self.assertEqual(created.status_code, 200)
        summary = (await self.client.get('/proxy/manage', headers=self.admin_headers())).json()
        new_row = next(k for k in summary['keys'] if k['name'] == 'newbie')
        self.assertEqual(new_row['limits']['daily'], {'images': 5, 'anlas': 50, 'v5_quota': 3})

    async def test_security_cors_csp_streaming_limit_and_rate_limit(self):
        # Scoped CORS: /ai/* and /proxy/me allow '*', internal /proxy/* rejects evil cross-origin
        pub = await self.client.post('/ai/generate-image', json={}, headers={
            'Authorization': 'Bearer ' + MEMBER, 'Origin': 'https://thirdparty.example',
        })
        self.assertEqual(pub.status_code, 200)
        self.assertEqual(pub.headers.get('access-control-allow-origin'), '*')

        me_opt = await self.client.options('/proxy/me', headers={'Origin': 'https://thirdparty.example'})
        self.assertEqual(me_opt.status_code, 204)
        self.assertEqual(me_opt.headers.get('access-control-allow-origin'), '*')

        for path in ('/proxy/gallery', '/proxy/userdata/library', '/proxy/assets', '/proxy/agent/config', '/proxy/manage'):
            evil = await self.client.get(path, headers={'Authorization': 'Bearer ' + MEMBER, 'Origin': 'https://evil.example'})
            self.assertEqual(evil.status_code, 403, path)

        # Security headers on main studio/classic page
        home = await self.client.get('/')
        self.assertEqual(home.status_code, 200)
        self.assertEqual(home.headers.get('x-frame-options'), 'DENY')
        self.assertEqual(home.headers.get('x-content-type-options'), 'nosniff')
        csp = home.headers.get('content-security-policy', '')
        self.assertIn("img-src 'self' blob: data:", csp)
        self.assertIn("frame-ancestors 'none'", csp)

        # Streaming chunked body size enforcement without Content-Length
        old_max = m.MAX_BODY
        m.MAX_BODY = 64
        self.addCleanup(setattr, m, 'MAX_BODY', old_max)

        async def huge_chunks():
            for _ in range(10):
                yield b'x' * 20

        too_big = await self.client.post('/ai/generate-image', content=huge_chunks(), headers={'Authorization': 'Bearer ' + MEMBER})
        self.assertEqual(too_big.status_code, 413)

        bad_cl = await self.client.post('/ai/generate-image', content=b'{}', headers={
            'Authorization': 'Bearer ' + MEMBER, 'Content-Length': 'not-a-number',
        })
        self.assertEqual(bad_cl.status_code, 400)

        # Auth brute-force rate limit (lenient 20-failure threshold)
        with patch.dict(os.environ, {'AUTH_FAIL_LIMIT': '3', 'AUTH_FAIL_WINDOW': '60', 'AUTH_BLOCK_SECONDS': '30'}):
            m.auth_limiter.reset()
            for _ in range(2):
                r = await self.client.get('/proxy/me', headers={'Authorization': 'Bearer wrong'})
                self.assertEqual(r.status_code, 401)
            r3 = await self.client.get('/proxy/me', headers={'Authorization': 'Bearer wrong'})
            self.assertEqual(r3.status_code, 401)
            r4 = await self.client.get('/proxy/me', headers={'Authorization': 'Bearer ' + MEMBER})
            self.assertEqual(r4.status_code, 429)
            m.auth_limiter.reset()

    async def test_agent_redirect_ssrf_and_ip_pinning(self):
        # Untrusted OpenAI connection rejects 302 redirects
        async def redir_transport(req):
            return httpx.Response(302, headers={'location': 'http://127.0.0.1:8000/secret'})

        old_c = m.client
        old_res = a._resolve_public
        m.client = httpx.AsyncClient(transport=httpx.MockTransport(redir_transport))

        async def fake_resolve(_url):
            return '93.184.216.34'

        a._resolve_public = fake_resolve
        self.addCleanup(setattr, m, 'client', old_c)
        self.addCleanup(setattr, a, '_resolve_public', old_res)

        created = await self.client.post('/proxy/agent/connections', json={
            'preset': 'openai', 'base_url': 'https://public.example.com/v1', 'key': 'sk-test-123456', 'model': 'gpt-4o',
        }, headers={'Authorization': 'Bearer ' + MEMBER})
        self.assertEqual(created.status_code, 200, created.text)
        cid = created.json()['id']

        probe = await self.client.get(f'/proxy/agent/connections/{cid}/models', headers={'Authorization': 'Bearer ' + MEMBER})
        self.assertEqual(probe.status_code, 400)
        self.assertIn('跳转', probe.json()['message'])

        # Real AsyncHTTPTransport uses pinned IP + Host header + sni_hostname
        real_client = httpx.AsyncClient()
        try:
            pinned_url, hdrs, exts = a._pin_url_if_needed(
                real_client, 'https://api.example.com:8443/v1/chat/completions', {'Authorization': 'Bearer x'}, '93.184.216.34',
            )
            self.assertEqual(pinned_url, 'https://93.184.216.34:8443/v1/chat/completions')
            self.assertEqual(hdrs['Host'], 'api.example.com:8443')
            self.assertEqual(exts['sni_hostname'], 'api.example.com')
        finally:
            await real_client.aclose()


if __name__ == '__main__':
    unittest.main()
