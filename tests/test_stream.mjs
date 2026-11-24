import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeMsgpack, imageMime, parseNaiStream } from '../web/js/stream.js';
import { zipFiles } from '../web/js/util.js';

const te = new TextEncoder();

// 最小 PNG / WebP / JPEG 头，满足 isImageBytes / isAnyImage 与 imageMime 检测
const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1, 0xaa, 0xbb]);
const FAKE_WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x11]);
const FAKE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

function encodeMsgpack(val) {
  if (val === null) return new Uint8Array([0xc0]);
  if (typeof val === 'boolean') return new Uint8Array([val ? 0xc3 : 0xc2]);
  if (typeof val === 'number') {
    if (Number.isInteger(val) && val >= 0 && val <= 127) return new Uint8Array([val]);
    const b = new Uint8Array(9);
    b[0] = 0xcb;
    new DataView(b.buffer).setFloat64(1, val);
    return b;
  }
  if (typeof val === 'string') {
    const s = te.encode(val);
    const head = s.length <= 31 ? new Uint8Array([0xa0 | s.length]) : new Uint8Array([0xd9, s.length]);
    return concat([head, s]);
  }
  if (val instanceof Uint8Array) {
    const head = new Uint8Array([0xc4, val.length]);
    return concat([head, val]);
  }
  if (typeof val === 'object') {
    const entries = Object.entries(val);
    const parts = [new Uint8Array([0x80 | entries.length])];
    for (const [k, v] of entries) {
      parts.push(encodeMsgpack(k), encodeMsgpack(v));
    }
    return concat(parts);
  }
  throw new Error(`unsupported ${typeof val}`);
}

function concat(arrs) {
  const n = arrs.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(n);
  let p = 0;
  for (const a of arrs) {
    out.set(a, p);
    p += a.length;
  }
  return out;
}

function lengthPrefix(bytes) {
  const head = new Uint8Array(4);
  new DataView(head.buffer).setUint32(0, bytes.length);
  return concat([head, bytes]);
}

function mockStreamResponse(chunks, contentType = 'application/x-msgpack') {
  const stream = new ReadableStream({
    start(ctrl) {
      for (const c of chunks) ctrl.enqueue(c);
      ctrl.close();
    },
  });
  return {
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? contentType : null) },
    body: stream,
  };
}

test('imageMime detects PNG, WebP, and JPEG headers', () => {
  assert.equal(imageMime(FAKE_PNG), 'image/png');
  assert.equal(imageMime(FAKE_WEBP), 'image/webp');
  assert.equal(imageMime(FAKE_JPEG), 'image/jpeg');
});

test('decodeMsgpack decodes nested maps and returns null on truncated buffer', () => {
  const raw = encodeMsgpack({ event_type: 'intermediate', step_ix: 5, sigma: 2.5, image: FAKE_PNG });
  assert.equal(decodeMsgpack(raw.subarray(0, raw.length - 3)), null);
  const res = decodeMsgpack(raw);
  assert.ok(res);
  assert.equal(res.next, raw.length);
  assert.equal(res.value.event_type, 'intermediate');
  assert.equal(res.value.step_ix, 5);
  assert.equal(res.value.sigma, 2.5);
  assert.deepEqual(res.value.image, FAKE_PNG);
});

test('parseNaiStream handles length-prefixed MessagePack split across arbitrary chunks', async () => {
  const f1 = lengthPrefix(encodeMsgpack({ event_type: 'intermediate', samp_ix: 0, step_ix: 3, image: FAKE_JPEG }));
  const f2 = lengthPrefix(encodeMsgpack({ event_type: 'final', samp_ix: 1, step_ix: 27, image: FAKE_WEBP }));
  const f3 = lengthPrefix(encodeMsgpack({ event_type: 'final', samp_ix: 0, step_ix: 27, image: FAKE_PNG }));
  const all = concat([f1, f2, f3]);
  // 按 7 字节碎片切块，验证跨帧拼接
  const chunks = [];
  for (let i = 0; i < all.length; i += 7) chunks.push(all.subarray(i, i + 7));
  const events = [];
  const blobs = await parseNaiStream(mockStreamResponse(chunks), (ev) => events.push(ev));
  assert.equal(events.length, 3);
  assert.equal(events[0].type, 'intermediate');
  assert.equal(events[0].step, 3);
  assert.equal(events[0].blob.type, 'image/jpeg');
  // 最终结果按 samp_ix 排序：0 (PNG) 在前，1 (WebP) 在后
  assert.equal(blobs.length, 2);
  assert.equal(blobs[0].type, 'image/png');
  assert.equal(blobs[1].type, 'image/webp');
});

test('parseNaiStream handles unprefixed sequential MessagePack frames', async () => {
  const f1 = encodeMsgpack({ event_type: 'intermediate', samp_ix: 0, step_ix: 10, image: FAKE_WEBP });
  const f2 = encodeMsgpack({ event_type: 'final', samp_ix: 0, step_ix: 27, image: FAKE_PNG });
  const events = [];
  const blobs = await parseNaiStream(mockStreamResponse([concat([f1, f2])]), (ev) => events.push(ev));
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'intermediate');
  assert.equal(blobs.length, 1);
  assert.equal(blobs[0].type, 'image/png');
});

test('parseNaiStream handles SSE JSON and raw base64 events', async () => {
  const b64Png = Buffer.from(FAKE_PNG).toString('base64');
  const b64Jpg = Buffer.from(FAKE_JPEG).toString('base64');
  const sse = [
    `event: intermediate\ndata: ${b64Jpg}\n\n`,
    `event: final\ndata: ${JSON.stringify({ event_type: 'final', samp_ix: 0, image: b64Png })}\n\n`,
  ].join('');
  const events = [];
  const blobs = await parseNaiStream(mockStreamResponse([te.encode(sse)], 'text/event-stream; charset=utf-8'), (ev) => events.push(ev));
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'intermediate');
  assert.equal(events[0].blob.type, 'image/jpeg');
  assert.equal(blobs.length, 1);
  assert.equal(blobs[0].type, 'image/png');
});

test('parseNaiStream falls back cleanly to ZIP archive responses', async () => {
  const zipBlob = zipFiles([{ name: 'image_0.png', data: FAKE_PNG }, { name: 'image_1.webp', data: FAKE_WEBP }]);
  const bytes = new Uint8Array(await zipBlob.arrayBuffer());
  const blobs = await parseNaiStream(mockStreamResponse([bytes], 'application/zip'));
  assert.equal(blobs.length, 2);
  assert.equal(blobs[0].type, 'image/png');
  assert.equal(blobs[1].type, 'image/webp');
});
