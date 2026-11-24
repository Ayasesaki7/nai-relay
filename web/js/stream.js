// NovelAI 实时去噪流解析（/ai/generate-image-stream）：
// 自动兼容 4 字节大端长度前缀 MessagePack、连续无前缀 MessagePack、SSE（text/event-stream）以及普通 ZIP / 单图回退。
import { isImageBytes, unzip } from './util.js';

const utf8 = new TextDecoder();

function b64ToBytes(str) {
  const clean = String(str || '').replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function imageMime(bytes) {
  if (!bytes || bytes.length < 4) return 'image/png';
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png';
  if (bytes[0] === 0x52 && bytes[1] === 0x49) return 'image/webp';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  return 'image/png';
}

const isAnyImage = (b) => isImageBytes(b) || (b && b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff);

const isMapTag = (b) => (b >= 0x80 && b <= 0x8f) || b === 0xde || b === 0xdf;

/** 轻量流式 MessagePack 解码：缓冲区不够时返回 null（等待更多分片） */
export function decodeMsgpack(buf, start = 0) {
  const len = buf.length;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let p = start;

  function need(n) {
    return p + n <= len;
  }

  function readVal() {
    if (!need(1)) return null;
    const b = buf[p++];
    if (b <= 0x7f) return { v: b };
    if (b >= 0xe0) return { v: b - 256 };
    if (b >= 0xa0 && b <= 0xbf) return readStr(b & 0x1f);
    if (b >= 0x90 && b <= 0x9f) return readArr(b & 0x0f);
    if (b >= 0x80 && b <= 0x8f) return readMap(b & 0x0f);

    switch (b) {
      case 0xc0: return { v: null };
      case 0xc2: return { v: false };
      case 0xc3: return { v: true };
      case 0xc4: { if (!need(1)) return null; const n = buf[p++]; return readBin(n); }
      case 0xc5: { if (!need(2)) return null; const n = dv.getUint16(p); p += 2; return readBin(n); }
      case 0xc6: { if (!need(4)) return null; const n = dv.getUint32(p); p += 4; return readBin(n); }
      case 0xc7: { if (!need(2)) return null; const n = buf[p++]; p += 1; return readBin(n); }
      case 0xc8: { if (!need(3)) return null; const n = dv.getUint16(p); p += 3; return readBin(n); }
      case 0xc9: { if (!need(5)) return null; const n = dv.getUint32(p); p += 5; return readBin(n); }
      case 0xca: { if (!need(4)) return null; const v = dv.getFloat32(p); p += 4; return { v }; }
      case 0xcb: { if (!need(8)) return null; const v = dv.getFloat64(p); p += 8; return { v }; }
      case 0xcc: { if (!need(1)) return null; return { v: buf[p++] }; }
      case 0xcd: { if (!need(2)) return null; const v = dv.getUint16(p); p += 2; return { v }; }
      case 0xce: { if (!need(4)) return null; const v = dv.getUint32(p); p += 4; return { v }; }
      case 0xcf: { if (!need(8)) return null; const v = Number(dv.getBigUint64(p)); p += 8; return { v }; }
      case 0xd0: { if (!need(1)) return null; const v = dv.getInt8(p); p += 1; return { v }; }
      case 0xd1: { if (!need(2)) return null; const v = dv.getInt16(p); p += 2; return { v }; }
      case 0xd2: { if (!need(4)) return null; const v = dv.getInt32(p); p += 4; return { v }; }
      case 0xd3: { if (!need(8)) return null; const v = Number(dv.getBigInt64(p)); p += 8; return { v }; }
      case 0xd4: return readExt(1);
      case 0xd5: return readExt(2);
      case 0xd6: return readExt(4);
      case 0xd7: return readExt(8);
      case 0xd8: return readExt(16);
      case 0xd9: { if (!need(1)) return null; const n = buf[p++]; return readStr(n); }
      case 0xda: { if (!need(2)) return null; const n = dv.getUint16(p); p += 2; return readStr(n); }
      case 0xdb: { if (!need(4)) return null; const n = dv.getUint32(p); p += 4; return readStr(n); }
      case 0xdc: { if (!need(2)) return null; const n = dv.getUint16(p); p += 2; return readArr(n); }
      case 0xdd: { if (!need(4)) return null; const n = dv.getUint32(p); p += 4; return readArr(n); }
      case 0xde: { if (!need(2)) return null; const n = dv.getUint16(p); p += 2; return readMap(n); }
      case 0xdf: { if (!need(4)) return null; const n = dv.getUint32(p); p += 4; return readMap(n); }
      default: throw new Error(`不支持的 MessagePack 类型 0x${b.toString(16)}`);
    }
  }

  function readStr(n) {
    if (!need(n)) return null;
    const v = utf8.decode(buf.subarray(p, p + n));
    p += n;
    return { v };
  }

  function readBin(n) {
    if (!need(n)) return null;
    const v = buf.slice(p, p + n);
    p += n;
    return { v };
  }

  function readExt(n) {
    if (!need(n + 1)) return null;
    p += 1; // type byte
    return readBin(n);
  }

  function readArr(n) {
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      const r = readVal();
      if (!r) return null;
      out[i] = r.v;
    }
    return { v: out };
  }

  function readMap(n) {
    const out = {};
    for (let i = 0; i < n; i++) {
      const k = readVal();
      if (!k) return null;
      const v = readVal();
      if (!v) return null;
      out[String(k.v)] = v.v;
    }
    return { v: out };
  }

  const r = readVal();
  return r ? { value: r.v, next: p } : null;
}

function concatBytes(a, b) {
  if (!a.length) return b;
  if (!b.length) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function normalizeFrame(obj, fallbackType = 'final') {
  if (!obj || typeof obj !== 'object') return null;
  const raw = obj.image ?? obj.data;
  if (!raw) return null;
  const bytes = raw instanceof Uint8Array ? raw : typeof raw === 'string' ? b64ToBytes(raw) : null;
  if (!bytes || !bytes.length) return null;
  const et = String(obj.event_type || obj.type || fallbackType).toLowerCase();
  const type = et === 'intermediate' || et === 'preview' ? 'intermediate' : 'final';
  const sample = Number.isInteger(obj.samp_ix) ? obj.samp_ix : Number.isInteger(obj.sample) ? obj.sample : 0;
  const step = typeof obj.step_ix === 'number' ? obj.step_ix : typeof obj.step === 'number' ? obj.step : null;
  const sigma = typeof obj.sigma === 'number' ? obj.sigma : null;
  return { type, sample, step, sigma, bytes, blob: new Blob([bytes], { type: imageMime(bytes) }) };
}

/**
 * 读取 /ai/generate-image-stream 响应流，逐帧触发 onEvent，返回有序的最终图片 Blob[]。
 * onEvent({ type: 'intermediate'|'final', sample, step, sigma, blob, bytes })
 */
export async function parseNaiStream(response, onEvent = () => {}) {
  const ctype = (response.headers?.get?.('content-type') || '').toLowerCase();
  const finals = new Map();
  let lastPreview = null;

  const emit = (ev) => {
    if (!ev) return;
    if (ev.type === 'final') finals.set(ev.sample, ev.blob);
    else lastPreview = ev.blob;
    onEvent(ev);
  };

  if (ctype.includes('text/event-stream')) {
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value.replace(/\r\n/g, '\n');
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          parseSseBlock(block, emit);
        }
      }
      if (buf.trim()) parseSseBlock(buf, emit);
    } finally {
      reader.cancel().catch(() => {});
    }
    return collectFinals(finals, lastPreview);
  }

  const reader = response.body.getReader();
  let buf = new Uint8Array(0);
  let mode = null; // 'len-msgpack' | 'raw-msgpack' | 'bulk'
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value?.length) buf = concatBytes(buf, value);
      if (!mode) {
        if (buf.length < 5) continue;
        // ZIP (PK\x03\x04) 或单图 PNG/WebP/JPEG 直接走整包模式
        if ((buf[0] === 0x50 && buf[1] === 0x4b) || isAnyImage(buf)) {
          mode = 'bulk';
          continue;
        }
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const frameLen = dv.getUint32(0);
        if (frameLen > 0 && frameLen <= 64 * 1024 * 1024 && isMapTag(buf[4])) mode = 'len-msgpack';
        else if (isMapTag(buf[0])) mode = 'raw-msgpack';
        else mode = 'bulk';
      }
      if (mode === 'len-msgpack') {
        while (buf.length >= 4) {
          const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
          const frameLen = dv.getUint32(0);
          if (buf.length < 4 + frameLen) break;
          const decoded = decodeMsgpack(buf.subarray(4, 4 + frameLen), 0);
          buf = buf.slice(4 + frameLen);
          if (decoded) emit(normalizeFrame(decoded.value));
        }
      } else if (mode === 'raw-msgpack') {
        while (buf.length > 0) {
          const decoded = decodeMsgpack(buf, 0);
          if (!decoded) break;
          buf = buf.slice(decoded.next);
          emit(normalizeFrame(decoded.value));
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }

  if (mode === 'bulk' || (!finals.size && buf.length)) {
    if (isAnyImage(buf)) {
      emit({ type: 'final', sample: 0, step: null, sigma: null, bytes: buf, blob: new Blob([buf], { type: imageMime(buf) }) });
    } else if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b) {
      const files = (await unzip(buf)).filter((f) => isAnyImage(f.data));
      for (const [i, f] of files.entries()) {
        emit({ type: 'final', sample: i, step: null, sigma: null, bytes: f.data, blob: new Blob([f.data], { type: imageMime(f.data) }) });
      }
    } else if (buf.length) {
      // 兜底尝试解剩余 msgpack
      const decoded = decodeMsgpack(buf, 0);
      if (decoded) emit(normalizeFrame(decoded.value));
    }
  }

  return collectFinals(finals, lastPreview);
}

function parseSseBlock(block, emit) {
  let eventName = '';
  const dataLines = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) eventName = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  const data = dataLines.join('\n').trim();
  if (!data || data === '[DONE]') return;
  if (data.startsWith('{')) {
    try {
      const obj = JSON.parse(data);
      emit(normalizeFrame(obj, eventName || 'final'));
    } catch {}
    return;
  }
  try {
    const bytes = b64ToBytes(data);
    if (isAnyImage(bytes)) {
      const type = eventName.toLowerCase().includes('inter') ? 'intermediate' : 'final';
      emit({ type, sample: 0, step: null, sigma: null, bytes, blob: new Blob([bytes], { type: imageMime(bytes) }) });
    }
  } catch {}
}

function collectFinals(finals, lastPreview) {
  if (finals.size) return [...finals.entries()].sort((a, b) => a[0] - b[0]).map(([, blob]) => blob);
  if (lastPreview) return [lastPreview];
  throw new Error('流式响应里没有收到最终图片');
}
