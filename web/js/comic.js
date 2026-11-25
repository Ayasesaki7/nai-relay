// 漫画分镜模板排版工作室（第二期）：
// 14 套四格/日漫多格/斜切/动态长条漫模板（最多 60 张图）+ 智能人物构图/铺满与完整切换
// + 矢量对白气泡（5 样式/真竖排/可拖尾巴与缩放）+ 页内 AI 看图写台词 + Agent 全流程操控接口
import { h, icon, uid, clamp, zipFiles } from './util.js';
import * as N from './nai.js';
import { stripStealthAlpha } from './share.js';
import {
  BUBBLE_STYLES, STYLE_NO_TAIL, AI_DIALOGUE_TONES, BUBBLE_THEMES,
  bubbleStyleSvg, normalizeBubble, applyBubblePatch, createDefaultBubble, hitTestBubbles, drawBubble,
  buildAiDialoguePrompt, parseAiBubblesJson,
} from './comic-bubbles.js';

export const MAX_COMIC_IMAGES = 60;
export const MAX_EXPORT_SLICE_H = 12000;

export const COMIC_CATEGORIES = [
  ['all', '全部'],
  ['4koma', '四格'],
  ['manga', '日漫多格'],
  ['diag', '斜切动感'],
  ['strip', '条漫/长图'],
];

export const CANVAS_PRESETS = [
  { id: 'b5', label: 'B5 日漫页', w: 1440, h: 2048 },
  { id: 'koma', label: '四格竖页', w: 1000, h: 2400 },
  { id: 'square', label: '方形画幅', w: 1600, h: 1600 },
  { id: 'spread', label: '横版双页', w: 2048, h: 1440 },
  { id: 'webtoon', label: '条漫宽 1080', w: 1080, h: 1920 },
];

const rectPoly = (x, y, w, hh) => [[x, y], [x + w, y], [x + w, y + hh], [x, y + hh]];

export const COMIC_TEMPLATES = [
  {
    id: '4koma-v', cat: '4koma', name: '经典竖四格', preset: 'koma',
    panels: [0, 0.25, 0.5, 0.75].map((y) => rectPoly(0, y, 1, 0.25)),
  },
  {
    id: '4koma-title', cat: '4koma', name: '标题竖四格', preset: 'koma',
    panels: [rectPoly(0, 0, 1, 0.14), ...[0.14, 0.355, 0.57, 0.785].map((y) => rectPoly(0, y, 1, 0.215))],
  },
  {
    id: 'grid-2x2', cat: '4koma', name: '田字四格', preset: 'square',
    panels: [rectPoly(0, 0, 0.5, 0.5), rectPoly(0.5, 0, 0.5, 0.5), rectPoly(0, 0.5, 0.5, 0.5), rectPoly(0.5, 0.5, 0.5, 0.5)],
  },
  {
    id: 'manga-3', cat: 'manga', name: '三格起承转合', preset: 'b5',
    panels: [rectPoly(0, 0, 1, 0.46), rectPoly(0.48, 0.46, 0.52, 0.54), rectPoly(0, 0.46, 0.48, 0.54)],
  },
  {
    id: 'manga-4-hero', cat: 'manga', name: '四格主视觉页', preset: 'b5',
    panels: [rectPoly(0, 0, 1, 0.38), rectPoly(0.56, 0.38, 0.44, 0.34), rectPoly(0, 0.38, 0.56, 0.34), rectPoly(0, 0.72, 1, 0.28)],
  },
  {
    id: 'manga-5-classic', cat: 'manga', name: '五格经典日漫', preset: 'b5',
    panels: [
      rectPoly(0.54, 0, 0.46, 0.32), rectPoly(0, 0, 0.54, 0.32),
      rectPoly(0, 0.32, 1, 0.32),
      rectPoly(0.44, 0.64, 0.56, 0.36), rectPoly(0, 0.64, 0.44, 0.36),
    ],
  },
  {
    id: 'manga-5-tall', cat: 'manga', name: '左侧大竖格五格', preset: 'b5',
    panels: [
      rectPoly(0.46, 0, 0.54, 0.34), rectPoly(0.46, 0.34, 0.54, 0.34),
      rectPoly(0, 0, 0.46, 0.68),
      rectPoly(0.52, 0.68, 0.48, 0.32), rectPoly(0, 0.68, 0.52, 0.32),
    ],
  },
  {
    id: 'manga-6-page', cat: 'manga', name: '六格紧凑日漫', preset: 'b5',
    panels: [
      rectPoly(0.58, 0, 0.42, 0.32), rectPoly(0, 0, 0.58, 0.32),
      rectPoly(0.38, 0.32, 0.62, 0.33), rectPoly(0, 0.32, 0.38, 0.33),
      rectPoly(0.54, 0.65, 0.46, 0.35), rectPoly(0, 0.65, 0.54, 0.35),
    ],
  },
  {
    id: 'diag-3-slash', cat: 'diag', name: '三格斜切', preset: 'b5',
    panels: [
      [[0, 0], [1, 0], [1, 0.30], [0, 0.40]],
      [[0, 0.40], [1, 0.30], [1, 0.68], [0, 0.58]],
      [[0, 0.58], [1, 0.68], [1, 1], [0, 1]],
    ],
  },
  {
    id: 'diag-4-action', cat: 'diag', name: '四格战斗斜切', preset: 'b5',
    panels: [
      [[0.58, 0], [1, 0], [1, 0.40], [0.46, 0.36]],
      [[0, 0], [0.58, 0], [0.46, 0.36], [0, 0.32]],
      [[0, 0.32], [1, 0.40], [1, 0.68], [0, 0.62]],
      [[0, 0.62], [1, 0.68], [1, 1], [0, 1]],
    ],
  },
  {
    id: 'diag-5-drama', cat: 'diag', name: '五格张力特写', preset: 'b5',
    panels: [
      rectPoly(0, 0, 1, 0.28),
      [[0.54, 0.28], [1, 0.28], [1, 0.66], [0.42, 0.66]],
      [[0, 0.28], [0.54, 0.28], [0.42, 0.66], [0, 0.66]],
      [[0.38, 0.66], [1, 0.66], [1, 1], [0.46, 1]],
      [[0, 0.66], [0.38, 0.66], [0.46, 1], [0, 1]],
    ],
  },
  {
    id: 'webtoon-dynamic', cat: 'strip', name: '自由长条漫 (1–60格)', preset: 'webtoon', dynamic: true,
    panels: [0, 0.25, 0.5, 0.75].map((y) => rectPoly(0, y, 1, 0.25)),
  },
  {
    id: 'cinema-3', cat: 'strip', name: '三格电影宽银幕', preset: 'b5',
    panels: [rectPoly(0, 0, 1, 1 / 3), rectPoly(0, 1 / 3, 1, 1 / 3), rectPoly(0, 2 / 3, 1, 1 / 3)],
  },
  {
    id: 'strip-6-duo', cat: 'strip', name: '六格双列长图', preset: 'koma',
    panels: [
      rectPoly(0, 0, 0.5, 1 / 3), rectPoly(0.5, 0, 0.5, 1 / 3),
      rectPoly(0, 1 / 3, 0.5, 1 / 3), rectPoly(0.5, 1 / 3, 0.5, 1 / 3),
      rectPoly(0, 2 / 3, 0.5, 1 / 3), rectPoly(0.5, 2 / 3, 0.5, 1 / 3),
    ],
  },
];

export const templateById = (id) => COMIC_TEMPLATES.find((t) => t.id === id) || COMIC_TEMPLATES[5];
export const presetById = (id) => CANVAS_PRESETS.find((p) => p.id === id) || CANVAS_PRESETS[0];

// ---------- 纯几何与切片计算（可直接 Node 单元测试） ----------

/** 把归一化凸多边形转换为页面像素坐标，并沿每条内部边向内缩进 gutter/2（外边框贴合 pad 边距） */
export function insetPolygon(normPts, gutterPx, pageW, pageH, padPx) {
  const innerW = Math.max(1, pageW - padPx * 2);
  const innerH = Math.max(1, pageH - padPx * 2);
  const n = normPts.length;
  const pts = normPts.map(([nx, ny]) => [padPx + nx * innerW, padPx + ny * innerH]);
  const eps = 1e-4;
  const onOuter = (a, b) => (
    (Math.abs(a[0]) < eps && Math.abs(b[0]) < eps)
    || (Math.abs(a[0] - 1) < eps && Math.abs(b[0] - 1) < eps)
    || (Math.abs(a[1]) < eps && Math.abs(b[1]) < eps)
    || (Math.abs(a[1] - 1) < eps && Math.abs(b[1] - 1) < eps)
  );

  const lines = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const p0 = pts[i];
    const p1 = pts[j];
    const dx = p1[0] - p0[0];
    const dy = p1[1] - p0[1];
    const len = Math.hypot(dx, dy) || 1;
    const off = onOuter(normPts[i], normPts[j]) ? 0 : gutterPx / 2;
    const nx = -dy / len;
    const ny = dx / len;
    lines.push({ x: p0[0] + nx * off, y: p0[1] + ny * off, dx, dy });
  }

  const out = [];
  for (let i = 0; i < n; i++) {
    const L1 = lines[(i - 1 + n) % n];
    const L2 = lines[i];
    const det = L1.dx * L2.dy - L1.dy * L2.dx;
    if (Math.abs(det) < 1e-6) {
      out.push([L2.x, L2.y]);
    } else {
      const rx = L2.x - L1.x;
      const ry = L2.y - L1.y;
      const t = (rx * L2.dy - ry * L2.dx) / det;
      out.push([L1.x + t * L1.dx, L1.y + t * L1.dy]);
    }
  }
  return out;
}

export function polyBounds(pts) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) };
}

export function pointInPoly(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}

/** 竖图塞进宽格时默认把取景中心向上偏至约 26% 位置，避免直接切掉二次元角色的头和脸 */
export function smartDefaultPanY(imgW, imgH, boxW, boxH) {
  const imgAr = imgW / Math.max(1, imgH);
  const boxAr = boxW / Math.max(1, boxH);
  if (imgAr < boxAr * 0.88) return 0.52;
  return 0;
}

/** 计算图片在分镜格内的绘制参数（fit='cover' 铺满 / fit='contain' 完整无裁剪显示 + 缩放 + 平移） */
export function computeCoverTransform(imgW, imgH, boxW, boxH, panX = 0, panY = 0, zoom = 1, fit = 'cover') {
  const z = clamp(Number(zoom) || 1, 1, 4);
  const baseScale = fit === 'contain'
    ? Math.min(boxW / Math.max(1, imgW), boxH / Math.max(1, imgH))
    : Math.max(boxW / Math.max(1, imgW), boxH / Math.max(1, imgH));
  const scale = baseScale * z;
  const drawW = imgW * scale;
  const drawH = imgH * scale;
  const maxX = Math.max(0, (drawW - boxW) / 2);
  const maxY = Math.max(0, (drawH - boxH) / 2);
  const dx = (boxW - drawW) / 2 + clamp(Number(panX) || 0, -1, 1) * maxX;
  const dy = (boxH - drawH) / 2 + clamp(Number(panY) || 0, -1, 1) * maxY;
  return { dx, dy, drawW, drawH, maxX, maxY, scale };
}

/** 根据分镜格宽高比推荐最接近且合法的 NAI 尺寸（64 的倍数，控制在 Opus 1MP 内优先） */
export function suggestNaiSize(boxW, boxH) {
  const targetAr = Math.max(0.25, Math.min(4, boxW / Math.max(1, boxH)));
  const candidates = N.SIZES.filter((s) => s.w * s.h <= N.FREE_PIXELS);
  let best = candidates[0] || { w: 1024, h: 1024 };
  let bestDiff = Infinity;
  for (const s of candidates) {
    const diff = Math.abs(Math.log((s.w / s.h) / targetAr));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = s;
    }
  }
  if (bestDiff <= 0.22) return { width: best.w, height: best.h };
  const area = N.FREE_PIXELS;
  let w = clamp(Math.round(Math.sqrt(area * targetAr) / 64) * 64, 512, 1920);
  let hh = clamp(Math.round((w / targetAr) / 64) * 64, 512, 1920);
  while (w * hh > N.FREE_PIXELS && (w > 512 || hh > 512)) {
    if (w >= hh && w > 512) w -= 64;
    else hh -= 64;
  }
  return { width: w, height: hh };
}

/** 将超长条漫（最多 60 格）按单张最大画布高度自动切成若干张安全切片，不裁断任何一格图片 */
export function planExportSlices(panelHeights, gap, pad, maxSliceH = MAX_EXPORT_SLICE_H) {
  const slices = [];
  let cur = [];
  let curH = pad * 2;
  for (let i = 0; i < panelHeights.length; i++) {
    const ph = Math.max(120, Math.round(panelHeights[i]));
    const add = (cur.length ? gap : 0) + ph;
    if (cur.length && curH + add > maxSliceH) {
      slices.push({ indices: cur, height: curH });
      cur = [i];
      curH = pad * 2 + ph;
    } else {
      cur.push(i);
      curH += add;
    }
  }
  if (cur.length) slices.push({ indices: cur, height: curH });
  return slices;
}

// ---------- 样式常量 ----------

const BG_SWATCHES = [
  ['#ffffff', '白纸'],
  ['#f6f2e8', '暖米'],
  ['#16171d', '深灰'],
  ['#090a0e', '纯黑'],
];

const BORDER_SWATCHES = [
  ['#111216', '墨黑'],
  ['#ffffff', '纯白'],
  ['#5a5f72', '铅灰'],
];

const EXPORT_FORMATS = [
  ['image/png', 'PNG', 'png'],
  ['image/webp', 'WebP', 'webp'],
  ['image/jpeg', 'JPEG', 'jpg'],
];

const STRIP_ASPECTS = [
  ['auto', '原图比例'],
  ['3:4', '竖 3:4'],
  ['4:5', '竖 4:5'],
  ['1:1', '方 1:1'],
  ['4:3', '横 4:3'],
  ['16:9', '宽 16:9'],
];

function stripPanelHeight(slot, innerW) {
  if (slot.aspect && slot.aspect !== 'auto') {
    const [aw, ah] = slot.aspect.split(':').map(Number);
    if (aw > 0 && ah > 0) return Math.round(innerW * (ah / aw));
  }
  if (slot.img?.width && slot.img?.height) {
    return clamp(Math.round(innerW * (slot.img.height / slot.img.width)), Math.round(innerW * 0.35), Math.round(innerW * 2.1));
  }
  return Math.round(innerW * 0.85);
}

const makeSlot = () => ({ id: uid(), img: null, panX: 0, panY: 0, zoom: 1, flipX: false, fit: 'cover', aspect: 'auto' });

function makePage(templateId = 'manga-5-classic') {
  const tpl = templateById(templateId);
  return {
    id: uid(),
    templateId: tpl.id,
    presetId: tpl.preset,
    panels: Array.from({ length: tpl.panels.length }, makeSlot),
    bubbles: [],
  };
}

async function* readSse(res) {
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
        if (!data) continue;
        let ev;
        try { ev = JSON.parse(data); } catch { continue; }
        yield ev;
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

async function blobToJpegB64(blob, maxSide = 1400) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * s));
  c.height = Math.max(1, Math.round(bmp.height * s));
  const g = c.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  const out = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.86));
  const buf = new Uint8Array(await out.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * 创建漫画分镜排版工作室
 * deps: api, toast, openModal, confirmDialog, saveBlob, openPage, openNav,
 *       getHistory(), thumbUrl(rec), applyPanelRatio(w, h), saveToGallery(rec, anchor),
 *       getLlmRuntime()
 */
export function createComic(deps) {
  const { api, toast } = deps;
  const st = {
    pages: [makePage('manga-5-classic')],
    pageIdx: 0,
    selIdx: 0,
    selBubbleId: null,
    swapFrom: -1,
    cat: 'all',
    gutter: 22,
    pad: 32,
    border: 4,
    borderColor: '#111216',
    bg: '#ffffff',
    orderTag: 'none', // 'none' | 'rtl' | 'ltr'
    format: 'image/png',
    quality: 0.92,
    viewZoom: 'fit', // 'fit' | number (0.5..2.5)
    assetTab: 'history', // 'history' | 'gallery'
    assetQuery: '',
    galleryItems: [],
    galleryLoaded: false,
    galleryLoading: false,
    aiBusy: false,
    aiTone: 'comedy',
    aiVertical: true,
    aiHint: '',
  };

  const ownedUrls = new Set();
  const galleryThumbs = new Map();
  const bmpCache = new Map(); // blob -> ImageBitmap (LRU 14)
  const ui = {
    close: null, root: null, left: null, center: null, right: null,
    canvas: null, selBar: null, redrawStage: null, resizeObs: null, bubbleInput: null,
  };

  const curPage = () => st.pages[st.pageIdx] || st.pages[0];
  const curTpl = (page = curPage()) => templateById(page.templateId);
  const totalImages = () => st.pages.reduce((n, p) => n + p.panels.filter((s) => s.img).length, 0);
  const selBubble = (page = curPage()) => (st.selBubbleId ? page.bubbles.find((b) => b.id === st.selBubbleId) || null : null);

  function panelNormRect(page, idx) {
    const tpl = curTpl(page);
    if (tpl.dynamic) return { x: 0, y: 0, w: 1, h: 1 };
    const poly = tpl.panels[clamp(idx, 0, tpl.panels.length - 1)];
    if (!poly) return { x: 0, y: 0, w: 1, h: 1 };
    const b = polyBounds(poly);
    return { x: b.x, y: b.y, w: b.w, h: b.h };
  }

  function panelPixelBox(page, idx) {
    const tpl = curTpl(page);
    const preset = presetById(page.presetId);
    if (tpl.dynamic) {
      const innerW = Math.max(1, preset.w - st.pad * 2);
      const slot = page.panels[idx] || makeSlot();
      return { w: innerW, h: stripPanelHeight(slot, innerW) };
    }
    const normPts = tpl.panels[clamp(idx, 0, tpl.panels.length - 1)];
    return polyBounds(insetPolygon(normPts, st.gutter, preset.w, preset.h, st.pad));
  }

  async function getBitmap(blob) {
    if (!blob) return null;
    if (bmpCache.has(blob)) {
      const hit = bmpCache.get(blob);
      bmpCache.delete(blob);
      bmpCache.set(blob, hit);
      return hit;
    }
    const bmp = await createImageBitmap(blob);
    bmpCache.set(blob, bmp);
    while (bmpCache.size > 14) {
      const [oldK, oldV] = bmpCache.entries().next().value;
      bmpCache.delete(oldK);
      oldV.close?.();
    }
    return bmp;
  }

  function clearBmpCache() {
    for (const b of bmpCache.values()) b.close?.();
    bmpCache.clear();
  }

  async function blobToImgObj(blob, meta = {}) {
    let w = meta.width || 0;
    let hh = meta.height || 0;
    if (!w || !hh) {
      const bmp = await createImageBitmap(blob);
      w = bmp.width;
      hh = bmp.height;
      bmp.close?.();
    }
    const url = URL.createObjectURL(blob);
    ownedUrls.add(url);
    return { blob, url, width: w, height: hh, name: meta.name || '' };
  }

  function releaseImg(img) {
    if (!img) return;
    if (bmpCache.has(img.blob)) {
      bmpCache.get(img.blob)?.close?.();
      bmpCache.delete(img.blob);
    }
  }

  // ---------- 页面、格子与气泡数据操作 ----------

  function switchTemplate(tplId, page = curPage()) {
    const nextTpl = templateById(tplId);
    const wasDynamic = curTpl(page).dynamic;
    const oldImgs = page.panels.map((s) => s.img).filter(Boolean);
    page.templateId = nextTpl.id;
    page.presetId = nextTpl.preset;
    const count = nextTpl.dynamic ? Math.max(4, Math.min(MAX_COMIC_IMAGES, oldImgs.length || 4)) : nextTpl.panels.length;
    page.panels = Array.from({ length: count }, (_, i) => {
      const slot = makeSlot();
      if (oldImgs[i]) {
        slot.img = oldImgs[i];
        const box = panelPixelBox(page, i);
        slot.panY = smartDefaultPanY(oldImgs[i].width, oldImgs[i].height, box.w, box.h);
      }
      return slot;
    });
    if (!!wasDynamic !== !!nextTpl.dynamic) page.bubbles = [];
    st.selIdx = 0;
    st.selBubbleId = null;
    st.swapFrom = -1;
    paintAll();
  }

  function addPage(tplId = null) {
    const page = makePage(tplId || curPage().templateId);
    if (templateById(page.templateId).dynamic) {
      page.templateId = 'manga-5-classic';
      page.presetId = 'b5';
      page.panels = Array.from({ length: 5 }, makeSlot);
    }
    st.pages.push(page);
    st.pageIdx = st.pages.length - 1;
    st.selIdx = 0;
    st.selBubbleId = null;
    st.swapFrom = -1;
    paintAll();
    return st.pageIdx;
  }

  function duplicatePage() {
    const src = curPage();
    const addCount = src.panels.filter((p) => p.img).length;
    if (totalImages() + addCount > MAX_COMIC_IMAGES) {
      toast(`总图片数已达上限（最多 ${MAX_COMIC_IMAGES} 张），请先清空部分格子再复制`, 'error');
      return false;
    }
    const copy = {
      id: uid(),
      templateId: src.templateId,
      presetId: src.presetId,
      panels: src.panels.map((s) => ({ ...s, id: uid() })),
      bubbles: src.bubbles.map((b) => ({ ...b, id: uid() })),
    };
    st.pages.splice(st.pageIdx + 1, 0, copy);
    st.pageIdx++;
    st.selIdx = 0;
    st.selBubbleId = null;
    st.swapFrom = -1;
    paintAll();
    return true;
  }

  async function deletePage(skipConfirm = false) {
    if (st.pages.length <= 1) {
      if (!skipConfirm && !(await deps.confirmDialog('清空当前这一页的所有分镜图片和气泡？', '清空本页'))) return false;
      for (const s of curPage().panels) { releaseImg(s.img); s.img = null; s.panX = 0; s.panY = 0; s.zoom = 1; s.flipX = false; s.fit = 'cover'; }
      curPage().bubbles = [];
      st.selBubbleId = null;
      st.swapFrom = -1;
      paintAll();
      return true;
    }
    if (!skipConfirm && !(await deps.confirmDialog(`删除第 ${st.pageIdx + 1} 页？`, '删除此页'))) return false;
    const [gone] = st.pages.splice(st.pageIdx, 1);
    for (const s of gone.panels) releaseImg(s.img);
    st.pageIdx = clamp(st.pageIdx, 0, st.pages.length - 1);
    st.selIdx = 0;
    st.selBubbleId = null;
    st.swapFrom = -1;
    paintAll();
    return true;
  }

  function addStripPanel(page = curPage()) {
    if (!curTpl(page).dynamic) return false;
    if (page.panels.length >= MAX_COMIC_IMAGES) {
      toast(`单条长漫最多 ${MAX_COMIC_IMAGES} 格`, 'error');
      return false;
    }
    page.panels.push(makeSlot());
    st.selIdx = page.panels.length - 1;
    st.selBubbleId = null;
    paintAll();
    return true;
  }

  function removeStripPanel(idx, page = curPage()) {
    if (!curTpl(page).dynamic || page.panels.length <= 1) return false;
    if (idx < 0 || idx >= page.panels.length) return false;
    const [gone] = page.panels.splice(idx, 1);
    releaseImg(gone.img);
    // 同步移除该格上的气泡并前移后续格索引
    page.bubbles = page.bubbles
      .filter((b) => b.panelIdx !== idx)
      .map((b) => (b.panelIdx > idx ? { ...b, panelIdx: b.panelIdx - 1 } : b));
    st.selIdx = clamp(st.selIdx, 0, page.panels.length - 1);
    st.selBubbleId = null;
    st.swapFrom = -1;
    paintAll();
    return true;
  }

  function moveStripPanel(idx, delta, page = curPage()) {
    const to = idx + delta;
    if (to < 0 || to >= page.panels.length) return false;
    [page.panels[idx], page.panels[to]] = [page.panels[to], page.panels[idx]];
    for (const b of page.bubbles) {
      if (b.panelIdx === idx) b.panelIdx = to;
      else if (b.panelIdx === to) b.panelIdx = idx;
    }
    st.selIdx = to;
    paintAll();
    return true;
  }

  async function fillSlot(slotIdx, blob, meta = {}, advance = true, page = curPage()) {
    const slot = page.panels[slotIdx];
    if (!slot) return false;
    const replacing = !!slot.img;
    if (!replacing && totalImages() >= MAX_COMIC_IMAGES) {
      toast(`最多支持 ${MAX_COMIC_IMAGES} 张图，请先清空或替换已有格子`, 'error');
      return false;
    }
    try {
      const imgObj = await blobToImgObj(blob, meta);
      if (replacing) releaseImg(slot.img);
      slot.img = imgObj;
      slot.panX = 0;
      const box = panelPixelBox(page, slotIdx);
      slot.panY = smartDefaultPanY(imgObj.width, imgObj.height, box.w, box.h);
      slot.zoom = 1;
      slot.flipX = false;
      slot.fit = 'cover';
      if (advance && page === curPage()) {
        const nextEmpty = page.panels.findIndex((s, i) => i > slotIdx && !s.img);
        if (nextEmpty >= 0) st.selIdx = nextEmpty;
        else {
          const anyEmpty = page.panels.findIndex((s) => !s.img);
          if (anyEmpty >= 0) st.selIdx = anyEmpty;
        }
      }
      st.selBubbleId = null;
      st.swapFrom = -1;
      paintAll();
      return true;
    } catch (e) {
      toast(`读图失败：${e.message || e}`, 'error');
      return false;
    }
  }

  async function bulkFillBlobs(items) {
    if (!items.length) return;
    let added = 0;
    for (const item of items) {
      if (totalImages() >= MAX_COMIC_IMAGES) {
        toast(`已达 ${MAX_COMIC_IMAGES} 张上限，剩余图片未填入`, 'info', 4000);
        break;
      }
      let page = curPage();
      let idx = page.panels.findIndex((s, i) => i >= st.selIdx && !s.img);
      if (idx < 0) idx = page.panels.findIndex((s) => !s.img);
      if (idx < 0) {
        if (curTpl(page).dynamic) {
          if (page.panels.length >= MAX_COMIC_IMAGES) break;
          page.panels.push(makeSlot());
          idx = page.panels.length - 1;
        } else {
          const next = makePage(page.templateId);
          next.presetId = page.presetId;
          st.pages.push(next);
          st.pageIdx = st.pages.length - 1;
          page = next;
          idx = 0;
        }
      }
      const ok = await fillSlot(idx, item.blob, item, false, page);
      if (ok) added++;
    }
    if (added) toast(`已批量填入 ${added} 张图片（当前总计 ${totalImages()} / ${MAX_COMIC_IMAGES}）`, 'ok', 3200);
    paintAll();
  }

  function swapSlots(a, b, page = curPage()) {
    if (a === b || !page.panels[a] || !page.panels[b]) return false;
    const fields = ['img', 'panX', 'panY', 'zoom', 'flipX', 'fit'];
    for (const k of fields) {
      const tmp = page.panels[a][k];
      page.panels[a][k] = page.panels[b][k];
      page.panels[b][k] = tmp;
    }
    st.swapFrom = -1;
    st.selIdx = b;
    paintAll();
    return true;
  }

  function addBubbleToPanel(style = 'speech', panelIdx = st.selIdx, page = curPage()) {
    const isDynamic = !!curTpl(page).dynamic;
    const idx = clamp(panelIdx, 0, Math.max(0, page.panels.length - 1));
    const existingOnPanel = page.bubbles.filter((b) => b.panelIdx === idx).length;
    const b = createDefaultBubble(style, idx, {
      panelRect: panelNormRect(page, idx),
      isDynamic,
      offset: existingOnPanel,
      vertical: isDynamic ? false : st.aiVertical,
    });
    page.bubbles.push(b);
    st.selBubbleId = b.id;
    st.selIdx = idx;
    st.swapFrom = -1;
    paintCenter();
    setTimeout(() => ui.bubbleInput?.focus(), 20);
    return b;
  }

  function deleteSelectedBubble(page = curPage()) {
    if (!st.selBubbleId) return;
    page.bubbles = page.bubbles.filter((b) => b.id !== st.selBubbleId);
    st.selBubbleId = null;
    paintCenter();
  }

  // ---------- 渲染与导出引擎 ----------

  function drawPanelImage(ctx, bmp, box, slot, bgColor) {
    ctx.save();
    if (slot.fit === 'contain') {
      ctx.fillStyle = bgColor === '#ffffff' || bgColor === '#f6f2e8' ? '#f3f3f7' : '#14161e';
      ctx.fillRect(box.x, box.y, box.w, box.h);
    }
    const tf = computeCoverTransform(bmp.width, bmp.height, box.w, box.h, slot.panX, slot.panY, slot.zoom, slot.fit || 'cover');
    if (slot.flipX) {
      ctx.translate(box.x + box.w / 2, box.y + box.h / 2);
      ctx.scale(-1, 1);
      ctx.drawImage(bmp, -box.w / 2 + tf.dx, -box.h / 2 + tf.dy, tf.drawW, tf.drawH);
    } else {
      ctx.drawImage(bmp, box.x + tf.dx, box.y + tf.dy, tf.drawW, tf.drawH);
    }
    ctx.restore();
  }

  /** 仅在 AI 视觉预览图里绘制 0.25/0.5/0.75 格内辅助标尺线，让视觉模型一次读准 rx/ry 坐标 */
  function drawVisionGrid(ctx, box, scale) {
    ctx.save();
    ctx.strokeStyle = 'rgba(0, 210, 255, 0.34)';
    ctx.lineWidth = Math.max(1, 1.1 * scale);
    ctx.setLineDash([4 * scale, 4 * scale]);
    ctx.font = `600 ${Math.max(9, Math.round(11 * scale))}px system-ui, sans-serif`;
    ctx.fillStyle = 'rgba(0, 210, 255, 0.88)';
    for (const f of [0.25, 0.5, 0.75]) {
      const gx = box.x + box.w * f;
      const gy = box.y + box.h * f;
      ctx.beginPath(); ctx.moveTo(gx, box.y); ctx.lineTo(gx, box.y + box.h); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(box.x, gy); ctx.lineTo(box.x + box.w, gy); ctx.stroke();
      ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillText(String(f), gx, box.y + 2);
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillText(String(f), box.x + 3, gy);
    }
    ctx.restore();
  }

  /** 绘制固定分镜页（预览、视觉识别辅助图、全分辨率纯净导出三用） */
  async function drawFixedPage(canvas, page, scale = 1, { interactive = false, visionMarkers = false } = {}) {
    const preset = presetById(page.presetId);
    const tpl = curTpl(page);
    const w = Math.max(1, Math.round(preset.w * scale));
    const hh = Math.max(1, Math.round(preset.h * scale));
    if (canvas.width !== w || canvas.height !== hh) {
      canvas.width = w;
      canvas.height = hh;
    }
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = st.bg;
    ctx.fillRect(0, 0, w, hh);

    const gutter = st.gutter * scale;
    const pad = st.pad * scale;
    const border = st.border * scale;
    const polys = [];

    for (let i = 0; i < tpl.panels.length; i++) {
      const poly = insetPolygon(tpl.panels[i], gutter, w, hh, pad);
      const box = polyBounds(poly);
      polys.push({ idx: i, poly, box });
      const slot = page.panels[i];

      ctx.save();
      ctx.beginPath();
      poly.forEach(([x, y], k) => (k === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.closePath();
      ctx.clip();

      if (slot?.img) {
        const bmp = await getBitmap(slot.img.blob);
        if (bmp) drawPanelImage(ctx, bmp, box, slot, st.bg);
      } else {
        ctx.fillStyle = st.bg === '#ffffff' || st.bg === '#f6f2e8' ? '#ececf2' : '#1b1d26';
        ctx.fillRect(box.x, box.y, box.w, box.h);
        if (interactive) {
          ctx.fillStyle = st.bg === '#ffffff' || st.bg === '#f6f2e8' ? '#6c7084' : '#8e93aa';
          ctx.font = `600 ${Math.max(13, Math.round(18 * scale))}px system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(`第 ${i + 1} 格`, box.x + box.w / 2, box.y + box.h / 2 - 10 * scale);
          ctx.font = `400 ${Math.max(11, Math.round(13 * scale))}px system-ui, sans-serif`;
          ctx.fillText('点右侧图或拖入', box.x + box.w / 2, box.y + box.h / 2 + 12 * scale);
        }
      }
      ctx.restore();

      // 边框
      if (border > 0) {
        ctx.save();
        ctx.beginPath();
        poly.forEach(([x, y], k) => (k === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.closePath();
        ctx.lineWidth = border;
        ctx.lineJoin = 'miter';
        ctx.strokeStyle = st.borderColor;
        ctx.stroke();
        ctx.restore();
      }

      // 序号角标（或 AI 视觉识别的醒目 #1 #2 角标 + 0.25/0.5/0.75 坐标标尺）
      if (visionMarkers) drawVisionGrid(ctx, box, scale);
      if (visionMarkers || st.orderTag !== 'none') {
        const tag = visionMarkers ? `#${i + 1}` : `${i + 1}`;
        const rx = st.orderTag === 'rtl' && !visionMarkers ? box.x + box.w - 30 * scale : box.x + 12 * scale;
        const ry = box.y + 12 * scale;
        const bw = (visionMarkers ? 40 : 24) * scale;
        const bh = (visionMarkers ? 28 : 22) * scale;
        ctx.save();
        ctx.fillStyle = visionMarkers ? 'rgba(143, 123, 255, 0.92)' : 'rgba(17, 18, 22, 0.78)';
        ctx.fillRect(rx, ry, bw, bh);
        ctx.fillStyle = '#ffffff';
        ctx.font = `700 ${Math.max(12, Math.round((visionMarkers ? 17 : 13) * scale))}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(tag, rx + bw / 2, ry + bh / 2);
        ctx.restore();
      }

      // 交互态选中高亮（没有选中气泡时才框选分镜格）
      if (interactive && !st.selBubbleId && (i === st.selIdx || i === st.swapFrom)) {
        ctx.save();
        ctx.beginPath();
        poly.forEach(([x, y], k) => (k === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.closePath();
        ctx.lineWidth = Math.max(3, 5 * scale);
        ctx.strokeStyle = i === st.swapFrom ? '#34d399' : '#8f7bff';
        if (i === st.swapFrom) ctx.setLineDash([10 * scale, 6 * scale]);
        ctx.stroke();
        ctx.restore();
      }
    }

    // 绘制本页所有矢量对白气泡（预览与导出完全一致；AI 预览时附加 B0/B1 徽标方便精准微调）
    for (let bi = 0; bi < page.bubbles.length; bi++) {
      const b = page.bubbles[bi];
      drawBubble(ctx, b, w, hh, {
        selected: b.id === st.selBubbleId,
        interactive,
        refWidth: 1440,
        visionTag: visionMarkers ? `B${bi}` : '',
      });
    }

    if (!interactive && !visionMarkers) {
      const img = ctx.getImageData(0, 0, w, hh);
      stripStealthAlpha(img.data);
      ctx.putImageData(img, 0, 0);
    }
    return { w, hh, polys };
  }

  /** 渲染条漫的某一段切片（同时把归属于这些格子的矢量气泡高清渲染上去！） */
  async function renderStripSlice(page, indices, w, pad, gap, border, { visionMarkers = false, stripStealth = true } = {}) {
    const innerW = Math.max(1, w - pad * 2);
    const heights = indices.map((idx) => stripPanelHeight(page.panels[idx], innerW));
    const totalH = pad * 2 + heights.reduce((a, b) => a + b, 0) + Math.max(0, indices.length - 1) * gap;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = totalH;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = st.bg;
    ctx.fillRect(0, 0, w, totalH);

    let y = pad;
    for (let k = 0; k < indices.length; k++) {
      const idx = indices[k];
      const slot = page.panels[idx];
      const ph = heights[k];
      ctx.save();
      ctx.beginPath();
      ctx.rect(pad, y, innerW, ph);
      ctx.clip();
      if (slot?.img) {
        const bmp = await createImageBitmap(slot.img.blob);
        drawPanelImage(ctx, bmp, { x: pad, y, w: innerW, h: ph }, slot, st.bg);
        bmp.close?.();
      } else {
        ctx.fillStyle = st.bg === '#ffffff' || st.bg === '#f6f2e8' ? '#ececf2' : '#1b1d26';
        ctx.fillRect(pad, y, innerW, ph);
      }
      ctx.restore();
      if (border > 0) {
        ctx.lineWidth = border;
        ctx.strokeStyle = st.borderColor;
        ctx.strokeRect(pad, y, innerW, ph);
      }
      if (visionMarkers) {
        drawVisionGrid(ctx, { x: pad, y, w: innerW, h: ph }, innerW / 1080);
        ctx.save();
        ctx.fillStyle = 'rgba(143, 123, 255, 0.92)';
        ctx.fillRect(pad + 10, y + 10, 48, 30);
        ctx.fillStyle = '#ffffff';
        ctx.font = '700 18px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(`#${idx + 1}`, pad + 34, y + 25);
        ctx.restore();
      }
      // 绘制归属这一格的所有气泡（坐标相对于本格内）
      ctx.save();
      ctx.translate(pad, y);
      for (let bi = 0; bi < page.bubbles.length; bi++) {
        const b = page.bubbles[bi];
        if (b.panelIdx !== idx) continue;
        drawBubble(ctx, b, innerW, ph, {
          selected: false,
          interactive: false,
          refWidth: 1080,
          visionTag: visionMarkers ? `B${bi}` : '',
        });
      }
      ctx.restore();
      y += ph + gap;
    }

    if (stripStealth) {
      const img = ctx.getImageData(0, 0, w, totalH);
      stripStealthAlpha(img.data);
      ctx.putImageData(img, 0, 0);
    }
    return { canvas, width: w, height: totalH };
  }

  async function canvasToBlob(canvas, fmt = st.format) {
    const blob = await new Promise((r) => canvas.toBlob(r, fmt, fmt === 'image/png' ? undefined : st.quality));
    if (!blob) throw new Error('导出失败，浏览器不支持这种图片格式');
    return blob;
  }

  async function renderVisionBlob(page, { startPanel = 0, count = 6, withMarkers = true } = {}) {
    if (curTpl(page).dynamic) {
      const end = Math.min(page.panels.length, startPanel + clamp(count, 1, 8));
      const indices = [];
      for (let i = startPanel; i < end; i++) indices.push(i);
      const { canvas } = await renderStripSlice(page, indices, 760, 16, 16, Math.max(2, Math.round(st.border * 0.7)), {
        visionMarkers: withMarkers,
        stripStealth: false,
      });
      return canvasToBlob(canvas, 'image/jpeg');
    }
    const preset = presetById(page.presetId);
    const scale = Math.min(1, 1280 / Math.max(preset.w, preset.h));
    const canvas = document.createElement('canvas');
    await drawFixedPage(canvas, page, scale, { interactive: false, visionMarkers: withMarkers });
    return canvasToBlob(canvas, 'image/jpeg');
  }

  async function exportCurrentPage(mode = 'download', anchor = null) {
    const page = curPage();
    if (!page.panels.some((s) => s.img) && !page.bubbles.length) {
      toast('当前页还没有填入图片或气泡', 'error');
      return;
    }
    const fmt = mode === 'copy' ? 'image/png' : st.format;
    const ext = EXPORT_FORMATS.find((f) => f[0] === fmt)?.[2] || 'png';
    try {
      if (curTpl(page).dynamic) {
        const w = presetById(page.presetId).w || 1080;
        const innerW = Math.max(1, w - st.pad * 2);
        const heights = page.panels.map((s) => stripPanelHeight(s, innerW));
        const slices = planExportSlices(heights, st.gutter, st.pad, MAX_EXPORT_SLICE_H);
        if (slices.length === 1) {
          const { canvas, width, height } = await renderStripSlice(page, slices[0].indices, w, st.pad, st.gutter, st.border);
          const blob = await canvasToBlob(canvas, fmt);
          await finishExportBlob(blob, width, height, `comic-strip.${ext}`, mode, anchor);
        } else {
          if (mode === 'copy') {
            toast(`条漫共 ${slices.length} 段（超过单图高度上限），请点「导出」打包下载 ZIP`, 'info', 4000);
            return;
          }
          const files = [];
          for (let i = 0; i < slices.length; i++) {
            toast(`正在导出条漫第 ${i + 1} / ${slices.length} 段…`, 'info', 1200);
            const { canvas } = await renderStripSlice(page, slices[i].indices, w, st.pad, st.gutter, st.border);
            const blob = await canvasToBlob(canvas, fmt);
            files.push({ name: `comic-strip-${String(i + 1).padStart(2, '0')}.${ext}`, data: new Uint8Array(await blob.arrayBuffer()) });
          }
          deps.saveBlob(zipFiles(files), `comic-strip-${slices.length}parts.zip`);
          toast(`超长条漫已自动无损切为 ${slices.length} 段打包导出`, 'ok', 4000);
        }
        return;
      }

      const canvas = document.createElement('canvas');
      const { w, hh } = await drawFixedPage(canvas, page, 1, { interactive: false, visionMarkers: false });
      const blob = await canvasToBlob(canvas, fmt);
      const name = `comic-p${String(st.pageIdx + 1).padStart(2, '0')}.${ext}`;
      await finishExportBlob(blob, w, hh, name, mode, anchor);
    } catch (e) {
      toast(e.message || '导出失败', 'error');
    }
  }

  async function finishExportBlob(blob, width, height, name, mode, anchor) {
    if (mode === 'copy') {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      toast('已复制纯净漫画页到剪贴板', 'ok');
    } else if (mode === 'gallery') {
      const rec = { id: uid(), blob, width, height, tool: '漫画', params: null, created: Date.now() };
      deps.saveToGallery(rec, anchor);
    } else {
      deps.saveBlob(blob, name);
      toast(`已导出纯净漫画（${width}×${height}，${Math.ceil(blob.size / 1024)} KB）`, 'ok');
    }
  }

  async function exportAllPagesZip() {
    const nonEmpty = st.pages.filter((p) => p.panels.some((s) => s.img) || p.bubbles.length);
    if (!nonEmpty.length) {
      toast('还没有填入任何图片', 'error');
      return;
    }
    const ext = EXPORT_FORMATS.find((f) => f[0] === st.format)?.[2] || 'png';
    const files = [];
    try {
      for (let pi = 0; pi < st.pages.length; pi++) {
        const page = st.pages[pi];
        if (!page.panels.some((s) => s.img) && !page.bubbles.length) continue;
        toast(`正在渲染第 ${pi + 1} / ${st.pages.length} 页…`, 'info', 1000);
        const tag = `p${String(pi + 1).padStart(2, '0')}`;
        if (curTpl(page).dynamic) {
          const w = presetById(page.presetId).w || 1080;
          const innerW = Math.max(1, w - st.pad * 2);
          const heights = page.panels.map((s) => stripPanelHeight(s, innerW));
          const slices = planExportSlices(heights, st.gutter, st.pad, MAX_EXPORT_SLICE_H);
          for (let si = 0; si < slices.length; si++) {
            const { canvas } = await renderStripSlice(page, slices[si].indices, w, st.pad, st.gutter, st.border);
            const blob = await canvasToBlob(canvas);
            const suffix = slices.length > 1 ? `-${String(si + 1).padStart(2, '0')}` : '';
            files.push({ name: `comic-${tag}${suffix}.${ext}`, data: new Uint8Array(await blob.arrayBuffer()) });
          }
        } else {
          const canvas = document.createElement('canvas');
          await drawFixedPage(canvas, page, 1, { interactive: false, visionMarkers: false });
          const blob = await canvasToBlob(canvas);
          files.push({ name: `comic-${tag}.${ext}`, data: new Uint8Array(await blob.arrayBuffer()) });
        }
      }
      deps.saveBlob(zipFiles(files), `nai-comic-${files.length}pages.zip`);
      toast(`已打包导出 ${files.length} 张纯净漫画页`, 'ok', 3600);
    } catch (e) {
      toast(`打包导出失败：${e.message || e}`, 'error');
    }
  }

  // ---------- 页内 AI 看图生成对白气泡 ----------

  async function runAiDialogue({ tone, vertical, hint, replace }) {
    const page = curPage();
    if (!page.panels.some((s) => s.img)) {
      toast('请先在当前页填入至少一张图再让 AI 看图写台词', 'error');
      return;
    }
    const rt = await deps.getLlmRuntime?.();
    if (!rt) {
      toast('尚未配置助手大模型连接，请先在「助手」里添加一个支持看图的模型', 'error', 5000);
      return;
    }
    if (!rt.vision) {
      toast('助手设置里关闭了「看图」开关，请先开启再使用 AI 看图写台词', 'error', 5000);
      return;
    }

    st.aiBusy = true;
    paintCenter();
    try {
      const isDynamic = !!curTpl(page).dynamic;
      const newBubbles = [];
      const batchSize = isDynamic ? 5 : page.panels.length;
      const totalBatches = isDynamic ? Math.ceil(page.panels.length / batchSize) : 1;

      for (let bi = 0; bi < totalBatches; bi++) {
        const startIdx = bi * batchSize;
        const count = Math.min(batchSize, page.panels.length - startIdx);
        // 跳过全空批次
        let hasImg = false;
        for (let i = startIdx; i < startIdx + count; i++) if (page.panels[i]?.img) hasImg = true;
        if (!hasImg) continue;

        if (totalBatches > 1) toast(`AI 正在看图写台词（第 ${bi + 1} / ${totalBatches} 段）…`, 'info', 2500);
        else toast(`AI（${rt.model}）正在看图构思分镜台词…`, 'info', 3000);

        const blob = await renderVisionBlob(page, { startPanel: startIdx, count, withMarkers: true });
        const b64 = await blobToJpegB64(blob, 1360);
        const panelBoxes = isDynamic ? [] : curTpl(page).panels.map((pts) => polyBounds(pts));
        const userPrompt = buildAiDialoguePrompt({
          panelCount: count,
          panelBoxes,
          tone,
          vertical,
          hint,
          isDynamic,
          startIndex: startIdx,
        });

        const res = await api.agentChat({
          conn: rt.conn,
          model: rt.model,
          unlock: rt.unlock,
          effort: rt.effort || undefined,
          chat_id: `comic-ai-${uid()}`,
          system: rt.system || '你是专业漫画编剧与嵌字师。你必须严格输出合法 JSON 数组，不要输出任何额外解释。',
          messages: [{
            role: 'user',
            text: userPrompt,
            images: [{ mime: 'image/jpeg', data: b64 }],
          }],
          tools: [],
        });

        let rawText = '';
        for await (const ev of readSse(res)) {
          if (ev.t === 'text') rawText += ev.d;
          else if (ev.t === 'error') throw new Error(ev.message || 'AI 生成失败');
        }

        const parsed = parseAiBubblesJson(rawText);
        for (const item of parsed) {
          const pIdx = clamp(Math.round(Number(item.panel ?? (startIdx + 1)) - 1), startIdx, startIdx + count - 1);
          const b = normalizeBubble({
            ...item,
            panelIdx: pIdx,
            vertical: item.vertical != null ? !!item.vertical : vertical,
          }, {
            panelRect: isDynamic ? null : panelNormRect(page, pIdx),
            isDynamic,
            defaultVertical: vertical,
          });
          if (b.text) newBubbles.push(b);
        }
      }

      if (!newBubbles.length) throw new Error('AI 未生成任何气泡');
      if (replace) page.bubbles = newBubbles;
      else page.bubbles.push(...newBubbles);
      st.selBubbleId = newBubbles[0].id;
      toast(`已生成 ${newBubbles.length} 个对白气泡！可自由拖动位置、缩放或改字`, 'ok', 4200);
    } catch (e) {
      toast(`AI 写台词失败：${e.message || e}`, 'error', 5500);
    } finally {
      st.aiBusy = false;
      paintAll();
    }
  }

  function openAiDialogueModal() {
    if (st.aiBusy) return;
    if (!curPage().panels.some((s) => s.img)) {
      toast('请先在当前页填入至少一张图', 'error');
      return;
    }
    let tone = st.aiTone;
    let vertical = curTpl().dynamic ? false : st.aiVertical;
    let replace = true;
    const hintTa = h('textarea', {
      rows: 3, value: st.aiHint,
      placeholder: '可选：告诉 AI 角色关系、剧情梗概或想表达的笑点/情绪，留空则完全由 AI 看图发挥…',
    });

    const toneWrap = h('div', { class: 'hist-chips' });
    const paintTones = () => {
      toneWrap.replaceChildren(...AI_DIALOGUE_TONES.map(([id, label]) => h('button', {
        type: 'button', class: tone === id ? 'on' : '',
        onclick: () => { tone = id; paintTones(); },
      }, label)));
    };
    paintTones();

    const dirWrap = h('div', { class: 'seg small' });
    const paintDir = () => {
      dirWrap.replaceChildren(
        h('button', { type: 'button', class: vertical ? 'on' : '', onclick: () => { vertical = true; paintDir(); } }, '日漫竖排（推荐）'),
        h('button', { type: 'button', class: !vertical ? 'on' : '', onclick: () => { vertical = false; paintDir(); } }, '条漫横排'),
      );
    };
    paintDir();

    const modeWrap = h('div', { class: 'seg small' });
    const paintMode = () => {
      modeWrap.replaceChildren(
        h('button', { type: 'button', class: replace ? 'on' : '', onclick: () => { replace = true; paintMode(); } }, '重写本页气泡'),
        h('button', { type: 'button', class: !replace ? 'on' : '', onclick: () => { replace = false; paintMode(); } }, '保留现有并追加'),
      );
    };
    paintMode();

    const body = h('div', { class: 'cm-ai-form' },
      h('p', { class: 'hint' }, '完全复用「助手」当前的模型连接与完整系统预设（含前置提示词与扩展层），直接看本页画面神态与留白生成可拖拽、可改字的矢量对白气泡。'),
      h('div', { class: 'cm-ai-row' }, h('label', {}, '对白风格'), toneWrap),
      h('div', { class: 'cm-ai-row' }, h('label', {}, '排布方向'), dirWrap),
      h('div', { class: 'cm-ai-row' }, h('label', {}, '写入方式'), modeWrap),
      h('div', { class: 'cm-ai-row' }, h('label', {}, '剧情提示（可选）'), hintTa),
    );

    const closeModal = deps.openModal({
      title: '✨ AI 看图写台词',
      body,
      foot: [
        h('button', { class: 'btn ghost', type: 'button', onclick: () => closeModal() }, '取消'),
        h('button', {
          class: 'btn primary', type: 'button',
          onclick: () => {
            st.aiTone = tone;
            st.aiVertical = vertical;
            st.aiHint = hintTa.value.trim();
            closeModal();
            void runAiDialogue({ tone, vertical, hint: st.aiHint, replace });
          },
        }, icon('sparkles', 14), '开始看图填词'),
      ],
    });
  }

  // ---------- 界面绘制 ----------

  function tplThumbSvg(tpl) {
    const polys = tpl.panels.map((pts) => {
      const inset = insetPolygon(pts, 4, 56, 72, 4);
      return `<polygon points="${inset.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')}" fill="currentColor" opacity="0.22" stroke="currentColor" stroke-width="1.4"/>`;
    }).join('');
    const svg = `<svg viewBox="0 0 56 72" width="44" height="56">${polys}</svg>`;
    const box = h('span', { class: 'cm-tpl-svg' });
    box.innerHTML = svg;
    return box;
  }

  function makeRange(min, max, step, get, set, fmt = (v) => v, onChange = () => paintCenter()) {
    const val = h('span', { class: 'sh-val mono' }, fmt(get()));
    const setFill = (el, v) => el.style.setProperty('--p', `${((v - min) / (max - min)) * 100}%`);
    const inp = h('input', {
      type: 'range', min, max, step, value: get(),
      oninput: () => { const v = +inp.value; set(v); val.textContent = fmt(v); setFill(inp, v); onChange(); },
    });
    setFill(inp, get());
    return h('div', { class: 'sh-range' }, inp, val);
  }

  function paintLeft() {
    if (!ui.left) return;
    const page = curPage();
    const list = st.cat === 'all' ? COMIC_TEMPLATES : COMIC_TEMPLATES.filter((t) => t.cat === st.cat);
    const swatches = (items, cur, pick) => h('div', { class: 'cm-swatches' }, items.map(([c, label]) => h('button', {
      type: 'button', class: `cm-sw${cur === c ? ' on' : ''}`, title: label, style: { background: c },
      onclick: () => { pick(c); paintAll(); },
    })));
    const segBtns = (items, cur, pick) => h('div', { class: 'seg small' }, items.map(([v, label]) => h('button', {
      type: 'button', class: cur === v ? 'on' : '', onclick: () => { pick(v); paintAll(); },
    }, label)));

    ui.left.replaceChildren(
      h('div', { class: 'cm-sec' },
        h('div', { class: 'cm-sec-hd' }, h('b', {}, '分镜模板'), h('span', { class: 'faint small' }, `${COMIC_TEMPLATES.length} 套`)),
        h('div', { class: 'hist-chips' }, COMIC_CATEGORIES.map(([id, label]) => h('button', {
          type: 'button', class: st.cat === id ? 'on' : '',
          onclick: () => { st.cat = id; paintLeft(); },
        }, label))),
        h('div', { class: 'cm-tpl-grid' }, list.map((tpl) => h('button', {
          type: 'button', class: `cm-tpl${page.templateId === tpl.id ? ' on' : ''}`,
          onclick: () => switchTemplate(tpl.id),
        }, tplThumbSvg(tpl), h('span', {}, tpl.name))))),
      h('div', { class: 'cm-sec' },
        h('div', { class: 'cm-sec-hd' }, h('b', {}, '对白气泡'), h('span', { class: 'faint small' }, `${page.bubbles.length} 个 · ${BUBBLE_STYLES.length} 样式`)),
        h('button', {
          class: 'btn primary small block', type: 'button', disabled: st.aiBusy,
          onclick: openAiDialogueModal,
        }, icon('sparkles', 13), st.aiBusy ? 'AI 看图写台词中…' : 'AI 看图写台词'),
        h('div', { class: 'cm-bub-grid' }, BUBBLE_STYLES.map(([id, label]) => {
          const ic = h('span', { class: 'cm-bub-ic' });
          ic.innerHTML = bubbleStyleSvg(id);
          return h('button', {
            type: 'button', class: 'cm-bub-pick',
            title: `在当前格添加一个「${label}」气泡`,
            onclick: () => addBubbleToPanel(id, st.selIdx),
          }, ic, h('span', {}, label));
        })),
        page.bubbles.length
          ? h('button', {
            type: 'button', class: 'text-btn danger small',
            onclick: async () => {
              if (await deps.confirmDialog(`清空当前页的全部 ${page.bubbles.length} 个气泡？`, '清空气泡')) {
                page.bubbles = [];
                st.selBubbleId = null;
                paintAll();
              }
            },
          }, '清空本页全部气泡')
          : null),
      h('div', { class: 'cm-sec' },
        h('div', { class: 'cm-sec-hd' }, h('b', {}, '版面与边框')),
        h('div', { class: 'field' }, h('label', {}, '画幅尺寸'),
          h('select', {
            class: 'mini-select',
            onchange: (e) => { page.presetId = e.target.value; paintCenter(); },
          }, CANVAS_PRESETS.map((p) => h('option', { value: p.id, selected: page.presetId === p.id }, `${p.label} (${p.w}×${p.h})`)))),
        h('div', { class: 'field' }, h('label', {}, '格间距'), makeRange(0, 44, 2, () => st.gutter, (v) => { st.gutter = v; }, (v) => `${v}px`)),
        h('div', { class: 'field' }, h('label', {}, '页边距'), makeRange(0, 64, 2, () => st.pad, (v) => { st.pad = v; }, (v) => `${v}px`)),
        h('div', { class: 'field' }, h('label', {}, '黑边粗细'), makeRange(0, 12, 1, () => st.border, (v) => { st.border = v; }, (v) => `${v}px`)),
        h('div', { class: 'field' }, h('label', {}, '纸张底色'), swatches(BG_SWATCHES, st.bg, (c) => { st.bg = c; })),
        h('div', { class: 'field' }, h('label', {}, '边框颜色'), swatches(BORDER_SWATCHES, st.borderColor, (c) => { st.borderColor = c; })),
        h('div', { class: 'field' }, h('label', {}, '序号角标'), segBtns([['none', '无'], ['rtl', '右→左'], ['ltr', '左→右']], st.orderTag, (v) => { st.orderTag = v; }))),
      h('div', { class: 'cm-sec' },
        h('div', { class: 'cm-sec-hd' }, h('b', {}, '纯净导出'), h('span', { class: 'faint small' }, '自动去隐写')),
        segBtns(EXPORT_FORMATS.map(([id, l]) => [id, l]), st.format, (v) => { st.format = v; }),
        h('div', { class: 'cm-exp-btns' },
          h('button', { class: 'btn primary small', type: 'button', onclick: () => exportCurrentPage('download') }, icon('download', 13), curTpl(page).dynamic ? '导出条漫' : '导出本页'),
          st.pages.length > 1
            ? h('button', { class: 'btn small', type: 'button', onclick: () => exportAllPagesZip() }, icon('layers', 13), `全部 ${st.pages.length} 页 ZIP`)
            : null,
          h('button', { class: 'btn ghost small', type: 'button', onclick: () => exportCurrentPage('copy') }, icon('copy', 13), '复制'),
          h('button', { class: 'btn ghost small', type: 'button', onclick: (e) => exportCurrentPage('gallery', e.currentTarget) }, icon('star', 13), '存图库'))),
    );
  }

  function pickLocalFiles(multiple = false, onPicked = null) {
    const inp = h('input', { type: 'file', accept: 'image/*', multiple });
    inp.onchange = async () => {
      const files = [...inp.files].filter((f) => f.type.startsWith('image/'));
      if (!files.length) return;
      if (onPicked) onPicked(files);
    };
    inp.click();
  }

  function renderBubbleBar(b, page) {
    const txtIn = h('input', {
      type: 'text', class: 'cm-bub-input', value: b.text,
      placeholder: '输入台词（\\n 或 空格 换行）…',
      oninput: (e) => { b.text = e.target.value.replace(/\\n/g, '\n'); ui.redrawStage?.(); },
    });
    ui.bubbleInput = txtIn;

    const styleSel = h('select', {
      class: 'mini-select', title: '气泡样式（12 种）',
      onchange: (e) => {
        b.style = e.target.value;
        if (STYLE_NO_TAIL.has(b.style)) { b.tailX = null; b.tailY = null; }
        else if (b.tailX == null) { b.tailX = clamp(b.x - b.w * 0.45, 0.03, 0.97); b.tailY = clamp(b.y + b.h * 0.65, 0.03, 0.97); }
        if (b.style === 'sfx') { b.color = '#e63946'; b.stroke = '#ffffff'; }
        else if (b.style === 'caption' && b.bg === '#ffffff') { b.bg = '#fff6d8'; }
        else if (b.style === 'cloud_rect' && b.bg === '#ffffff') { b.bg = '#fff0f7'; }
        ui.selBar?.replaceChildren(renderSelBar(page, curTpl(page)));
        ui.redrawStage?.();
      },
    }, BUBBLE_STYLES.map(([id, label]) => h('option', { value: id, selected: b.style === id }, label)));

    const themeSel = h('select', {
      class: 'mini-select', title: '配色主题',
      onchange: (e) => {
        const th = BUBBLE_THEMES.find((x) => x.id === e.target.value);
        if (th) { b.bg = th.bg; b.color = th.color; b.stroke = th.stroke; ui.redrawStage?.(); }
      },
    }, BUBBLE_THEMES.map((th) => h('option', { value: th.id, selected: th.bg === b.bg && th.color === b.color }, th.label)));

    const supportsTail = !STYLE_NO_TAIL.has(b.style);
    const hasTail = supportsTail && b.tailX != null && b.tailY != null;

    return h('div', { class: 'cm-sel-bar cm-bub-bar' },
      h('span', { class: 'cm-sel-tag bub' }, '气泡'),
      txtIn,
      styleSel,
      h('button', {
        type: 'button', class: `btn small ${b.vertical ? 'primary' : 'ghost'}`, title: '切换日漫竖排 / 横排',
        onclick: () => {
          b.vertical = !b.vertical;
          if (b.vertical && b.w > b.h * 1.15) [b.w, b.h] = [clamp(b.h * 1.1, 0.08, 0.6), clamp(b.w * 0.9, 0.08, 0.7)];
          else if (!b.vertical && b.h > b.w * 1.15) [b.w, b.h] = [clamp(b.h * 0.95, 0.1, 0.75), clamp(b.w * 1.1, 0.06, 0.5)];
          ui.selBar?.replaceChildren(renderSelBar(page, curTpl(page)));
          ui.redrawStage?.();
        },
      }, b.vertical ? '竖排' : '横排'),
      themeSel,
      h('div', { class: 'cm-zoom-wrap compact' },
        h('span', { class: 'faint small' }, '字号'),
        makeRange(0, 64, 2, () => b.fontSize || 0, (v) => { b.fontSize = v; }, (v) => (v ? `${v}` : '自动'), () => ui.redrawStage?.())),
      h('div', { class: 'cm-zoom-wrap compact', title: '拖动上方琥珀色圆点或此滑块旋转气泡（点「旋转」复位 0°）' },
        h('button', {
          type: 'button', class: 'text-btn small', title: '点击复位旋转角度为 0°',
          onclick: () => { b.rotation = 0; ui.selBar?.replaceChildren(renderSelBar(page, curTpl(page))); ui.redrawStage?.(); },
        }, '旋转'),
        makeRange(-180, 180, 1, () => b.rotation || 0, (v) => { b.rotation = v; }, (v) => `${v}°`, () => ui.redrawStage?.())),
      supportsTail
        ? h('button', {
          type: 'button', class: `btn small ${hasTail ? 'ghost' : 'dashed'}`, title: '拖动绿点调整尾巴指向',
          onclick: () => {
            if (hasTail) { b.tailX = null; b.tailY = null; }
            else { b.tailX = clamp(b.x - b.w * 0.45, 0.03, 0.97); b.tailY = clamp(b.y + b.h * 0.65, 0.03, 0.97); }
            ui.selBar?.replaceChildren(renderSelBar(page, curTpl(page)));
            ui.redrawStage?.();
          },
        }, hasTail ? '去尾巴' : '加尾巴')
        : null,
      h('button', {
        type: 'button', class: 'btn small ghost danger', title: '删除这个气泡',
        onclick: () => deleteSelectedBubble(page),
      }, icon('trash', 13)),
      h('button', {
        type: 'button', class: 'btn small ghost', title: '返回分镜格编辑',
        onclick: () => { st.selBubbleId = null; paintCenter(); },
      }, '完成'));
  }

  function renderSelBar(page, tpl) {
    ui.bubbleInput = null;
    const bub = selBubble(page);
    if (bub) return renderBubbleBar(bub, page);

    const slot = page.panels[st.selIdx];
    if (!slot) return h('div', { class: 'cm-sel-bar' });

    const box = panelPixelBox(page, st.selIdx);
    const sug = suggestNaiSize(box.w, box.h);

    const commonRight = [
      h('button', {
        class: 'btn small ghost', type: 'button', title: '在当前格添加一个对白气泡',
        onclick: () => addBubbleToPanel('speech', st.selIdx),
      }, '+ 气泡'),
      tpl.dynamic ? h('button', { class: 'btn small ghost', type: 'button', title: '上移此格', disabled: st.selIdx === 0, onclick: () => moveStripPanel(st.selIdx, -1) }, icon('up', 13)) : null,
      tpl.dynamic ? h('button', { class: 'btn small ghost', type: 'button', title: '下移此格', disabled: st.selIdx >= page.panels.length - 1, onclick: () => moveStripPanel(st.selIdx, 1) }, icon('down', 13)) : null,
      tpl.dynamic ? h('button', { class: 'btn small ghost danger', type: 'button', title: '删除此格', disabled: page.panels.length <= 1, onclick: () => removeStripPanel(st.selIdx) }, icon('trash', 13)) : null,
    ].filter(Boolean);

    if (!slot.img) {
      return h('div', { class: 'cm-sel-bar' },
        h('span', { class: 'cm-sel-tag' }, `格 ${st.selIdx + 1}（空）`),
        h('span', { class: 'faint small mono' }, `建议 ${sug.width}×${sug.height}`),
        h('button', {
          class: 'btn small ghost', type: 'button',
          onclick: () => pickLocalFiles(false, (files) => void fillSlot(st.selIdx, files[0], { name: files[0].name })),
        }, icon('upload', 13), '本地选图'),
        h('button', {
          class: 'btn small', type: 'button', title: `切换到创作页并将画布设为 ${sug.width}×${sug.height}`,
          onclick: () => deps.applyPanelRatio(sug.width, sug.height),
        }, icon('wand', 13), '按此比例去画图'),
        h('span', { class: 'grow' }),
        ...commonRight);
    }

    const swapping = st.swapFrom === st.selIdx;
    const isContain = slot.fit === 'contain';
    return h('div', { class: 'cm-sel-bar' },
      h('span', { class: 'cm-sel-tag' }, `格 ${st.selIdx + 1}`),
      h('button', {
        class: `btn small ${isContain ? 'primary' : 'ghost'}`, type: 'button',
        title: isContain ? '当前完整无裁剪显示，点此切换回铺满填格' : '铺满填格（可拖拽调构图）；点此切换为完整无裁剪显示',
        onclick: () => {
          slot.fit = isContain ? 'cover' : 'contain';
          slot.panX = 0;
          slot.panY = isContain ? smartDefaultPanY(slot.img.width, slot.img.height, box.w, box.h) : 0;
          slot.zoom = 1;
          ui.selBar?.replaceChildren(renderSelBar(page, tpl));
          ui.redrawStage?.();
        },
      }, isContain ? '完整显示' : '铺满裁剪'),
      h('div', { class: 'cm-zoom-wrap' },
        h('span', { class: 'faint small' }, '缩放'),
        makeRange(1, 3.5, 0.05, () => slot.zoom, (v) => { slot.zoom = v; }, (v) => `${v.toFixed(2)}×`, () => ui.redrawStage?.())),
      tpl.dynamic
        ? h('select', {
          class: 'mini-select', title: '这一格的画面比例',
          onchange: (e) => { slot.aspect = e.target.value; paintCenter(); },
        }, STRIP_ASPECTS.map(([v, l]) => h('option', { value: v, selected: (slot.aspect || 'auto') === v }, l)))
        : null,
      h('button', { class: 'btn small ghost', type: 'button', title: '水平翻转', onclick: () => { slot.flipX = !slot.flipX; ui.redrawStage?.(); } }, icon('swap', 13), '翻转'),
      h('button', {
        class: 'btn small ghost', type: 'button', title: '位置与缩放复位（自动护脸取景）',
        onclick: () => {
          slot.panX = 0;
          slot.panY = slot.fit === 'contain' ? 0 : smartDefaultPanY(slot.img.width, slot.img.height, box.w, box.h);
          slot.zoom = 1;
          slot.flipX = false;
          ui.selBar?.replaceChildren(renderSelBar(page, tpl));
          ui.redrawStage?.();
        },
      }, icon('reuse', 13), '复位'),
      h('button', {
        class: `btn small ${swapping ? 'primary' : 'ghost'}`, type: 'button',
        title: swapping ? '请点击要互换的目标分镜格' : '与本页另一格互换图片',
        onclick: () => { st.swapFrom = swapping ? -1 : st.selIdx; paintCenter(); },
      }, swapping ? '点目标格互换…' : '互换'),
      h('button', {
        class: 'btn small ghost danger', type: 'button', title: '清空此格',
        onclick: () => { releaseImg(slot.img); slot.img = null; slot.panX = 0; slot.panY = 0; slot.zoom = 1; slot.flipX = false; slot.fit = 'cover'; paintAll(); },
      }, icon('x', 13), '清空'),
      h('span', { class: 'grow' }),
      ...commonRight);
  }

  /** 按当前舞台可视尺寸精确计算画布 CSS 像素宽高（彻底杜绝 Grid/Canvas 超屏裁切） */
  function fitCanvasCssSize(stage, canvas) {
    if (!stage || !canvas || !canvas.width || !canvas.height) return;
    const availW = Math.max(160, stage.clientWidth - 28);
    const availH = Math.max(160, stage.clientHeight - 28);
    const fitScale = Math.min(availW / canvas.width, availH / canvas.height);
    const finalScale = st.viewZoom === 'fit' ? fitScale : fitScale * Number(st.viewZoom || 1);
    const cssW = Math.max(120, Math.floor(canvas.width * finalScale));
    const cssH = Math.max(120, Math.floor(canvas.height * finalScale));
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    stage.classList.toggle('zoomed', cssH > availH + 4 || cssW > availW + 4);
  }

  function buildFixedStage(page) {
    const preset = presetById(page.presetId);
    const scale = Math.min(1, 1100 / Math.max(preset.w, preset.h));
    const canvas = h('canvas', { class: 'cm-canvas' });
    const stage = h('div', { class: 'cm-stage' }, canvas);
    ui.canvas = canvas;
    let polys = [];
    let drag = null;

    const redraw = async () => {
      const r = await drawFixedPage(canvas, page, scale, { interactive: true, visionMarkers: false });
      polys = r.polys;
      fitCanvasCssSize(stage, canvas);
    };
    ui.redrawStage = () => { void redraw(); };
    void redraw();

    ui.resizeObs?.disconnect();
    if (typeof ResizeObserver !== 'undefined') {
      ui.resizeObs = new ResizeObserver(() => fitCanvasCssSize(stage, canvas));
      ui.resizeObs.observe(stage);
    }

    const canvasCoords = (e) => {
      const r = canvas.getBoundingClientRect();
      return [
        ((e.clientX - r.left) / Math.max(1, r.width)) * canvas.width,
        ((e.clientY - r.top) / Math.max(1, r.height)) * canvas.height,
        r,
      ];
    };

    const hitPanelAt = (cx, cy) => polys.find((p) => pointInPoly(cx, cy, p.poly)) || null;

    canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const [cx, cy, rect] = canvasCoords(e);

      // 1) 优先检测是否点中了矢量对白气泡（尾巴手柄 / 四角缩放手柄 / 气泡本体）
      const bHit = hitTestBubbles(cx, cy, page.bubbles, canvas.width, canvas.height, st.selBubbleId, 13);
      if (bHit) {
        const b = bHit.bubble;
        st.selBubbleId = b.id;
        st.swapFrom = -1;
        canvas.setPointerCapture(e.pointerId);
        drag = {
          kind: 'bubble',
          part: bHit.part,
          bubble: b,
          startCx: cx,
          startCy: cy,
          x0: b.x, y0: b.y, w0: b.w, h0: b.h, tx0: b.tailX, ty0: b.tailY,
        };
        ui.selBar?.replaceChildren(renderSelBar(page, curTpl(page)));
        void redraw();
        return;
      }

      // 2) 没点中气泡则回到分镜格选择与平移
      const hadBubble = !!st.selBubbleId;
      st.selBubbleId = null;
      const hit = hitPanelAt(cx, cy);
      if (!hit) {
        if (hadBubble) { ui.selBar?.replaceChildren(renderSelBar(page, curTpl(page))); void redraw(); }
        return;
      }
      if (st.swapFrom >= 0 && st.swapFrom !== hit.idx) {
        swapSlots(st.swapFrom, hit.idx);
        return;
      }
      st.selIdx = hit.idx;
      const slot = page.panels[hit.idx];
      if (slot?.img) {
        canvas.setPointerCapture(e.pointerId);
        drag = {
          kind: 'panel',
          idx: hit.idx,
          box: hit.box,
          startX: e.clientX,
          startY: e.clientY,
          panX0: slot.panX,
          panY0: slot.panY,
          rect,
        };
      }
      ui.selBar?.replaceChildren(renderSelBar(page, curTpl(page)));
      void redraw();
    });

    canvas.addEventListener('dblclick', (e) => {
      const [cx, cy] = canvasCoords(e);
      const bHit = hitTestBubbles(cx, cy, page.bubbles, canvas.width, canvas.height, st.selBubbleId, 13);
      if (bHit) {
        st.selBubbleId = bHit.bubble.id;
        ui.selBar?.replaceChildren(renderSelBar(page, curTpl(page)));
        ui.bubbleInput?.focus();
        ui.bubbleInput?.select();
      }
    });

    canvas.addEventListener('pointermove', async (e) => {
      const [cx, cy] = canvasCoords(e);
      if (!drag) {
        const bHit = hitTestBubbles(cx, cy, page.bubbles, canvas.width, canvas.height, st.selBubbleId, 13);
        if (bHit) {
          canvas.style.cursor = bHit.part === 'body' ? 'move' : (bHit.part === 'tail' ? 'crosshair' : (bHit.part === 'rotate' ? 'grab' : (bHit.part === 'nw' || bHit.part === 'se' ? 'nwse-resize' : 'nesw-resize')));
        } else {
          canvas.style.cursor = 'grab';
        }
        return;
      }

      if (drag.kind === 'bubble') {
        const b = drag.bubble;
        const dnx = (cx - drag.startCx) / canvas.width;
        const dny = (cy - drag.startCy) / canvas.height;
        if (drag.part === 'body') {
          b.x = +clamp(drag.x0 + dnx, 0.03, 0.97).toFixed(4);
          b.y = +clamp(drag.y0 + dny, 0.03, 0.97).toFixed(4);
          if (drag.tx0 != null && drag.ty0 != null) {
            b.tailX = +clamp(drag.tx0 + dnx, 0.01, 0.99).toFixed(4);
            b.tailY = +clamp(drag.ty0 + dny, 0.01, 0.99).toFixed(4);
          }
        } else if (drag.part === 'tail') {
          b.tailX = +clamp(cx / canvas.width, 0.01, 0.99).toFixed(4);
          b.tailY = +clamp(cy / canvas.height, 0.01, 0.99).toFixed(4);
        } else if (drag.part === 'rotate') {
          const bcx = b.x * canvas.width;
          const bcy = b.y * canvas.height;
          let deg = Math.round((Math.atan2(cy - bcy, cx - bcx) * 180) / Math.PI + 90);
          if (deg > 180) deg -= 360;
          if (deg < -180) deg += 360;
          if (Math.abs(deg) <= 3) deg = 0;
          b.rotation = clamp(deg, -180, 180);
        } else {
          const rad = ((b.rotation || 0) * Math.PI) / 180;
          const dpx = cx - drag.startCx;
          const dpy = cy - drag.startCy;
          const ldx = dpx * Math.cos(rad) + dpy * Math.sin(rad);
          const ldy = -dpx * Math.sin(rad) + dpy * Math.cos(rad);
          const sx = drag.part.includes('e') ? 1 : -1;
          const sy = drag.part.includes('s') ? 1 : -1;
          b.w = +clamp(drag.w0 + (ldx / canvas.width) * 2 * sx, 0.05, 0.90).toFixed(4);
          b.h = +clamp(drag.h0 + (ldy / canvas.height) * 2 * sy, 0.04, 0.90).toFixed(4);
        }
        void redraw();
        return;
      }

      const slot = page.panels[drag.idx];
      if (!slot?.img) return;
      const bmp = await getBitmap(slot.img.blob);
      const tf = computeCoverTransform(bmp.width, bmp.height, drag.box.w, drag.box.h, 0, 0, slot.zoom, slot.fit || 'cover');
      const scaleX = canvas.width / Math.max(1, drag.rect.width);
      const scaleY = canvas.height / Math.max(1, drag.rect.height);
      const dx = (e.clientX - drag.startX) * scaleX * (slot.flipX ? -1 : 1);
      const dy = (e.clientY - drag.startY) * scaleY;
      if (tf.maxX > 1) slot.panX = clamp(drag.panX0 + dx / tf.maxX, -1, 1);
      if (tf.maxY > 1) slot.panY = clamp(drag.panY0 + dy / tf.maxY, -1, 1);
      void redraw();
    });

    const endDrag = () => {
      const wasRot = drag?.kind === 'bubble' && drag.part === 'rotate';
      drag = null;
      if (wasRot) ui.selBar?.replaceChildren(renderSelBar(page, curTpl(page)));
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);

    canvas.addEventListener('wheel', (e) => {
      const [cx, cy] = canvasCoords(e);
      if (hitTestBubbles(cx, cy, page.bubbles, canvas.width, canvas.height, st.selBubbleId, 13)) return;
      const hit = hitPanelAt(cx, cy);
      if (!hit) return;
      const slot = page.panels[hit.idx];
      if (!slot?.img) return;
      e.preventDefault();
      st.selBubbleId = null;
      st.selIdx = hit.idx;
      slot.zoom = +clamp((slot.zoom || 1) + (e.deltaY < 0 ? 0.12 : -0.12), 1, 3.5).toFixed(2);
      ui.selBar?.replaceChildren(renderSelBar(page, curTpl(page)));
      void redraw();
    }, { passive: false });

    canvas.addEventListener('dragover', (e) => { e.preventDefault(); canvas.classList.add('over'); });
    canvas.addEventListener('dragleave', () => canvas.classList.remove('over'));
    canvas.addEventListener('drop', async (e) => {
      e.preventDefault();
      canvas.classList.remove('over');
      const [cx, cy] = canvasCoords(e);
      const hit = hitPanelAt(cx, cy);
      const targetIdx = hit ? hit.idx : st.selIdx;
      await handleDropOntoSlot(e, targetIdx);
    });

    return stage;
  }

  function buildStripStage(page) {
    ui.resizeObs?.disconnect();
    const list = h('div', {
      class: 'cm-strip-list',
      style: { background: st.bg, padding: `${Math.round(st.pad * 0.5)}px`, gap: `${Math.round(st.gutter * 0.6)}px` },
    });
    const imgEls = new Map();
    const ovDrawers = new Map();

    for (let i = 0; i < page.panels.length; i++) {
      const slot = page.panels[i];
      const innerW = 540;
      const ph = stripPanelHeight(slot, innerW);
      const cell = h('div', {
        class: `cm-strip-cell${i === st.selIdx && !st.selBubbleId ? ' on' : ''}${i === st.swapFrom ? ' swap' : ''}`,
        style: {
          aspectRatio: `${innerW} / ${ph}`,
          border: st.border ? `${Math.max(1, Math.round(st.border * 0.6))}px solid ${st.borderColor}` : 'none',
        },
      });

      let imgEl = null;
      if (slot.img) {
        const posX = 50 - slot.panX * 50;
        const posY = 50 - slot.panY * 50;
        imgEl = h('img', {
          src: slot.img.url, alt: '', draggable: 'false',
          style: {
            objectFit: slot.fit === 'contain' ? 'contain' : 'cover',
            objectPosition: `${posX}% ${posY}%`,
            transform: `scale(${slot.flipX ? -slot.zoom : slot.zoom}, ${slot.zoom})`,
          },
        });
        imgEls.set(i, imgEl);
        cell.append(imgEl);
      } else {
        cell.append(h('div', { class: 'cm-strip-empty' }, h('b', {}, `第 ${i + 1} 格`), h('small', {}, '点击右侧图片或拖入')));
      }

      // 每格独立矢量气泡叠加层（与导出坐标完全一致）
      const ov = h('canvas', { class: 'cm-strip-ov', width: innerW, height: ph });
      const drawOv = () => {
        const g = ov.getContext('2d');
        g.clearRect(0, 0, ov.width, ov.height);
        for (const b of page.bubbles.filter((x) => x.panelIdx === i)) {
          drawBubble(g, b, ov.width, ov.height, { selected: b.id === st.selBubbleId, interactive: true, refWidth: 1080 });
        }
      };
      ovDrawers.set(i, drawOv);
      drawOv();
      cell.append(ov, h('span', { class: 'cm-strip-num' }, `${i + 1}`));

      let drag = null;
      const ovCoords = (e) => {
        const r = cell.getBoundingClientRect();
        return [
          ((e.clientX - r.left) / Math.max(1, r.width)) * ov.width,
          ((e.clientY - r.top) / Math.max(1, r.height)) * ov.height,
          r,
        ];
      };

      cell.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const [ox, oy, r] = ovCoords(e);
        const panelBubs = page.bubbles.filter((x) => x.panelIdx === i);
        const bHit = hitTestBubbles(ox, oy, panelBubs, ov.width, ov.height, st.selBubbleId, 14);
        if (bHit) {
          const b = bHit.bubble;
          st.selIdx = i;
          st.selBubbleId = b.id;
          st.swapFrom = -1;
          cell.setPointerCapture(e.pointerId);
          drag = { kind: 'bubble', part: bHit.part, bubble: b, ox0: ox, oy0: oy, x0: b.x, y0: b.y, w0: b.w, h0: b.h, tx0: b.tailX, ty0: b.tailY };
          ui.selBar?.replaceChildren(renderSelBar(page, curTpl(page)));
          for (const fn of ovDrawers.values()) fn();
          return;
        }
        if (st.swapFrom >= 0 && st.swapFrom !== i) { swapSlots(st.swapFrom, i); return; }
        st.selIdx = i;
        st.selBubbleId = null;
        for (const el of list.children) el.classList.remove('on');
        cell.classList.add('on');
        ui.selBar?.replaceChildren(renderSelBar(page, curTpl(page)));
        for (const fn of ovDrawers.values()) fn();
        if (slot.img && imgEl) {
          cell.setPointerCapture(e.pointerId);
          drag = { kind: 'panel', x: e.clientX, y: e.clientY, px: slot.panX, py: slot.panY, r };
        }
      });

      cell.addEventListener('pointermove', (e) => {
        if (!drag) return;
        if (drag.kind === 'bubble') {
          const [ox, oy] = ovCoords(e);
          const b = drag.bubble;
          const dnx = (ox - drag.ox0) / ov.width;
          const dny = (oy - drag.oy0) / ov.height;
          if (drag.part === 'body') {
            b.x = +clamp(drag.x0 + dnx, 0.04, 0.96).toFixed(4);
            b.y = +clamp(drag.y0 + dny, 0.04, 0.96).toFixed(4);
            if (drag.tx0 != null && drag.ty0 != null) {
              b.tailX = +clamp(drag.tx0 + dnx, 0.01, 0.99).toFixed(4);
              b.tailY = +clamp(drag.ty0 + dny, 0.01, 0.99).toFixed(4);
            }
          } else if (drag.part === 'tail') {
            b.tailX = +clamp(ox / ov.width, 0.01, 0.99).toFixed(4);
            b.tailY = +clamp(oy / ov.height, 0.01, 0.99).toFixed(4);
          } else if (drag.part === 'rotate') {
            const bcx = b.x * ov.width;
            const bcy = b.y * ov.height;
            let deg = Math.round((Math.atan2(oy - bcy, ox - bcx) * 180) / Math.PI + 90);
            if (deg > 180) deg -= 360;
            if (deg < -180) deg += 360;
            if (Math.abs(deg) <= 3) deg = 0;
            b.rotation = clamp(deg, -180, 180);
          } else {
            const rad = ((b.rotation || 0) * Math.PI) / 180;
            const dpx = ox - drag.ox0;
            const dpy = oy - drag.oy0;
            const ldx = dpx * Math.cos(rad) + dpy * Math.sin(rad);
            const ldy = -dpx * Math.sin(rad) + dpy * Math.cos(rad);
            const sx = drag.part.includes('e') ? 1 : -1;
            const sy = drag.part.includes('s') ? 1 : -1;
            b.w = +clamp(drag.w0 + (ldx / ov.width) * 2 * sx, 0.06, 0.90).toFixed(4);
            b.h = +clamp(drag.h0 + (ldy / ov.height) * 2 * sy, 0.05, 0.90).toFixed(4);
          }
          drawOv();
          return;
        }
        const dx = (e.clientX - drag.x) / Math.max(80, drag.r.width * 0.6) * (slot.flipX ? -1 : 1);
        const dy = (e.clientY - drag.y) / Math.max(80, drag.r.height * 0.6);
        slot.panX = clamp(drag.px + dx, -1, 1);
        slot.panY = clamp(drag.py + dy, -1, 1);
        imgEl.style.objectPosition = `${50 - slot.panX * 50}% ${50 - slot.panY * 50}%`;
      });

      cell.addEventListener('pointerup', () => {
        const wasRot = drag?.kind === 'bubble' && drag.part === 'rotate';
        drag = null;
        if (wasRot) ui.selBar?.replaceChildren(renderSelBar(page, curTpl(page)));
      });
      cell.addEventListener('pointercancel', () => { drag = null; });
      cell.addEventListener('dblclick', (e) => {
        const [ox, oy] = ovCoords(e);
        const bHit = hitTestBubbles(ox, oy, page.bubbles.filter((x) => x.panelIdx === i), ov.width, ov.height, st.selBubbleId, 14);
        if (bHit) {
          st.selBubbleId = bHit.bubble.id;
          ui.selBar?.replaceChildren(renderSelBar(page, curTpl(page)));
          ui.bubbleInput?.focus();
          ui.bubbleInput?.select();
        }
      });
      cell.addEventListener('wheel', (e) => {
        if (!e.ctrlKey && !e.shiftKey) return;
        e.preventDefault();
        slot.zoom = +clamp((slot.zoom || 1) + (e.deltaY < 0 ? 0.12 : -0.12), 1, 3.5).toFixed(2);
        if (imgEl) imgEl.style.transform = `scale(${slot.flipX ? -slot.zoom : slot.zoom}, ${slot.zoom})`;
      }, { passive: false });
      cell.addEventListener('dragover', (e) => { e.preventDefault(); cell.classList.add('over'); });
      cell.addEventListener('dragleave', () => cell.classList.remove('over'));
      cell.addEventListener('drop', async (e) => {
        e.preventDefault();
        cell.classList.remove('over');
        await handleDropOntoSlot(e, i);
      });
      list.append(cell);
    }

    const addMore = h('button', {
      class: 'btn dashed block cm-strip-add', type: 'button',
      disabled: page.panels.length >= MAX_COMIC_IMAGES,
      onclick: () => addStripPanel(),
    }, icon('plus', 14), page.panels.length >= MAX_COMIC_IMAGES ? `已达上限 ${MAX_COMIC_IMAGES} 格` : `追加一格（当前 ${page.panels.length} / ${MAX_COMIC_IMAGES} 格）`);

    ui.redrawStage = () => {
      const slot = page.panels[st.selIdx];
      const imgEl = imgEls.get(st.selIdx);
      if (slot && imgEl) {
        imgEl.style.objectFit = slot.fit === 'contain' ? 'contain' : 'cover';
        imgEl.style.objectPosition = `${50 - slot.panX * 50}% ${50 - slot.panY * 50}%`;
        imgEl.style.transform = `scale(${slot.flipX ? -slot.zoom : slot.zoom}, ${slot.zoom})`;
      }
      for (const fn of ovDrawers.values()) fn();
    };

    return h('div', { class: 'cm-stage strip' }, list, addMore);
  }

  function paintCenter() {
    if (!ui.center) return;
    const prevScroll = ui.center.querySelector('.cm-stage.strip')?.scrollTop || 0;
    const page = curPage();
    const tpl = curTpl(page);
    const total = totalImages();
    const zoomLbl = st.viewZoom === 'fit' ? '适应' : `${Math.round(Number(st.viewZoom) * 100)}%`;

    const viewControls = !tpl.dynamic
      ? h('div', { class: 'cm-vzoom' },
        h('button', {
          class: 'icon-btn', type: 'button', title: '缩小画布预览',
          onclick: () => {
            const cur = st.viewZoom === 'fit' ? 1 : Number(st.viewZoom);
            st.viewZoom = Math.max(0.6, +(cur - 0.2).toFixed(2));
            paintCenter();
          },
        }, icon('minus', 12)),
        h('button', {
          class: `btn small ${st.viewZoom === 'fit' ? 'primary' : 'ghost'}`, type: 'button', title: '整页完整适应窗口',
          onclick: () => { st.viewZoom = st.viewZoom === 'fit' ? 1.35 : 'fit'; paintCenter(); },
        }, zoomLbl),
        h('button', {
          class: 'icon-btn', type: 'button', title: '放大画布细节（放大后可上下滑动）',
          onclick: () => {
            const cur = st.viewZoom === 'fit' ? 1 : Number(st.viewZoom);
            st.viewZoom = Math.min(2.4, +(cur + 0.25).toFixed(2));
            paintCenter();
          },
        }, icon('plus', 12)))
      : null;

    const pageBar = h('div', { class: 'cm-pagebar' },
      h('div', { class: 'cm-pages' },
        st.pages.map((p, i) => h('button', {
          type: 'button', class: `cm-pg${i === st.pageIdx ? ' on' : ''}`,
          onclick: () => { st.pageIdx = i; st.selIdx = 0; st.selBubbleId = null; st.swapFrom = -1; paintAll(); },
        }, `P${i + 1}`, h('small', {}, `${p.panels.filter((s) => s.img).length}/${p.panels.length}`))),
        !tpl.dynamic
          ? h('button', { class: 'btn small ghost', type: 'button', title: '新增一页继续排版（支持多页合并最多 60 张图）', onclick: () => addPage() }, icon('plus', 13), '加一页')
          : null),
      h('div', { class: 'cm-page-acts' },
        viewControls,
        h('button', {
          class: 'btn small primary', type: 'button', disabled: st.aiBusy, title: '让视觉大模型看本页分镜自动生成对白气泡',
          onclick: openAiDialogueModal,
        }, icon('sparkles', 13), st.aiBusy ? '填词中…' : 'AI 写台词'),
        h('span', { class: `cm-quota mono${total >= MAX_COMIC_IMAGES ? ' full' : ''}` }, `${total} / ${MAX_COMIC_IMAGES} 图`),
        !tpl.dynamic ? h('button', { class: 'icon-btn', type: 'button', title: '复制当前页', onclick: () => duplicatePage() }, icon('copy', 14)) : null,
        h('button', { class: 'icon-btn', type: 'button', title: st.pages.length > 1 ? '删除当前页' : '清空本页图片与气泡', onclick: () => void deletePage(false) }, icon('trash', 14))));

    ui.selBar = h('div', { class: 'cm-sel-wrap' }, renderSelBar(page, tpl));
    const stage = tpl.dynamic ? buildStripStage(page) : buildFixedStage(page);
    ui.center.replaceChildren(pageBar, ui.selBar, stage);
    if (tpl.dynamic && prevScroll > 0) stage.scrollTop = prevScroll;
  }

  // ---------- 右侧素材抽屉 ----------

  async function ensureGallery() {
    if (st.galleryLoaded || st.galleryLoading) return;
    st.galleryLoading = true;
    paintRight();
    try {
      const r = await api.galleryList();
      st.galleryItems = r.items || [];
      st.galleryLoaded = true;
    } catch (e) {
      toast(`云端图库载入失败：${e.message}`, 'error');
    } finally {
      st.galleryLoading = false;
      paintRight();
    }
  }

  async function galleryThumbUrl(item) {
    if (galleryThumbs.has(item.id)) return galleryThumbs.get(item.id);
    const blob = await api.galleryFile(item.id, true);
    const url = URL.createObjectURL(blob);
    galleryThumbs.set(item.id, url);
    return url;
  }

  async function handleDropOntoSlot(e, slotIdx) {
    const histId = e.dataTransfer?.getData('text/x-comic-hist');
    if (histId) {
      const rec = deps.getHistory().find((r) => r.id === histId);
      if (rec) await fillSlot(slotIdx, rec.blob, { width: rec.width, height: rec.height });
      return;
    }
    const galId = e.dataTransfer?.getData('text/x-comic-gal');
    if (galId) {
      const item = st.galleryItems.find((x) => x.id === galId);
      if (item) {
        try {
          const blob = await api.galleryFile(item.id, false);
          await fillSlot(slotIdx, blob, { width: item.width, height: item.height });
        } catch (err) { toast(`拉取图库原图失败：${err.message}`, 'error'); }
      }
      return;
    }
    const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (files.length === 1) await fillSlot(slotIdx, files[0], { name: files[0].name });
    else if (files.length > 1) await bulkFillBlobs(files.map((f) => ({ blob: f, name: f.name })));
  }

  function paintRight() {
    if (!ui.right) return;
    const isHist = st.assetTab === 'history';

    const searchIn = h('input', {
      type: 'search', value: st.assetQuery, placeholder: isHist ? '搜历史提示词、种子…' : '搜图库提示词…', spellcheck: 'false',
      oninput: (e) => { st.assetQuery = e.target.value; paintAssetGrid(); },
    });

    const grid = h('div', { class: 'cm-assets' });

    const paintAssetGrid = () => {
      const query = st.assetQuery.trim().toLowerCase();
      if (isHist) {
        const all = N.filterHistory(deps.getHistory(), query, 'all').slice(0, 120);
        if (!all.length) {
          grid.replaceChildren(h('div', { class: 'faint small cm-empty' }, '暂无匹配的本地历史图'));
          return;
        }
        grid.replaceChildren(...all.map((rec) => {
          const url = deps.thumbUrl(rec);
          const el = h('button', {
            type: 'button', class: 'cm-asset', draggable: 'true',
            title: `${rec.width}×${rec.height} · 点击填入当前选中分镜格（或拖拽到任意格）\n${(rec.params?.prompt || '').slice(0, 140)}`,
            onclick: () => void fillSlot(st.selIdx, rec.blob, { width: rec.width, height: rec.height }, true),
          }, h('img', { src: url, alt: '', loading: 'lazy', draggable: 'false' }));
          el.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/x-comic-hist', rec.id); });
          return el;
        }));
      } else {
        if (st.galleryLoading) {
          grid.replaceChildren(h('div', { class: 'faint small cm-empty' }, '正在载入云端图库…'));
          return;
        }
        const all = st.galleryItems.filter((x) => !query || (x.params?.prompt || '').toLowerCase().includes(query)).slice(0, 120);
        if (!all.length) {
          grid.replaceChildren(h('div', { class: 'faint small cm-empty' }, '云端图库里没有匹配的图片'));
          return;
        }
        grid.replaceChildren(...all.map((item) => {
          const img = h('img', { alt: '', loading: 'lazy', draggable: 'false' });
          void galleryThumbUrl(item).then((u) => { img.src = u; }).catch(() => {});
          const el = h('button', {
            type: 'button', class: 'cm-asset', draggable: 'true',
            title: `${item.width || ''}×${item.height || ''} · 点击拉取原图填入当前格`,
            onclick: async () => {
              try {
                const blob = await api.galleryFile(item.id, false);
                await fillSlot(st.selIdx, blob, { width: item.width, height: item.height }, true);
              } catch (e) { toast(`拉取失败：${e.message}`, 'error'); }
            },
          }, img);
          el.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/x-comic-gal', item.id); });
          return el;
        }));
      }
    };

    const batchUploadBtn = h('button', {
      class: 'btn small dashed block', type: 'button', title: `支持一次选择最多 ${MAX_COMIC_IMAGES} 张本地图，按顺序自动填满格子并续页`,
      onclick: () => pickLocalFiles(true, (files) => void bulkFillBlobs(files.map((f) => ({ blob: f, name: f.name })))),
    }, icon('upload', 13), '批量导入本地图（最多 60 张）');

    const batchHistBtn = isHist
      ? h('button', {
        class: 'btn small ghost block', type: 'button',
        title: '把当前筛选出的最近本地历史图按顺序填入空白格子',
        onclick: () => {
          const left = Math.max(0, MAX_COMIC_IMAGES - totalImages());
          const emptyOnPage = curPage().panels.filter((s) => !s.img).length;
          const count = curTpl().dynamic ? Math.min(left, 12) : Math.min(left, emptyOnPage || curPage().panels.length);
          const picks = N.filterHistory(deps.getHistory(), st.assetQuery, 'all').slice(0, count);
          if (!picks.length) return toast('没有可填入的历史图', 'error');
          void bulkFillBlobs(picks.map((r) => ({ blob: r.blob, width: r.width, height: r.height })));
        },
      }, icon('grid', 13), '一键填入近期历史')
      : null;

    paintAssetGrid();
    ui.right.replaceChildren(...[
      h('div', { class: 'cm-sec-hd' }, h('b', {}, '填图素材'), h('span', { class: 'faint small' }, '点击或拖入格中')),
      h('div', { class: 'seg small' },
        h('button', { type: 'button', class: isHist ? 'on' : '', onclick: () => { st.assetTab = 'history'; paintRight(); } }, '本地历史'),
        h('button', { type: 'button', class: !isHist ? 'on' : '', onclick: () => { st.assetTab = 'gallery'; void ensureGallery(); paintRight(); } }, '云端图库')),
      searchIn,
      batchUploadBtn,
      batchHistBtn,
      grid,
    ].filter(Boolean));
  }

  function paintAll() {
    if (!ui.close) return;
    paintLeft();
    paintCenter();
    paintRight();
  }

  function open() {
    const wantPage = !!deps.hasPendingPage?.();
    if (ui.close) {
      const inPage = !!ui.root?.closest('.st-page');
      const inModal = !!ui.root?.closest('.overlay');
      const visible = ui.root?.isConnected && ((inPage && !ui.root.closest('.st-page').hidden) || inModal);
      if (visible && wantPage === inPage) return;
      const prevClose = ui.close;
      ui.close = null;
      prevClose();
    }
    ui.left = h('aside', { class: 'cm-left' });
    ui.center = h('section', { class: 'cm-center' });
    ui.right = h('aside', { class: 'cm-right' });
    ui.root = h('div', { class: 'cm-app' }, ui.left, ui.center, ui.right);
    let myClose = null;
    const opts = {
      title: '漫画分镜排版',
      wide: true,
      cls: 'comic-modal',
      body: ui.root,
      onClose: () => {
        if (ui.close !== myClose) return;
        ui.resizeObs?.disconnect();
        ui.resizeObs = null;
        ui.close = null;
        ui.root = ui.left = ui.center = ui.right = ui.canvas = ui.redrawStage = ui.bubbleInput = null;
        clearBmpCache();
      },
    };
    myClose = deps.openPage?.(opts) || deps.openModal(opts);
    ui.close = myClose;
    paintAll();
  }

  function reset() {
    ui.close?.();
    clearBmpCache();
    for (const u of ownedUrls) URL.revokeObjectURL(u);
    ownedUrls.clear();
    for (const u of galleryThumbs.values()) URL.revokeObjectURL(u);
    galleryThumbs.clear();
    st.pages = [makePage('manga-5-classic')];
    st.pageIdx = 0;
    st.selIdx = 0;
    st.selBubbleId = null;
    st.swapFrom = -1;
    st.viewZoom = 'fit';
    st.galleryItems = [];
    st.galleryLoaded = false;
  }

  // ---------- 给生图助手（Agent）操控漫画工作室的完整 API ----------

  function pageAt(pageIndex) {
    const idx = pageIndex == null ? st.pageIdx : Number(pageIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= st.pages.length) {
      throw new Error(`页码超出范围：当前共有 ${st.pages.length} 页（序号 0~${st.pages.length - 1}）`);
    }
    return { page: st.pages[idx], idx };
  }

  function agentApi() {
    return {
      inspect() {
        return {
          open: !!ui.close,
          current_page: st.pageIdx,
          total_images: totalImages(),
          max_images: MAX_COMIC_IMAGES,
          style: { bg: st.bg, border: st.border, borderColor: st.borderColor, gutter: st.gutter, pad: st.pad, orderTag: st.orderTag },
          templates: COMIC_TEMPLATES.map((t) => ({ id: t.id, name: t.name, cat: t.cat, panels: t.panels.length, dynamic: !!t.dynamic, preset: t.preset })),
          bubble_styles: BUBBLE_STYLES.map(([id, name]) => ({ id, name, has_tail: !STYLE_NO_TAIL.has(id) })),
          pages: st.pages.map((p, pi) => ({
            page_index: pi,
            template_id: p.templateId,
            template_name: templateById(p.templateId).name,
            dynamic: !!templateById(p.templateId).dynamic,
            preset_id: p.presetId,
            panels: p.panels.map((s, si) => {
              const box = panelPixelBox(p, si);
              return {
                index: si,
                filled: !!s.img,
                image_size: s.img ? `${s.img.width}x${s.img.height}` : undefined,
                suggested_nai_size: suggestNaiSize(box.w, box.h),
                fit: s.fit || 'cover',
                zoom: s.zoom,
                panX: +s.panX.toFixed(2),
                panY: +s.panY.toFixed(2),
                flipX: !!s.flipX,
              };
            }),
            bubbles: p.bubbles.map((b) => ({
              id: b.id, panel_index: b.panelIdx, style: b.style, vertical: b.vertical,
              text: b.text, x: b.x, y: b.y, w: b.w, h: b.h, tailX: b.tailX, tailY: b.tailY,
              rotation: b.rotation || 0, fontSize: b.fontSize || 0, bg: b.bg, color: b.color, stroke: b.stroke,
            })),
          })),
        };
      },

      editLayout(a = {}) {
        const act = String(a.action || '');
        if (act === 'open') {
          if (deps.openNav) deps.openNav();
          else open();
          return { ok: true, open: true, current_page: st.pageIdx };
        }
        if (act === 'switch_template') {
          const tpl = COMIC_TEMPLATES.find((t) => t.id === a.template_id);
          if (!tpl) throw new Error(`未知模板 id：${a.template_id}，请先用 inspect_comic 查看可用模板`);
          const { page } = pageAt(a.page_index);
          switchTemplate(tpl.id, page);
          return { ok: true, template_id: tpl.id, panels: page.panels.length };
        }
        if (act === 'add_page') {
          const tplId = a.template_id && COMIC_TEMPLATES.some((t) => t.id === a.template_id) ? a.template_id : null;
          const idx = addPage(tplId);
          return { ok: true, page_index: idx, total_pages: st.pages.length };
        }
        if (act === 'duplicate_page') {
          if (a.page_index != null) st.pageIdx = pageAt(a.page_index).idx;
          if (!duplicatePage()) throw new Error(`总图数将超过上限 ${MAX_COMIC_IMAGES}`);
          return { ok: true, page_index: st.pageIdx, total_pages: st.pages.length };
        }
        if (act === 'delete_page') {
          if (a.page_index != null) st.pageIdx = pageAt(a.page_index).idx;
          void deletePage(true);
          return { ok: true, current_page: st.pageIdx, total_pages: st.pages.length };
        }
        if (act === 'select_page') {
          st.pageIdx = pageAt(a.page_index).idx;
          st.selIdx = 0;
          st.selBubbleId = null;
          paintAll();
          return { ok: true, current_page: st.pageIdx };
        }
        if (act === 'add_strip_panel') {
          const { page } = pageAt(a.page_index);
          if (!curTpl(page).dynamic) throw new Error('只有自由长条漫模板（webtoon-dynamic）支持追加格');
          const n = clamp(Number(a.count) || 1, 1, MAX_COMIC_IMAGES - page.panels.length);
          for (let i = 0; i < n; i++) addStripPanel(page);
          return { ok: true, panels: page.panels.length };
        }
        if (act === 'remove_strip_panel') {
          const { page } = pageAt(a.page_index);
          if (!removeStripPanel(Number(a.panel_index), page)) throw new Error('无法删除该格（必须是长条漫且至少保留 1 格）');
          return { ok: true, panels: page.panels.length };
        }
        if (act === 'set_style') {
          const { page } = pageAt(a.page_index);
          if (a.preset_id && CANVAS_PRESETS.some((p) => p.id === a.preset_id)) page.presetId = a.preset_id;
          if (a.gutter != null) st.gutter = clamp(Math.round(Number(a.gutter)), 0, 44);
          if (a.pad != null) st.pad = clamp(Math.round(Number(a.pad)), 0, 64);
          if (a.border != null) st.border = clamp(Math.round(Number(a.border)), 0, 12);
          if (typeof a.bg === 'string' && /^#[0-9a-f]{3,8}$/i.test(a.bg)) st.bg = a.bg;
          if (typeof a.border_color === 'string' && /^#[0-9a-f]{3,8}$/i.test(a.border_color)) st.borderColor = a.border_color;
          if (['none', 'rtl', 'ltr'].includes(a.order_tag)) st.orderTag = a.order_tag;
          paintAll();
          return { ok: true };
        }
        throw new Error(`不支持的 action：${act}`);
      },

      async editPanels(a = {}) {
        const { page, idx: pageIdx } = pageAt(a.page_index);
        const ops = Array.isArray(a.ops) && a.ops.length ? a.ops : [a];
        const results = [];
        for (const op of ops) {
          const act = String(op.action || 'fill');
          const pIdx = Number(op.panel_index ?? 0);
          if (act === 'fill') {
            if (!page.panels[pIdx]) throw new Error(`第 ${pageIdx} 页没有第 ${pIdx} 格`);
            const rec = deps.getHistory().find((r) => r.id === op.result_id);
            if (!rec) throw new Error(`本地历史里找不到 id=${op.result_id}，先用 list_results 查看`);
            const ok = await fillSlot(pIdx, rec.blob, { width: rec.width, height: rec.height }, false, page);
            if (!ok) throw new Error(`填入第 ${pIdx} 格失败（可能达到 60 张上限）`);
            if (op.fit === 'contain' || op.fit === 'cover') page.panels[pIdx].fit = op.fit;
            if (op.pan_y != null) page.panels[pIdx].panY = clamp(Number(op.pan_y), -1, 1);
            if (op.pan_x != null) page.panels[pIdx].panX = clamp(Number(op.pan_x), -1, 1);
            if (op.zoom != null) page.panels[pIdx].zoom = clamp(Number(op.zoom), 1, 3.5);
            results.push({ panel_index: pIdx, filled: true, result_id: rec.id });
          } else if (act === 'swap') {
            const toIdx = Number(op.to_panel_index);
            if (!swapSlots(pIdx, toIdx, page)) throw new Error(`互换失败：格号 ${pIdx} / ${toIdx} 无效`);
            results.push({ swapped: [pIdx, toIdx] });
          } else if (act === 'transform') {
            const slot = page.panels[pIdx];
            if (!slot) throw new Error(`没有第 ${pIdx} 格`);
            if (op.fit === 'cover' || op.fit === 'contain') slot.fit = op.fit;
            if (op.zoom != null) slot.zoom = clamp(Number(op.zoom), 1, 3.5);
            if (op.pan_x != null) slot.panX = clamp(Number(op.pan_x), -1, 1);
            if (op.pan_y != null) slot.panY = clamp(Number(op.pan_y), -1, 1);
            if (op.flip_x != null) slot.flipX = !!op.flip_x;
            if (op.aspect && STRIP_ASPECTS.some(([v]) => v === op.aspect)) slot.aspect = op.aspect;
            results.push({ panel_index: pIdx, updated: true });
          } else if (act === 'clear') {
            const slot = page.panels[pIdx];
            if (!slot) throw new Error(`没有第 ${pIdx} 格`);
            releaseImg(slot.img);
            slot.img = null;
            slot.panX = 0;
            slot.panY = 0;
            slot.zoom = 1;
            slot.flipX = false;
            slot.fit = 'cover';
            results.push({ panel_index: pIdx, cleared: true });
          } else {
            throw new Error(`不支持的分镜操作：${act}`);
          }
        }
        paintAll();
        return { ok: true, page_index: pageIdx, total_images: totalImages(), results };
      },

      editBubbles(a = {}) {
        const { page, idx: pageIdx } = pageAt(a.page_index);
        const mode = String(a.mode || 'add');
        const isDynamic = !!curTpl(page).dynamic;

        const extractList = (src) => {
          let raw = src.bubbles ?? src.items ?? (src.bubble ? [src.bubble] : null);
          if (typeof raw === 'string') {
            try { raw = JSON.parse(raw); } catch { raw = null; }
          }
          if (Array.isArray(raw)) return raw.filter((x) => x && typeof x === 'object');
          if (raw && typeof raw === 'object') return [raw];
          if (src.text || src.content || src.dialogue || src.id) return [src];
          return [];
        };

        const makeNorm = (raw) => {
          const rawP = raw.panel_index ?? raw.panelIdx ?? (raw.panel != null ? Number(raw.panel) - 1 : 0);
          const pIdx = clamp(Math.round(Number(rawP) || 0), 0, Math.max(0, page.panels.length - 1));
          const pBox = panelPixelBox(page, pIdx);
          return normalizeBubble({
            ...raw,
            panelIdx: pIdx,
            tailRx: raw.tail_rx !== undefined ? raw.tail_rx : raw.tailRx,
            tailRy: raw.tail_ry !== undefined ? raw.tail_ry : raw.tailRy,
            tailX: raw.tail_x !== undefined ? raw.tail_x : raw.tailX,
            tailY: raw.tail_y !== undefined ? raw.tail_y : raw.tailY,
            fontSize: raw.font_size ?? raw.fontSize,
          }, {
            panelRect: isDynamic ? null : panelNormRect(page, pIdx),
            isDynamic,
            defaultVertical: !isDynamic,
            panelAspect: pBox.w / Math.max(1, pBox.h),
          });
        };

        const resolveTarget = (patch) => {
          if (patch.id != null) {
            const byId = page.bubbles.find((b) => b.id === patch.id);
            if (byId) return byId;
          }
          if (patch.bubble_index != null) {
            const bi = Math.round(Number(patch.bubble_index));
            if (Number.isInteger(bi) && page.bubbles[bi]) return page.bubbles[bi];
          }
          return null;
        };

        if (mode === 'clear_page') {
          page.bubbles = [];
          st.selBubbleId = null;
        } else if (mode === 'replace_page') {
          const list = extractList(a);
          const next = list.map(makeNorm).filter((b) => b.text);
          if (!next.length) {
            throw new Error('replace_page 必须传入至少 1 个包含非空 text 的气泡数组（已保留原有气泡未清空；如确需清空全部请明确使用 mode="clear_page"）');
          }
          page.bubbles = next;
          st.selBubbleId = null;
        } else if (mode === 'add') {
          const list = extractList(a);
          const added = list.map(makeNorm).filter((b) => b.text);
          if (!added.length) throw new Error('至少需要提供一个带文字(text)的气泡');
          page.bubbles.push(...added);
        } else if (mode === 'update') {
          const list = extractList(a);
          if (!list.length) throw new Error('update 模式需要提供 bubbles 数组（每项包含 id 或 bubble_index 和要修改的属性）');
          for (const patch of list) {
            const target = resolveTarget(patch);
            if (!target) throw new Error(`找不到目标气泡（id=${patch.id ?? '无'}, bubble_index=${patch.bubble_index ?? '无'}），请先核对编号`);
            const rawP = patch.panel_index ?? patch.panelIdx ?? (patch.panel != null ? Number(patch.panel) - 1 : target.panelIdx);
            const pIdx = clamp(Math.round(Number(rawP) || 0), 0, Math.max(0, page.panels.length - 1));
            const merged = applyBubblePatch(target, { ...patch, panelIdx: pIdx }, {
              panelRect: isDynamic ? null : panelNormRect(page, pIdx),
              isDynamic,
            });
            Object.assign(target, merged);
          }
        } else if (mode === 'remove') {
          const ids = new Set(Array.isArray(a.ids) ? a.ids : [a.id].filter(Boolean));
          const idxs = new Set((Array.isArray(a.bubble_indices) ? a.bubble_indices : (a.bubble_index != null ? [a.bubble_index] : [])).map((n) => Math.round(Number(n))));
          if (!ids.size && !idxs.size) throw new Error('remove 模式需要提供 id/ids 或 bubble_index/bubble_indices');
          page.bubbles = page.bubbles.filter((b, i) => !ids.has(b.id) && !idxs.has(i));
          if (st.selBubbleId && !page.bubbles.some((b) => b.id === st.selBubbleId)) st.selBubbleId = null;
        } else {
          throw new Error(`不支持的气泡操作 mode：${mode}`);
        }
        paintAll();
        return {
          ok: true,
          page_index: pageIdx,
          bubbles: page.bubbles.map((b, bi) => ({
            bubble_index: bi, tag: `B${bi}`, id: b.id, panel_index: b.panelIdx, style: b.style, vertical: b.vertical,
            text: b.text, x: b.x, y: b.y, w: b.w, h: b.h, tailX: b.tailX, tailY: b.tailY, rotation: b.rotation || 0,
          })),
        };
      },

      async previewPage(a = {}) {
        const { page, idx: pageIdx } = pageAt(a.page_index);
        const startPanel = Math.max(0, Math.round(Number(a.start_panel) || 0));
        const count = clamp(Math.round(Number(a.count) || 5), 1, 8);
        const withMarkers = a.show_panel_numbers !== false;
        const blob = await renderVisionBlob(page, { startPanel, count, withMarkers });
        return {
          blob,
          info: {
            page_index: pageIdx,
            template_id: page.templateId,
            panels: page.panels.length,
            bubbles: page.bubbles.length,
            note: withMarkers ? '每个分镜格左上角标有 #1, #2... 编号（对应 panel_index = 编号 - 1）' : '干净预览图',
          },
        };
      },
    };
  }

  return { open, close: () => ui.close?.(), reset, isOpen: () => !!ui.close, agent: agentApi() };
}
