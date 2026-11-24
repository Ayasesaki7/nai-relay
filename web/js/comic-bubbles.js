// 漫画矢量对白气泡引擎（第二期增强）：
// 12 种专业日漫/条漫气泡样式、8 套配色主题、真竖排/横排排版、全样式旋转(-180°~180°)+缩放+旋转手柄命中检测、AI 看图写台词解析
import { uid, clamp } from './util.js';

export const BUBBLE_STYLES = [
  ['speech', '普通对白'],
  ['rounded', '圆角对白'],
  ['thought', '内心云朵'],
  ['shout', '爆发尖刺'],
  ['whisper', '轻声虚线'],
  ['wavy', '颤抖波浪'],
  ['flash', '电波锯齿'],
  ['double', '双层重音'],
  ['burst', '冲击放射'],
  ['cloud_rect', '柔和心声'],
  ['caption', '旁白方框'],
  ['sfx', '拟声特效'],
];

export const STYLE_NO_TAIL = new Set(['caption', 'sfx', 'burst', 'cloud_rect']);

export const AI_DIALOGUE_TONES = [
  ['comedy', '日常吐槽'],
  ['shonen', '热血中二'],
  ['romance', '恋爱轻甜'],
  ['mystery', '悬疑反转'],
  ['deadpan', '冷幽默'],
  ['free', '自由发挥'],
];

export const BUBBLE_THEMES = [
  { id: 'classic', label: '白底黑字', bg: '#ffffff', color: '#111216', stroke: '#111216' },
  { id: 'dark', label: '黑底白字', bg: '#16171d', color: '#f7f8fc', stroke: '#ffffff' },
  { id: 'warm', label: '暖黄旁白', bg: '#fff6d8', color: '#2b2214', stroke: '#2b2214' },
  { id: 'pink', label: '柔粉心动', bg: '#fff0f7', color: '#45142d', stroke: '#c73e82' },
  { id: 'ice', label: '冰蓝冷静', bg: '#edf7ff', color: '#122940', stroke: '#2c6ea8' },
  { id: 'violet', label: '淡紫神秘', bg: '#f4f0ff', color: '#27174d', stroke: '#6c4fd6' },
  { id: 'red', label: '红字特效', bg: '#ffffff', color: '#e63946', stroke: '#ffffff' },
  { id: 'gold', label: '金字特效', bg: '#16171d', color: '#ffcf33', stroke: '#111216' },
];

const VALID_STYLES = new Set(BUBBLE_STYLES.map(([id]) => id));
const ROT_VERTICAL = new Set([
  '…', '—', '―', '～', '~', '(', ')', '（', '）', '「', '」', '『', '』',
  '【', '】', '《', '》', '[', ']', '{', '}', '〈', '〉', '-', '–', '=', ':', ';',
]);
const CORNER_VERTICAL = new Set(['、', '。', '，', '．', ',', '.']);
const NO_LINE_START = new Set(['、', '。', '，', '．', ',', '.', '!', '?', '！', '？', '」', '』', '）', ')', '】', '》', '…']);
const TCY_PAIRS = new Set(['！？', '？！', '!!', '??', '!?', '?!', '！！', '？？']);
const FONT_FAMILY = '"Noto Sans SC", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

/** 左侧气泡样式按钮用的精简矢量缩略图 */
export function bubbleStyleSvg(id) {
  const shapes = {
    speech: '<ellipse cx="14" cy="11" rx="10.5" ry="7.5"/><path d="M11 18 L8 22 L15 18"/>',
    rounded: '<rect x="3" y="4" width="22" height="14" rx="4.5"/><path d="M10 18 L8 22 L14 18"/>',
    thought: '<path d="M8 17a4 4 0 0 1-.5-7.9A5 5 0 0 1 17 7.5a4.5 4.5 0 0 1 4.5 8.5z"/><circle cx="10" cy="20.5" r="1.4"/><circle cx="7.5" cy="22.5" r="0.9"/>',
    shout: '<polygon points="14,2 17,7 24,5 21,11 26,15 19,16 21,22 15,18 11,22 11,17 4,17 8,12 3,7 10,8"/>',
    whisper: '<ellipse cx="14" cy="11.5" rx="10.5" ry="7.5" stroke-dasharray="3 2"/>',
    wavy: '<path d="M4 11c0-3 2-5 5-5s3-2 5-2 3 2 5 2 5 2 5 5-2 5-5 5-3 2-5 2-3-2-5-2-5-2-5-5z"/>',
    flash: '<polygon points="4,5 24,5 22,10 25,14 21,18 5,18 7,13 3,9"/><polyline points="12,18 9,21 12,21 9,23"/>',
    double: '<ellipse cx="14" cy="11.5" rx="10.5" ry="7.5"/><ellipse cx="14" cy="11.5" rx="7.8" ry="5.1"/>',
    burst: '<ellipse cx="14" cy="12" rx="7" ry="5.5"/><path d="M14 2v3M14 19v3M2 12h3M23 12h3M5 5l2.5 2.5M20.5 16.5L23 19M23 5l-2.5 2.5M7.5 16.5L5 19"/>',
    cloud_rect: '<rect x="4" y="4.5" width="20" height="15" rx="6" stroke-dasharray="5 1.8"/>',
    caption: '<rect x="3.5" y="5" width="21" height="14" rx="1.5"/>',
    sfx: '<text x="14" y="17" text-anchor="middle" font-size="13" font-weight="900" fill="currentColor" stroke="none">轰!</text>',
  };
  return `<svg viewBox="0 0 28 24" width="22" height="19" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round">${shapes[id] || shapes.speech}</svg>`;
}

/** 容错归一化 0..1 坐标（自动把模型误传的 0..100 百分数转回 0..1） */
function normUnit(v, fallback) {
  if (v == null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return n > 1.5 && n <= 100 ? n / 100 : n;
}

/** 语义化留白锚点：模型只需说 top-right / top-left 等即可精准贴边避脸 */
export const ANCHOR_PRESETS = {
  'top-right': { rx: 0.78, ry: 0.22, tailRx: 0.56, tailRy: 0.44 },
  'top-left': { rx: 0.22, ry: 0.22, tailRx: 0.44, tailRy: 0.44 },
  'top-center': { rx: 0.50, ry: 0.18, tailRx: 0.50, tailRy: 0.42 },
  'mid-right': { rx: 0.80, ry: 0.50, tailRx: 0.56, tailRy: 0.52 },
  'mid-left': { rx: 0.20, ry: 0.50, tailRx: 0.44, tailRy: 0.52 },
  'bottom-right': { rx: 0.78, ry: 0.80, tailRx: 0.56, tailRy: 0.58 },
  'bottom-left': { rx: 0.22, ry: 0.80, tailRx: 0.44, tailRy: 0.58 },
  'bottom-center': { rx: 0.50, ry: 0.84, tailRx: 0.50, tailRy: 0.60 },
};

/** 按台词长度与排布方向自动估算紧凑合身的气泡宽高比例，避免 AI 盲猜尺寸过大遮脸或过小挤字 */
export function autoSizeBubble(text, { style = 'speech', vertical = true, panelAspect = 1 } = {}) {
  const clean = String(text || '').replace(/\\n/g, '\n').trim();
  const len = Math.max(1, [...clean.replace(/\n/g, '')].length);
  const padBoost = style === 'shout' || style === 'burst' ? 1.18 : (style === 'caption' || style === 'rounded' ? 0.92 : 1.0);
  const ar = clamp(Number(panelAspect) || 1, 0.45, 2.6);
  if (vertical) {
    const cols = clamp(Math.ceil(len / 6), 1, 4);
    const rows = clamp(Math.ceil(len / cols), 2, 8);
    const rw = clamp((0.12 + cols * 0.075) * padBoost / Math.sqrt(ar), 0.14, 0.48);
    const rh = clamp((0.16 + rows * 0.052) * padBoost * Math.sqrt(ar), 0.20, 0.62);
    return { rw: +rw.toFixed(3), rh: +rh.toFixed(3) };
  }
  const lines = clamp(Math.ceil(len / 9), 1, 4);
  const charsPerLine = clamp(Math.ceil(len / lines), 2, 11);
  const rw = clamp((0.18 + charsPerLine * 0.042) * padBoost / Math.sqrt(ar), 0.22, 0.68);
  const rh = clamp((0.12 + lines * 0.068) * padBoost * Math.sqrt(ar), 0.14, 0.46);
  return { rw: +rw.toFixed(3), rh: +rh.toFixed(3) };
}

/** 规范化并校验气泡对象；支持通过 panelRect 把格内相对坐标 (rx, ry, rw, rh) 或 anchor 自动换算到整页坐标 */
export function normalizeBubble(raw = {}, { panelRect = null, isDynamic = false, defaultVertical = true, panelAspect = 1 } = {}) {
  const style = VALID_STYLES.has(raw.style) ? raw.style : 'speech';
  const hasTailDefault = !STYLE_NO_TAIL.has(style);
  const rawPanelIdx = raw.panelIdx ?? raw.panel_index ?? (raw.panel != null ? Number(raw.panel) - 1 : 0);
  const panelIdx = Math.max(0, Math.round(Number(rawPanelIdx) || 0));
  const vertical = raw.vertical != null ? !!raw.vertical : (style === 'sfx' ? false : defaultVertical);
  const rawText = raw.text ?? raw.content ?? raw.dialogue ?? '';
  const text = String(rawText).replace(/\\n/g, '\n').replace(/\r/g, '').trim().slice(0, 240);
  const anc = typeof raw.anchor === 'string' ? ANCHOR_PRESETS[raw.anchor] || null : null;
  const autoSz = autoSizeBubble(text, { style, vertical, panelAspect });

  let x, y, w, h, tailX, tailY;
  const useRel = !isDynamic && panelRect && (raw.rx != null || raw.ry != null || anc != null || (raw.x == null && raw.y == null));
  if (useRel) {
    const rx = clamp(normUnit(raw.rx, anc ? anc.rx : 0.76), 0.04, 0.96);
    const ry = clamp(normUnit(raw.ry, anc ? anc.ry : 0.24), 0.04, 0.96);
    const rw = clamp(normUnit(raw.rw, autoSz.rw), 0.10, 0.92);
    const rh = clamp(normUnit(raw.rh, autoSz.rh), 0.08, 0.92);
    x = clamp(panelRect.x + rx * panelRect.w, 0.04, 0.96);
    y = clamp(panelRect.y + ry * panelRect.h, 0.04, 0.96);
    w = clamp(rw * panelRect.w, 0.05, 0.90);
    h = clamp(rh * panelRect.h, 0.04, 0.90);
    const tRx = raw.tailRx !== undefined ? raw.tailRx : raw.tail_rx;
    const tRy = raw.tailRy !== undefined ? raw.tailRy : raw.tail_ry;
    if (tRx != null && tRy != null && hasTailDefault) {
      tailX = clamp(panelRect.x + clamp(normUnit(tRx, rx), -0.15, 1.15) * panelRect.w, 0.01, 0.99);
      tailY = clamp(panelRect.y + clamp(normUnit(tRy, ry), -0.15, 1.15) * panelRect.h, 0.01, 0.99);
    } else if (tRx === null || tRy === null || raw.tailX === null || raw.tailY === null || !hasTailDefault) {
      tailX = null;
      tailY = null;
    } else if (anc) {
      tailX = clamp(panelRect.x + anc.tailRx * panelRect.w, 0.01, 0.99);
      tailY = clamp(panelRect.y + anc.tailRy * panelRect.h, 0.01, 0.99);
    } else {
      tailX = clamp(x + (rx > 0.5 ? -w * 0.55 : w * 0.55), 0.02, 0.98);
      tailY = clamp(y + h * 0.65, 0.02, 0.98);
    }
  } else {
    const defW = isDynamic ? autoSz.rw : autoSz.rw * 0.6;
    const defH = isDynamic ? autoSz.rh : autoSz.rh * 0.5;
    x = clamp(normUnit(raw.x ?? raw.rx, anc ? anc.rx : 0.5), 0.04, 0.96);
    y = clamp(normUnit(raw.y ?? raw.ry, anc ? anc.ry : 0.24), 0.04, 0.96);
    w = clamp(normUnit(raw.w ?? raw.rw, defW), 0.05, 0.90);
    h = clamp(normUnit(raw.h ?? raw.rh, defH), 0.04, 0.90);
    const rawTx = raw.tailX !== undefined ? raw.tailX : (raw.tail_x !== undefined ? raw.tail_x : (raw.tailRx !== undefined ? raw.tailRx : raw.tail_rx));
    const rawTy = raw.tailY !== undefined ? raw.tailY : (raw.tail_y !== undefined ? raw.tail_y : (raw.tailRy !== undefined ? raw.tailRy : raw.tail_ry));
    if (!hasTailDefault || rawTx === null || rawTy === null) {
      tailX = null;
      tailY = null;
    } else if (rawTx != null && rawTy != null) {
      tailX = clamp(normUnit(rawTx, x), 0.01, 0.99);
      tailY = clamp(normUnit(rawTy, y), 0.01, 0.99);
    } else if (anc) {
      tailX = clamp(anc.tailRx, 0.01, 0.99);
      tailY = clamp(anc.tailRy, 0.01, 0.99);
    } else {
      tailX = clamp(x + (x > 0.5 ? -w * 0.45 : w * 0.45), 0.02, 0.98);
      tailY = clamp(y + h * 0.68, 0.02, 0.98);
    }
  }

  const fontSize = clamp(Math.round(Number(raw.fontSize ?? raw.font_size ?? 0) || 0), 0, 96);
  const rotation = clamp(Math.round(Number(raw.rotation ?? 0) || 0), -180, 180);
  const defBg = style === 'caption' ? '#fff6d8' : (style === 'cloud_rect' ? '#fff0f7' : '#ffffff');
  const defColor = style === 'sfx' ? '#e63946' : '#111216';
  const defStroke = style === 'sfx' ? '#ffffff' : '#111216';

  return {
    id: String(raw.id || uid()),
    panelIdx,
    x: +x.toFixed(4),
    y: +y.toFixed(4),
    w: +w.toFixed(4),
    h: +h.toFixed(4),
    tailX: tailX == null ? null : +tailX.toFixed(4),
    tailY: tailY == null ? null : +tailY.toFixed(4),
    style,
    vertical,
    text,
    fontSize,
    color: typeof raw.color === 'string' && raw.color ? raw.color : defColor,
    bg: typeof raw.bg === 'string' && raw.bg ? raw.bg : defBg,
    stroke: typeof raw.stroke === 'string' && raw.stroke ? raw.stroke : defStroke,
    rotation,
  };
}

/** 对现有气泡应用增量或绝对修改（支持 dx/dy 平移、scale 缩放、rotation 旋转、格内 rx/ry 或整页 x/y/w/h） */
export function applyBubblePatch(target, patch = {}, { panelRect = null, isDynamic = false } = {}) {
  const next = { ...target };
  if (patch.panel_index != null || patch.panelIdx != null || patch.panel != null) {
    const rawP = patch.panel_index ?? patch.panelIdx ?? (Number(patch.panel) - 1);
    next.panelIdx = Math.max(0, Math.round(Number(rawP) || 0));
  }
  if (patch.style != null && VALID_STYLES.has(patch.style)) {
    next.style = patch.style;
    if (STYLE_NO_TAIL.has(next.style)) { next.tailX = null; next.tailY = null; }
  }
  if (patch.text != null || patch.content != null || patch.dialogue != null) {
    next.text = String(patch.text ?? patch.content ?? patch.dialogue ?? '').replace(/\\n/g, '\n').replace(/\r/g, '').trim().slice(0, 240);
  }
  if (patch.vertical != null) next.vertical = !!patch.vertical;
  if (patch.font_size != null || patch.fontSize != null) next.fontSize = clamp(Math.round(Number(patch.font_size ?? patch.fontSize) || 0), 0, 96);
  if (patch.rotation != null) next.rotation = clamp(Math.round(Number(patch.rotation) || 0), -180, 180);
  if (typeof patch.bg === 'string' && patch.bg) next.bg = patch.bg;
  if (typeof patch.color === 'string' && patch.color) next.color = patch.color;
  if (typeof patch.stroke === 'string' && patch.stroke) next.stroke = patch.stroke;

  // 0) 语义锚点快速定位（如果传入 anchor）
  const anc = typeof patch.anchor === 'string' ? ANCHOR_PRESETS[patch.anchor] || null : null;
  if (anc) {
    if (!isDynamic && panelRect) {
      next.x = clamp(panelRect.x + anc.rx * panelRect.w, 0.04, 0.96);
      next.y = clamp(panelRect.y + anc.ry * panelRect.h, 0.04, 0.96);
      if (!STYLE_NO_TAIL.has(next.style) && next.tailX != null) {
        next.tailX = clamp(panelRect.x + anc.tailRx * panelRect.w, 0.01, 0.99);
        next.tailY = clamp(panelRect.y + anc.tailRy * panelRect.h, 0.01, 0.99);
      }
    } else {
      next.x = anc.rx;
      next.y = anc.ry;
      if (!STYLE_NO_TAIL.has(next.style) && next.tailX != null) { next.tailX = anc.tailRx; next.tailY = anc.tailRy; }
    }
  }

  // 1) 格内相对定位覆盖
  if (!isDynamic && panelRect && (patch.rx != null || patch.ry != null || patch.rw != null || patch.rh != null)) {
    if (patch.rx != null) next.x = clamp(panelRect.x + normUnit(patch.rx, 0.5) * panelRect.w, 0.04, 0.96);
    if (patch.ry != null) next.y = clamp(panelRect.y + normUnit(patch.ry, 0.5) * panelRect.h, 0.04, 0.96);
    if (patch.rw != null) next.w = clamp(normUnit(patch.rw, 0.3) * panelRect.w, 0.05, 0.90);
    if (patch.rh != null) next.h = clamp(normUnit(patch.rh, 0.3) * panelRect.h, 0.04, 0.90);
    const tRx = patch.tail_rx !== undefined ? patch.tail_rx : patch.tailRx;
    const tRy = patch.tail_ry !== undefined ? patch.tail_ry : patch.tailRy;
    if (tRx === null || tRy === null) { next.tailX = null; next.tailY = null; }
    else if (tRx != null && tRy != null && !STYLE_NO_TAIL.has(next.style)) {
      next.tailX = clamp(panelRect.x + normUnit(tRx, 0.5) * panelRect.w, 0.01, 0.99);
      next.tailY = clamp(panelRect.y + normUnit(tRy, 0.5) * panelRect.h, 0.01, 0.99);
    }
  } else {
    // 2) 绝对坐标覆盖
    if (patch.x != null || patch.rx != null) next.x = clamp(normUnit(patch.x ?? patch.rx, next.x), 0.04, 0.96);
    if (patch.y != null || patch.ry != null) next.y = clamp(normUnit(patch.y ?? patch.ry, next.y), 0.04, 0.96);
    if (patch.w != null || patch.rw != null) next.w = clamp(normUnit(patch.w ?? patch.rw, next.w), 0.05, 0.90);
    if (patch.h != null || patch.rh != null) next.h = clamp(normUnit(patch.h ?? patch.rh, next.h), 0.04, 0.90);
    const tX = patch.tail_x !== undefined ? patch.tail_x : (patch.tailX !== undefined ? patch.tailX : patch.tail_rx);
    const tY = patch.tail_y !== undefined ? patch.tail_y : (patch.tailY !== undefined ? patch.tailY : patch.tail_ry);
    if (tX === null || tY === null) { next.tailX = null; next.tailY = null; }
    else if (tX != null && tY != null && !STYLE_NO_TAIL.has(next.style)) {
      next.tailX = clamp(normUnit(tX, next.x), 0.01, 0.99);
      next.tailY = clamp(normUnit(tY, next.y), 0.01, 0.99);
    }
  }

  // 3) 相对拖动偏移 dx/dy（尾巴同步平移）
  if (patch.dx != null || patch.dy != null) {
    const dx = Number(patch.dx) || 0;
    const dy = Number(patch.dy) || 0;
    next.x = clamp(next.x + dx, 0.04, 0.96);
    next.y = clamp(next.y + dy, 0.04, 0.96);
    if (next.tailX != null && next.tailY != null) {
      next.tailX = clamp(next.tailX + dx, 0.01, 0.99);
      next.tailY = clamp(next.tailY + dy, 0.01, 0.99);
    }
  }

  // 4) 整体缩放倍率 scale（如 0.75 缩小、1.3 放大）
  if (patch.scale != null) {
    const sc = clamp(Number(patch.scale) || 1, 0.3, 2.5);
    next.w = clamp(next.w * sc, 0.05, 0.90);
    next.h = clamp(next.h * sc, 0.04, 0.90);
  }

  next.x = +next.x.toFixed(4);
  next.y = +next.y.toFixed(4);
  next.w = +next.w.toFixed(4);
  next.h = +next.h.toFixed(4);
  if (next.tailX != null) next.tailX = +next.tailX.toFixed(4);
  if (next.tailY != null) next.tailY = +next.tailY.toFixed(4);
  return next;
}

/** 创建落在某个格安全区域内的默认新气泡 */
export function createDefaultBubble(style = 'speech', panelIdx = 0, { panelRect = null, isDynamic = false, offset = 0, vertical = true } = {}) {
  const rx = clamp(0.74 - (offset % 3) * 0.22, 0.24, 0.8);
  const ry = clamp(0.24 + Math.floor(offset / 3) * 0.2, 0.18, 0.72);
  const defaults = {
    speech: { text: '喂，等等我！', rw: vertical ? 0.28 : 0.44, rh: vertical ? 0.42 : 0.24 },
    rounded: { text: '这样真的没问题吗？', rw: 0.48, rh: 0.24, vertical: false },
    thought: { text: '怎么会这样…', rw: vertical ? 0.30 : 0.46, rh: vertical ? 0.42 : 0.24 },
    shout: { text: '什么！？', rw: vertical ? 0.34 : 0.46, rh: vertical ? 0.42 : 0.28 },
    whisper: { text: '嘘…小声点', rw: vertical ? 0.26 : 0.42, rh: vertical ? 0.40 : 0.22 },
    wavy: { text: '呜…好可怕…', rw: vertical ? 0.30 : 0.46, rh: vertical ? 0.42 : 0.24 },
    flash: { text: '喂！听得到吗！', rw: vertical ? 0.32 : 0.48, rh: vertical ? 0.44 : 0.25 },
    double: { text: '就是现在！', rw: vertical ? 0.30 : 0.46, rh: vertical ? 0.42 : 0.25 },
    burst: { text: '恍然大悟！', rw: 0.42, rh: 0.32 },
    cloud_rect: { text: '那一刻，心跳漏了一拍…', rw: 0.50, rh: 0.24, vertical: false },
    caption: { text: '那天傍晚——', rw: vertical ? 0.22 : 0.54, rh: vertical ? 0.44 : 0.20, vertical: false },
    sfx: { text: '轰隆！！', rw: 0.44, rh: 0.22, vertical: false, rotation: -10 },
  };
  const d = defaults[style] || defaults.speech;
  const noTail = STYLE_NO_TAIL.has(style);
  return normalizeBubble({
    panelIdx,
    style,
    text: d.text,
    rx,
    ry,
    rw: d.rw,
    rh: d.rh,
    tailRx: noTail ? null : clamp(rx - 0.18, 0.12, 0.88),
    tailRy: noTail ? null : clamp(ry + 0.24, 0.15, 0.90),
    vertical: d.vertical ?? vertical,
    rotation: d.rotation ?? 0,
  }, { panelRect, isDynamic, defaultVertical: vertical });
}

// ---------- 竖排 / 横排排版引擎（纯函数，可直接 Node 单元测试） ----------

export function tokenizeVertical(text) {
  const chars = [...String(text || '')];
  const tokens = [];
  for (let i = 0; i < chars.length; i++) {
    const pair = chars[i] + (chars[i + 1] || '');
    if (TCY_PAIRS.has(pair)) {
      tokens.push({ text: pair, tcy: true });
      i++;
      continue;
    }
    const ch = chars[i];
    if (ROT_VERTICAL.has(ch)) tokens.push({ text: ch, rot: true });
    else if (CORNER_VERTICAL.has(ch)) tokens.push({ text: ch, corner: true });
    else tokens.push({ text: ch });
  }
  return tokens;
}

export function layoutVerticalColumns(text, maxCharsPerCol) {
  const cap = Math.max(1, Math.floor(maxCharsPerCol));
  const paras = String(text || '').replace(/\r/g, '').split('\n');
  const cols = [];
  for (const para of paras) {
    const toks = tokenizeVertical(para.trim());
    if (!toks.length) continue;
    let cur = [];
    for (const tok of toks) {
      if (cur.length >= cap) {
        if (NO_LINE_START.has(tok.text) && cur.length === cap) {
          cur.push(tok);
          cols.push(cur);
          cur = [];
          continue;
        }
        cols.push(cur);
        cur = [tok];
      } else {
        cur.push(tok);
      }
    }
    if (cur.length) cols.push(cur);
  }
  return cols.length ? cols : [[{ text: '' }]];
}

const charUnit = (ch) => (/[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\u3000-\u303F]/.test(ch) ? 1 : 0.56);

export function layoutHorizontalLines(text, maxUnitsPerLine) {
  const cap = Math.max(1.5, Number(maxUnitsPerLine) || 4);
  const paras = String(text || '').replace(/\r/g, '').split('\n');
  const lines = [];
  for (const para of paras) {
    const s = para.trim();
    if (!s) continue;
    let cur = '';
    let units = 0;
    for (const ch of [...s]) {
      const u = charUnit(ch);
      if (cur && units + u > cap) {
        if (NO_LINE_START.has(ch) && units <= cap + 0.6) {
          cur += ch;
          lines.push(cur);
          cur = '';
          units = 0;
          continue;
        }
        lines.push(cur.trimEnd());
        cur = ch === ' ' ? '' : ch;
        units = ch === ' ' ? 0 : u;
      } else {
        cur += ch;
        units += u;
      }
    }
    if (cur) lines.push(cur.trimEnd());
  }
  return lines.length ? lines : [''];
}

export function fitBubbleText(text, innerW, innerH, { vertical = true, fontSize = 0, scale = 1, style = 'speech' } = {}) {
  const clean = String(text || '').trim();
  const safeW = Math.max(16, innerW);
  const safeH = Math.max(16, innerH);
  const minFs = Math.max(10, Math.round(11 * scale));
  const maxFs = style === 'sfx'
    ? Math.max(minFs, Math.round(Math.min(safeH * 0.78, safeW * 0.55)))
    : Math.max(minFs, Math.round(Math.min(safeW, safeH) * 0.44));

  const tryFit = (fs) => {
    if (vertical) {
      const charStep = fs * 1.06;
      const colStep = fs * 1.24;
      const maxPerCol = Math.max(1, Math.floor(safeH / charStep));
      const cols = layoutVerticalColumns(clean, maxPerCol);
      const maxRows = Math.max(...cols.map((c) => c.length));
      const needW = cols.length * colStep;
      const needH = maxRows * charStep;
      return { ok: needW <= safeW + 1 && needH <= safeH + 1, fs, cols, charStep, colStep };
    }
    const lineStep = fs * 1.26;
    const maxUnits = Math.max(1.5, safeW / fs);
    const lines = layoutHorizontalLines(clean, maxUnits);
    const needH = lines.length * lineStep;
    const maxW = Math.max(...lines.map((l) => [...l].reduce((a, ch) => a + charUnit(ch), 0) * fs));
    return { ok: needH <= safeH + 1 && maxW <= safeW + 2, fs, lines, lineStep };
  };

  if (fontSize > 0) return tryFit(Math.max(8, Math.round(fontSize * scale)));

  let best = tryFit(minFs);
  let lo = minFs;
  let hi = maxFs;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const r = tryFit(mid);
    if (r.ok) { best = r; lo = mid + 1; }
    else hi = mid - 1;
  }
  return best;
}

// ---------- 像素坐标转换、旋转数学与交互命中检测 ----------

function rotatePoint(px, py, cx, cy, rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const dx = px - cx;
  const dy = py - cy;
  return [cx + dx * c - dy * s, cy + dx * s + dy * c];
}

export function bubblePixelBox(b, areaW, areaH) {
  const cx = b.x * areaW;
  const cy = b.y * areaH;
  const bw = Math.max(24, b.w * areaW);
  const bh = Math.max(20, b.h * areaH);
  const x0 = cx - bw / 2;
  const y0 = cy - bh / 2;
  const x1 = cx + bw / 2;
  const y1 = cy + bh / 2;
  const rad = ((b.rotation || 0) * Math.PI) / 180;
  const tailPx = (b.tailX != null && b.tailY != null && !STYLE_NO_TAIL.has(b.style))
    ? [b.tailX * areaW, b.tailY * areaH]
    : null;
  const rotOffset = 22;
  const rotHandle = rotatePoint(cx, y0 - rotOffset, cx, cy, rad);
  return { cx, cy, bw, bh, x0, y0, x1, y1, rad, tailPx, rotHandle };
}

/** 命中检测（全样式旋转感知）：优先检测旋转手柄、尾巴手柄、四角缩放手柄，其次气泡本体 */
export function hitTestBubbles(px, py, bubbles, areaW, areaH, selId = null, handleR = 11) {
  if (!bubbles?.length) return null;
  if (selId) {
    const sel = bubbles.find((b) => b.id === selId);
    if (sel) {
      const box = bubblePixelBox(sel, areaW, areaH);
      if (Math.hypot(px - box.rotHandle[0], py - box.rotHandle[1]) <= handleR + 3) {
        return { bubble: sel, part: 'rotate', box };
      }
      if (box.tailPx && Math.hypot(px - box.tailPx[0], py - box.tailPx[1]) <= handleR + 3) {
        return { bubble: sel, part: 'tail', box };
      }
      const [lx, ly] = box.rad ? rotatePoint(px, py, box.cx, box.cy, -box.rad) : [px, py];
      const corners = [
        ['nw', box.x0, box.y0],
        ['ne', box.x1, box.y0],
        ['sw', box.x0, box.y1],
        ['se', box.x1, box.y1],
      ];
      for (const [part, hx, hy] of corners) {
        if (Math.hypot(lx - hx, ly - hy) <= handleR) return { bubble: sel, part, box };
      }
    }
  }
  for (let i = bubbles.length - 1; i >= 0; i--) {
    const b = bubbles[i];
    const box = bubblePixelBox(b, areaW, areaH);
    const [lx, ly] = box.rad ? rotatePoint(px, py, box.cx, box.cy, -box.rad) : [px, py];
    if (b.style === 'caption' || b.style === 'sfx' || b.style === 'rounded' || b.style === 'cloud_rect' || b.style === 'flash') {
      if (lx >= box.x0 && lx <= box.x1 && ly >= box.y0 && ly <= box.y1) return { bubble: b, part: 'body', box };
    } else {
      const nx = (lx - box.cx) / Math.max(1, box.bw / 2);
      const ny = (ly - box.cy) / Math.max(1, box.bh / 2);
      if (nx * nx + ny * ny <= 1.08) return { bubble: b, part: 'body', box };
    }
  }
  return null;
}

// ---------- 12 种专业矢量气泡轮廓绘制 ----------

function traceRoundedRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function traceTailPath(ctx, cx, cy, rx, ry, tx, ty, spread = 0.24) {
  const ang = Math.atan2(ty - cy, tx - cx);
  const b1x = cx + Math.cos(ang - spread) * rx * 0.84;
  const b1y = cy + Math.sin(ang - spread) * ry * 0.84;
  const b2x = cx + Math.cos(ang + spread) * rx * 0.84;
  const b2y = cy + Math.sin(ang + spread) * ry * 0.84;
  const ctrlX = (b1x + tx) * 0.5 + (b2y - b1y) * 0.08;
  const ctrlY = (b1y + ty) * 0.5 - (b2x - b1x) * 0.08;
  ctx.beginPath();
  ctx.moveTo(b1x, b1y);
  ctx.quadraticCurveTo(ctrlX, ctrlY, tx, ty);
  ctx.quadraticCurveTo((b2x + tx) * 0.5, (b2y + ty) * 0.5, b2x, b2y);
  ctx.closePath();
}

function traceLightningTail(ctx, cx, cy, rx, ry, tx, ty) {
  const ang = Math.atan2(ty - cy, tx - cx);
  const nx = -Math.sin(ang);
  const ny = Math.cos(ang);
  const b1x = cx + Math.cos(ang - 0.16) * rx * 0.88;
  const b1y = cy + Math.sin(ang - 0.16) * ry * 0.88;
  const b2x = cx + Math.cos(ang + 0.16) * rx * 0.88;
  const b2y = cy + Math.sin(ang + 0.16) * ry * 0.88;
  const m1x = b1x + (tx - b1x) * 0.45 + nx * 10;
  const m1y = b1y + (ty - b1y) * 0.45 + ny * 10;
  const m2x = b1x + (tx - b1x) * 0.52 - nx * 8;
  const m2y = b1y + (ty - b1y) * 0.52 - ny * 8;
  const m3x = b2x + (tx - b2x) * 0.46 + nx * 2;
  const m3y = b2y + (ty - b2y) * 0.46 + ny * 2;
  ctx.beginPath();
  ctx.moveTo(b1x, b1y);
  ctx.lineTo(m1x, m1y);
  ctx.lineTo(m2x, m2y);
  ctx.lineTo(tx, ty);
  ctx.lineTo(m3x, m3y);
  ctx.lineTo(b2x, b2y);
  ctx.closePath();
}

function traceCloudPath(ctx, cx, cy, rx, ry) {
  const bumps = 12;
  const step = (Math.PI * 2) / bumps;
  ctx.beginPath();
  for (let i = 0; i < bumps; i++) {
    const a0 = i * step;
    const a1 = (i + 1) * step;
    const am = (a0 + a1) / 2;
    const x0 = cx + Math.cos(a0) * rx * 0.90;
    const y0 = cy + Math.sin(a0) * ry * 0.90;
    const x1 = cx + Math.cos(a1) * rx * 0.90;
    const y1 = cy + Math.sin(a1) * ry * 0.90;
    const cpx = cx + Math.cos(am) * rx * 1.16;
    const cpy = cy + Math.sin(am) * ry * 1.16;
    if (i === 0) ctx.moveTo(x0, y0);
    ctx.quadraticCurveTo(cpx, cpy, x1, y1);
  }
  ctx.closePath();
}

function traceWavyEllipse(ctx, cx, cy, rx, ry) {
  const steps = 64;
  ctx.beginPath();
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    const wave = 1 + 0.055 * Math.sin(a * 14) + 0.025 * Math.cos(a * 9);
    const px = cx + Math.cos(a) * rx * wave;
    const py = cy + Math.sin(a) * ry * wave;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function traceFlashFrame(ctx, cx, cy, rx, ry) {
  // 带电波锯齿缺口的硬朗矩形框
  const pts = [
    [-1.0, -0.96], [-0.35, -1.0], [-0.28, -0.84], [-0.15, -1.0], [0.45, -0.98], [1.0, -0.92],
    [0.95, -0.25], [1.06, -0.1], [0.92, 0.15], [1.02, 0.94],
    [0.35, 1.0], [0.22, 0.86], [0.1, 1.0], [-0.45, 0.96], [-1.0, 0.94],
    [-0.94, 0.2], [-1.06, 0.05], [-0.92, -0.22],
  ];
  ctx.beginPath();
  pts.forEach(([ux, uy], i) => {
    const px = cx + ux * rx;
    const py = cy + uy * ry;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  });
  ctx.closePath();
}

function traceShoutPath(ctx, cx, cy, rx, ry, localTail) {
  const spikes = 16;
  const total = spikes * 2;
  const tailAng = localTail ? Math.atan2(localTail[1] - cy, localTail[0] - cx) : null;
  let bestSpike = -1;
  let bestDiff = Infinity;
  if (tailAng != null) {
    for (let i = 0; i < total; i += 2) {
      const a = (i / total) * Math.PI * 2;
      const d = Math.abs(Math.atan2(Math.sin(a - tailAng), Math.cos(a - tailAng)));
      if (d < bestDiff) { bestDiff = d; bestSpike = i; }
    }
  }
  ctx.beginPath();
  for (let i = 0; i < total; i++) {
    const a = (i / total) * Math.PI * 2;
    const isOuter = i % 2 === 0;
    if (isOuter && i === bestSpike && localTail) {
      ctx.lineTo(localTail[0], localTail[1]);
      continue;
    }
    const jitter = isOuter ? (1.06 + ((i * 7) % 5) * 0.035) : (0.76 + ((i * 5) % 4) * 0.02);
    const px = cx + Math.cos(a) * rx * jitter;
    const py = cy + Math.sin(a) * ry * jitter;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function traceCloudRect(ctx, x0, y0, bw, bh) {
  // 少女漫花边柔边矩形框（四周均匀弧形波纹）
  const segW = Math.max(4, Math.round(bw / 26));
  const segH = Math.max(3, Math.round(bh / 26));
  const amp = Math.min(bw, bh) * 0.055;
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  for (let i = 0; i < segW; i++) {
    const xA = x0 + (bw * i) / segW;
    const xB = x0 + (bw * (i + 1)) / segW;
    ctx.quadraticCurveTo((xA + xB) / 2, y0 - amp, xB, y0);
  }
  for (let i = 0; i < segH; i++) {
    const yA = y0 + (bh * i) / segH;
    const yB = y0 + (bh * (i + 1)) / segH;
    ctx.quadraticCurveTo(x0 + bw + amp, (yA + yB) / 2, x0 + bw, yB);
  }
  for (let i = 0; i < segW; i++) {
    const xA = x0 + bw - (bw * i) / segW;
    const xB = x0 + bw - (bw * (i + 1)) / segW;
    ctx.quadraticCurveTo((xA + xB) / 2, y0 + bh + amp, xB, y0 + bh);
  }
  for (let i = 0; i < segH; i++) {
    const yA = y0 + bh - (bh * i) / segH;
    const yB = y0 + bh - (bh * (i + 1)) / segH;
    ctx.quadraticCurveTo(x0 - amp, (yA + yB) / 2, x0, yB);
  }
  ctx.closePath();
}

export function drawBubble(ctx, b, areaW, areaH, { selected = false, interactive = false, refWidth = 1440, visionTag = '' } = {}) {
  const box = bubblePixelBox(b, areaW, areaH);
  const { cx, cy, bw, bh, x0, y0, x1, y1, rad, tailPx } = box;
  const rx = bw / 2;
  const ry = bh / 2;
  const scale = Math.max(0.32, areaW / refWidth);
  const strokeW = Math.max(1.8, 3.2 * scale);

  // 把页面坐标下的尾巴尖端逆旋转到气泡本地坐标系，确保气泡无论转多少度尾巴都精准指向说话人
  const localTail = tailPx ? (rad ? rotatePoint(tailPx[0], tailPx[1], cx, cy, -rad) : tailPx) : null;

  ctx.save();
  if (rad) {
    ctx.translate(cx, cy);
    ctx.rotate(rad);
    ctx.translate(-cx, -cy);
  }

  // 1) 绘制 12 种矢量气泡底形与尾巴
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.strokeStyle = b.stroke;
  ctx.fillStyle = b.bg;

  if (b.style === 'speech') {
    ctx.lineWidth = strokeW * 2;
    if (localTail) { traceTailPath(ctx, cx, cy, rx, ry, localTail[0], localTail[1]); ctx.stroke(); }
    ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2); ctx.stroke();
    if (localTail) { traceTailPath(ctx, cx, cy, rx, ry, localTail[0], localTail[1]); ctx.fill(); }
    ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2); ctx.fill();
  } else if (b.style === 'rounded') {
    const r = Math.min(rx, ry) * 0.36;
    ctx.lineWidth = strokeW * 2;
    if (localTail) { traceTailPath(ctx, cx, cy, rx * 0.92, ry * 0.92, localTail[0], localTail[1], 0.18); ctx.stroke(); }
    traceRoundedRect(ctx, x0, y0, bw, bh, r); ctx.stroke();
    if (localTail) { traceTailPath(ctx, cx, cy, rx * 0.92, ry * 0.92, localTail[0], localTail[1], 0.18); ctx.fill(); }
    traceRoundedRect(ctx, x0, y0, bw, bh, r); ctx.fill();
  } else if (b.style === 'whisper') {
    ctx.lineWidth = strokeW * 0.9;
    ctx.setLineDash([Math.max(5, 9 * scale), Math.max(4, 7 * scale)]);
    if (localTail) { traceTailPath(ctx, cx, cy, rx, ry, localTail[0], localTail[1], 0.18); ctx.fill(); ctx.stroke(); }
    ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.setLineDash([]);
  } else if (b.style === 'wavy') {
    ctx.lineWidth = strokeW * 2;
    if (localTail) { traceTailPath(ctx, cx, cy, rx * 0.95, ry * 0.95, localTail[0], localTail[1], 0.2); ctx.stroke(); }
    traceWavyEllipse(ctx, cx, cy, rx, ry); ctx.stroke();
    if (localTail) { traceTailPath(ctx, cx, cy, rx * 0.95, ry * 0.95, localTail[0], localTail[1], 0.2); ctx.fill(); }
    traceWavyEllipse(ctx, cx, cy, rx, ry); ctx.fill();
  } else if (b.style === 'flash') {
    ctx.lineJoin = 'miter';
    ctx.lineWidth = strokeW * 2;
    if (localTail) { traceLightningTail(ctx, cx, cy, rx, ry, localTail[0], localTail[1]); ctx.stroke(); }
    traceFlashFrame(ctx, cx, cy, rx, ry); ctx.stroke();
    if (localTail) { traceLightningTail(ctx, cx, cy, rx, ry, localTail[0], localTail[1]); ctx.fill(); }
    traceFlashFrame(ctx, cx, cy, rx, ry); ctx.fill();
  } else if (b.style === 'double') {
    ctx.lineWidth = strokeW * 2;
    if (localTail) { traceTailPath(ctx, cx, cy, rx, ry, localTail[0], localTail[1]); ctx.stroke(); }
    ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2); ctx.stroke();
    if (localTail) { traceTailPath(ctx, cx, cy, rx, ry, localTail[0], localTail[1]); ctx.fill(); }
    ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2); ctx.fill();
    // 内层套框线
    const inset = Math.max(4, 7 * scale);
    if (rx > inset * 2 && ry > inset * 2) {
      ctx.lineWidth = Math.max(1.2, strokeW * 0.65);
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx - inset, ry - inset, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
  } else if (b.style === 'thought') {
    ctx.lineWidth = strokeW;
    traceCloudPath(ctx, cx, cy, rx, ry);
    ctx.fill();
    ctx.stroke();
    if (localTail) {
      const ang = Math.atan2(localTail[1] - cy, localTail[0] - cx);
      const sx = cx + Math.cos(ang) * rx * 0.96;
      const sy = cy + Math.sin(ang) * ry * 0.96;
      const dots = [
        [0.24, Math.max(5, 11 * scale)],
        [0.58, Math.max(3.8, 7.8 * scale)],
        [0.92, Math.max(2.6, 5 * scale)],
      ];
      for (const [t, radDot] of dots) {
        ctx.beginPath();
        ctx.arc(sx + (localTail[0] - sx) * t, sy + (localTail[1] - sy) * t, radDot, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }
  } else if (b.style === 'shout') {
    ctx.lineJoin = 'miter';
    ctx.miterLimit = 6;
    ctx.lineWidth = strokeW;
    traceShoutPath(ctx, cx, cy, rx, ry, localTail);
    ctx.fill();
    ctx.stroke();
  } else if (b.style === 'burst') {
    // 经典日漫白芯 + 密集中线放射刺
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx * 0.86, ry * 0.86, 0, 0, Math.PI * 2);
    ctx.fill();
    const rays = 40;
    ctx.lineWidth = Math.max(1.2, 2.0 * scale);
    for (let i = 0; i < rays; i++) {
      const a = (i / rays) * Math.PI * 2;
      const rIn = (i % 2 === 0 ? 0.68 : 0.78);
      const rOut = (i % 3 === 0 ? 1.18 : 1.02);
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * rx * rIn, cy + Math.sin(a) * ry * rIn);
      ctx.lineTo(cx + Math.cos(a) * rx * rOut, cy + Math.sin(a) * ry * rOut);
      ctx.stroke();
    }
  } else if (b.style === 'cloud_rect') {
    ctx.lineWidth = Math.max(1.5, strokeW * 0.85);
    traceCloudRect(ctx, x0, y0, bw, bh);
    ctx.fill();
    ctx.stroke();
  } else if (b.style === 'caption') {
    ctx.lineWidth = strokeW;
    traceRoundedRect(ctx, x0, y0, bw, bh, Math.max(2, 5 * scale));
    ctx.fill();
    ctx.stroke();
  }

  // 2) 绘制对白文字（日漫竖排 / 横排）
  const padMap = {
    shout: [0.58, 0.58],
    burst: [0.64, 0.64],
    double: [0.66, 0.68],
    caption: [0.84, 0.84],
    rounded: [0.82, 0.82],
    cloud_rect: [0.82, 0.80],
    sfx: [0.94, 0.94],
  };
  const padRatio = padMap[b.style] || [0.72, 0.74];
  const innerW = bw * padRatio[0];
  const innerH = bh * padRatio[1];
  const fit = fitBubbleText(b.text, innerW, innerH, {
    vertical: b.vertical,
    fontSize: b.fontSize,
    scale,
    style: b.style,
  });

  const weight = b.style === 'shout' || b.style === 'sfx' || b.style === 'burst' || b.style === 'double' ? '800' : '600';
  ctx.font = `${weight} ${fit.fs}px ${FONT_FAMILY}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const drawGlyph = (txt, gx, gy, { rot = false, tcy = false } = {}) => {
    ctx.save();
    ctx.translate(gx, gy);
    if (rot) ctx.rotate(Math.PI / 2);
    if (tcy) ctx.scale(0.68, 1);
    if (b.style === 'sfx') {
      ctx.lineJoin = 'round';
      ctx.lineWidth = Math.max(3, fit.fs * 0.22);
      ctx.strokeStyle = b.stroke;
      ctx.strokeText(txt, 0, 0);
    }
    ctx.fillStyle = b.color;
    ctx.fillText(txt, 0, 0);
    ctx.restore();
  };

  if (b.vertical) {
    const { cols, charStep, colStep } = fit;
    const totalW = (cols.length - 1) * colStep;
    const startX = cx + totalW / 2;
    for (let ci = 0; ci < cols.length; ci++) {
      const col = cols[ci];
      const colX = startX - ci * colStep;
      const colH = (col.length - 1) * charStep;
      const startY = cy - colH / 2;
      for (let ri = 0; ri < col.length; ri++) {
        const tok = col[ri];
        let gx = colX;
        let gy = startY + ri * charStep;
        if (tok.corner) { gx += fit.fs * 0.28; gy -= fit.fs * 0.26; }
        drawGlyph(tok.text, gx, gy, { rot: !!tok.rot, tcy: !!tok.tcy });
      }
    }
  } else {
    const { lines, lineStep } = fit;
    const totalH = (lines.length - 1) * lineStep;
    const startY = cy - totalH / 2;
    for (let li = 0; li < lines.length; li++) {
      drawGlyph(lines[li], cx, startY + li * lineStep);
    }
  }

  // 3) 旋转空间内绘制选中框 + 四角缩放点 + 顶部旋转柄
  if (interactive && selected) {
    ctx.strokeStyle = '#8f7bff';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(x0 - 3, y0 - 3, bw + 6, bh + 6);
    ctx.setLineDash([]);

    // 顶部旋转连接杆 + 琥珀色旋转柄
    const rotY = y0 - 22;
    ctx.strokeStyle = '#f5b95c';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(cx, y0 - 3);
    ctx.lineTo(cx, rotY + 6);
    ctx.stroke();
    ctx.fillStyle = '#f5b95c';
    ctx.strokeStyle = '#0d0e13';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, rotY, 6.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // 四角缩放手柄
    for (const [hx, hy] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]) {
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#8f7bff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(hx, hy, 5.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
  ctx.restore();

  // 4) 页面坐标下绘制绿色尾巴拖动点（不受旋转偏移干扰）
  if (interactive && selected && tailPx) {
    ctx.save();
    ctx.strokeStyle = 'rgba(52, 211, 153, 0.75)';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(tailPx[0], tailPx[1]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#34d399';
    ctx.strokeStyle = '#0d0e13';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(tailPx[0], tailPx[1], 6.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  // 5) AI 预览图专用编号徽标（B0/B1…，绝不会出现在用户编辑界面和导出图里）
  if (visionTag) {
    ctx.save();
    const tw = Math.max(24, 28 * scale);
    const th = Math.max(16, 20 * scale);
    const tx = clamp(x0 - 2, 2, areaW - tw - 2);
    const ty = clamp(y0 - th * 0.55, 2, areaH - th - 2);
    ctx.fillStyle = 'rgba(230, 57, 70, 0.92)';
    ctx.fillRect(tx, ty, tw, th);
    ctx.fillStyle = '#ffffff';
    ctx.font = `700 ${Math.max(10, Math.round(12 * scale))}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(visionTag, tx + tw / 2, ty + th / 2);
    ctx.restore();
  }
}

// ---------- 页内 AI 看图生成台词 Prompt & 容错 JSON 解析 ----------

export function buildAiDialoguePrompt({ panelCount, panelBoxes = [], tone = 'comedy', vertical = true, hint = '', isDynamic = false, startIndex = 0 } = {}) {
  const toneLabel = AI_DIALOGUE_TONES.find(([id]) => id === tone)?.[1] || '自然生动';
  const boxDesc = panelBoxes.length
    ? panelBoxes.map((b, i) => `格 #${startIndex + i + 1}: 相对位置 x=${b.x.toFixed(2)}..${(b.x + b.w).toFixed(2)}, y=${b.y.toFixed(2)}..${(b.y + b.h).toFixed(2)}`).join('\n')
    : `共 ${panelCount} 格（从 #${startIndex + 1} 到 #${startIndex + panelCount}）`;

  return [
    '【当前任务：漫画看图写对白气泡（本次无需写生图 TAG、无需调用任何工具，仅按要求输出合法 JSON 数组）】',
    '你是专业漫画编剧与嵌字师。请仔细观察附图中的漫画分镜画面（每个分镜格左上角标有 #1, #2... 编号，内部附有 0.25/0.5/0.75 浅青色坐标标尺线），根据人物神态、动作、场景关系创作自然贴切的中文漫画对白气泡，并把气泡精准放在画面留白处（天空、背景、边角），绝对不要遮挡人物的脸部和眼睛！',
    `风格要求：${toneLabel}。文字排版倾向：${vertical ? '日漫竖排（vertical=true，单条台词简短有力，6~18字为佳）' : '条漫横排（vertical=false，自然口语，6~22字为佳）'}。`,
    hint ? `用户补充剧情/人物设定：${hint}` : '',
    `当前画面的分镜格清单：\n${boxDesc}`,
    '可用气泡样式（根据情绪灵活搭配）：speech(普通椭圆) / rounded(圆角) / thought(内心云朵) / shout(爆发尖刺) / whisper(轻声虚线) / wavy(颤抖波浪) / flash(电波锯齿) / double(双层重音) / burst(冲击放射) / cloud_rect(柔和心声) / caption(旁白框) / sfx(拟声特效)。',
    '请**只输出一个合法 JSON 数组**（不要额外解释），数组每项代表一个气泡：',
    '```json',
    '[',
    '  {',
    `    "panel": ${startIndex + 1},`,
    '    "style": "speech",',
    '    "text": "台词内容（可含\\n手动换行）",',
    `    "vertical": ${vertical ? 'true' : 'false'},`,
    '    "rx": 0.78,',
    '    "ry": 0.22,',
    '    "rw": 0.28,',
    '    "rh": 0.42,',
    '    "tailRx": 0.56,',
    '    "tailRy": 0.42,',
    '    "rotation": 0',
    '  }',
    ']',
    '```',
    '字段说明：',
    `- panel：所属分镜格编号（1 起算，范围 ${startIndex + 1}..${startIndex + panelCount}）。每格建议 1~2 个气泡，节奏紧凑；纯氛围空镜可配旁白(caption)或省略。`,
    '- rx, ry：气泡中心在**该分镜格内部**的相对坐标（0~1）。rw, rh：气泡宽高占该格比例（0.15~0.55）。',
    '- tailRx, tailRy：气泡尖角指向说话人物嘴部的格内相对坐标（0~1）；caption / sfx / burst / cloud_rect 填 null。',
    isDynamic ? '- 当前为竖滑长条漫，rx/ry 为单格内相对坐标。' : '- 当前为漫画整页，rx/ry 为该格内部相对坐标，系统会自动换算到页面精确位置。',
  ].filter(Boolean).join('\n\n');
}

export function parseAiBubblesJson(raw) {
  const txt = String(raw || '').trim();
  if (!txt) throw new Error('模型返回了空内容');

  const candidates = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRe.exec(txt))) candidates.push(m[1].trim());
  candidates.push(txt);

  const firstBracket = txt.indexOf('[');
  const lastBracket = txt.lastIndexOf(']');
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    candidates.push(txt.slice(firstBracket, lastBracket + 1));
  }

  for (const cand of candidates) {
    const cleaned = cand.replace(/,\s*([}\]])/g, '$1');
    try {
      const parsed = JSON.parse(cleaned);
      const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.bubbles) ? parsed.bubbles : null);
      if (arr && arr.length) {
        return arr.filter((x) => x && typeof x === 'object' && String(x.text ?? x.content ?? x.dialogue ?? '').trim());
      }
    } catch {
      // try next candidate
    }
  }
  throw new Error('未能从 AI 回复中解析出有效的气泡 JSON，请重试或换一个视觉模型');
}
