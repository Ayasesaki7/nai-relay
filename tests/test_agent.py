import base64
import json
import os
from pathlib import Path
import tempfile
import unittest

os.environ.update(NAI_TOKEN='pst-synthetic-' + 'x' * 24, PROXY_KEYS='me:owner10425,friend:member-test-key-12345', DOMAIN='nai.test')
os.environ.setdefault('LOG_DIR', tempfile.mkdtemp())
os.environ.setdefault('TAG_DICT_URL', '')
os.environ.setdefault('TAG_DICT_FILE', str(Path(tempfile.mkdtemp()) / 'tags.sqlite'))
import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from app import main as m
from app import agent as a

OWNER, MEMBER = 'owner10425', 'member-test-key-12345'
DS_KEY = 'sk-deepseek-synthetic-0001'
PRIV = rsa.generate_private_key(public_exponent=65537, key_size=2048)
SA = {'type': 'service_account', 'project_id': 'demo-proj-1', 'private_key_id': 'kid1', 'client_email': 'bot@demo-proj-1.iam.gserviceaccount.com',
      'private_key': PRIV.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()).decode()}


def sse(*objs, done=True):
    out = ''.join('data: ' + json.dumps(o) + '\n\n' for o in objs)
    return (out + ('data: [DONE]\n\n' if done else '')).encode()


def unb64(s):
    return base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))


class AgentTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        m.control.path = Path(d.name) / 'control.json'
        m.control.seed_token, m.control.seed_keys = 'pst-synthetic-' + 'x' * 24, {OWNER: 'me', MEMBER: 'friend'}
        m.control.load()
        old_store = m.agent_store.path
        m.agent_store.path, m.agent_store._data = Path(d.name) / 'agent.json', None
        self.addCleanup(setattr, m.agent_store, 'path', old_store)
        self.calls = []
        self.token_requests = 0

        def upstream(req: httpx.Request):
            self.calls.append(req)
            u = req.url
            if u.host == 'api.deepseek.com':
                if req.headers['authorization'] != 'Bearer ' + DS_KEY:
                    return httpx.Response(401, json={'error': {'message': f'Authentication Fails, your api key: {req.headers["authorization"][7:]} is invalid'}})
                if u.path == '/models':
                    return httpx.Response(200, json={'object': 'list', 'data': [{'id': 'deepseek-flash'}, {'id': 'deepseek-v4-pro'}]})
                return httpx.Response(200, content=sse(
                    {'choices': [{'index': 0, 'delta': {'role': 'assistant', 'reasoning_content': '想一下'}}]},
                    {'choices': [{'index': 0, 'delta': {'content': '好的，'}}]},
                    {'choices': [{'index': 0, 'delta': {'tool_calls': [{'index': 0, 'id': 'call_a', 'type': 'function', 'function': {'name': 'search_tags', 'arguments': '{"que'}}]}}]},
                    {'choices': [{'index': 0, 'delta': {'tool_calls': [{'index': 0, 'function': {'arguments': 'ry": "猫耳"}'}}]}}]},
                    {'choices': [{'index': 0, 'delta': {'tool_calls': [{'index': 1, 'id': 'call_b', 'type': 'function', 'function': {'name': 'inspect_creation', 'arguments': ''}}]}}]},
                    {'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'tool_calls'}]},
                    {'choices': [], 'usage': {'prompt_tokens': 120, 'completion_tokens': 30}},
                ), headers={'content-type': 'text/event-stream'})
            if u.host == 'oauth2.googleapis.com':
                self.token_requests += 1
                form = dict(x.split('=', 1) for x in req.content.decode().split('&'))
                head, claims, sig = form['assertion'].split('.')
                PRIV.public_key().verify(unb64(sig), f'{head}.{claims}'.encode(), padding.PKCS1v15(), hashes.SHA256())
                c = json.loads(unb64(claims))
                assert c['iss'] == SA['client_email'] and c['aud'] == a.TOKEN_URL and json.loads(unb64(head))['kid'] == 'kid1'
                return httpx.Response(200, json={'access_token': 'ya29.synthetic', 'expires_in': 3600})
            if u.host.endswith('aiplatform.googleapis.com'):
                if req.headers.get('authorization') != 'Bearer ya29.synthetic' and req.headers.get('x-goog-api-key') != 'AQ.express-synthetic':
                    return httpx.Response(403, json=[{'error': {'code': 403, 'message': 'Permission denied'}}])
                if 'publishers/google/models' in u.path and not u.path.endswith('streamGenerateContent'):
                    return httpx.Response(200, json={'publisherModels': [{'name': 'publishers/google/models/gemini-2.5-pro'},
                                                                         {'name': 'publishers/google/models/imagen-4'}]})
                contents = json.loads(req.content)['contents']
                mixed_results = any(any('functionResponse' in p for p in turn['parts'])
                                    and any('text' in p or 'inlineData' in p for p in turn['parts']) for turn in contents)
                if contents[-1]['role'] == 'model' or mixed_results:
                    return httpx.Response(400, json={'error': {'message': 'Requests ending with a model turn are not supported.'}})
                return httpx.Response(200, content=sse(
                    {'candidates': [{'content': {'role': 'model', 'parts': [{'text': '先看看', 'thought': True}]}}]},
                    {'candidates': [{'content': {'role': 'model', 'parts': [{'text': '我来查'}]}}]},
                    {'candidates': [{'content': {'role': 'model', 'parts': [{'functionCall': {'name': 'search_tags', 'args': {'query': 'cat'}}, 'thoughtSignature': 'SIG1'}]},
                                     'finishReason': 'STOP'}], 'usageMetadata': {'promptTokenCount': 50, 'candidatesTokenCount': 9}},
                    done=False), headers={'content-type': 'text/event-stream'})
            if u.host == 'llm.example.com':
                return httpx.Response(500, text='boom')
            return httpx.Response(404)

        self.old_client = getattr(m, 'client', None)
        m.client = httpx.AsyncClient(transport=httpx.MockTransport(upstream))
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=m.app), base_url='https://nai.test')

        async def no_dns(url):
            if 'internal-looking' in url:
                raise a.Bad(400, 'API 地址不能指向内网')
        self.old_resolve = a._resolve_public
        a._resolve_public = no_dns

    async def asyncTearDown(self):
        a._resolve_public = self.old_resolve
        await self.client.aclose()
        await m.client.aclose()
        m.client = self.old_client

    def h(self, key):
        return {'Authorization': 'Bearer ' + key}

    async def add(self, who, **body):
        return await self.client.post('/proxy/agent/connections', json=body, headers=self.h(who))

    async def chat(self, key, conn, messages=None, **extra):
        body = {'conn': conn, 'system': '你是助手', 'unlock': False,
                'messages': messages or [{'role': 'user', 'text': '你好'}],
                'tools': [{'name': 'search_tags', 'description': '查 TAG', 'parameters': {'type': 'object', 'properties': {'query': {'type': 'string'}},
                                                                                     'required': ['query'], 'additionalProperties': False}}], **extra}
        r = await self.client.post('/proxy/agent/chat', json=body, headers=self.h(key))
        events = [json.loads(line[6:]) for line in r.text.split('\n') if line.startswith('data: ')] if r.status_code == 200 else None
        return r, events

    async def test_requires_key(self):
        for method, p in (('GET', '/proxy/agent/config'), ('POST', '/proxy/agent/connections'), ('POST', '/proxy/agent/chat')):
            self.assertEqual((await self.client.request(method, p, json={})).status_code, 401, p)

    async def test_probe_models_before_saving(self):
        probe = lambda who, **b: self.client.post('/proxy/agent/connections/models', json=b, headers=self.h(who))
        # 新建：用表单里的 key 拉，不保存
        r = await probe(MEMBER, preset='deepseek', key=DS_KEY)
        self.assertEqual((r.status_code, r.json()['items']), (200, ['deepseek-flash', 'deepseek-v4-pro']))
        self.assertNotIn(DS_KEY, r.text)
        self.assertEqual((await self.client.get('/proxy/agent/config', headers=self.h(MEMBER))).json()['connections'], [])
        self.assertEqual((await probe(MEMBER, preset='deepseek')).status_code, 400)
        r = await probe(MEMBER, preset='deepseek', key='sk-wrong-000')
        self.assertNotIn('sk-wrong-000', r.text)
        self.assertGreaterEqual(r.status_code, 400)
        # 编辑：key 留空用已保存的；别人的连接拉不了
        c = (await self.add(MEMBER, preset='deepseek', key=DS_KEY)).json()
        r = await probe(MEMBER, id=c['id'], key='', model='', shared=True, daily_limit=5)
        self.assertEqual((r.status_code, r.json()['items']), (200, ['deepseek-flash', 'deepseek-v4-pro']))
        self.assertEqual((await probe(OWNER, id=c['id'])).status_code, 404)
        # 内网地址照样拦
        self.assertEqual((await probe(MEMBER, preset='openai', base_url='http://127.0.0.1:8080/v1', key='sk-x')).status_code, 400)
        cfg = (await self.client.get('/proxy/agent/config', headers=self.h(MEMBER))).json()
        self.assertEqual([(x['id'], x['shared'], x['daily_limit']) for x in cfg['connections']], [(c['id'], False, 0)])

    async def test_connection_crud_never_echoes_key(self):
        r = await self.add(MEMBER, preset='deepseek', name='我的 DS', key=DS_KEY)
        self.assertEqual(r.status_code, 200, r.text)
        c = r.json()
        self.assertNotIn(DS_KEY, r.text)
        self.assertEqual((c['base_url'], c['model'], c['key_hint'], c['mine']), ('https://api.deepseek.com', 'deepseek-flash', '…0001', True))
        cfg = (await self.client.get('/proxy/agent/config', headers=self.h(MEMBER))).json()
        self.assertEqual([x['id'] for x in cfg['connections']], [c['id']])
        self.assertIn('deepseek', cfg['presets'])
        self.assertFalse(cfg['is_admin'])
        self.assertNotIn(DS_KEY, json.dumps(cfg))
        # 别人看不到、改不了
        self.assertEqual((await self.client.get('/proxy/agent/config', headers=self.h(OWNER))).json()['connections'], [])
        self.assertEqual((await self.client.patch(f'/proxy/agent/connections/{c["id"]}', json={'name': 'x'}, headers=self.h(OWNER))).status_code, 404)
        # key 留空 = 沿用
        r = await self.client.patch(f'/proxy/agent/connections/{c["id"]}', json={'name': '改名', 'model': 'deepseek-v4-pro', 'key': ''}, headers=self.h(MEMBER))
        self.assertEqual((r.status_code, r.json()['name'], r.json()['key_hint']), (200, '改名', '…0001'))
        self.assertEqual(json.loads(m.agent_store.path.read_text(encoding='utf-8'))['connections'][0]['key'], DS_KEY)
        if os.name != 'nt':
            self.assertEqual(m.agent_store.path.stat().st_mode & 0o777, 0o600)
        r = await self.client.get(f'/proxy/agent/connections/{c["id"]}/models', headers=self.h(MEMBER))
        self.assertEqual(r.json()['items'], ['deepseek-flash', 'deepseek-v4-pro'])
        self.assertEqual((await self.client.delete(f'/proxy/agent/connections/{c["id"]}', headers=self.h(OWNER))).status_code, 404)
        self.assertEqual((await self.client.delete(f'/proxy/agent/connections/{c["id"]}', headers=self.h(MEMBER))).status_code, 200)
        self.assertEqual((await self.client.get('/proxy/agent/config', headers=self.h(MEMBER))).json()['connections'], [])

    async def test_validation_and_url_rules(self):
        bad = [dict(preset='deepseek'),  # 没 key
               dict(preset='nope', key='k' * 20),
               dict(preset='deepseek', key='k' * 20, extra=1),
               dict(preset='deepseek', key='has space key'),
               dict(preset='openai', key='k' * 20, base_url='http://api.example.com/v1'),  # 普通用户必须 https
               dict(preset='openai', key='k' * 20, base_url='https://127.0.0.1/v1'),
               dict(preset='openai', key='k' * 20, base_url='https://169.254.169.254/v1'),
               dict(preset='openai', key='k' * 20, base_url='https://localhost/v1'),
               dict(preset='openai', key='k' * 20, base_url='https://nai-proxy:8000/v1'),
               dict(preset='openai', key='k' * 20, base_url='https://u:p@api.example.com/v1'),
               dict(preset='vertex', key='{"type":"user"}', model='gemini-2.5-pro'),
               dict(preset='vertex', auth='key', key='AQ.x' * 3, model='gemini 2.5', location='global'),
               dict(preset='vertex', auth='key', key='AQ.xxxxxxxx', location='US Central')]
        for body in bad:
            r = await self.add(MEMBER, **body)
            self.assertEqual(r.status_code, 400, (body, r.text))
        r = await self.add(MEMBER, preset='openai', key='sk-or-synthetic-123456', base_url='https://openrouter.ai/api/v1/', model='openai/gpt-5')
        self.assertEqual((r.status_code, r.json()['base_url']), (200, 'https://openrouter.ai/api/v1'))
        cid = r.json()['id']
        # 换地址必须重填 key
        r = await self.client.patch(f'/proxy/agent/connections/{cid}', json={'base_url': 'https://api.openai.com/v1'}, headers=self.h(MEMBER))
        self.assertEqual(r.status_code, 400)
        self.assertIn('重新填写 key', r.json()['message'])
        r = await self.client.patch(f'/proxy/agent/connections/{cid}', json={'base_url': 'https://api.openai.com/v1', 'key': 'sk-new-synthetic-99'}, headers=self.h(MEMBER))
        self.assertEqual(r.status_code, 200)
        # 普通用户不能共享
        r = await self.add(MEMBER, preset='deepseek', key=DS_KEY, shared=True)
        self.assertEqual(r.status_code, 403)
        # 管理员可以用 http（本机测试用）
        r = await self.add(OWNER, preset='openai', key='k' * 20, base_url='http://127.0.0.1:9/v1', model='x')
        self.assertEqual(r.status_code, 200, r.text)

    async def test_unlock_layers_are_injected_by_default(self):
        if getattr(a.unlock, 'has_private', True) is False:
            self.skipTest('private unlock module not present')
        cid = (await self.add(MEMBER, preset='deepseek', key=DS_KEY)).json()['id']
        body = {'conn': cid, 'system': '你是助手', 'messages': [{'role': 'user', 'text': '你好'}], 'tools': []}
        r = await self.client.post('/proxy/agent/chat', json=body, headers=self.h(MEMBER))
        self.assertEqual(r.status_code, 200, r.text)
        sent = json.dumps(json.loads(self.calls[-1].content)['messages'], ensure_ascii=False)
        self.assertGreater(len(sent), 200)

    async def test_unlock_can_be_switched_off(self):
        cid = (await self.add(MEMBER, preset='deepseek', key=DS_KEY)).json()['id']
        body = {'conn': cid, 'system': '你是助手', 'unlock': False,
                'messages': [{'role': 'user', 'text': '你好'}], 'tools': []}
        r = await self.client.post('/proxy/agent/chat', json=body, headers=self.h(MEMBER))
        self.assertEqual(r.status_code, 200, r.text)
        sent = json.loads(self.calls[-1].content)['messages'][0]['content']
        self.assertEqual(sent, '你是助手')

    async def test_openai_stream_and_request_format(self):
        cid = (await self.add(MEMBER, preset='deepseek', key=DS_KEY)).json()['id']
        img = {'mime': 'image/png', 'data': base64.b64encode(b'\x89PNG fake').decode()}
        msgs = [{'role': 'user', 'text': '旧问题'},
                {'role': 'assistant', 'text': '旧回答', 'reasoning': '旧思考'},
                {'role': 'user', 'text': '看看这张图', 'images': [img]},
                {'role': 'assistant', 'text': '', 'reasoning': '新思考', 'calls': [{'id': 'call_x', 'name': 'view_image', 'args': {'id': 'r1'}}]},
                {'role': 'tool', 'id': 'call_x', 'name': 'view_image', 'result': '{"ok":true}', 'images': [img]}]
        r, ev = await self.chat(MEMBER, cid, msgs)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.headers['content-type'].startswith('text/event-stream'))
        self.assertIn('no-transform', r.headers['cache-control'])
        self.assertEqual(ev, [{'t': 'think', 'd': '想一下'}, {'t': 'text', 'd': '好的，'},
                              {'t': 'tool', 'id': 'call_a', 'name': 'search_tags', 'args': {'query': '猫耳'}},
                              {'t': 'tool', 'id': 'call_b', 'name': 'inspect_creation', 'args': {}},
                              {'t': 'done', 'finish': 'tool_calls', 'usage': {'in': 120, 'out': 30}}])
        body = json.loads(self.calls[-1].content)
        self.assertEqual(self.calls[-1].url, 'https://api.deepseek.com/chat/completions')
        self.assertEqual(self.calls[-1].headers['user-agent'], 'nai-relay/1.0')
        out = body['messages']
        self.assertEqual(out[0], {'role': 'system', 'content': '你是助手'})
        self.assertEqual(out[2]['reasoning_content'], '旧思考')  # 带工具时之前每一轮的思考都要带回去
        self.assertEqual(out[3]['content'][1]['image_url']['url'][:22], 'data:image/png;base64,')
        self.assertEqual(out[4]['reasoning_content'], '新思考')  # 这一轮调工具时的思考要带
        self.assertEqual(out[4]['tool_calls'][0]['function'], {'name': 'view_image', 'arguments': '{"id": "r1"}'})
        self.assertEqual(out[5], {'role': 'tool', 'tool_call_id': 'call_x', 'content': '{"ok":true}'})
        self.assertEqual(out[6]['role'], 'user')  # 工具返回的图片补在后面
        self.assertEqual(out[6]['content'][1]['type'], 'image_url')
        self.assertEqual(body['tools'][0]['function']['name'], 'search_tags')
        self.assertTrue(body['stream'])
        self.assertNotIn('thinking', body)  # 没选思考强度时什么都不传
        self.assertNotIn('reasoning_effort', body)

    async def test_reasoning_effort(self):
        ds = (await self.add(MEMBER, preset='deepseek', key=DS_KEY)).json()['id']
        r, _ = await self.chat(MEMBER, ds, effort='max')
        self.assertEqual(r.status_code, 200, r.text)
        body = json.loads(self.calls[-1].content)
        self.assertEqual((body['thinking'], body['reasoning_effort']), ({'type': 'enabled'}, 'max'))
        r, _ = await self.chat(MEMBER, ds, effort='off')
        body = json.loads(self.calls[-1].content)
        self.assertEqual(body['thinking'], {'type': 'disabled'})
        self.assertNotIn('reasoning_effort', body)
        n = len(self.calls)
        for bad in ('medium', 'xhigh', 'MAX', 3, ['low']):
            r, _ = await self.chat(MEMBER, ds, effort=bad)
            self.assertEqual(r.status_code, 400, bad)
        self.assertEqual(len(self.calls), n)  # 不合法的不会发出去
        oa = (await self.add(OWNER, preset='openai', key='k' * 20, base_url='https://llm.example.com/v1', model='x')).json()['id']
        await self.chat(OWNER, oa, effort='xhigh')
        body = json.loads(self.calls[-1].content)
        self.assertEqual(body['reasoning_effort'], 'xhigh')
        self.assertNotIn('thinking', body)
        vx = (await self.add(MEMBER, preset='vertex', auth='key', key='AQ.express-synthetic', model='gemini-3-pro-preview')).json()['id']
        r, _ = await self.chat(MEMBER, vx, effort='low')
        self.assertEqual(r.status_code, 200, r.text)
        body = json.loads(self.calls[-1].content)
        self.assertEqual(body['generationConfig'], {'thinkingConfig': {'thinkingLevel': 'LOW'}})
        await self.chat(MEMBER, vx)
        self.assertNotIn('generationConfig', json.loads(self.calls[-1].content))
        cfg = (await self.client.get('/proxy/agent/config', headers=self.h(MEMBER))).json()
        self.assertEqual(cfg['presets']['deepseek']['efforts'], ['off', 'low', 'high', 'max'])

    async def test_upstream_errors_hide_key(self):
        cid = (await self.add(MEMBER, preset='deepseek', key=DS_KEY)).json()['id']
        store = json.loads(m.agent_store.path.read_text(encoding='utf-8'))
        store['connections'][0]['key'] = 'sk-wrong-synthetic-key-777'
        m.agent_store.path.write_text(json.dumps(store), encoding='utf-8')
        m.agent_store._data = None
        r, _ = await self.chat(MEMBER, cid)
        self.assertEqual(r.status_code, 502)
        self.assertIn('拒绝了这个 key', r.json()['message'])
        self.assertNotIn('sk-wrong-synthetic-key-777', r.text)
        oid = (await self.add(OWNER, preset='openai', key='k' * 20, base_url='https://llm.example.com/v1', model='x')).json()['id']
        r, _ = await self.chat(OWNER, oid)
        self.assertEqual((r.status_code, r.json()['message']), (502, '大模型服务出错（500）：boom'))
        for msgs in ([{'role': 'system', 'text': 'x'}], [{'role': 'user', 'images': [{'mime': 'image/svg+xml', 'data': 'x'}]}], []):
            r, _ = await self.chat(OWNER, oid, msgs) if msgs else (await self.client.post('/proxy/agent/chat', json={'conn': oid, 'messages': []}, headers=self.h(OWNER)), None)
            self.assertEqual(r.status_code, 400, msgs)
        many = [{'role': 'user', 'images': [{'mime': 'image/png', 'data': 'AA=='}] * 25}]
        r, _ = await self.chat(OWNER, oid, many)
        self.assertEqual(r.status_code, 400)
        r, _ = await self.chat(OWNER, 'missing')
        self.assertEqual(r.status_code, 404)

    async def test_vertex_service_account(self):
        r = await self.add(MEMBER, preset='vertex', key=json.dumps(SA), model='gemini-2.5-pro', location='us-central1')
        self.assertEqual(r.status_code, 200, r.text)
        c = r.json()
        self.assertEqual((c['project'], c['key_hint'], c['auth']), ('demo-proj-1', SA['client_email'], 'sa'))
        self.assertNotIn('PRIVATE KEY', r.text)
        msgs = [{'role': 'user', 'text': '画只猫'},
                {'role': 'assistant', 'text': '', 'calls': [{'id': 'c1', 'name': 'search_tags', 'args': {'query': 'cat'}, 'sig': 'OLD'}]},
                {'role': 'tool', 'id': 'c1', 'result': '[]', 'images': [{'mime': 'image/jpeg', 'data': 'AA=='}]}]
        r, ev = await self.chat(MEMBER, c['id'], msgs)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(ev[0], {'t': 'think', 'd': '先看看'})
        self.assertEqual(ev[1], {'t': 'text', 'd': '我来查'})
        self.assertEqual((ev[2]['t'], ev[2]['name'], ev[2]['args'], ev[2]['sig']), ('tool', 'search_tags', {'query': 'cat'}, 'SIG1'))
        self.assertEqual(ev[3], {'t': 'done', 'finish': 'STOP', 'usage': {'in': 50, 'out': 9}})
        req = self.calls[-1]
        self.assertEqual(str(req.url), 'https://us-central1-aiplatform.googleapis.com/v1/projects/demo-proj-1/locations/us-central1'
                                       '/publishers/google/models/gemini-2.5-pro:streamGenerateContent?alt=sse')
        body = json.loads(req.content)
        self.assertEqual(body['systemInstruction'], {'parts': [{'text': '你是助手'}]})
        self.assertEqual([x['role'] for x in body['contents']], ['user', 'model', 'user', 'user'])
        self.assertEqual(body['contents'][1]['parts'][0], {'functionCall': {'name': 'search_tags', 'args': {'query': 'cat'}}, 'thoughtSignature': 'OLD'})
        self.assertEqual(body['contents'][2]['parts'][0]['functionResponse'], {'name': 'search_tags', 'response': {'result': '[]'}})
        self.assertEqual(body['contents'][3]['parts'][1], {'inlineData': {'mimeType': 'image/jpeg', 'data': 'AA=='}})
        params = body['tools'][0]['functionDeclarations'][0]['parameters']
        self.assertEqual(params, {'type': 'OBJECT', 'properties': {'query': {'type': 'STRING'}}, 'required': ['query']})  # 去掉 additionalProperties
        # token 缓存：第二次不再登录
        await self.chat(MEMBER, c['id'])
        self.assertEqual(self.token_requests, 1)
        r = await self.client.get(f'/proxy/agent/connections/{c["id"]}/models', headers=self.h(MEMBER))
        self.assertEqual(r.json(), {'items': ['gemini-2.5-pro']})

    async def test_vertex_tool_results_stay_separate_from_user_followups(self):
        r = await self.add(MEMBER, preset='vertex', auth='key', key='AQ.express-synthetic', model='gemini-3-pro-preview')
        messages = [
            {'role': 'user', 'text': '查两个词'},
            {'role': 'assistant', 'calls': [
                {'id': 'c1', 'name': 'search_tags', 'args': {'query': 'cat'}, 'sig': 'SIG1'},
                {'id': 'c2', 'name': 'search_tags', 'args': {'query': 'dog'}}]},
            {'role': 'tool', 'id': 'c1', 'result': 'cat result', 'images': [{'mime': 'image/jpeg', 'data': 'AA=='}]},
            {'role': 'tool', 'id': 'c2', 'result': 'dog result'},
            {'role': 'user', 'text': '继续'},
            {'role': 'user', 'text': '请总结'},
        ]
        response, events = await self.chat(MEMBER, r.json()['id'], messages)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(events[-1]['t'], 'done')
        contents = json.loads(self.calls[-1].content)['contents']
        self.assertEqual([turn['role'] for turn in contents], ['user', 'model', 'user', 'user'])
        results = contents[2]['parts']
        self.assertEqual([p['functionResponse']['response']['result'] for p in results if 'functionResponse' in p],
                         ['cat result', 'dog result'])
        self.assertFalse(any('inlineData' in p for p in results))
        self.assertFalse(any('text' in p for p in results))
        self.assertEqual(contents[3]['parts'][1:], [
            {'inlineData': {'mimeType': 'image/jpeg', 'data': 'AA=='}}, {'text': '继续'}, {'text': '请总结'}])
        self.assertEqual(contents[1]['parts'][0]['thoughtSignature'], 'SIG1')

    async def test_vertex_generated_image_review_and_next_tool_batch(self):
        r = await self.add(MEMBER, preset='vertex', auth='key', key='AQ.express-synthetic', model='gemini-3-pro-preview')
        messages = [
            {'role': 'user', 'text': '生成后检查结果'},
            {'role': 'assistant', 'calls': [{'id': 'gen', 'name': 'generate_image', 'args': {}, 'sig': 'GEN_SIG'}]},
            {'role': 'tool', 'id': 'gen', 'result': '{"approved":true,"results":[{"id":"saved-image"}]}'},
            {'role': 'assistant', 'calls': [
                {'id': 'view', 'name': 'view_image', 'args': {'id': 'saved-image'}, 'sig': 'VIEW_SIG'},
                {'id': 'inspect', 'name': 'inspect_creation', 'args': {}}]},
            {'role': 'tool', 'id': 'view', 'result': '{"ok":true}', 'images': [{'mime': 'image/jpeg', 'data': 'AA=='}]},
            {'role': 'tool', 'id': 'inspect', 'result': '{"model":"test"}'},
            {'role': 'assistant', 'calls': [{'id': 'second', 'name': 'search_tags', 'args': {'query': 'cat'}}]},
            {'role': 'tool', 'id': 'second', 'result': '[]'},
        ]
        response, events = await self.chat(MEMBER, r.json()['id'], messages)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(events[-1]['t'], 'done')
        contents = json.loads(self.calls[-1].content)['contents']
        self.assertEqual([turn['role'] for turn in contents], ['user', 'model', 'user', 'model', 'user', 'user', 'model', 'user'])
        self.assertEqual([p['functionResponse']['name'] for p in contents[4]['parts']], ['view_image', 'inspect_creation'])
        self.assertEqual(contents[5]['parts'][1], {'inlineData': {'mimeType': 'image/jpeg', 'data': 'AA=='}})
        self.assertEqual(contents[3]['parts'][0]['thoughtSignature'], 'VIEW_SIG')
        self.assertEqual(contents[7]['parts'][0]['functionResponse']['name'], 'search_tags')

    async def test_vertex_ignores_empty_assistant_placeholder(self):
        r = await self.add(MEMBER, preset='vertex', auth='key', key='AQ.express-synthetic', model='gemini-3-pro-preview')
        messages = [{'role': 'user', 'text': '你好'}, {'role': 'assistant', 'text': '', 'reasoning': '尚未输出正文'}]
        response, events = await self.chat(MEMBER, r.json()['id'], messages)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(events[-1]['t'], 'done')
        self.assertEqual(json.loads(self.calls[-1].content)['contents'], [{'role': 'user', 'parts': [{'text': '你好'}]}])

    async def test_vertex_express_key_and_global(self):
        r = await self.add(MEMBER, preset='vertex', auth='key', key='AQ.express-synthetic', model='gemini-3-pro-preview')
        self.assertEqual(r.status_code, 200, r.text)
        r, ev = await self.chat(MEMBER, r.json()['id'])
        self.assertEqual(ev[-1]['t'], 'done')
        self.assertEqual(str(self.calls[-1].url), 'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3-pro-preview:streamGenerateContent?alt=sse')
        r = await self.add(MEMBER, preset='vertex', key=json.dumps(SA), model='gemini-2.5-flash')
        r, ev = await self.chat(MEMBER, r.json()['id'])
        self.assertTrue(str(self.calls[-1].url).startswith('https://aiplatform.googleapis.com/v1/projects/demo-proj-1/locations/global/'))

    async def test_shared_connection_daily_limit(self):
        r = await self.add(OWNER, preset='deepseek', key=DS_KEY, shared=True, daily_limit=2)
        self.assertEqual(r.status_code, 200, r.text)
        cid = r.json()['id']
        cfg = (await self.client.get('/proxy/agent/config', headers=self.h(MEMBER))).json()
        seen = cfg['connections'][0]
        self.assertEqual((seen['mine'], seen['shared'], seen['used_today']), (False, True, 0))
        self.assertNotIn('base_url', seen)
        self.assertNotIn('key_hint', seen)
        for _ in range(2):
            r, ev = await self.chat(MEMBER, cid)
            self.assertEqual(r.status_code, 200)
        r, _ = await self.chat(MEMBER, cid)
        self.assertEqual(r.status_code, 429)
        self.assertIn('上限', r.json()['message'])
        # 管理员自己用不计次
        for _ in range(3):
            self.assertEqual((await self.chat(OWNER, cid))[0].status_code, 200)
        self.assertEqual((await self.client.patch(f'/proxy/agent/connections/{cid}', json={'name': 'x'}, headers=self.h(MEMBER))).status_code, 403)
        self.assertEqual((await self.client.delete(f'/proxy/agent/connections/{cid}', headers=self.h(MEMBER))).status_code, 404)
        self.assertEqual((await self.client.get(f'/proxy/agent/connections/{cid}/models', headers=self.h(MEMBER))).status_code, 200)

    async def test_dns_guard(self):
        r = await self.add(MEMBER, preset='openai', key='k' * 20, base_url='https://internal-looking.example.com/v1', model='x')
        r, _ = await self.chat(MEMBER, r.json()['id'])
        self.assertEqual(r.status_code, 400)
        a._resolve_public = self.old_resolve
        import socket
        orig = socket.getaddrinfo
        socket.getaddrinfo = lambda *x, **k: [(2, 1, 6, '', ('10.1.2.3', 443))]
        try:
            with self.assertRaises(a.Bad):
                await a._resolve_public('https://rebind.example.com/v1')
        finally:
            socket.getaddrinfo = orig

    async def test_agent_userdata_kind(self):
        old = m.user_data.root
        m.user_data.root = Path(tempfile.mkdtemp())
        self.addCleanup(setattr, m.user_data, 'root', old)
        r = await self.client.put('/proxy/userdata/agent', json={'rev': 0, 'data': {'chats': []}}, headers=self.h(MEMBER))
        self.assertEqual(r.status_code, 200, r.text)

    async def test_shared_skills(self):
        old = m.user_data.root
        m.user_data.root = Path(tempfile.mkdtemp())
        self.addCleanup(setattr, m.user_data, 'root', old)
        md = '---\nname: 画风\ndescription: 换画风时用\n---\n\n步骤'
        skills = [{'id': 's1', 'shared': True, 'enabled': True, 'files': {'SKILL.md': md, 'refs/a.md': 'A'}},
                  {'id': 's2', 'shared': False, 'files': {'SKILL.md': md}},
                  {'id': 's3', 'shared': True, 'enabled': False, 'files': {'SKILL.md': md}},
                  {'id': 'bad id!', 'shared': True, 'files': {'SKILL.md': md}},
                  {'id': 's4', 'shared': True, 'files': {'SKILL.md': 3}},
                  {'id': 's5', 'shared': True, 'files': {'SKILL.md': md, 'big.md': 'x' * (300 << 10)}}]
        r = await self.client.put('/proxy/userdata/skills', json={'rev': 0, 'data': {'skills': skills}}, headers=self.h(OWNER))
        self.assertEqual(r.status_code, 200, r.text)
        # 普通用户「共享」的技能不会给别人
        await self.client.put('/proxy/userdata/skills', json={'rev': 0, 'data': {'skills': [{'id': 'm1', 'shared': True, 'files': {'SKILL.md': md}}]}},
                              headers=self.h(MEMBER))
        self.assertEqual((await self.client.get('/proxy/agent/skills')).status_code, 401)
        r = await self.client.get('/proxy/agent/skills', headers=self.h(MEMBER))
        items = r.json()['items']
        self.assertEqual([x['id'].split('-', 1)[1] for x in items], ['s1', 's5'])
        self.assertEqual(items[0]['owner'], 'me')
        self.assertEqual(items[0]['files'], {'SKILL.md': md, 'refs/a.md': 'A'})
        self.assertNotIn('big.md', items[1]['files'])
        # 管理员自己不会再收到一份
        r = await self.client.get('/proxy/agent/skills', headers=self.h(OWNER))
        self.assertEqual(r.json()['items'], [])

    async def test_openai_guide_merges_user_turns_and_requests_usage(self):
        img = {'mime': 'image/jpeg', 'data': 'AA=='}
        msgs = [
            {'role': 'user', 'text': '看图'},
            {'role': 'assistant', 'text': '', 'calls': [{'id': 'c1', 'name': 'view_image', 'args': {'id': '1'}}]},
            {'role': 'tool', 'id': 'c1', 'name': 'view_image', 'result': '{"ok":true}', 'images': [img]},
            {'role': 'user', 'text': '引导：改成夜景'},
            {'role': 'user', 'text': '再加月亮'},
        ]
        body = a.to_openai('系统', msgs, [], 'gpt-4o', deepseek=False)
        self.assertEqual(body['stream_options'], {'include_usage': True})
        # 工具返回的图片与紧跟的用户引导消息应合并为同一条 user，不产生连续两条 user
        roles = [x['role'] for x in body['messages']]
        self.assertEqual(roles, ['system', 'user', 'assistant', 'tool', 'user'])
        last_parts = body['messages'][-1]['content']
        self.assertIsInstance(last_parts, list)
        self.assertEqual(sum(1 for p in last_parts if p.get('type') == 'image_url'), 1)
        texts = [p['text'] for p in last_parts if p.get('type') == 'text']
        self.assertTrue(any('引导：改成夜景' in t for t in texts))
        self.assertTrue(any('再加月亮' in t for t in texts))

    async def test_max_images_24_and_chat_id_accepted(self):
        cid = (await self.add(MEMBER, preset='deepseek', key=DS_KEY)).json()['id']
        # 单次最多 24 张图放行，25 张拦截
        ok24 = [{'role': 'user', 'text': '图', 'images': [{'mime': 'image/png', 'data': 'AA=='}] * 24}]
        r, ev = await self.chat(MEMBER, cid, ok24, chat_id='chat_test_1')
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(ev[-1]['t'], 'done')
        bad25 = [{'role': 'user', 'text': '图', 'images': [{'mime': 'image/png', 'data': 'AA=='}] * 25}]
        r2, _ = await self.chat(MEMBER, cid, bad25, chat_id='chat_test_1')
        self.assertEqual(r2.status_code, 400)


if __name__ == '__main__':
    unittest.main()
