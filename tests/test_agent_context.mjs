import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildGuideInterruptMessages,
  buildWiredMessages,
  computeContextStats,
  fmtTokens,
  hasGuides,
  inferContextLimit,
  selectCompactBoundary,
} from '../web/js/agent.js';

const img = (n) => ({ mime: 'image/jpeg', data: `b64-${n}`, keep: `keep-${n}` });

test('inferContextLimit and fmtTokens format Codex-style context metrics', () => {
  assert.equal(inferContextLimit('gemini-2.5-pro', 0), 1000000);
  assert.equal(inferContextLimit('claude-sonnet-4', 0), 200000);
  assert.equal(inferContextLimit('gpt-5-codex', 0), 400000);
  assert.equal(inferContextLimit('deepseek-flash', 0), 128000);
  assert.equal(inferContextLimit('deepseek-flash', 64000), 64000);

  assert.equal(fmtTokens(850), '850');
  assert.equal(fmtTokens(3200), '3.2k');
  assert.equal(fmtTokens(312000), '312k');
  assert.equal(fmtTokens(1000000), '1M');
});

test('image context X allows >24 images in chat and sends only the most recent X images', () => {
  const messages = Array.from({ length: 30 }, (_, i) => ({
    role: 'user',
    text: `图 ${i + 1}`,
    images: [img(i + 1)],
  }));
  const chat = { id: 'c1', messages };
  const wired = buildWiredMessages(chat, { vision: true, imageContext: 5 });
  const sentData = wired.flatMap((m) => (m.images || []).map((x) => x.data));
  assert.deepEqual(sentData, ['b64-26', 'b64-27', 'b64-28', 'b64-29', 'b64-30']);
  assert.ok(wired[0].text.includes('最近 5 张'));

  const stats = computeContextStats(chat, { model: 'deepseek-flash', vision: true, imageContext: 5 });
  assert.equal(stats.totalImages, 30);
  assert.equal(stats.activeImages, 5);
  assert.equal(stats.maxImages, 5);
});

test('computeContextStats prefers exact server usage and detects compaction threshold', () => {
  const messages = Array.from({ length: 12 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `轮次 ${i}`,
  }));
  const chat = {
    id: 'c2',
    messages,
    usage: { in: 95000, out: 5000, msgLen: 12, compactedUpTo: 0, maxImages: 8, vision: true },
  };
  const stats = computeContextStats(chat, {
    model: 'deepseek-flash',
    vision: true,
    imageContext: 8,
    autoCompact: true,
    compactThreshold: 75,
  });
  assert.equal(stats.exact, true);
  assert.equal(stats.used, 100000);
  assert.equal(stats.limit, 128000);
  assert.equal(stats.pct, 78);
  assert.equal(stats.shouldCompact, true);
});

test('selectCompactBoundary never splits a tool_call/tool pair and aligns cleanly', () => {
  const msgs = [
    { role: 'user', text: '1' },
    { role: 'assistant', text: 'a1' },
    { role: 'user', text: '2' },
    { role: 'assistant', text: '', calls: [{ id: 't1', name: 'search_tags', args: {} }] },
    { role: 'tool', id: 't1', name: 'search_tags', result: '{}' },
    { role: 'assistant', text: 'a2' },
    { role: 'user', text: '3' },
    { role: 'assistant', text: 'a3' },
    { role: 'user', text: '4' },
    { role: 'assistant', text: 'a4' },
  ];
  const cut = selectCompactBoundary(msgs, 0, 4);
  assert.ok(cut >= 4 && cut < msgs.length);
  assert.equal(msgs[cut].role, 'user');
  const tail = msgs.slice(cut);
  assert.notEqual(tail[0].role, 'tool');

  const wired = buildWiredMessages({ id: 'c3', messages: msgs, summary: '前文总结', compactedUpTo: cut }, { vision: true, imageContext: 8 });
  assert.equal(wired[0].role, 'user');
  assert.ok(wired[0].text.includes('前文总结'));
  assert.equal(wired[1].role, 'assistant');
  assert.equal(wired[2].role, 'user');
});

test('buildGuideInterruptMessages always places canceled tool results BEFORE user guide messages', () => {
  assert.equal(hasGuides([{ id: 'q1', mode: 'queue', text: 'x' }]), false);
  assert.equal(hasGuides([{ id: 'q2', mode: 'guide', text: '改一下风格' }]), true);

  const appended = buildGuideInterruptMessages(
    [{ id: 'c2', name: 'edit_prompt' }, { id: 'c3', name: 'generate_image' }],
    [{ id: 'q2', mode: 'guide', text: '先改成夜景', images: [img(99)] }],
  );
  // 严格顺序：tool(c2) -> tool(c3) -> note -> user(guide)
  assert.deepEqual(appended.map((m) => m.role), ['tool', 'tool', 'note', 'user']);
  assert.equal(appended[0].id, 'c2');
  assert.equal(appended[1].id, 'c3');
  assert.equal(appended[3].text, '先改成夜景');
  assert.equal(appended[3].images.length, 1);
});
