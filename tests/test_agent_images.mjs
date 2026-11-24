import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_SEND_IMAGES, pickImages } from '../web/js/agent.js';

/**
 * 上游对单次请求的图片数有硬限制（Mistral 直接用 20 张拒绝），
 * 这里锁住「只发最近 N 张」的行为，避免对话一长又踩 400。
 */

const img = (n) => ({ mime: 'image/jpeg', data: `data-${n}` });
const msg = (...imgs) => ({ role: 'user', text: 'x', images: imgs });

test('sends every image while the conversation is still small', () => {
  const picked = pickImages([msg(img(1), img(2)), msg(img(3))], 16, true);
  assert.equal(picked.size, 3);
});

test('never sends more than the cap, even with a long history', () => {
  const messages = Array.from({ length: 30 }, (_, i) => msg(img(i)));
  const picked = pickImages(messages, 16, true);
  assert.equal(picked.size, 16);
  // 上限必须低于上游的 20，否则这个修复没意义
  assert.ok(MAX_SEND_IMAGES < 20);
});

test('keeps the most recent images and drops the oldest', () => {
  const messages = Array.from({ length: 20 }, (_, i) => msg(img(i)));
  const picked = pickImages(messages, 16, true);
  for (let i = 4; i < 20; i++) assert.ok(picked.has(messages[i].images[0]), `should keep recent #${i}`);
  for (let i = 0; i < 4; i++) assert.ok(!picked.has(messages[i].images[0]), `should drop old #${i}`);
});

test('counts images inside a single message toward the cap', () => {
  const messages = [msg(img(1), img(2), img(3), img(4)), msg(img(5), img(6), img(7), img(8))];
  assert.equal(pickImages(messages, 3, true).size, 3);
});

test('keeps the newest images of the newest message first', () => {
  const messages = [msg(img(1)), msg(img(2), img(3), img(4))];
  const picked = pickImages(messages, 2, true);
  assert.ok(picked.has(messages[1].images[2]));
  assert.ok(picked.has(messages[1].images[1]));
  assert.ok(!picked.has(messages[1].images[0]));
});

test('vision off means no images at all', () => {
  const messages = [msg(img(1)), msg(img(2))];
  assert.equal(pickImages(messages, 16, false).size, 0);
});

test('images without data are skipped', () => {
  const messages = [msg({ mime: 'image/jpeg' }), msg(img(2))];
  const picked = pickImages(messages, 16, true);
  assert.equal(picked.size, 1);
  assert.ok(picked.has(messages[1].images[0]));
});

test('a zero cap sends nothing', () => {
  assert.equal(pickImages([msg(img(1))], 0, true).size, 0);
});
