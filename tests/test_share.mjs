import test from 'node:test';
import assert from 'node:assert/strict';
import { stripStealthAlpha, applyMosaic } from '../web/js/share.js';

function readStealthSig(rgba, w, hh) {
  let i = 0;
  const bit = () => {
    const x = Math.floor(i / hh);
    const y = i % hh;
    i++;
    return rgba[(y * w + x) * 4 + 3] & 1;
  };
  const out = new Uint8Array(15);
  for (let k = 0; k < 15; k++) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | bit();
    out[k] = v;
  }
  return new TextDecoder('latin1').decode(out);
}

test('stripStealthAlpha destroys stealth_pngcomp alpha LSB while keeping semi-transparency intact', () => {
  const w = 16;
  const hh = 16;
  const rgba = new Uint8Array(w * hh * 4);
  rgba.fill(255);
  // 写入合成的 stealth_pngcomp 签名（按列写入 alpha 的最低位：254=0, 255=1）
  const sig = new TextEncoder().encode('stealth_pngcomp');
  let bitIdx = 0;
  for (const byte of sig) {
    for (let shift = 7; shift >= 0; shift--) {
      const bit = (byte >> shift) & 1;
      const x = Math.floor(bitIdx / hh);
      const y = bitIdx % hh;
      rgba[(y * w + x) * 4 + 3] = 254 | bit;
      bitIdx++;
    }
  }
  // 放一个半透明像素（alpha=127）和全透明像素（alpha=0）
  rgba[(15 * w + 14) * 4 + 3] = 127;
  rgba[(15 * w + 15) * 4 + 3] = 0;

  assert.equal(readStealthSig(rgba, w, hh), 'stealth_pngcomp');

  stripStealthAlpha(rgba);

  assert.notEqual(readStealthSig(rgba, w, hh), 'stealth_pngcomp');
  // 所有原本 >=254 的像素全部归为 255
  assert.equal(rgba[3], 255);
  // 半透明像素保留透明度但清零最低位（127 -> 126）
  assert.equal(rgba[(15 * w + 14) * 4 + 3], 126);
  assert.equal(rgba[(15 * w + 15) * 4 + 3], 0);
});

test('applyMosaic averages pixels inside the target rectangle without modifying outside pixels', () => {
  const w = 4;
  const hh = 4;
  const rgba = new Uint8Array(w * hh * 4);
  for (let y = 0; y < hh; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      rgba[idx] = x < 2 && y < 2 ? (x === 0 ? 0 : 100) : 200;
      rgba[idx + 1] = 40;
      rgba[idx + 2] = 80;
      rgba[idx + 3] = 255;
    }
  }
  applyMosaic(rgba, w, hh, { x: 0, y: 0, w: 2, h: 2 }, 2);
  // 左上 2x2 块 R 通道平均值为 (0+100+0+100)/4 = 50
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < 2; x++) {
      assert.equal(rgba[(y * w + x) * 4], 50);
    }
  }
  // 区域外保持 200 不变
  assert.equal(rgba[(0 * w + 2) * 4], 200);
  assert.equal(rgba[(3 * w + 3) * 4], 200);
});
