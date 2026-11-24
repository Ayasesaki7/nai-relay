import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_COMIC_IMAGES,
  MAX_EXPORT_SLICE_H,
  COMIC_CATEGORIES,
  CANVAS_PRESETS,
  COMIC_TEMPLATES,
  templateById,
  presetById,
  insetPolygon,
  polyBounds,
  pointInPoly,
  smartDefaultPanY,
  computeCoverTransform,
  suggestNaiSize,
  planExportSlices,
  createComic,
} from '../web/js/comic.js';
import {
  BUBBLE_STYLES,
  STYLE_NO_TAIL,
  ANCHOR_PRESETS,
  bubbleStyleSvg,
  autoSizeBubble,
  normalizeBubble,
  applyBubblePatch,
  createDefaultBubble,
  tokenizeVertical,
  layoutVerticalColumns,
  layoutHorizontalLines,
  fitBubbleText,
  bubblePixelBox,
  hitTestBubbles,
  buildAiDialoguePrompt,
  parseAiBubblesJson,
} from '../web/js/comic-bubbles.js';
import { FREE_PIXELS } from '../web/js/nai.js';

function signedArea(pts) {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % pts.length];
    a += x0 * y1 - x1 * y0;
  }
  return a / 2;
}

test('COMIC_TEMPLATES integrity: 14 templates, 4 categories, valid clockwise polygons', () => {
  assert.equal(MAX_COMIC_IMAGES, 60);
  assert.equal(COMIC_TEMPLATES.length, 14);

  const catIds = new Set(COMIC_CATEGORIES.map(([id]) => id));
  const presetIds = new Set(CANVAS_PRESETS.map((p) => p.id));
  const seen = new Set();

  for (const tpl of COMIC_TEMPLATES) {
    assert.ok(!seen.has(tpl.id), `duplicate template id: ${tpl.id}`);
    seen.add(tpl.id);
    assert.ok(catIds.has(tpl.cat) && tpl.cat !== 'all', `invalid cat: ${tpl.cat}`);
    assert.ok(presetIds.has(tpl.preset), `invalid preset: ${tpl.preset}`);
    assert.ok(tpl.panels.length >= 3, `${tpl.id} should have >=3 panels`);

    for (const poly of tpl.panels) {
      assert.ok(poly.length >= 3);
      for (const [x, y] of poly) {
        assert.ok(x >= -1e-6 && x <= 1 + 1e-6, `${tpl.id} x out of range: ${x}`);
        assert.ok(y >= -1e-6 && y <= 1 + 1e-6, `${tpl.id} y out of range: ${y}`);
      }
      assert.ok(signedArea(poly) > 0.01, `${tpl.id} panel must be clockwise with positive area`);
    }
  }

  for (const cat of ['4koma', 'manga', 'diag', 'strip']) {
    assert.ok(COMIC_TEMPLATES.some((t) => t.cat === cat), `missing category ${cat}`);
  }
  const webtoon = templateById('webtoon-dynamic');
  assert.equal(webtoon.dynamic, true);
  assert.equal(presetById('b5').w, 1440);
});

test('insetPolygon keeps outer edges flush with pad and maintains parallel diagonal gutters', () => {
  const grid = templateById('grid-2x2');
  const tl = insetPolygon(grid.panels[0], 20, 1000, 1000, 40);
  const tr = insetPolygon(grid.panels[1], 20, 1000, 1000, 40);
  const bl = insetPolygon(grid.panels[2], 20, 1000, 1000, 40);
  const bTL = polyBounds(tl);
  const bTR = polyBounds(tr);
  const bBL = polyBounds(bl);

  assert.ok(Math.abs(bTL.x - 40) < 0.01);
  assert.ok(Math.abs(bTL.y - 40) < 0.01);
  assert.ok(Math.abs((bTR.x - (bTL.x + bTL.w)) - 20) < 0.01);
  assert.ok(Math.abs((bBL.y - (bTL.y + bTL.h)) - 20) < 0.01);

  const diag = templateById('diag-3-slash');
  const gutter = 24;
  const p0 = insetPolygon(diag.panels[0], gutter, 1000, 1500, 30);
  const p1 = insetPolygon(diag.panels[1], gutter, 1000, 1500, 30);
  const ux = p1[1][0] - p1[0][0];
  const uy = p1[1][1] - p1[0][1];
  const len = Math.hypot(ux, uy);
  const distToLine = (pt) => Math.abs((pt[0] - p1[0][0]) * uy - (pt[1] - p1[0][1]) * ux) / len;
  assert.ok(Math.abs(distToLine(p0[2]) - gutter) < 0.05);
  assert.ok(Math.abs(distToLine(p0[3]) - gutter) < 0.05);
});

test('pointInPoly accurately hit-tests diagonal trapezoids', () => {
  const diag = templateById('diag-3-slash');
  const p0 = insetPolygon(diag.panels[0], 20, 1000, 1000, 20);
  const p1 = insetPolygon(diag.panels[1], 20, 1000, 1000, 20);
  assert.equal(pointInPoly(100, 100, p0), true);
  assert.equal(pointInPoly(100, 100, p1), false);
  assert.equal(pointInPoly(500, 500, p1), true);
  assert.equal(pointInPoly(500, 500, p0), false);
  assert.equal(pointInPoly(5, 5, p0), false);
});

test('smartDefaultPanY protects character heads in wide panels and contain mode shows full image', () => {
  // Portrait image placed in a wide top banner -> positive panY shifts view upward toward head/face
  const pan = smartDefaultPanY(832, 1216, 1360, 420);
  assert.ok(pan > 0.4, `expected positive upper-portrait panY, got ${pan}`);
  assert.equal(smartDefaultPanY(1216, 832, 1360, 900), 0);

  // Cover mode fills and clamps
  const base = computeCoverTransform(800, 1200, 400, 400, 0, 0, 1, 'cover');
  assert.equal(base.drawW, 400);
  assert.equal(base.drawH, 600);
  assert.equal(base.dy, -100);
  assert.equal(computeCoverTransform(800, 1200, 400, 400, 0, 5, 1, 'cover').dy, 0);

  // Contain mode fits 100% of portrait image inside wide box without cropping
  const contain = computeCoverTransform(800, 1200, 1200, 400, 0, 0, 1, 'contain');
  assert.ok(contain.drawH <= 400.01 && contain.drawW <= 1200.01);
  assert.ok(Math.abs(contain.drawH - 400) < 0.01);
});

test('suggestNaiSize returns 64px-aligned Opus-safe sizes matching panel aspect ratio', () => {
  const cases = [
    [600, 900],
    [1200, 750],
    [800, 800],
    [1400, 380],
    [360, 1200],
  ];
  for (const [w, h] of cases) {
    const s = suggestNaiSize(w, h);
    assert.equal(s.width % 64, 0);
    assert.equal(s.height % 64, 0);
    assert.ok(s.width * s.height <= FREE_PIXELS);
    if (w > h * 1.2) assert.ok(s.width > s.height);
    if (h > w * 1.2) assert.ok(s.height > s.width);
  }
});

test('planExportSlices splits 60-panel tall webtoon into safe <=12000px slices with full coverage', () => {
  const heights = Array.from({ length: 60 }, (_, i) => (i % 3 === 0 ? 1400 : 1080));
  const slices = planExportSlices(heights, 24, 32, MAX_EXPORT_SLICE_H);
  assert.ok(slices.length >= 6);
  const covered = [];
  for (const sl of slices) {
    assert.ok(sl.indices.length > 0);
    assert.ok(sl.height <= MAX_EXPORT_SLICE_H);
    covered.push(...sl.indices);
  }
  assert.deepEqual(covered, Array.from({ length: 60 }, (_, i) => i));
});

test('normalizeBubble converts panel-relative coordinates, anchors, auto-sizing, and all 12 styles', () => {
  assert.equal(BUBBLE_STYLES.length, 12);
  for (const [id] of BUBBLE_STYLES) {
    assert.ok(bubbleStyleSvg(id).includes('<svg'), `missing svg for ${id}`);
  }
  assert.ok(STYLE_NO_TAIL.has('burst') && STYLE_NO_TAIL.has('cloud_rect') && !STYLE_NO_TAIL.has('double'));

  const panelRect = { x: 0.5, y: 0.3, w: 0.5, h: 0.4 };
  const b = normalizeBubble({
    panel_index: 2, style: 'double', text: '真的假的！？',
    rx: 0.8, ry: 0.25, rw: 0.3, rh: 0.5, tailRx: 0.4, tailRy: 0.6, rotation: -15,
  }, { panelRect, isDynamic: false });

  assert.equal(b.panelIdx, 2);
  assert.equal(b.style, 'double');
  assert.equal(b.rotation, -15);
  assert.ok(Math.abs(b.x - 0.9) < 0.001);
  assert.ok(Math.abs(b.y - 0.4) < 0.001);
  assert.ok(Math.abs(b.w - 0.15) < 0.001);
  assert.ok(Math.abs(b.h - 0.2) < 0.001);
  assert.ok(Math.abs(b.tailX - 0.7) < 0.001);
  assert.ok(Math.abs(b.tailY - 0.54) < 0.001);

  // Anchor shortcut & auto-sizing
  assert.ok(ANCHOR_PRESETS['top-right']);
  const shortSz = autoSizeBubble('啊！', { vertical: true });
  const longSz = autoSizeBubble('今天下午放学以后我们一起去天台看日落吧！', { vertical: true });
  assert.ok(longSz.rw >= shortSz.rw && longSz.rh > shortSz.rh);
  const anchored = normalizeBubble({ panel_index: 0, text: '哈喽', anchor: 'top-left' }, { panelRect });
  assert.ok(anchored.x > panelRect.x && anchored.x < panelRect.x + panelRect.w * 0.4);
  assert.ok(anchored.tailX > anchored.x);

  const cap = createDefaultBubble('caption', 0, { panelRect });
  assert.equal(cap.style, 'caption');
  assert.equal(cap.tailX, null);
});

test('applyBubblePatch supports drag(dx/dy), scale, and universal rotation on any bubble style', () => {
  const b = normalizeBubble({ id: 'b1', style: 'speech', text: '测试', x: 0.5, y: 0.4, w: 0.2, h: 0.3, tailX: 0.4, tailY: 0.6 });
  const moved = applyBubblePatch(b, { dx: 0.1, dy: -0.05, scale: 0.7, rotation: 25 });
  assert.ok(Math.abs(moved.x - 0.6) < 0.001);
  assert.ok(Math.abs(moved.y - 0.35) < 0.001);
  assert.ok(Math.abs(moved.tailX - 0.5) < 0.001);
  assert.ok(Math.abs(moved.tailY - 0.55) < 0.001);
  assert.ok(Math.abs(moved.w - 0.14) < 0.001);
  assert.ok(Math.abs(moved.h - 0.21) < 0.001);
  assert.equal(moved.rotation, 25);
});

test('vertical & horizontal bubble typography handles Tate-chu-yoko, punctuation, and auto-fit', () => {
  const toks = tokenizeVertical('等等…什么！？');
  assert.equal(toks.length, 6);
  assert.equal(toks[2].rot, true);
  assert.equal(toks[5].tcy, true);
  assert.equal(toks[5].text, '！？');

  const cols = layoutVerticalColumns('今天天气真好啊，一起去逛街吧！', 5);
  assert.ok(cols.length >= 3);

  const lines = layoutHorizontalLines('今天天气真好啊，一起去逛街吧！', 6);
  assert.ok(lines.length >= 2);

  const fitV = fitBubbleText('喂，别跑这么快呀！', 140, 220, { vertical: true, scale: 1 });
  assert.ok(fitV.fs >= 10 && fitV.cols.length >= 1);
  const fitH = fitBubbleText('喂，别跑这么快呀！', 220, 120, { vertical: false, scale: 1 });
  assert.ok(fitH.fs >= 10 && fitH.lines.length >= 1);
});

test('hitTestBubbles supports rotate handle, tail handle, rotated corners, and body', () => {
  const b = normalizeBubble({ id: 'b1', x: 0.5, y: 0.4, w: 0.2, h: 0.2, tailX: 0.35, tailY: 0.65, rotation: 30, text: '嗨' });
  const box = bubblePixelBox(b, 1000, 1000);

  const rotHit = hitTestBubbles(box.rotHandle[0], box.rotHandle[1], [b], 1000, 1000, 'b1');
  assert.equal(rotHit?.part, 'rotate');

  const tailHit = hitTestBubbles(box.tailPx[0], box.tailPx[1], [b], 1000, 1000, 'b1');
  assert.equal(tailHit?.part, 'tail');

  const bodyHit = hitTestBubbles(box.cx, box.cy, [b], 1000, 1000, null);
  assert.equal(bodyHit?.part, 'body');
  assert.equal(bodyHit?.bubble.id, 'b1');

  assert.equal(hitTestBubbles(10, 10, [b], 1000, 1000, 'b1'), null);
});

test('comic.agent.editBubbles guards replace_page from wiping bubbles and supports bubble_index batch updates', () => {
  const comic = createComic({
    api: {}, toast: () => {}, openModal: () => () => {}, confirmDialog: async () => true,
    saveBlob: () => {}, getHistory: () => [], thumbUrl: () => '', applyPanelRatio: () => {}, saveToGallery: () => {},
  });

  // Add initial bubbles
  const r1 = comic.agent.editBubbles({
    mode: 'add',
    bubbles: [
      { panel_index: 0, style: 'speech', text: '第一句', anchor: 'top-right' },
      { panel_index: 1, style: 'wavy', text: '第二句', anchor: 'top-left' },
    ],
  });
  assert.equal(r1.bubbles.length, 2);
  assert.equal(r1.bubbles[0].tag, 'B0');

  // replace_page with empty/invalid payload MUST throw and keep existing 2 bubbles intact!
  assert.throws(() => comic.agent.editBubbles({ mode: 'replace_page', bubbles: [] }));
  assert.throws(() => comic.agent.editBubbles({ mode: 'replace_page' }));
  assert.equal(comic.agent.inspect().pages[0].bubbles.length, 2);

  // replace_page tolerates JSON-stringified bubbles and content alias
  const r2 = comic.agent.editBubbles({
    mode: 'replace_page',
    bubbles: JSON.stringify([{ panel_index: 0, style: 'flash', content: '电波消息！', anchor: 'top-right' }]),
  });
  assert.equal(r2.bubbles.length, 1);
  assert.equal(r2.bubbles[0].text, '电波消息！');
  assert.equal(r2.bubbles[0].style, 'flash');

  // update via bubble_index=0 supports dx/dy/scale/rotation
  const before = r2.bubbles[0];
  const r3 = comic.agent.editBubbles({
    mode: 'update',
    bubbles: [{ bubble_index: 0, dx: -0.05, scale: 0.8, rotation: -18 }],
  });
  assert.ok(Math.abs(r3.bubbles[0].x - (before.x - 0.05)) < 0.002);
  assert.ok(Math.abs(r3.bubbles[0].w - before.w * 0.8) < 0.002);
  assert.equal(r3.bubbles[0].rotation, -18);

  // explicit clear_page clears all bubbles
  const r4 = comic.agent.editBubbles({ mode: 'clear_page' });
  assert.equal(r4.bubbles.length, 0);
});

test('parseAiBubblesJson extracts bubbles from fenced markdown, trailing commas, and wrapper objects', () => {
  const prompt = buildAiDialoguePrompt({ panelCount: 4, tone: 'comedy', vertical: true, hint: '校园吐槽' });
  assert.ok(prompt.includes('校园吐槽') && prompt.includes('日常吐槽'));

  const fenced = '好的，这是配词：\n```json\n[\n  {"panel": 1, "style": "speech", "text": "又迟到了！", "rx": 0.75, "ry": 0.2},\n]\n```\n希望对你有帮助！';
  const r1 = parseAiBubblesJson(fenced);
  assert.equal(r1.length, 1);
  assert.equal(r1[0].text, '又迟到了！');

  const wrapped = '{"bubbles":[{"panel":2,"text":"完蛋了…","style":"thought"}]}';
  const r2 = parseAiBubblesJson(wrapped);
  assert.equal(r2.length, 1);
  assert.equal(r2[0].style, 'thought');

  assert.throws(() => parseAiBubblesJson('没有任何 JSON 内容'));
});
