import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_HISTORY_CHARS, msgWeight, trimHistory } from '../web/js/agent.js';

/**
 * 对话一直聊下去，历史会单调变大，迟早顶穿上游上下文窗口。
 * 超了以后网关常常不报 400 而是直接 502，看起来像服务抽风。
 * 这里锁住裁剪行为，尤其是「不能切断 tool_call 和它的结果」。
 */

const u = (text) => ({ role: 'user', text });
const a = (text) => ({ role: 'assistant', text });
const call = (id) => ({ role: 'assistant', text: '', calls: [{ id, name: 'edit_prompt', args: {} }] });
const res = (id) => ({ role: 'tool', id, name: 'edit_prompt', result: '{}' });

test('a short conversation passes through untouched', () => {
  const msgs = [u('你好'), a('在'), u('出图')];
  assert.equal(trimHistory(msgs), msgs);
});

test('an empty history is fine', () => {
  assert.deepEqual(trimHistory([]), []);
  assert.deepEqual(trimHistory(undefined), []);
});

test('long history is trimmed down to the budget', () => {
  const msgs = Array.from({ length: 200 }, (_, i) => u(`第 ${i} 条：` + '字'.repeat(2000)));
  const out = trimHistory(msgs, 20000);
  const total = out.reduce((n, m) => n + msgWeight(m), 0);
  assert.ok(total <= 20000 + 4000, `trimmed size ${total} should fit the budget`);
  assert.ok(out.length < msgs.length);
});

test('the newest messages always survive', () => {
  const msgs = Array.from({ length: 100 }, (_, i) => u('旧'.repeat(1000) + i));
  msgs.push(u('这是最后一句'));
  const out = trimHistory(msgs, 8000);
  assert.equal(out[out.length - 1].text, '这是最后一句');
});

test('a dropped history gets a note explaining what happened', () => {
  const msgs = Array.from({ length: 60 }, (_, i) => u('x'.repeat(1000) + i));
  const out = trimHistory(msgs, 5000);
  assert.equal(out[0].role, 'note');
  assert.ok(out[0].text.includes('省略'));
});

test('never starts the window with an orphaned tool result', () => {
  const msgs = [];
  for (let i = 0; i < 40; i++) {
    msgs.push(call(`c${i}`), res(`c${i}`));
  }
  for (let budget = 500; budget < 20000; budget += 500) {
    const out = trimHistory(msgs, budget);
    const body = out.filter((m) => m.role !== 'note');
    if (body.length && body[0].role === 'tool') {
      // 开头的 tool 结果必须能在窗口里找到它的调用
      const ids = new Set(body.filter((m) => m.calls).flatMap((m) => m.calls.map((c) => c.id)));
      assert.ok(ids.has(body[0].id), `budget ${budget}: tool result ${body[0].id} lost its call`);
    }
  }
});

test('never starts the window with a call whose result was cut off', () => {
  const msgs = [];
  for (let i = 0; i < 40; i++) {
    msgs.push(call(`c${i}`), res(`c${i}`));
  }
  for (let budget = 500; budget < 20000; budget += 500) {
    const out = trimHistory(msgs, budget);
    const body = out.filter((m) => m.role !== 'note');
    if (body.length && body[0].calls?.length) {
      const have = new Set(body.filter((m) => m.role === 'tool').map((m) => m.id));
      for (const c of body[0].calls) {
        assert.ok(have.has(c.id), `budget ${budget}: call ${c.id} has no result in window`);
      }
    }
  }
});

test('every tool call in the window keeps its result', () => {
  const msgs = [];
  for (let i = 0; i < 30; i++) {
    msgs.push(call(`c${i}`), res(`c${i}`), u(`继续 ${i}`));
  }
  const out = trimHistory(msgs, 3000);
  const body = out.filter((m) => m.role !== 'note');
  const calls = body.filter((m) => m.calls?.length).flatMap((m) => m.calls.map((c) => c.id));
  const results = body.filter((m) => m.role === 'tool').map((m) => m.id);
  for (const id of calls) assert.ok(results.includes(id), `call ${id} lost its result`);
  for (const id of results) assert.ok(calls.includes(id), `result ${id} lost its call`);
});

test('images are counted but not by their full base64 size', () => {
  const withImg = { role: 'user', text: '', images: [{ mime: 'image/jpeg', data: 'x'.repeat(500000) }] };
  assert.ok(msgWeight(withImg) < 10000, 'a single image should not dominate the budget');
});

test('the default budget leaves room for prompt and tools', () => {
  assert.ok(MAX_HISTORY_CHARS >= 50000);
  assert.ok(MAX_HISTORY_CHARS <= 200000);
});
