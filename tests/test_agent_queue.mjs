import assert from 'node:assert/strict';
import test from 'node:test';
import { dropQueued, saveQueued, takeGuides } from '../web/js/agent.js';

/**
 * 排队卡片的行为：消息在被模型读进去之前可以改、可以撤回，
 * 「引导」是唯一会插队到当前这一轮的方式（普通排队要等这一轮结束）。
 */

const q = (id, text, mode = 'queue', images = []) => ({ id, text, mode, images });

test('only guided messages are taken for the current round', () => {
  const queue = [q('a', '排队一'), q('b', '插队', 'guide'), q('c', '排队二')];
  const { ready, rest } = takeGuides(queue);
  assert.deepEqual(ready.map((x) => x.id), ['b']);
  assert.deepEqual(rest.map((x) => x.id), ['a', 'c']);
});

test('plain queued messages never jump the line on their own', () => {
  const { ready, rest } = takeGuides([q('a', '一'), q('b', '二')]);
  assert.deepEqual(ready, []);
  assert.equal(rest.length, 2);
});

test('taking guides keeps the original order of what is left', () => {
  const queue = [q('a', '1'), q('b', '2', 'guide'), q('c', '3'), q('d', '4', 'guide')];
  const { rest } = takeGuides(queue);
  assert.deepEqual(rest.map((x) => x.id), ['a', 'c']);
});

test('an empty queue yields nothing', () => {
  assert.deepEqual(takeGuides([]), { ready: [], rest: [] });
  assert.deepEqual(takeGuides(undefined), { ready: [], rest: [] });
});

test('withdrawing removes exactly one entry', () => {
  const queue = [q('a', '一'), q('b', '二'), q('c', '三')];
  const out = dropQueued(queue, 'b');
  assert.deepEqual(out.map((x) => x.id), ['a', 'c']);
  assert.equal(queue.length, 3, 'the original list must not be mutated');
});

test('withdrawing an unknown id changes nothing', () => {
  const queue = [q('a', '一')];
  assert.deepEqual(dropQueued(queue, 'zzz').map((x) => x.id), ['a']);
});

test('editing replaces the text and leaves the mode alone', () => {
  const queue = [q('a', '旧内容', 'guide')];
  const { queue: out, removed } = saveQueued(queue, 'a', '  新内容  ');
  assert.equal(removed, false);
  assert.equal(out[0].text, '新内容', 'surrounding spaces are trimmed');
  assert.equal(out[0].mode, 'guide', 'editing must not cancel the guide flag');
});

test('editing to empty text withdraws a text-only message', () => {
  const queue = [q('a', '要删的')];
  const { queue: out, removed } = saveQueued(queue, 'a', '   ');
  assert.equal(removed, true);
  assert.equal(out.length, 0);
});

test('clearing the text keeps a message that still has images', () => {
  const queue = [q('a', '旧文字', 'queue', [{ mime: 'image/jpeg', data: 'x' }])];
  const { queue: out, removed } = saveQueued(queue, 'a', '');
  assert.equal(removed, false);
  assert.equal(out.length, 1);
  assert.equal(out[0].text, '');
});

test('editing does not touch other entries', () => {
  const queue = [q('a', '一'), q('b', '二')];
  const { queue: out } = saveQueued(queue, 'b', '改过的二');
  assert.equal(out[0].text, '一');
  assert.equal(out[1].text, '改过的二');
  assert.equal(queue[1].text, '二', 'the original entry must not be mutated');
});

test('editing an unknown id is a no-op', () => {
  const queue = [q('a', '一')];
  const { queue: out, removed } = saveQueued(queue, 'nope', 'x');
  assert.equal(removed, false);
  assert.deepEqual(out.map((x) => x.text), ['一']);
});

test('an edited message still carries its guide flag into the take', () => {
  const queue = [q('a', '旧', 'guide')];
  const { queue: edited } = saveQueued(queue, 'a', '改过之后要插队');
  const { ready } = takeGuides(edited);
  assert.equal(ready.length, 1);
  assert.equal(ready[0].text, '改过之后要插队');
});
