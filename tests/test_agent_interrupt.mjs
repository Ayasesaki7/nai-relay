import assert from 'node:assert/strict';
import test from 'node:test';
import { cancelCalls } from '../web/js/agent.js';

/**
 * 用户插话时，这一轮里没跑的工具要补成「已取消」。
 * 上游要求每个 tool_call 都有配对的 result 消息，少一条整个对话就会卡在格式错误上。
 */

test('fills a cancel result for every skipped call', () => {
  const calls = [
    { id: 'c1', name: 'edit_prompt' },
    { id: 'c2', name: 'generate_image' },
  ];
  const out = cancelCalls(calls);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((x) => x.id), ['c1', 'c2']);
  assert.deepEqual(out.map((x) => x.name), ['edit_prompt', 'generate_image']);
});

test('every filled result is a tool message marked as an error', () => {
  for (const m of cancelCalls([{ id: 'a', name: 'search_tags' }])) {
    assert.equal(m.role, 'tool');
    assert.equal(m.error, true);
    const body = JSON.parse(m.result);
    assert.equal(body.canceled, true);
    assert.ok(body.error.includes('插话'));
  }
});

test('the result stays valid JSON so the next request can be sent', () => {
  for (const m of cancelCalls([{ id: 'x', name: 'view_image' }, { id: 'y', name: 'read_skill' }])) {
    assert.doesNotThrow(() => JSON.parse(m.result));
  }
});

test('nothing to cancel is not an error', () => {
  assert.deepEqual(cancelCalls([]), []);
  assert.deepEqual(cancelCalls(undefined), []);
  assert.deepEqual(cancelCalls(null), []);
});

test('each skipped call keeps its own id so pairing stays correct', () => {
  const calls = Array.from({ length: 5 }, (_, i) => ({ id: `call_${i}`, name: 'edit_prompt' }));
  const out = cancelCalls(calls);
  const ids = new Set(out.map((x) => x.id));
  assert.equal(ids.size, 5);
  for (const c of calls) assert.ok(ids.has(c.id));
});
