// 纯净分享导出：剥离 PNG 提示词元数据与 NAI Alpha 隐写信息，支持画笔/矩形/圆形/局部橡皮擦打码（马赛克 / 模糊）与文字水印
import { h, icon, clamp } from './util.js';

/**
 * 清除 NovelAI 藏在 Alpha 通道最低位（LSB）的隐写元数据（stealth_pngcomp / stealth_pnginfo）。
 * - 接近不透明的像素（>= 254）统一归为 255；
 * - 半透明像素清零最低位（& 0xfe），保持视觉透明效果同时彻底破坏隐写比特流。
 */
export function stripStealthAlpha(rgba) {
  for (let i = 3; i < rgba.length; i += 4) {
    const a = rgba[i];
    rgba[i] = a >= 254 ? 255 : (a & 0xfe);
  }
  return rgba;
}

/** 对 RGBA 像素缓冲区的指定矩形应用块状马赛克（原地修改） */
export function applyMosaic(rgba, width, height, rect, blockSize = 18) {
  const size = Math.max(2, Math.round(blockSize));
  const x0 = clamp(Math.floor(rect.x), 0, width);
  const y0 = clamp(Math.floor(rect.y), 0, height);
  const x1 = clamp(Math.ceil(rect.x + rect.w), 0, width);
  const y1 = clamp(Math.ceil(rect.y + rect.h), 0, height);
  for (let by = y0; by < y1; by += size) {
    const ey = Math.min(by + size, y1);
    for (let bx = x0; bx < x1; bx += size) {
      const ex = Math.min(bx + size, x1);
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let y = by; y < ey; y++) {
        for (let x = bx; x < ex; x++) {
          const idx = (y * width + x) * 4;
          r += rgba[idx]; g += rgba[idx + 1]; b += rgba[idx + 2]; a += rgba[idx + 3];
          n++;
        }
      }
      if (!n) continue;
      r = Math.round(r / n); g = Math.round(g / n); b = Math.round(b / n); a = Math.round(a / n);
      for (let y = by; y < ey; y++) {
        for (let x = bx; x < ex; x++) {
          const idx = (y * width + x) * 4;
          rgba[idx] = r; rgba[idx + 1] = g; rgba[idx + 2] = b; rgba[idx + 3] = a;
        }
      }
    }
  }
  return rgba;
}

const FORMATS = [
  ['image/png', 'PNG（无损）', 'png'],
  ['image/webp', 'WebP', 'webp'],
  ['image/jpeg', 'JPEG', 'jpg'],
];

const WM_POS = [
  ['br', '右下'],
  ['bl', '左下'],
  ['tr', '右上'],
  ['tl', '左上'],
  ['tile', '斜铺'],
];

const MAX_SIDES = [
  [0, '原尺寸'],
  [2048, '≤ 2048'],
  [1280, '≤ 1280'],
];

const TOOLS = [
  ['brush', '画笔'],
  ['rect', '矩形'],
  ['circle', '圆形'],
  ['eraser', '橡皮'],
];

function makeCanvas(w, hh) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, w);
  c.height = Math.max(1, hh);
  return c;
}

function drawWatermark(ctx, w, hh, st) {
  const text = st.wmText.trim();
  if (!text) return;
  const px = Math.max(12, Math.round(Math.min(w, hh) * (st.wmSize / 1000)));
  ctx.save();
  ctx.font = `600 ${px}px "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`;
  ctx.globalAlpha = clamp(st.wmOpacity, 0.05, 1);
  ctx.fillStyle = '#ffffff';
  ctx.shadowColor = 'rgba(0,0,0,0.65)';
  ctx.shadowBlur = Math.max(2, px * 0.25);
  ctx.shadowOffsetY = 1;
  const pad = Math.max(14, Math.round(px * 0.8));
  if (st.wmPos === 'tile') {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const stepX = Math.max(ctx.measureText(text).width + px * 2.4, w / 3.5);
    const stepY = Math.max(px * 4.2, hh / 4.5);
    ctx.translate(w / 2, hh / 2);
    ctx.rotate(-Math.PI / 6);
    const diag = Math.hypot(w, hh);
    for (let y = -diag; y <= diag; y += stepY) {
      for (let x = -diag; x <= diag; x += stepX) ctx.fillText(text, x, y);
    }
  } else {
    const right = st.wmPos.endsWith('r');
    const bottom = st.wmPos.startsWith('b');
    ctx.textAlign = right ? 'right' : 'left';
    ctx.textBaseline = bottom ? 'bottom' : 'top';
    ctx.fillText(text, right ? w - pad : pad, bottom ? hh - pad : pad);
  }
  ctx.restore();
}

function drawShapeOn(ctx, shape, fill = true) {
  const { tool, x0, y0, x1, y1 } = shape;
  const x = Math.min(x0, x1), y = Math.min(y0, y1);
  const w = Math.abs(x1 - x0), hh = Math.abs(y1 - y0);
  if (w < 1 || hh < 1) return;
  ctx.beginPath();
  if (tool === 'circle') {
    ctx.ellipse(x + w / 2, y + hh / 2, w / 2, hh / 2, 0, 0, Math.PI * 2);
  } else {
    ctx.rect(x, y, w, hh);
  }
  if (fill) ctx.fill();
  else ctx.stroke();
}

/**
 * 打开纯净分享导出弹窗
 * deps: openModal, toast, saveBlob(blob, name)
 */
export async function openShareModal(rec, deps) {
  let bmp;
  try {
    bmp = await createImageBitmap(rec.blob);
  } catch (e) {
    deps.toast(`读取图片失败：${e.message}`, 'error');
    return;
  }

  const w0 = bmp.width;
  const h0 = bmp.height;
  const st = {
    format: 'image/png',
    quality: 0.92,
    maxSide: 0,
    censorKind: 'mosaic', // 'mosaic' | 'blur'
    tool: 'brush', // 'brush' | 'rect' | 'circle' | 'eraser'
    censorSize: 22,
    brushSize: clamp(Math.round(Math.max(w0, h0) / 18), 12, 260),
    wmText: '',
    wmPos: 'br',
    wmOpacity: 0.45,
    wmSize: 28,
  };

  // 原图分辨率下的双效果蒙版（切换导出尺寸不丢失任何涂抹痕迹）
  const mosaicMask = makeCanvas(w0, h0);
  const blurMask = makeCanvas(w0, h0);
  const mCtx = mosaicMask.getContext('2d', { willReadFrequently: true });
  const bCtx = blurMask.getContext('2d', { willReadFrequently: true });
  const undoStack = [];
  let hasMaskEdits = false;

  // 缓存整图马赛克/模糊层，拖拽画笔时 60fps 实时合成不卡顿
  const layerCache = { key: '', mosaic: null, blur: null, scratch: null };

  function ensureLayers(w, hh, scale) {
    const key = `${w}x${hh}:${st.censorSize}`;
    if (layerCache.key === key && layerCache.mosaic && layerCache.blur) return layerCache;
    const mc = makeCanvas(w, hh);
    const mctx = mc.getContext('2d', { willReadFrequently: true });
    mctx.imageSmoothingQuality = 'high';
    mctx.drawImage(bmp, 0, 0, w, hh);
    const mImg = mctx.getImageData(0, 0, w, hh);
    applyMosaic(mImg.data, w, hh, { x: 0, y: 0, w, h: hh }, Math.max(4, st.censorSize * scale));
    mctx.putImageData(mImg, 0, 0);

    const bc = makeCanvas(w, hh);
    const bctx = bc.getContext('2d');
    bctx.filter = `blur(${Math.max(4, Math.round(st.censorSize * 0.72 * scale))}px)`;
    bctx.drawImage(bmp, 0, 0, w, hh);
    bctx.filter = 'none';

    layerCache.key = key;
    layerCache.mosaic = mc;
    layerCache.blur = bc;
    layerCache.scratch = makeCanvas(w, hh);
    return layerCache;
  }

  function snapshotMasks() {
    undoStack.push({
      mosaic: mCtx.getImageData(0, 0, w0, h0),
      blur: bCtx.getImageData(0, 0, w0, h0),
      has: hasMaskEdits,
    });
    if (undoStack.length > 30) undoStack.shift();
  }

  function doUndo() {
    const snap = undoStack.pop();
    if (!snap) return;
    mCtx.putImageData(snap.mosaic, 0, 0);
    bCtx.putImageData(snap.blur, 0, 0);
    hasMaskEdits = snap.has;
    paint();
  }

  function clearMasks() {
    if (!hasMaskEdits && !undoStack.length) return;
    snapshotMasks();
    mCtx.clearRect(0, 0, w0, h0);
    bCtx.clearRect(0, 0, w0, h0);
    hasMaskEdits = false;
    paint();
  }

  function compositeTo(targetCanvas, draftShape = null, forExport = false) {
    const scale = st.maxSide > 0 ? Math.min(1, st.maxSide / Math.max(w0, h0)) : 1;
    const w = Math.max(1, Math.round(w0 * scale));
    const hh = Math.max(1, Math.round(h0 * scale));
    targetCanvas.width = w;
    targetCanvas.height = hh;
    const ctx = targetCanvas.getContext('2d', { willReadFrequently: forExport });
    if (st.format === 'image/jpeg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, hh);
    } else {
      ctx.clearRect(0, 0, w, hh);
    }
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, 0, 0, w, hh);

    if (hasMaskEdits || draftShape) {
      const { mosaic, blur, scratch } = ensureLayers(w, hh, scale);
      const sctx = scratch.getContext('2d');
      const applyLayer = (layer, maskCanvas, isActiveDraft) => {
        sctx.globalCompositeOperation = 'source-over';
        sctx.clearRect(0, 0, w, hh);
        sctx.drawImage(maskCanvas, 0, 0, w, hh);
        if (isActiveDraft && draftShape) {
          sctx.fillStyle = '#ffffff';
          drawShapeOn(sctx, {
            tool: draftShape.tool,
            x0: draftShape.x0 * scale,
            y0: draftShape.y0 * scale,
            x1: draftShape.x1 * scale,
            y1: draftShape.y1 * scale,
          }, true);
        }
        sctx.globalCompositeOperation = 'source-in';
        sctx.drawImage(layer, 0, 0, w, hh);
        sctx.globalCompositeOperation = 'source-over';
        ctx.drawImage(scratch, 0, 0);
      };
      applyLayer(mosaic, mosaicMask, st.censorKind === 'mosaic');
      applyLayer(blur, blurMask, st.censorKind === 'blur');
    }

    if (forExport) {
      const img = ctx.getImageData(0, 0, w, hh);
      stripStealthAlpha(img.data);
      ctx.putImageData(img, 0, 0);
    }

    drawWatermark(ctx, w, hh, st);

    // 拖拽矩形/圆形时画清晰虚线框辅助对齐
    if (!forExport && draftShape) {
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,0.92)';
      ctx.lineWidth = Math.max(1.5, Math.min(w, hh) / 400);
      ctx.setLineDash([6, 4]);
      drawShapeOn(ctx, {
        tool: draftShape.tool,
        x0: draftShape.x0 * scale,
        y0: draftShape.y0 * scale,
        x1: draftShape.x1 * scale,
        y1: draftShape.y1 * scale,
      }, false);
      ctx.restore();
    }
    return { w, hh };
  }

  const preview = h('canvas', { class: 'sh-canvas' });
  const cursor = h('div', { class: 'sh-cursor' });
  const stage = h('div', { class: 'sh-stage' }, preview, cursor);
  const info = h('div', { class: 'sh-info mono faint' });
  const qWrap = h('div', { class: 'field' });
  const brushWrap = h('div', { class: 'field' });
  const undoBtn = h('button', { class: 'btn small ghost', type: 'button', disabled: true, title: 'Ctrl+Z', onclick: doUndo }, icon('undo', 13), '撤销');
  const clearBtn = h('button', { class: 'btn small ghost', type: 'button', disabled: true, onclick: clearMasks }, icon('trash', 13), '清空');

  let drag = null;
  let lastPt = null;

  const isBrushTool = () => st.tool === 'brush' || st.tool === 'eraser';

  const imgPos = (e) => {
    const r = preview.getBoundingClientRect();
    return {
      x: clamp(((e.clientX - r.left) / r.width) * w0, 0, w0),
      y: clamp(((e.clientY - r.top) / r.height) * h0, 0, h0),
    };
  };

  function updateCursor(e) {
    if (!isBrushTool()) {
      cursor.style.display = 'none';
      return;
    }
    const sr = stage.getBoundingClientRect();
    const pr = preview.getBoundingClientRect();
    if (!pr.width) return;
    const d = Math.max(6, (st.brushSize * pr.width) / w0);
    Object.assign(cursor.style, {
      display: 'block',
      left: `${e.clientX - sr.left}px`,
      top: `${e.clientY - sr.top}px`,
      width: `${d}px`,
      height: `${d}px`,
    });
    cursor.classList.toggle('erase', st.tool === 'eraser');
  }

  function strokeAt(ctx, p0, p1, erase) {
    ctx.save();
    ctx.globalCompositeOperation = erase ? 'destination-out' : 'source-over';
    ctx.strokeStyle = '#ffffff';
    ctx.fillStyle = '#ffffff';
    ctx.lineWidth = st.brushSize;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    if (p0) {
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();
    } else {
      ctx.arc(p1.x, p1.y, st.brushSize / 2, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  function applyBrushPoint(pt) {
    if (st.tool === 'eraser') {
      strokeAt(mCtx, lastPt, pt, true);
      strokeAt(bCtx, lastPt, pt, true);
    } else if (st.censorKind === 'mosaic') {
      strokeAt(mCtx, lastPt, pt, false);
      strokeAt(bCtx, lastPt, pt, true);
      hasMaskEdits = true;
    } else {
      strokeAt(bCtx, lastPt, pt, false);
      strokeAt(mCtx, lastPt, pt, true);
      hasMaskEdits = true;
    }
    lastPt = pt;
  }

  preview.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    preview.setPointerCapture(e.pointerId);
    const p = imgPos(e);
    snapshotMasks();
    if (isBrushTool()) {
      lastPt = null;
      applyBrushPoint(p);
      paint();
    } else {
      drag = { tool: st.tool, x0: p.x, y0: p.y, x1: p.x, y1: p.y };
      paint(drag);
    }
  });

  preview.addEventListener('pointermove', (e) => {
    updateCursor(e);
    if (!preview.hasPointerCapture(e.pointerId)) return;
    const p = imgPos(e);
    if (isBrushTool()) {
      applyBrushPoint(p);
      paint();
    } else if (drag) {
      drag.x1 = p.x;
      drag.y1 = p.y;
      paint(drag);
    }
  });

  const finishPointer = () => {
    if (isBrushTool()) {
      lastPt = null;
      return;
    }
    if (!drag) return;
    const shape = drag;
    drag = null;
    if (Math.abs(shape.x1 - shape.x0) >= 3 && Math.abs(shape.y1 - shape.y0) >= 3) {
      const target = st.censorKind === 'mosaic' ? mCtx : bCtx;
      const other = st.censorKind === 'mosaic' ? bCtx : mCtx;
      target.save();
      target.globalCompositeOperation = 'source-over';
      target.fillStyle = '#ffffff';
      drawShapeOn(target, shape, true);
      target.restore();
      other.save();
      other.globalCompositeOperation = 'destination-out';
      other.fillStyle = '#ffffff';
      drawShapeOn(other, shape, true);
      other.restore();
      hasMaskEdits = true;
    } else {
      undoStack.pop();
    }
    paint();
  };

  preview.addEventListener('pointerup', finishPointer);
  preview.addEventListener('pointercancel', finishPointer);
  preview.addEventListener('pointerleave', () => { cursor.style.display = 'none'; });

  function paint(draftShape = null) {
    const { w, hh } = compositeTo(preview, draftShape, false);
    preview.classList.toggle('brush-mode', isBrushTool());
    undoBtn.disabled = !undoStack.length;
    clearBtn.disabled = !hasMaskEdits && !undoStack.length;
    qWrap.hidden = st.format === 'image/png';
    brushWrap.hidden = !isBrushTool();
    const fmtLabel = FORMATS.find((f) => f[0] === st.format)?.[1] || 'PNG';
    const toolLabel = TOOLS.find((t) => t[0] === st.tool)?.[1] || '';
    info.textContent = `${w}×${hh} · ${fmtLabel} · 当前：${toolLabel}${hasMaskEdits ? ' · 已打码' : ''} · 已清除 PNG 元数据与 Alpha 隐写`;
  }

  async function buildBlob() {
    const out = makeCanvas(1, 1);
    compositeTo(out, null, true);
    const blob = await new Promise((resolve) => out.toBlob(resolve, st.format, st.format === 'image/png' ? undefined : st.quality));
    if (!blob) throw new Error('导出失败，浏览器不支持这种图片格式');
    return blob;
  }

  const segRow = (opts, get, set) => {
    const box = h('div', { class: 'seg small' });
    const btns = opts.map(([v, label]) => h('button', {
      type: 'button', class: get() === v ? 'on' : '',
      onclick: () => { set(v); btns.forEach((b, i) => b.classList.toggle('on', opts[i][0] === v)); paint(); },
    }, label));
    box.append(...btns);
    return box;
  };

  const range = (min, max, step, get, set, fmt = (v) => v) => {
    const val = h('span', { class: 'sh-val mono' }, fmt(get()));
    const setFill = (el, v) => el.style.setProperty('--p', `${((v - min) / (max - min)) * 100}%`);
    const inp = h('input', {
      type: 'range', min, max, step, value: get(),
      oninput: () => { const v = +inp.value; set(v); val.textContent = fmt(v); setFill(inp, v); paint(); },
    });
    setFill(inp, get());
    const box = h('div', { class: 'sh-range' }, inp, val);
    box.sync = () => {
      const v = get();
      inp.value = v;
      val.textContent = fmt(v);
      setFill(inp, v);
    };
    return box;
  };

  const brushSlider = range(8, 280, 2, () => st.brushSize, (v) => { st.brushSize = v; }, (v) => `${v}px`);
  brushWrap.append(h('label', {}, '笔刷大小'), brushSlider);
  qWrap.append(h('label', {}, '压缩质量'), range(0.5, 1, 0.02, () => st.quality, (v) => { st.quality = v; }, (v) => `${Math.round(v * 100)}%`));

  const wmInput = h('input', {
    type: 'text', placeholder: '留空不加水印，如 @你的署名', maxlength: 80,
    oninput: () => { st.wmText = wmInput.value; paint(); },
  });

  const onKey = (e) => {
    if (document.activeElement === wmInput) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      doUndo();
    } else if (e.key === '[') {
      st.brushSize = clamp(Math.round(st.brushSize / 1.2), 8, 280);
      brushSlider.sync();
    } else if (e.key === ']') {
      st.brushSize = clamp(Math.round(st.brushSize * 1.2), 8, 280);
      brushSlider.sync();
    }
  };
  document.addEventListener('keydown', onKey);

  const controls = h('div', { class: 'sh-opts' },
    h('div', { class: 'sh-pill' }, icon('shield', 14), h('span', {}, '已自动移除 PNG 提示词元数据与 Alpha 隐写信息')),
    h('div', { class: 'sh-grp' },
      h('div', { class: 'sh-grp-hd' }, h('b', {}, '局部打码（涂抹 / 框选）'), h('div', { class: 'sh-mini-acts' }, undoBtn, clearBtn)),
      segRow(TOOLS, () => st.tool, (v) => { st.tool = v; }),
      h('div', { class: 'field' }, h('label', {}, '效果样式'), segRow([['mosaic', '马赛克'], ['blur', '高斯模糊']], () => st.censorKind, (v) => { st.censorKind = v; })),
      brushWrap,
      h('div', { class: 'field' }, h('label', {}, '打码强度'), range(8, 64, 2, () => st.censorSize, (v) => { st.censorSize = v; }, (v) => `${v}px`)),
      h('small', { class: 'faint' }, '橡皮可局部擦除多涂的打码；电脑端支持 [ ] 调笔刷、Ctrl+Z 撤销')),
    h('div', { class: 'sh-grp' },
      h('b', {}, '文字水印（可选）'),
      wmInput,
      h('div', { class: 'field' }, h('label', {}, '位置'), segRow(WM_POS, () => st.wmPos, (v) => { st.wmPos = v; })),
      h('div', { class: 'field' }, h('label', {}, '字号'), range(14, 72, 2, () => st.wmSize, (v) => { st.wmSize = v; }, (v) => `${v}`)),
      h('div', { class: 'field' }, h('label', {}, '透明度'), range(0.1, 1, 0.05, () => st.wmOpacity, (v) => { st.wmOpacity = v; }, (v) => `${Math.round(v * 100)}%`))),
    h('div', { class: 'sh-grp' },
      h('b', {}, '导出格式与尺寸'),
      segRow(FORMATS.map(([id, label]) => [id, label]), () => st.format, (v) => { st.format = v; }),
      qWrap,
      h('div', { class: 'field' }, h('label', {}, '最大边长'), segRow(MAX_SIDES, () => st.maxSide, (v) => { st.maxSide = v; }))),
  );

  const copyBtn = h('button', {
    class: 'btn ghost', type: 'button',
    onclick: async () => {
      try {
        const savedFmt = st.format;
        st.format = 'image/png';
        let blob;
        try { blob = await buildBlob(); } finally { st.format = savedFmt; }
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        deps.toast('已复制纯净图片到剪贴板', 'ok');
      } catch {
        deps.toast('复制失败：需要 HTTPS 环境，或请直接点「下载纯净图」', 'error');
      }
    },
  }, icon('copy', 14), '复制纯净图');

  const dlBtn = h('button', {
    class: 'btn primary', type: 'button',
    onclick: async () => {
      try {
        const blob = await buildBlob();
        const ext = FORMATS.find((f) => f[0] === st.format)?.[2] || 'png';
        const base = `nai-clean-${rec.params?.seed ?? rec.id}`;
        deps.saveBlob(blob, `${base}.${ext}`);
        deps.toast(`已导出纯净副本（${Math.ceil(blob.size / 1024)} KB）`, 'ok');
      } catch (e) {
        deps.toast(e.message || '导出失败', 'error');
      }
    },
  }, icon('download', 14), '下载纯净图');

  const close = deps.openModal({
    title: '纯净分享导出',
    wide: true,
    cls: 'share-modal',
    body: h('div', { class: 'sh-layout' }, h('div', { class: 'sh-left' }, stage, info), controls),
    foot: [h('button', { class: 'btn ghost', type: 'button', onclick: () => close() }, '关闭'), copyBtn, dlBtn],
    onClose: () => {
      document.removeEventListener('keydown', onKey);
      bmp.close?.();
    },
  });

  paint();
}
