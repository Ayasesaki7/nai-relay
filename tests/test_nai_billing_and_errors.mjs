import test from 'node:test';
import assert from 'node:assert/strict';
import { createApi, explain } from '../web/js/nai.js';

test('explain keeps relay 429 quota/rate-limit messages intact without NAI prefix', () => {
  const quotaMsg = '已达到今日生图张数上限（已用 2/2 张，本次预计需要 1 张）';
  assert.equal(explain(429, quotaMsg, { source: 'proxy' }), quotaMsg);
  assert.equal(explain(429, '鉴权失败次数过多，请 60 秒后再试', { source: 'proxy' }), '鉴权失败次数过多，请 60 秒后再试');
  assert.equal(explain(429, 'Concurrent generation locked'), 'NAI 限流（可能有人在官网同时生成）：Concurrent generation locked');
});

test('createApi exposes mePreferences endpoint helper', () => {
  const api = createApi(() => 'sk-test', () => {});
  assert.equal(typeof api.mePreferences, 'function');
});
