import * as N from './nai.js';
import { createTagPanel, CJK, toPrompt, fmtCount } from './tags.js';
import { createTagBoard, resolvePrompt, splitPrompt, history, resetHistories, attachWeightHighlight, refreshWeightHighlights } from './prompt.js';
import { createLibrary } from './library.js';
import { createGallery } from './gallery.js';
import { createQueue } from './queue.js';
import { createAssets } from './assets.js';
import { createBooru } from './booru.js';
import { createComic } from './comic.js';
import { createAgent } from './agent.js';
import { createShell, UI_MODE, switchUi } from './shell.js';
import { openShareModal } from './share.js';
import { parseNaiStream } from './stream.js';
import {
  $, h, icon, b64ToBlob, dataUrlToBlob, blobToB64, bytesToB64, hashString, padForReference, bucketForReference, fitDims, resizeToPng, makeThumb,
  quantizeMask, unzip, isImageBytes, readPngText, readStealthMeta, zipFiles, store, safeStorage, uid, randomSeed, clamp,
  debounce,
} from './util.js';

const KEY_STORAGE = 'nai-studio:key';
const STATE_STORAGE = 'nai-studio:state';
// 只持久化文字和数值参数；参考图、底图体积大，只留在内存里
const PERSIST = [
  'modelId', 'prompt', 'negative', 'ucPreset', 'quality', 'characters', 'autoPosition', 'width', 'height', 'steps',
  'scale', 'sampler', 'noiseSchedule', 'cfgRescale', 'seed', 'nSamples', 'variety', 'transparent', 'refTab', 'streamPreview',
];
const PARAM_KEYS = PERSIST.filter((k) => k !== 'refTab' && k !== 'streamPreview');
const BASE_MAX_AREA = 1536 * 1024;
const MAX_VIBES = 10;

const defaults = () => ({
  modelId: 'nai-diffusion-4-5-full',
  prompt: '',
  negative: '',
  ucPreset: 'heavy',
  quality: true,
  characters: [],
  autoPosition: true,
  width: 832,
  height: 1216,
  steps: 28, // 28 步是 Opus 每批免单的门槛，超了才扣 Anlas
  scale: 5,
  sampler: 'k_euler_ancestral',
  noiseSchedule: 'karras',
  cfgRescale: 0,
  seed: '',
  nSamples: 1,
  variety: false,
  transparent: false,
  streamPreview: true,
  refTab: 'charRef',
  base: null,
  charRefs: [],
  vibes: [],
});

const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => obj && obj[k] !== undefined).map((k) => [k, obj[k]]));

// 设置按用户分开保存，登录后再读取（见 loadUserState）
const S = defaults();

const app = {
  key: safeStorage(KEY_STORAGE) || '',
  sub: null,
  queue: null,
  busy: null,
  busyLabel: '',
  view: null,
  viewUrl: null,
  liveUrl: null,
  liveActive: false,
  liveHidden: false,
  history: [],
  histQuery: '',
  histFilter: 'all',
  thumbUrls: new Map(),
  pollTimer: null,
  user: null, // { id, name, admin }
  select: null, // 历史多选模式下选中的 id
  lastPick: -1,
};

const stateKey = () => `${STATE_STORAGE}:${app.user.id}`;
const persist = () => app.user && safeStorage(stateKey(), pick(S, PERSIST));
const save = debounce(persist, 300);
const model = () => N.modelById(S.modelId);
const caps = () => N.capsOf(model());
const cur = () => (app.view ? app.view.items[app.view.index] : null);
const api = N.createApi(() => app.key, () => logout('密钥已失效，请重新输入'));
// TAG 检索面板、词库可以往这些输入框里加词：正面、负面、各个角色
let lastTagTarget = 'prompt';
const promptTargets = () => [
  { id: 'prompt', label: '正面', ta: $('#prompt'), negTa: $('#negative') },
  { id: 'negative', label: '负面', ta: $('#negative') },
  ...S.characters.map((ch, i) => ({
    id: `char:${ch.id}`,
    label: `角色 ${i + 1}`,
    ta: document.querySelector(`textarea[data-char="${ch.id}"]`),
    negTa: document.querySelector(`textarea[data-char-neg="${ch.id}"]`),
  })),
].filter((t) => t.ta);
const tagPanel = createTagPanel({
  api,
  toast: (...a) => toast(...a),
  beforeEdit: () => { sug.skip = true; },
  targets: promptTargets,
  initialTarget: () => lastTagTarget,
  favorite: (text, anchor) => library.quickFavorite(text, anchor),
});
const library = createLibrary({
  api,
  getKey: () => app.key,
  toast: (...a) => toast(...a),
  openModal: (...a) => openModal(...a),
  confirmDialog: (...a) => confirmDialog(...a),
  openMenu: (...a) => openMenu(...a),
  targets: promptTargets,
  initialTarget: () => lastTagTarget,
  editPrompt: (ta, v) => editPrompt(ta, v),
  cnOf: (t) => tagPanel.cnOf(t),
  openPage: (o) => shell?.openPage(o),
  hasPendingPage: () => shell?.hasPendingPage(),
  getPromptState: () => structuredClone(pick(S, SNAPSHOT_KEYS)),
  applyPromptState: (d) => applyPromptState(d),
});
const SNAPSHOT_KEYS = ['prompt', 'negative', 'characters', 'quality', 'ucPreset', 'autoPosition'];
const gallery = createGallery({
  api,
  toast: (...a) => toast(...a),
  openModal: (...a) => openModal(...a),
  confirmDialog: (...a) => confirmDialog(...a),
  openMenu: (...a) => openMenu(...a),
  makeThumb: (b) => makeThumb(b),
  openPage: (o) => shell?.openPage(o),
  hasPendingPage: () => shell?.hasPendingPage(),
  showRecords: (recs) => showView(recs, 0),
  restoreParams: (rec) => importDialog(rec.blob, null, { params: rec.params, rec }),
  downloadMany: (recs) => downloadMany(recs),
  onChange: () => paintStar(),
});
const queue = createQueue({
  toast: (...a) => toast(...a),
  openModal: (...a) => openModal(...a),
  confirmDialog: (...a) => confirmDialog(...a),
  freeze: () => freezeState(),
  clearSeed: () => { S.seed = ''; syncControls(); save(); toast('种子已改成随机', 'ok'); },
  problem: (st) => generateProblem(st),
  cost: (st) => {
    const c = costInfo(st);
    return c ? { anlas: c.anlas, text: c.text } : null;
  },
  describe: (st) => describeState(st),
  run: (st, label) => queueRun(st, label),
  isBusy: () => !!app.busy,
  abort: () => app.busy?.abort(),
  showRecords: (recs) => { shell?.nav?.('create'); showView(recs, 0); },
  anlas: () => app.sub?.anlas ?? null,
  onChange: () => paintQueueBtn(),
});
const assets = createAssets({
  api,
  toast: (...a) => toast(...a),
  openModal: (...a) => openModal(...a),
  confirmDialog: (...a) => confirmDialog(...a),
  openMenu: (...a) => openMenu(...a),
  makeThumb: (b) => makeThumb(b),
  saveBlob: (b, n) => saveBlob(b, n),
  openPage: (o) => shell?.openPage(o),
  hasPendingPage: () => shell?.hasPendingPage(),
  inUse: (x) => (x.kind === 'vibe' ? S.vibes : S.charRefs).some((r) => r.asset === x.id),
  use: (items) => useAssets(items),
  unuse: (x) => unuseAsset(x),
  modelName: (id) => modelLabel(id),
});
const booru = createBooru({
  api,
  getKey: () => app.key,
  toast: (...a) => toast(...a),
  openModal: (...a) => openModal(...a),
  saveBlob: (b, n) => saveBlob(b, n),
  targets: promptTargets,
  initialTarget: () => lastTagTarget,
  editPrompt: (ta, v) => editPrompt(ta, v),
  openPage: (o) => shell?.openPage(o),
  hasPendingPage: () => shell?.hasPendingPage(),
  importBlob: (blob) => handleImported(blob),
});
const comic = createComic({
  api,
  toast: (...a) => toast(...a),
  openModal: (...a) => openModal(...a),
  confirmDialog: (...a) => confirmDialog(...a),
  saveBlob: (b, n) => saveBlob(b, n),
  openPage: (o) => shell?.openPage(o),
  hasPendingPage: () => shell?.hasPendingPage(),
  openNav: () => (shell ? shell.nav('comic') : comic.open()),
  getHistory: () => app.history,
  thumbUrl: (rec) => thumbUrl(rec),
  getLlmRuntime: () => agent.getLlmRuntime(),
  applyPanelRatio: (w, hh) => {
    if (S.base) {
      toast('当前设置了底图，画幅跟随底图；移除底图后可自由调整比例', 'info', 4000);
    } else {
      S.width = w;
      S.height = hh;
      syncControls();
      changed('width');
      toast(`已按分镜比例设好画布 ${w}×${hh}，生图后回来填格吧`, 'ok', 3500);
    }
    if (shell) shell.nav('create');
    else comic.close();
  },
  saveToGallery: (rec, anchor) => gallery.saveWithPicker([rec], anchor),
});

const agent = createAgent({
  api,
  getKey: () => app.key,
  isAdmin: () => !!app.user?.admin,
  toast: (...a) => toast(...a),
  openModal: (...a) => openModal(...a),
  confirmDialog: (...a) => confirmDialog(...a),
  openMenu: (...a) => openMenu(...a),
  getState: () => S,
  captureState: () => snapshotParams(),
  applyParams: (p) => applyParams(p),
  freezeState: () => freezeState(),
  generateProblem: (src) => generateProblem(src),
  costInfo: (src) => costInfo(src),
  agentGenerate: (frozen) => agentGenerate(frozen),
  // 批量：把一组带各自提示词的状态推进队列，由队列按顺序出图。
  enqueueBatch: (states) => {
    let added = 0;
    for (const st of states) {
      if (queue.addState(st, 1)) added++;
    }
    return added;
  },
  getHistory: () => app.history,
  library: library.agent,
  comic: comic.agent,
  mount: UI_MODE === 'studio' ? () => $('#agent-dock') : undefined,
  onClose: () => shell?.nav('create'),
});

// 新版界面：左侧导航，各功能是独立页面；旧版没有外壳，功能都是弹窗
const shell = UI_MODE === 'studio' ? createShell({
  openAgent: () => agent.open(),
  closeAgent: () => agent.close(),
  open: {
    booru: () => booru.open(),
    gallery: () => gallery.open(),
    comic: () => comic.open(),
    assets: () => assets.open(),
    library: () => library.open(),
  },
}) : null;

/** 程序改提示词输入框：记进撤销栈，然后触发 input 让设置和标签视图跟着更新 */
function editPrompt(ta, value) {
  if (ta.value === value) return;
  const hs = history(ta.dataset.hist || ta.id);
  hs.undo.push(ta.value);
  if (hs.undo.length > 100) hs.undo.shift();
  hs.redo.length = 0;
  setPrompt(ta, value);
}

function setPrompt(ta, value) {
  ta.value = value;
  sug.skip = true;
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  sug.skip = false;
}

function applyPromptState(d) {
  editPrompt($('#prompt'), d.prompt ?? '');
  editPrompt($('#negative'), d.negative ?? '');
  for (const k of ['quality', 'ucPreset', 'autoPosition']) if (d[k] !== undefined) S[k] = d[k];
  S.characters = (Array.isArray(d.characters) ? d.characters : []).map((c) => ({ enabled: true, prompt: '', negative: '', x: 0.5, y: 0.5, ...c, id: uid() }));
  syncControls();
  renderCharacters();
  changed('quality');
}

// ---------- 标签模式 ----------

const TAGMODE_STORAGE = 'nai-studio:tagmode';
const boards = new Set();

function mountBoard(ta) {
  const b = createTagBoard(ta, {
    edit: setPrompt,
    cnOf: (t) => tagPanel.cnOf(t),
    isKnown: (t) => tagPanel.known(t),
    translate: (names) => tagPanel.translate(names),
    attachSuggest,
    favorite: (text, anchor) => library.quickFavorite(ta.id === 'negative' || ta.classList.contains('neg') ? { text: '', neg: text } : text, anchor),
    lookup: (text) => {
      const id = ta.dataset.char ? `char:${ta.dataset.char}` : ta.id;
      if (promptTargets().some((t) => t.id === id)) lastTagTarget = id;
      tagPanel.open(text);
    },
  });
  boards.add(b);
  attachWeightHighlight(ta);
  if (document.body.classList.contains('tagmode')) b.render();
  return b;
}

function refreshBoards() {
  if (!document.body.classList.contains('tagmode')) return;
  for (const b of [...boards]) {
    if (!b.el.isConnected) boards.delete(b);
    else b.render();
  }
}

function setTagMode(on) {
  document.body.classList.toggle('tagmode', on);
  safeStorage(TAGMODE_STORAGE, on ? 1 : null);
  for (const b of $('#mode-toggle').children) b.classList.toggle('on', (b.dataset.mode === 'tag') === on);
  closeSuggest();
  refreshBoards();
}

// ---------- 通用 UI ----------

function toast(msg, type = 'info', ms = 3600, action = null) {
  const el = h('div', { class: `toast ${type}` }, h('span', {}, msg));
  let done = false;
  const dismiss = () => {
    if (done) return;
    done = true;
    el.classList.add('out');
    setTimeout(() => el.remove(), 260);
  };
  if (action) {
    el.append(h('button', {
      type: 'button',
      class: 'toast-act',
      onclick: () => { dismiss(); action.run(); },
    }, action.label));
  }
  $('#toasts').append(el);
  setTimeout(dismiss, ms);
}

function openModal({ title, body, foot, wide = false, cls = '', onClose }) {
  const overlay = h('div', { class: 'overlay' });
  const onKey = (e) => e.key === 'Escape' && close();
  function close() {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
    onClose?.();
  }
  overlay.append(
    h('div', { class: `modal${wide ? ' wide' : ''}${cls ? ` ${cls}` : ''}` },
      h('div', { class: 'modal-head' }, h('span', {}, title), h('button', { class: 'icon-btn', type: 'button', onclick: close }, icon('x'))),
      h('div', { class: 'modal-body' }, body),
      foot ? h('div', { class: 'modal-foot' }, foot) : null),
  );
  overlay.addEventListener('mousedown', (e) => e.target === overlay && close());
  document.body.append(overlay);
  document.addEventListener('keydown', onKey);
  return close;
}

function confirmDialog(message, okLabel = '确定') {
  return new Promise((resolve) => {
    let ok = false;
    const close = openModal({
      title: '确认',
      body: h('p', { class: 'muted', style: { margin: 0 } }, message),
      foot: [
        h('button', { class: 'btn ghost', type: 'button', onclick: () => close() }, '取消'),
        h('button', { class: 'btn primary', type: 'button', onclick: () => { ok = true; close(); } }, okLabel),
      ],
      onClose: () => resolve(ok),
    });
  });
}

function slider({ min, max, step, get, set }) {
  const decimals = (String(step).split('.')[1] || '').length;
  const range = h('input', { type: 'range', min, max, step });
  const num = h('input', { type: 'number', min, max, step });
  const paint = (v) => {
    range.value = v;
    num.value = (+v).toFixed(decimals);
    range.style.setProperty('--p', `${((v - min) / (max - min)) * 100}%`);
  };
  range.addEventListener('input', () => {
    const v = +(+range.value).toFixed(decimals);
    set(v);
    paint(v);
  });
  num.addEventListener('change', () => {
    const v = +clamp(+num.value || 0, min, max).toFixed(decimals);
    set(v);
    paint(v);
  });
  const el = h('div', { class: 'slider' }, range, num);
  el.sync = () => paint(get());
  el.sync();
  return el;
}

const field = (label, control) => h('div', { class: 'field' }, h('label', {}, label), control);

function seg(options, value, onPick, cls = '') {
  const el = h('div', { class: `seg ${cls}` });
  for (const [v, label] of options) {
    el.append(h('button', {
      type: 'button',
      class: v === value ? 'on' : '',
      onclick: (e) => {
        for (const b of el.children) b.classList.toggle('on', b === e.currentTarget);
        onPick(v);
      },
    }, label));
  }
  return el;
}

function pickImages(multiple = false) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept: 'image/*', multiple });
    input.onchange = () => resolve([...input.files]);
    input.click();
  });
}

let dragDepth = 0;
function resetDrop() {
  dragDepth = 0;
  $('#drop-hint').hidden = true;
}

// 拖放来源可能是文件，也可能是右侧的历史图片
async function blobsFromDrop(e) {
  const id = e.dataTransfer.getData('text/x-nai-id');
  if (id) {
    const rec = app.history.find((r) => r.id === id);
    return rec ? [rec.blob] : [];
  }
  return [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/'));
}

function dropzone(label, sub, onFiles, multiple = false) {
  const dz = h('div', { class: 'dropzone', onclick: async () => onFiles(await pickImages(multiple)) },
    icon('upload', 20), h('div', {}, label), sub ? h('small', {}, sub) : null);
  dz.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dz.classList.add('over');
  });
  dz.addEventListener('dragleave', () => dz.classList.remove('over'));
  dz.addEventListener('drop', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    dz.classList.remove('over');
    resetDrop();
    const blobs = await blobsFromDrop(e);
    if (blobs.length) onFiles(multiple ? blobs : blobs.slice(0, 1));
  });
  return dz;
}

function removeBtn(onclick) {
  return h('button', { class: 'icon-btn', type: 'button', title: '移除', onclick }, icon('trash', 14));
}

// ---------- 控件绑定 ----------

const sliders = [];

function buildStatic() {
  $('#uc-preset').append(...N.UC_PRESETS.map((p) => h('option', { value: p.id }, p.label)));
  $('#sampler').append(...N.SAMPLERS.map(([v, l]) => h('option', { value: v }, l)));
  $('#noise-schedule').append(...N.NOISE_SCHEDULES.map((v) => h('option', { value: v }, v)));
  $('#logout').append(icon('logout'));
  if ($('#settings-open') && !$('#settings-open .st-ic')) $('#settings-open').append(icon('sliders', 15));
  $('#seed-dice').append(icon('dice'));
  $('#seed-clear').append(icon('x', 14));
  $('#hist-clear').append(icon('trash', 15));
  $('#hist-select').append(icon('check', 15));

  for (const ph of document.querySelectorAll('[data-slider]')) {
    const key = ph.dataset.slider;
    const s = slider({
      min: +ph.dataset.min, max: +ph.dataset.max, step: +ph.dataset.step,
      get: () => S[key],
      set: (v) => { S[key] = v; changed(key); },
    });
    ph.replaceWith(s);
    sliders.push(s);
  }

  const tools = [
    ['download', '下载', downloadCurrent],
    ['copy', '复制', copyCurrent],
    ['share', '分享', () => openShareModal(cur(), { openModal, toast, saveBlob })],
    ['star', '收藏', (e) => gallery.starMenu(cur(), e.currentTarget)],
    'sep',
    ['image', '设为底图', () => setBase(cur().blob)],
    ['brush', '局部重绘', () => setBase(cur().blob, true)],
    ['grid', '变体', varyCurrent, true],
    ['upscale', '放大', upscaleCurrent],
    ['wand', '导演工具', (e) => openDirectorMenu(e.currentTarget)],
    'sep',
    ['reuse', '复用参数', reuseCurrent, true],
    ['hash', '用此种子', useSeedCurrent, true],
  ];
  for (const t of tools) {
    if (t === 'sep') {
      $('#tools').append(h('span', { class: 'sep' }));
      continue;
    }
    const [ic, label, fn, needParams] = t;
    const b = h('button', { class: 'btn', type: 'button', title: label, onclick: (e) => cur() && fn(e) }, icon(ic, 15), h('span', {}, label));
    if (needParams) b.dataset.needParams = '1';
    if (ic === 'star') b.id = 'star-btn';
    if (ic === 'grid') b.id = 'vary-btn';
    if (ic === 'upscale' || ic === 'wand' || ic === 'grid') {
      b.dataset.cost = ic;
      b.append(h('small', { class: 'tool-cost' }));
    }
    if (ic === 'grid') {
      const opt = h('button', {
        class: 'btn vary-opt', id: 'vary-opt-btn', type: 'button', title: '调整变体强度、张数与参考图',
        onclick: (e) => cur() && openVaryPopover(e.currentTarget),
      }, icon('down', 12));
      opt.dataset.needParams = '1';
      $('#tools').append(h('span', { class: 'vary-group' }, b, opt));
    } else {
      $('#tools').append(b);
    }
  }
  const filters = $('#hist-filters');
  if (filters) {
    filters.replaceChildren(...N.HISTORY_FILTERS.map(([id, label]) => h('button', {
      type: 'button', class: id === app.histFilter ? 'on' : '', 'data-f': id,
      onclick: () => {
        app.histFilter = id;
        paintHistFilters();
        renderHistory();
      },
    }, label)));
  }
}

function bindControls() {
  for (const el of document.querySelectorAll('[data-key]')) {
    const key = el.dataset.key;
    const ev = el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input';
    el.addEventListener(ev, () => {
      let v = el.type === 'checkbox' ? el.checked : el.value;
      if (key === 'seed') {
        v = v.replace(/\D/g, '').slice(0, 10);
        if (v && +v > 4294967295) v = '4294967295';
        el.value = v;
      }
      if ('num' in el.dataset) {
        v = parseInt(v, 10);
        if (!Number.isFinite(v)) return;
      }
      S[key] = v;
      changed(key);
    });
  }
  for (const k of ['width', 'height']) {
    $(`[data-key=${k}]`).addEventListener('change', (e) => {
      S[k] = clamp(Math.round((+e.target.value || 64) / 64) * 64, 64, 3072);
      e.target.value = S[k];
      changed(k);
    });
  }
  for (const ta of document.querySelectorAll('.controls textarea.tag-input')) {
    attachSuggest(ta);
    mountBoard(ta);
  }
  $('#tag-open').append(icon('tag', 13), h('span', {}, 'TAG 检索'));
  $('#tag-open').addEventListener('click', () => tagPanel.toggleOpen());
  $('#lib-open').append(icon('book', 13), h('span', {}, '词库'));
  $('#lib-open').addEventListener('click', () => library.open('fav'));
  $('#snap-open').append(icon('camera', 13), h('span', {}, '快照'));
  $('#snap-open').addEventListener('click', () => library.open('snap'));
  $('#booru-open').append(icon('compass', 15), h('span', {}, '灵感画廊'));
  $('#booru-open').addEventListener('click', () => booru.open());
  $('#gallery-open').append(icon('cloud', 15), h('span', {}, '我的图库'));
  $('#gallery-open').addEventListener('click', () => gallery.open());
  $('#comic-open').append(icon('comic', 15), h('span', {}, '漫画'));
  $('#comic-open').addEventListener('click', () => comic.open());
  $('#agent-open').append(icon('sparkles', 15), h('span', {}, '助手'));
  $('#agent-open').addEventListener('click', () => agent.toggle());
  $('#ui-switch').addEventListener('click', () => switchUi(UI_MODE === 'studio' ? 'classic' : 'studio'));
  if (UI_MODE === 'classic') $('#ui-switch').append(icon('swap', 15), h('span', {}, '新版界面'));
  for (const b of $('#mode-toggle').children) b.addEventListener('click', () => setTagMode(b.dataset.mode === 'tag'));
  setTagMode(!!safeStorage(TAGMODE_STORAGE));
  // 记住最后编辑的是哪个输入框，打开 TAG 面板、词库时默认加到那里
  document.addEventListener('focusin', (e) => {
    const ta = e.target.matches?.('.controls .tb-add, .controls .tb') ? e.target.closest('.tb').ta : e.target;
    if (!ta.matches?.('.controls textarea.tag-input')) return;
    lastTagTarget = ta.dataset.char ? `char:${ta.dataset.char}` : ta.id || lastTagTarget;
  });
  addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k' && app.key) {
      e.preventDefault();
      const ta = document.activeElement;
      const tok = ta?.matches?.('textarea.tag-input, .tb-add') ? tokenAt(ta) : null;
      tagPanel.open(tok?.word);
    }
  });

  $('#swap-size').addEventListener('click', () => {
    [S.width, S.height] = [S.height, S.width];
    syncControls();
    changed('width');
  });
  $('#seed-dice').addEventListener('click', () => { S.seed = String(randomSeed()); syncControls(); save(); });
  $('#seed-clear').addEventListener('click', () => { S.seed = ''; syncControls(); save(); });
  $('#add-char').addEventListener('click', () => {
    S.characters.push({ id: uid(), enabled: true, prompt: '', negative: '', x: 0.5, y: 0.5 });
    renderCharacters();
    save();
    $('#chars').lastElementChild?.querySelector('textarea')?.focus();
  });
  for (const b of $('#ref-tabs').children) {
    b.addEventListener('click', () => { S.refTab = b.dataset.tab; renderTabs(); save(); });
  }
  $('#generate').addEventListener('click', generate);
  $('#stream-toggle')?.addEventListener('click', () => {
    S.streamPreview = !S.streamPreview;
    syncControls();
    save();
    toast(S.streamPreview ? '已开启流式生图（实时去噪预览）' : '已关闭流式生图（使用传统整图生成）', 'info', 2000);
  });
  $('#queue-btn').addEventListener('click', () => queue.open());
  $('#queue-btn .q-ic').append(icon('list', 18));
  $('#busy-cancel').addEventListener('click', () => app.busy?.abort());
  $('#busy-preview')?.addEventListener('click', () => {
    app.liveHidden = false;
    paintLiveOverlay();
  });
  $('#hist-search')?.addEventListener('input', (e) => {
    app.histQuery = e.target.value;
    renderHistory();
  });
  $('#logout').addEventListener('click', () => logout());
  $('#settings-open')?.addEventListener('click', openSettingsModal);
  $('#no-log-prompt')?.addEventListener('change', (e) => setNoLogPrompt(e.target.checked, e.target));
  $('#hist-clear').addEventListener('click', clearHistory);
  $('#hist-select').addEventListener('click', () => setSelecting(!app.select));
  $('#view-img').addEventListener('click', () => $('#viewer').classList.toggle('zoom'));
  // 手机端左右滑动翻图（放大查看或双指缩放时不触发）
  (() => {
    const viewer = $('#viewer');
    let sw = null;
    viewer.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1 || viewer.classList.contains('zoom') || (app.liveActive && !app.liveHidden) || !cur()) {
        sw = null;
        return;
      }
      const t = e.touches[0];
      sw = { x: t.clientX, y: t.clientY, at: Date.now() };
    }, { passive: true });
    viewer.addEventListener('touchmove', (e) => {
      if (e.touches.length > 1) sw = null;
    }, { passive: true });
    viewer.addEventListener('touchend', (e) => {
      if (!sw || e.changedTouches.length !== 1) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - sw.x;
      const dy = t.clientY - sw.y;
      const dt = Date.now() - sw.at;
      sw = null;
      if (dt < 700 && Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        navigate(dx < 0 ? 1 : -1);
      }
    }, { passive: true });
  })();
  $('#login-form').addEventListener('submit', onLogin);
}

function paintStreamToggle() {
  const b = $('#stream-toggle');
  if (!b) return;
  const on = !!S.streamPreview;
  b.classList.toggle('on', on);
  b.setAttribute('aria-pressed', String(on));
  const lbl = b.querySelector('.st-lbl');
  if (lbl) lbl.textContent = on ? '流式' : '整图';
  b.title = on ? '流式生图已开启（点击切换为传统整图生成）' : '流式生图已关闭（点击开启实时去噪预览）';
}

function countPromptTags(text) {
  return splitPrompt(text || '').filter((s) => !s.trim().startsWith('//')).length;
}

function updatePromptCounts() {
  const pe = $('#prompt-count');
  const ne = $('#negative-count');
  if (pe) {
    const n = countPromptTags(S.prompt);
    pe.textContent = n ? `${n} 词` : '';
  }
  if (ne) {
    const n = countPromptTags(S.negative);
    ne.textContent = n ? `${n} 词` : '';
  }
}

function syncControls() {
  for (const el of document.querySelectorAll('[data-key]')) {
    const v = S[el.dataset.key];
    if (el.type === 'checkbox') el.checked = !!v;
    else if (document.activeElement !== el) el.value = v ?? '';
  }
  for (const s of sliders) s.sync();
  refreshWeightHighlights();
  refreshBoards();
  library.renderBar();
  paintStreamToggle();
  updatePromptCounts();
  paintSeedLock();
}

/** 种子固定时在生成按钮上方提示（新版界面种子框在「尺寸参数」页，平时看不到） */
function paintSeedLock() {
  const bar = document.querySelector('.gen-bar');
  if (!bar) return;
  let el = $('#seed-lock');
  if (!el) {
    el = h('div', { class: 'seed-lock', id: 'seed-lock', hidden: true },
      icon('hash', 13), h('span', { class: 'seed-lock-text' }),
      h('button', { type: 'button', class: 'seed-lock-x', title: '改成随机种子', onclick: () => { S.seed = ''; syncControls(); save(); toast('种子已改成随机', 'ok'); } }, '改随机'));
    bar.before(el);
  }
  const on = S.seed !== '' && S.seed != null;
  el.hidden = !on;
  if (on) {
    el.querySelector('.seed-lock-text').textContent = `种子已固定 ${S.seed}，每次出图构图都很像`;
    el.title = '种子固定时，同样的设置出的图构图基本一样，换提示词也只是细节变化';
  }
}

function changed(key) {
  save();
  if (key === 'prompt' || key === 'negative') updatePromptCounts();
  if (key === 'width' || key === 'height') renderSizes();
  if (key === 'autoPosition') renderCharacters();
  if (key === 'nSamples') renderNSamples();
  if (key === 'streamPreview') paintStreamToggle();
  if (key === 'seed') paintSeedLock();
  updateCost();
}

function renderAll() {
  renderModels();
  for (const el of document.querySelectorAll('[data-cap]')) el.hidden = !caps()[el.dataset.cap];
  syncControls();
  renderSizes();
  renderNSamples();
  renderCharacters();
  renderTabs();
  renderCharRefs();
  renderVibes();
  renderBase();
  updateBadges();
  updateCost();
}

// ---------- 模型 / 尺寸 / 张数 ----------

function renderModels() {
  $('#models').replaceChildren(...N.MODELS.map((m) => h('button', {
    type: 'button',
    class: m.id === S.modelId ? 'on' : '',
    onclick: () => m.id !== S.modelId && switchModel(m.id),
  }, h('b', {}, m.label), h('small', {}, m.sub))));
  $('#model-hint').textContent = model().v5
    ? 'V5：支持精准参考（角色 / 风格 / 服装，可多张混搭）、透明背景、引号内文字自动生成、最多 32 个角色；暂不支持氛围迁移与带精准参考的局部重绘。'
    : 'V4.5：支持精准参考（角色 / 风格）、氛围迁移、Variety+；Opus 会员 1MP 以内单张免费。';
}

function switchModel(id) {
  const prev = model();
  S.modelId = id;
  const next = model();
  if (prev.v5 !== next.v5) {
    // 参数还是旧模型默认值时，顺手换成新模型的默认值
    const pd = N.DEFAULTS[prev.v5 ? 'v5' : 'v45'];
    const nd = N.DEFAULTS[next.v5 ? 'v5' : 'v45'];
    if (S.scale === pd.scale) S.scale = nd.scale;
    if (S.steps === pd.steps) S.steps = nd.steps;
  }
  for (const v of S.vibes) v.cached = null;
  checkVibeCache();
  renderAll();
  save();
}

function renderSizes() {
  const locked = !!S.base;
  const max = Math.max(...N.SIZES.map((s) => Math.max(s.w, s.h)));
  $('#sizes').replaceChildren(...N.SIZES.map((s) => h('button', {
    type: 'button',
    class: `chip${s.w === S.width && s.h === S.height ? ' on' : ''}`,
    disabled: locked,
    onclick: () => { S.width = s.w; S.height = s.h; syncControls(); changed('width'); },
  }, h('span', { class: 'ar', style: { width: `${(12 * s.w) / max}px`, height: `${(12 * s.h) / max}px` } }), s.label, h('small', {}, `${s.w}×${s.h}`))));
  for (const el of document.querySelectorAll('.size-row input, #swap-size')) el.disabled = locked;
  $('#size-lock').hidden = !locked;

  const px = S.width * S.height;
  const hint = $('#pixel-hint');
  hint.className = 'hint inline';
  if (S.width % 64 || S.height % 64) {
    hint.textContent = '宽高需为 64 的倍数';
    hint.classList.add('bad');
  } else if (px > N.MAX_PIXELS) {
    hint.textContent = `${(px / 1e6).toFixed(2)} MP · 超过上限`;
    hint.classList.add('bad');
  } else {
    hint.textContent = `${(px / 1e6).toFixed(2)} MP`;
    if (px > N.FREE_PIXELS) {
      hint.classList.add('warn');
      hint.title = '超过 1024×1024，Opus 也会消耗 Anlas';
    } else hint.title = '';
  }
}

function renderNSamples() {
  const el = seg([1, 2, 3, 4].map((n) => [n, n]), S.nSamples, (n) => { S.nSamples = n; changed('nSamples'); }, 'small');
  el.id = 'nsamples';
  $('#nsamples').replaceWith(el);
}

// ---------- 角色 ----------

function renderCharacters() {
  const c = caps();
  $('#chars').replaceChildren(...S.characters.map(charCard));
  tagPanel.refreshTargets();
  const n = S.characters.length;
  const count = $('#char-count');
  count.textContent = n ? `${n}/${c.maxCharacters}` : '';
  count.style.color = n > c.maxCharacters ? 'var(--warn)' : '';
  count.title = n > c.maxCharacters ? `当前模型最多 ${c.maxCharacters} 个角色，多出的不会生效` : '';
  const add = $('#add-char');
  add.disabled = n >= c.maxCharacters;
  add.replaceChildren(icon('plus', 14), document.createTextNode(add.disabled ? `最多 ${c.maxCharacters} 个角色` : '添加角色'));
}

function charCard(ch, i) {
  const prompt = h('textarea', {
    class: 'tag-input', rows: 2, spellcheck: 'false', value: ch.prompt, 'data-char': ch.id, 'data-hist': `c:${ch.id}:p`,
    placeholder: '角色提示词，如 girl, red hair, school uniform',
    oninput: (e) => { ch.prompt = e.target.value; save(); },
  });
  const neg = h('textarea', {
    class: 'tag-input neg', rows: 1, spellcheck: 'false', value: ch.negative, 'data-char-neg': ch.id, 'data-hist': `c:${ch.id}:n`,
    placeholder: '这个角色不要出现的（可选）',
    oninput: (e) => { ch.negative = e.target.value; save(); },
  });
  attachSuggest(prompt);
  attachSuggest(neg);

  const grid = h('div', { class: 'pos-grid', title: '角色在画面中的大致位置', hidden: S.autoPosition });
  for (let k = 0; k < 25; k++) {
    const x = +(0.1 + 0.2 * (k % 5)).toFixed(1);
    const y = +(0.1 + 0.2 * Math.floor(k / 5)).toFixed(1);
    grid.append(h('button', {
      type: 'button',
      class: Math.abs(ch.x - x) < 0.01 && Math.abs(ch.y - y) < 0.01 ? 'on' : '',
      onclick: (e) => {
        ch.x = x;
        ch.y = y;
        for (const b of grid.children) b.classList.toggle('on', b === e.currentTarget);
        save();
      },
    }));
  }

  const card = h('div', { class: `char-card${ch.enabled ? '' : ' off'}` });
  const toggle = h('input', {
    type: 'checkbox', class: 'switch', checked: ch.enabled, title: '启用 / 停用',
    onchange: (e) => { ch.enabled = e.target.checked; card.classList.toggle('off', !ch.enabled); save(); },
  });
  const n = S.characters.length;
  const move = (to) => {
    S.characters.splice(to, 0, ...S.characters.splice(i, 1));
    renderCharacters();
    save();
  };
  const mini = (ic, title, onclick, disabled = false) => h('button', { class: 'icon-btn', type: 'button', title, onclick, disabled }, icon(ic, 14));
  const texts = h('div', { class: 'char-texts' }, prompt, neg);
  card.append(
    h('div', { class: 'char-head' },
      h('span', { class: 'idx' }, i + 1),
      h('span', { class: 'name' }, `角色 ${i + 1}`),
      h('span', { class: 'char-tools' },
        mini('star', '收藏这个角色的提示词（含正面和负面）', (e) => (ch.prompt.trim() || ch.negative.trim()
          ? library.quickFavorite({ text: ch.prompt, neg: ch.negative }, e.currentTarget)
          : toast('先写角色提示词', 'error'))),
        mini('up', '上移', () => move(i - 1), i === 0),
        mini('down', '下移', () => move(i + 1), i === n - 1),
        mini('copy', '复制一份', () => {
          if (n >= caps().maxCharacters) return toast(`当前模型最多 ${caps().maxCharacters} 个角色`, 'error');
          S.characters.splice(i + 1, 0, { ...structuredClone(ch), id: uid() });
          renderCharacters();
          save();
        })),
      toggle,
      removeBtn(() => { S.characters.splice(i, 1); renderCharacters(); save(); })),
    h('div', { class: 'char-body' }, texts, grid),
  );
  mountBoard(prompt);
  mountBoard(neg);
  return card;
}

// ---------- 参考图 ----------

function renderTabs() {
  const c = caps();
  for (const b of $('#ref-tabs').children) {
    b.classList.toggle('on', b.dataset.tab === S.refTab);
    b.classList.toggle('na', (b.dataset.tab === 'charRef' && !c.charRef) || (b.dataset.tab === 'vibe' && !c.vibe));
  }
  for (const p of document.querySelectorAll('.tab-pane')) p.hidden = p.dataset.pane !== S.refTab;
}

function updateBadges() {
  const [a, b, c] = $('#ref-tabs').querySelectorAll('.badge');
  const enabledRefs = S.charRefs.filter((r) => r.enabled !== false).length;
  a.textContent = !S.charRefs.length ? '' : (enabledRefs === S.charRefs.length ? String(S.charRefs.length) : `${enabledRefs}/${S.charRefs.length}`);
  b.textContent = S.vibes.length || '';
  c.textContent = S.base ? (S.base.mask ? '重绘' : '图') : '';
}

function refsChanged() {
  renderCharRefs();
  renderVibes();
  updateBadges();
  updateCost();
  paintToolCosts();
}

function renderCharRefs() {
  const c = caps();
  const isV5 = model().v5;
  const enabledRefs = S.charRefs.filter((r) => r.enabled !== false);
  const activeRefs = N.activeCharRefs(S.charRefs, c, N.actionOf(S));
  const items = [assetBar('ref')];
  if (!c.charRef) items.push(h('div', { class: 'notice' }, '当前模型不支持精准参考。'));
  if (S.base?.mask && !c.charRefInpainting && enabledRefs.length) {
    items.push(h('div', { class: 'notice' }, '当前模型暂不支持在局部重绘（Inpainting）中使用精准参考，重绘时会自动跳过精准参考图。'));
  }
  if (!c.outfitRef && enabledRefs.some((r) => r.type === 'costume')) {
    items.push(h('div', { class: 'notice' }, '当前模型不支持「服装（Outfit）」参考，生成时会自动跳过服装参考图（切换到 V5 后生效）。'));
  }
  if (S.charRefs.length >= 2) {
    const anyOn = enabledRefs.length > 0;
    items.push(h('div', { class: 'ref-bulk-bar' },
      h('span', {}, anyOn ? `已启用 ${enabledRefs.length} / ${S.charRefs.length} 张` : `全部已停用（共 ${S.charRefs.length} 张）`),
      h('input', {
        type: 'checkbox',
        class: 'switch',
        checked: anyOn,
        title: anyOn ? '全部停用角色参考' : '全部启用角色参考',
        onchange: (e) => {
          for (const r of S.charRefs) r.enabled = e.target.checked;
          refsChanged();
        },
      })));
  }
  for (const r of S.charRefs) items.push(charRefCard(r, c));
  items.push(dropzone(
    S.charRefs.length ? '继续添加参考图' : '上传精准参考图',
    isV5 ? 'V5 支持角色 / 风格 / 服装多图混搭 · 每张参考图每次额外 5 Anlas' : '保持角色外观或画风 · 可多张混搭 · 每张参考图每次额外 5 Anlas',
    addCharRef,
    true,
  ));
  if (S.charRefs.length) {
    items.push(h('div', { class: 'hint' }, isV5
      ? 'V5 精准参考：强度范围 0 ~ 5.0（风格参考不够明显时可拉高到 1.0 以上）；「角色」和「角色+风格」可勾选「尽量保持同款服装」。每张参考图每次生成额外消耗 5 Anlas。'
      : '强度越高越像参考图；保真度越高细节越贴近。每张参考图每次生成额外消耗 5 Anlas（Opus 也收费）。'));
  }
  if (activeRefs.length && S.vibes.length && c.charRef) {
    items.push(h('div', { class: 'notice' }, '同时设置了氛围迁移：两者不能同时使用，生成时优先使用精准参考。'));
  }
  $('#pane-charRef').replaceChildren(...items);
}

async function addCharRef(files) {
  if (!files?.length) return;
  for (const f of files) {
    try {
      const [b64, b64V5, thumbInfo] = await Promise.all([
        padForReference(f),
        bucketForReference(f),
        makeThumb(f, 240).catch(() => null),
      ]);
      const thumbB64 = thumbInfo?.thumb ? await blobToB64(thumbInfo.thumb) : b64;
      const thumbMime = thumbInfo?.thumb?.type || 'image/png';
      S.charRefs.push({
        id: uid(),
        enabled: true,
        b64,
        b64V5,
        hash: rememberRef(b64),
        url: `data:${thumbMime};base64,${thumbB64}`,
        type: 'character',
        preferSameOutfit: false,
        strength: 1,
        fidelity: 0.8,
        fileName: baseName(f),
      });
    } catch (e) {
      toast(`图片读取失败：${e.message}`, 'error');
    }
  }
  refsChanged();
}

function charRefCard(r, c = caps()) {
  const maxStr = c.charRefStrengthMax || 1;
  const stepStr = c.outfitRef ? 0.05 : 0.01;
  if (!c.charRefFidelity && r.strength > maxStr) r.strength = maxStr;
  const enabled = r.enabled !== false;
  const showOutfitToggle = c.outfitRef && (r.type === 'character' || r.type === 'character&style');
  const preferOutfit = r.preferSameOutfit ?? (r.type === 'character&style');
  const unsupportedOutfit = !c.outfitRef && r.type === 'costume';
  const thumbSrc = r.url && !r.url.startsWith('blob:') ? r.url : (r.b64 ? `data:image/png;base64,${r.b64}` : (r.url || ''));
  return h('div', { class: `ref-card${!enabled ? ' off' : ''}${unsupportedOutfit ? ' na' : ''}` },
    h('img', { class: 'ref-thumb', src: thumbSrc, alt: '' }),
    h('div', { class: 'ref-body' },
      h('div', { class: 'ref-head' },
        h('span', { class: 'ref-name', title: r.name || r.fileName || '参考图' }, r.name || r.fileName || '参考图'),
        h('input', {
          type: 'checkbox',
          class: 'switch',
          checked: enabled,
          title: enabled ? '已启用 · 点此临时停用' : '已停用 · 点此启用',
          onchange: (e) => {
            r.enabled = e.target.checked;
            refsChanged();
          },
        }),
        saveAssetBtn(r, 'ref'),
        removeBtn(() => {
          if (r.url?.startsWith('blob:')) URL.revokeObjectURL(r.url);
          S.charRefs = S.charRefs.filter((x) => x !== r);
          refsChanged();
        })),
      h('div', { class: 'ref-top' },
        seg(N.refTypesFor(c).some(([k]) => k === r.type) ? N.refTypesFor(c) : N.REF_TYPES, r.type, (v) => {
          r.type = v;
          if (r.preferSameOutfit === undefined) r.preferSameOutfit = v === 'character&style';
          renderCharRefs();
          updateCost();
        })),
      showOutfitToggle
        ? h('label', { class: 'mini-switch ref-outfit-toggle', title: '开启后，生成结果会更严格地跟随参考图里角色的服装（Prefer same outfit）' },
          h('input', {
            type: 'checkbox',
            checked: !!preferOutfit,
            onchange: (e) => { r.preferSameOutfit = e.target.checked; },
          }),
          h('i'),
          h('span', {}, '尽量保持同款服装'))
        : null,
      field('强度', slider({
        min: 0,
        max: maxStr,
        step: stepStr,
        get: () => Math.min(maxStr, r.strength ?? 1),
        set: (v) => { r.strength = v; },
      })),
      c.charRefFidelity
        ? field('保真度', slider({ min: 0, max: 1, step: 0.01, get: () => r.fidelity ?? 0.8, set: (v) => { r.fidelity = v; } }))
        : null));
}

const vibeKey = (v, modelId = model().id) => `${(v.hash ||= hashString(v.b64))}:${v.info.toFixed(2)}:${modelId}`;

/** 本浏览器没有这份编码时，看素材库（服务器）里有没有，有就取回来存到本地 */
async function pullVibeEncoding(v, key, modelId = model().id) {
  if (!v.asset) return null;
  const bytes = await assets.getEncoding(v.asset, modelId, v.info);
  if (!bytes) return null;
  const enc = bytesToB64(bytes);
  await store.putVibe(key, enc).catch(() => {});
  return enc;
}

const checkVibeCache = debounce(async () => {
  for (const v of S.vibes) {
    if (v.encOnly) {
      // 只有编码没有原图：信息量只能用已有编码的值
      const e = assets.item(v.asset)?.encodings.find((x) => x.model === model().id);
      if (e) v.info = e.info;
    }
    try {
      const key = vibeKey(v);
      v.cached = !!(await store.getVibe(key)) || !!(await pullVibeEncoding(v, key));
    } catch {
      v.cached = false;
    }
    paintVibeStatus(v);
  }
  updateCost();
  paintToolCosts();
}, 250);

function paintVibeStatus(v) {
  if (!v.statusEl) return;
  if (v.encOnly && v.cached === false) {
    const have = [...new Set((assets.item(v.asset)?.encodings || []).map((e) => modelLabel(e.model)))];
    v.statusEl.textContent = `没有原图，当前模型用不了${have.length ? `（只有 ${have.join('、')} 的编码）` : ''}`;
    v.statusEl.className = 'ref-status bad';
    return;
  }
  v.statusEl.textContent = v.cached ? '✓ 已编码，可直接用' : v.cached === false ? '首次使用需编码 · 2 Anlas' : '…';
  v.statusEl.className = `ref-status${v.cached ? ' ok' : ''}`;
}

function renderVibes() {
  const c = caps();
  const items = [assetBar('vibe')];
  if (!c.vibe) items.push(h('div', { class: 'notice' }, '当前模型不支持氛围迁移，切换到 V4.5 后生效。'));
  for (const v of S.vibes) items.push(vibeCard(v));
  if (S.vibes.length < MAX_VIBES) {
    items.push(dropzone(S.vibes.length ? '继续添加' : '上传氛围参考图', '借用参考图的画风、色调、氛围 · 可多选', addVibes, true));
  }
  items.push(h('div', { class: 'hint' }, '信息量越低越只取整体风格。每张图首次使用要编码（2 Anlas，结果会缓存在本浏览器；存入素材库的还会存到服务器，换设备也不用再编码）；超过 4 张后每张每次 +2 Anlas。'));
  $('#pane-vibe').replaceChildren(...items);
}

async function addVibes(files) {
  for (const f of files.slice(0, MAX_VIBES - S.vibes.length)) {
    try {
      const [b64, thumbInfo] = await Promise.all([padForReference(f), makeThumb(f, 240).catch(() => null)]);
      const thumbB64 = thumbInfo?.thumb ? await blobToB64(thumbInfo.thumb) : b64;
      const thumbMime = thumbInfo?.thumb?.type || 'image/png';
      S.vibes.push({
        id: uid(),
        b64,
        url: `data:${thumbMime};base64,${thumbB64}`,
        strength: 0.6,
        info: 1,
        cached: null,
        fileName: baseName(f),
      });
    } catch (e) {
      toast(`图片读取失败：${e.message}`, 'error');
    }
  }
  refsChanged();
  checkVibeCache();
}

function vibeCard(v) {
  v.statusEl = h('span', { class: 'ref-status' });
  paintVibeStatus(v);
  const thumbSrc = v.url && !v.url.startsWith('blob:') ? v.url : (v.b64 ? `data:image/png;base64,${v.b64}` : (v.url || ''));
  return h('div', { class: 'ref-card' },
    thumbSrc ? h('img', { class: 'ref-thumb', src: thumbSrc, alt: '' }) : h('div', { class: 'ref-thumb empty' }, icon('sparkles', 22)),
    h('div', { class: 'ref-body' },
      v.name ? h('div', { class: 'ref-name' }, v.name) : null,
      h('div', { class: 'ref-top' },
        v.statusEl,
        saveAssetBtn(v, 'vibe'),
        removeBtn(() => {
          if (v.url?.startsWith('blob:')) URL.revokeObjectURL(v.url);
          S.vibes = S.vibes.filter((x) => x !== v);
          refsChanged();
        })),
      field('强度', slider({ min: 0, max: 1, step: 0.01, get: () => v.strength, set: (x) => { v.strength = x; } })),
      v.encOnly ? h('div', { class: 'hint' }, `信息量 ${v.info}（导入的编码，没有原图，不能改）`) : field('信息量', slider({
        min: 0.01, max: 1, step: 0.01, get: () => v.info,
        set: (x) => { v.info = x; v.cached = null; paintVibeStatus(v); checkVibeCache(); },
      }))));
}

// ---------- 参考素材库 ----------

function modelLabel(id) {
  const m = N.MODELS.find((k) => k.id === id);
  return m ? [m.label, m.sub].filter(Boolean).join(' ') : id.replace('nai-diffusion-', '').replace(/-/g, ' ');
}

function assetBar(kind) {
  return h('div', { class: 'asset-bar' },
    h('button', { type: 'button', class: 'btn ghost small', 'data-assets': kind, onclick: () => assets.open(kind) },
      icon('layers', 14), h('span', {}, '从素材库选')),
    h('span', { class: 'faint' }, kind === 'vibe' ? '常用的氛围图存起来，换设备也能用' : '常用的角色图存起来，一键套用'));
}

function saveAssetBtn(r, kind) {
  const saved = !!r.asset;
  return h('button', {
    class: `icon-btn${saved ? ' on' : ''}`, type: 'button', 'data-save-asset': kind,
    title: saved ? '已在素材库 · 点一下把当前强度等设置存为这个素材的默认值' : '存入素材库（存到服务器，换设备也能用）',
    onclick: (e) => saveRefToAssets(r, kind, e.currentTarget),
  }, icon('layers', 14));
}

const baseName = (f) => (f?.name || '').replace(/\.[^.]+$/, '').slice(0, 60);
const refParams = (r, kind) => (kind === 'vibe'
  ? { strength: r.strength, info: r.info }
  : { type: r.type, preferSameOutfit: r.preferSameOutfit ?? (r.type === 'character&style'), strength: r.strength, fidelity: r.fidelity ?? 0.8 });

async function saveRefToAssets(r, kind, btn) {
  btn.disabled = true;
  try {
    if (r.asset && assets.item(r.asset)) {
      await assets.updateParams(r.asset, refParams(r, kind));
      toast('已把当前设置存为这个素材的默认值', 'ok');
      return;
    }
    const rawB64 = (kind === 'ref' && r.b64V5) || r.b64;
    let blob = rawB64 ? b64ToBlob(rawB64, 'image/png') : dataUrlToBlob(r.url);
    if (!blob) {
      if (!r.url) throw new Error('缺少图片数据');
      const res = await fetch(r.url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      blob = await res.blob();
    }
    const encodings = [];
    if (kind === 'vibe') {
      for (const m of N.MODELS.filter((x) => N.capsOf(x).vibe)) {
        const enc = await store.getVibe(vibeKey(r, m.id)).catch(() => null);
        if (enc) encodings.push({ model: m.id, info: +r.info.toFixed(2), data: enc });
      }
    }
    const { item, existed } = await assets.add({ kind, blob, name: r.name || r.fileName || '', params: refParams(r, kind), encodings });
    r.asset = item.id;
    r.name ||= item.name;
    toast(existed ? '这张图已经在素材库里了' : '已存入素材库', existed ? 'info' : 'ok');
    refsChanged();
  } catch (e) {
    toast(`存入素材库失败：${e.message}`, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function vibeFromAsset(x) {
  const blob = x.size ? await api.assetFile(x.id) : null;
  const thumb = !blob && x.tsize ? await api.assetFile(x.id, true).catch(() => null) : null;
  const b64 = blob ? await padForReference(blob) : null;
  let url = '';
  if (blob || thumb) {
    const tBlob = thumb || (await makeThumb(blob, 240).catch(() => null))?.thumb || blob;
    const tB64 = await blobToB64(tBlob);
    url = `data:${tBlob.type || 'image/png'};base64,${tB64}`;
  }
  const v = {
    id: uid(), b64, url,
    strength: x.params.strength, info: x.params.info, cached: null, asset: x.id, name: x.name, encOnly: !blob,
  };
  if (!blob) {
    v.hash = x.sha;
    const e = x.encodings.find((k) => k.model === model().id) || x.encodings[0];
    if (e) v.info = e.info;
  }
  return v;
}

/** 素材库里选的素材用于当前生图 */
async function useAssets(items) {
  const refs = items.filter((x) => x.kind === 'ref');
  const vibes = items.filter((x) => x.kind === 'vibe');
  try {
    let addedRefs = 0;
    for (const x of refs) {
      if (S.charRefs.some((r) => r.asset === x.id)) continue;
      const blob = await api.assetFile(x.id);
      const [b64, b64V5, thumbInfo] = await Promise.all([
        padForReference(blob),
        bucketForReference(blob),
        makeThumb(blob, 240).catch(() => null),
      ]);
      const thumbB64 = thumbInfo?.thumb ? await blobToB64(thumbInfo.thumb) : b64;
      const thumbMime = thumbInfo?.thumb?.type || 'image/png';
      S.charRefs.push({
        id: uid(),
        b64,
        b64V5,
        hash: rememberRef(b64),
        url: `data:${thumbMime};base64,${thumbB64}`,
        type: 'character',
        preferSameOutfit: false,
        strength: 1,
        fidelity: 0.8,
        ...x.params,
        enabled: true,
        asset: x.id,
        name: x.name,
      });
      addedRefs++;
    }
    if (addedRefs) S.refTab = 'charRef';
    let added = 0;
    for (const x of vibes) {
      if (S.vibes.some((v) => v.asset === x.id)) continue;
      if (S.vibes.length >= MAX_VIBES) {
        toast(`氛围参考最多 ${MAX_VIBES} 张`, 'error');
        break;
      }
      S.vibes.push(await vibeFromAsset(x));
      added++;
    }
    if (added) {
      if (!refs.length) S.refTab = 'vibe';
      toast(`已加入氛围参考（共 ${S.vibes.length} 张）`, 'ok', 1600);
    } else if (addedRefs) {
      toast(`已加入精准参考（共 ${S.charRefs.length} 张）`, 'ok', 1600);
    }
  } catch (e) {
    toast(`素材读取失败：${e.message}`, 'error');
  }
  renderTabs();
  refsChanged();
  checkVibeCache();
  save();
}

function unuseAsset(x) {
  const list = x.kind === 'vibe' ? S.vibes : S.charRefs;
  for (const r of list.filter((r) => r.asset === x.id)) if (r.url?.startsWith('blob:')) URL.revokeObjectURL(r.url);
  if (x.kind === 'vibe') S.vibes = S.vibes.filter((r) => r.asset !== x.id);
  else S.charRefs = S.charRefs.filter((r) => r.asset !== x.id);
  refsChanged();
}

async function encodeVibes(signal, src = S) {
  const out = [];
  const modelId = src.modelId;
  for (const [i, v] of src.vibes.entries()) {
    const key = vibeKey(v, modelId);
    let enc = await store.getVibe(key).catch(() => null);
    if (!enc) enc = await pullVibeEncoding(v, key, modelId).catch(() => null);
    if (!enc) {
      if (v.encOnly) throw new Error(`氛围参考「${v.name || i + 1}」没有原图，只能用于导入时自带编码的模型`);
      if (!v.b64) throw new Error(`原图的氛围参考「${v.name || i + 1}」本地缓存已清理，请重新加载后再试`);
      setBusyText(`编码氛围参考 ${i + 1}/${src.vibes.length}`);
      const bytes = await api.encodeVibe({ image: v.b64, model: modelId, information_extracted: v.info }, signal);
      enc = bytesToB64(bytes);
      store.putVibe(key, enc).catch(() => {});
      // 素材库里的氛围：编码顺手存到服务器，下次换设备不用再花 Anlas
      if (v.asset) assets.putEncoding(v.asset, modelId, v.info, bytes).catch(() => {});
      v.cached = true;
      paintVibeStatus(v);
    }
    out.push({ encoded: enc, strength: v.strength, info: v.info });
  }
  return out;
}

// ---------- 底图 / 蒙版 ----------

function renderBase() {
  const pane = $('#pane-base');
  const b = S.base;
  if (!b) {
    pane.replaceChildren(
      dropzone('上传底图', '图生图，或画蒙版做局部重绘', (f) => f[0] && setBase(f[0])),
      h('div', { class: 'hint' }, '也可以在生成结果下方点「设为底图」或「局部重绘」，或者直接把历史图片拖进来。'),
    );
    return;
  }
  const overlay = b.maskUrl
    ? h('div', { class: 'mask-overlay', style: { webkitMaskImage: `url(${b.maskUrl})`, maskImage: `url(${b.maskUrl})` } })
    : null;
  pane.replaceChildren(h('div', { class: 'base-card' },
    h('div', { class: 'base-preview' },
      h('div', { class: 'base-img' }, h('img', { src: b.url, alt: '' }), overlay),
      h('span', { class: 'base-tag' }, b.mask ? '局部重绘' : '图生图')),
    field('强度', slider({ min: 0.01, max: 0.99, step: 0.01, get: () => b.strength, set: (v) => { b.strength = v; updateCost(); } })),
    b.mask ? null : field('噪声', slider({ min: 0, max: 0.99, step: 0.01, get: () => b.noise, set: (v) => { b.noise = v; } })),
    h('div', { class: 'base-actions' },
      h('button', { class: 'btn small', type: 'button', onclick: openMaskEditor }, icon('brush', 14), b.mask ? '编辑蒙版' : '画蒙版重绘'),
      b.mask ? h('button', { class: 'btn small', type: 'button', onclick: clearMask }, icon('eraser', 14), '清除蒙版') : null,
      h('button', { class: 'btn small danger', type: 'button', onclick: () => clearBase() }, icon('trash', 14), '移除')),
    h('div', { class: 'hint' }, `尺寸跟随底图：${b.width}×${b.height}。强度越高改动越大${b.mask ? '，只重绘蒙版区域' : ''}。`)));
}

function baseChanged() {
  renderBase();
  renderCharRefs();
  renderSizes();
  updateBadges();
  updateCost();
}

/** 把图片缩到能当底图的尺寸（64 的倍数、不超过上限），返回 PNG 和 base64 */
async function baseImage(blob) {
  const bmp = await createImageBitmap(blob);
  const [w0, h0] = [bmp.width, bmp.height];
  bmp.close();
  let [w, hh] = [w0, h0];
  if (w % 64 || hh % 64 || w * hh > BASE_MAX_AREA) [w, hh] = fitDims(w0, h0, Math.min(w0 * h0, BASE_MAX_AREA));
  const { blob: png, b64 } = await resizeToPng(blob, w, hh);
  return { png, b64, w, hh };
}

async function setBase(blob, withMask = false) {
  try {
    const { png, b64, w, hh } = await baseImage(blob);
    clearBase(false);
    S.base = { b64, url: URL.createObjectURL(png), width: w, height: hh, strength: 0.7, noise: 0, mask: null, maskUrl: null, maskCanvas: null };
    S.width = w;
    S.height = hh;
    S.refTab = 'base';
    syncControls();
    renderTabs();
    baseChanged();
    save();
    if (withMask) openMaskEditor();
    else toast(`已设为底图（${w}×${hh}）`, 'ok');
  } catch (e) {
    toast(`图片读取失败：${e.message}`, 'error');
  }
}

function clearMask() {
  const b = S.base;
  if (b.maskUrl) URL.revokeObjectURL(b.maskUrl);
  Object.assign(b, { mask: null, maskUrl: null, maskCanvas: null });
  baseChanged();
}

function clearBase(rerender = true) {
  if (!S.base) return;
  URL.revokeObjectURL(S.base.url);
  if (S.base.maskUrl) URL.revokeObjectURL(S.base.maskUrl);
  S.base = null;
  if (rerender) baseChanged();
}

function openMaskEditor() {
  const b = S.base;
  if (!b) return;
  const canvas = h('canvas', { width: b.width, height: b.height });
  const ctx = canvas.getContext('2d');
  if (b.maskCanvas) ctx.drawImage(b.maskCanvas, 0, 0);
  const cursor = h('div', { class: 'brush-cursor' });
  const stage = h('div', { class: 'mask-stage' }, h('img', { src: b.url, alt: '', draggable: 'false' }), canvas, cursor);
  let brush = Math.round(Math.max(b.width, b.height) / 16);
  let erase = false;
  let last = null;
  const undo = [];

  const fit = () => {
    const s = Math.min(Math.min(innerWidth - 80, 1060) / b.width, (innerHeight - 240) / b.height);
    stage.style.width = `${Math.round(b.width * s)}px`;
    stage.style.height = `${Math.round(b.height * s)}px`;
  };
  fit();
  addEventListener('resize', fit);

  const pos = (e) => {
    const r = canvas.getBoundingClientRect();
    return [((e.clientX - r.left) * b.width) / r.width, ((e.clientY - r.top) * b.height) / r.height];
  };
  const moveCursor = (e) => {
    const r = stage.getBoundingClientRect();
    const d = (brush * r.width) / b.width;
    Object.assign(cursor.style, { display: 'block', left: `${e.clientX - r.left}px`, top: `${e.clientY - r.top}px`, width: `${d}px`, height: `${d}px` });
  };
  const stroke = (p) => {
    ctx.globalCompositeOperation = erase ? 'destination-out' : 'source-over';
    ctx.strokeStyle = ctx.fillStyle = '#a594ff';
    ctx.lineWidth = brush;
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.beginPath();
    if (last) {
      ctx.moveTo(...last);
      ctx.lineTo(...p);
      ctx.stroke();
    } else {
      ctx.arc(p[0], p[1], brush / 2, 0, Math.PI * 2);
      ctx.fill();
    }
    last = p;
  };
  const snapshot = () => {
    undo.push(ctx.getImageData(0, 0, b.width, b.height));
    if (undo.length > 30) undo.shift();
  };
  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    snapshot();
    last = null;
    stroke(pos(e));
  });
  canvas.addEventListener('pointermove', (e) => {
    moveCursor(e);
    if (canvas.hasPointerCapture(e.pointerId)) stroke(pos(e));
  });
  canvas.addEventListener('pointerup', () => { last = null; });
  canvas.addEventListener('pointerleave', () => { cursor.style.display = 'none'; });

  const doUndo = () => undo.length && ctx.putImageData(undo.pop(), 0, 0);
  const sizeSlider = slider({ min: 4, max: 400, step: 1, get: () => brush, set: (v) => { brush = v; } });
  const onKey = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); doUndo(); }
    if (e.key === '[') { brush = Math.max(4, Math.round(brush / 1.2)); sizeSlider.sync(); }
    if (e.key === ']') { brush = Math.min(400, Math.round(brush * 1.2)); sizeSlider.sync(); }
  };
  document.addEventListener('keydown', onKey);

  const done = async () => {
    const q = await quantizeMask(canvas);
    if (b.maskUrl) URL.revokeObjectURL(b.maskUrl);
    Object.assign(b, q ? { mask: q.b64, maskUrl: q.url, maskCanvas: canvas } : { mask: null, maskUrl: null, maskCanvas: null });
    close();
    baseChanged();
    if (q) toast('蒙版已设置，生成时只重绘涂抹区域', 'ok');
  };
  const close = openModal({
    title: '绘制重绘区域',
    wide: true,
    body: [
      h('div', { class: 'mask-tools' },
        seg([[false, '画笔'], [true, '橡皮']], false, (v) => { erase = v; }),
        h('span', { class: 'muted small' }, '笔刷'),
        sizeSlider,
        h('span', { class: 'grow' }),
        h('button', { class: 'btn small ghost', type: 'button', onclick: doUndo, title: 'Ctrl+Z' }, icon('undo', 14), '撤销'),
        h('button', { class: 'btn small ghost', type: 'button', onclick: () => { snapshot(); ctx.clearRect(0, 0, b.width, b.height); } }, icon('eraser', 14), '清空')),
      stage,
      h('div', { class: 'hint', style: { margin: 0 } }, '涂抹的区域会被重新生成。[ ] 调整笔刷大小，Ctrl+Z 撤销。'),
    ],
    foot: [
      h('button', { class: 'btn ghost', type: 'button', onclick: () => close() }, '取消'),
      h('button', { class: 'btn primary', type: 'button', onclick: done }, icon('check', 14), '完成'),
    ],
    onClose: () => {
      removeEventListener('resize', fit);
      document.removeEventListener('keydown', onKey);
    },
  });
}

// ---------- 生成 ----------

function setBusyText(t) {
  app.busyLabel = t;
  paintBusyText();
}

function paintBusyText() {
  if (!app.busy) return;
  const q = app.queue;
  $('#busy-text').textContent = app.busyLabel + (q?.waiting ? ` · 队列中还有 ${q.waiting} 个` : '');
}

function paintLiveOverlay() {
  const liveImg = $('#live-img');
  const viewer = $('#viewer');
  const busy = $('#busy');
  const prevBtn = $('#busy-preview');
  const show = app.liveActive && !app.liveHidden && !!app.liveUrl;
  if (liveImg) liveImg.hidden = !show;
  if (viewer) viewer.classList.toggle('live-on', show);
  if (show) $('#empty').hidden = true;
  if (busy) busy.classList.toggle('live', app.liveActive);
  if (prevBtn) prevBtn.hidden = !(app.liveActive && app.liveHidden);
}

function showLivePreview(blob, step, totalSteps, sample, nSamples, baseLabel) {
  const prev = app.liveUrl;
  app.liveUrl = URL.createObjectURL(blob);
  app.liveActive = true;
  const liveImg = $('#live-img');
  if (liveImg) {
    const pct = step != null && totalSteps > 0 ? clamp(Math.round(((step + 1) / totalSteps) * 100), 2, 99) : null;
    // NAI 中间帧本身已是低分辨率潜空间解码，只需极轻微柔化并在后半程归零，避免过糊
    const blurPx = pct == null ? 0.8 : Math.max(0, (1 - pct / 55) * 1.6);
    liveImg.style.setProperty('--live-blur', `${blurPx.toFixed(1)}px`);
    liveImg.src = app.liveUrl;
    const bar = $('#busy-bar');
    const prog = $('#busy-prog');
    if (bar && prog) {
      bar.hidden = pct == null;
      if (pct != null) prog.style.width = `${pct}%`;
    }
    const stepText = step != null && totalSteps > 0 ? `第 ${Math.min(step + 1, totalSteps)}/${totalSteps} 步` : '实时预览';
    const sampleText = nSamples > 1 ? ` · 图 ${sample + 1}/${nSamples}` : '';
    setBusyText(`${baseLabel} · ${stepText}${sampleText}`);
  }
  if (prev) setTimeout(() => URL.revokeObjectURL(prev), 500);
  paintLiveOverlay();
}

function clearLivePreview() {
  if (app.liveUrl) URL.revokeObjectURL(app.liveUrl);
  app.liveUrl = null;
  app.liveActive = false;
  app.liveHidden = false;
  $('#viewer')?.classList.remove('live-on');
  const liveImg = $('#live-img');
  if (liveImg) {
    liveImg.hidden = true;
    liveImg.removeAttribute('src');
    liveImg.style.removeProperty('--live-blur');
  }
  const bar = $('#busy-bar');
  const prog = $('#busy-prog');
  if (bar) bar.hidden = true;
  if (prog) prog.style.width = '0%';
  const prevBtn = $('#busy-preview');
  if (prevBtn) prevBtn.hidden = true;
  $('#busy')?.classList.remove('live');
}

async function runTask(label, fn) {
  if (app.busy) {
    toast('上一个任务还没结束', 'error');
    return false;
  }
  clearLivePreview();
  const ctl = new AbortController();
  app.busy = ctl;
  const t0 = performance.now();
  $('#busy').hidden = false;
  setBusyText(label);
  $('#generate').classList.add('running');
  $('#gen-label').textContent = '取消';
  const timer = setInterval(() => { $('#busy-time').textContent = `${((performance.now() - t0) / 1000).toFixed(1)}s`; }, 100);
  setTimeout(pollQueue, 500);
  try {
    await fn(ctl.signal);
    return true;
  } catch (e) {
    if (e.name === 'AbortError') toast('已取消');
    else {
      console.error(e);
      toast(e.message || String(e), 'error', 7000);
    }
    return false;
  } finally {
    clearInterval(timer);
    clearLivePreview();
    app.busy = null;
    $('#busy').hidden = true;
    $('#busy-time').textContent = '0.0s';
    $('#generate').classList.remove('running');
    $('#gen-label').textContent = '生成';
    pollQueue();
  }
}

async function extractImages(bytes) {
  const mime = (b) => (b[0] === 0x89 ? 'image/png' : 'image/webp');
  if (isImageBytes(bytes)) return [new Blob([bytes], { type: mime(bytes) })];
  const files = (await unzip(bytes)).filter((f) => isImageBytes(f.data));
  if (!files.length) throw new Error('NAI 返回的数据里没有图片');
  return files.map((f) => new Blob([f.data], { type: mime(f.data) }));
}

async function readNaiMeta(blob) {
  try {
    const t = readPngText(new Uint8Array(await blob.arrayBuffer()));
    return t.Comment ? { ...JSON.parse(t.Comment), _source: t.Source || '' } : null;
  } catch {
    return null;
  }
}

const snapshotParams = (src = S) => structuredClone(pick(src, PARAM_KEYS));
const refCache = new Map(); // hash → 补边后的参考图 b64（同步写入 IndexedDB 的 refs 表，按内容去重）

function rememberRef(b64, key) {
  if (!b64) return '';
  const k = key || hashString(b64);
  refCache.set(k, b64);
  store.putRef(k, b64).catch(() => {});
  return k;
}

/** 记录本次生成实际用到的角色参考 / 氛围参考（只存轻量元数据，原图按 hash 去重放 refs 表，不写进 params） */
function snapshotRefs(src) {
  const m = N.modelById(src.modelId);
  const action = N.actionOf(src);
  const bodyModel = action === 'infill' && m.v5 && m.curated ? N.modelById('nai-diffusion-4-5-curated') : m;
  const c = N.capsOf(bodyModel);
  const activeRefs = N.activeCharRefs(src.charRefs, c, action);
  const charRefs = activeRefs.map((x) => {
    const imgB64 = bodyModel.v5 && x.b64V5 ? x.b64V5 : x.b64;
    const hash = rememberRef(imgB64, bodyModel.v5 && x.b64V5 ? undefined : x.hash);
    const item = {
      hash,
      type: x.type || 'character&style',
      preferSameOutfit: x.preferSameOutfit ?? (x.type === 'character&style'),
      strength: x.strength ?? 1,
      fidelity: x.fidelity ?? 0.8,
    };
    if (x.asset) item.asset = x.asset;
    if (x.name) item.name = x.name;
    return item;
  });
  const vibes = c.vibe && !charRefs.length
    ? (src.vibes || []).map((v) => {
        const hash = v.b64 ? rememberRef(v.b64, v.hash) : (v.hash || '');
        const item = { hash, strength: v.strength ?? 0.6, info: v.info ?? 1 };
        if (v.encOnly) item.encOnly = true;
        if (v.asset) item.asset = v.asset;
        if (v.name) item.name = v.name;
        return item;
      })
    : [];
  return { charRefs, vibes };
}

async function loadRefB64(ref) {
  if (ref.b64) return ref.b64;
  if (ref.hash && refCache.has(ref.hash)) return refCache.get(ref.hash);
  if (ref.hash) {
    const saved = await store.getRef(ref.hash).catch(() => null);
    if (saved) {
      refCache.set(ref.hash, saved);
      return saved;
    }
  }
  const live = [...S.charRefs, ...S.vibes].find((x) => x.b64 && ((ref.hash && (x.hash || hashString(x.b64)) === ref.hash) || (ref.asset && x.asset === ref.asset)));
  if (live?.b64) {
    if (ref.hash) rememberRef(live.b64, ref.hash);
    return live.b64;
  }
  if (ref.asset) {
    const blob = await api.assetFile(ref.asset, false).catch(() => null);
    if (blob) {
      const b64 = model().v5 ? await bucketForReference(blob) : await padForReference(blob);
      rememberRef(b64, ref.hash);
      return b64;
    }
  }
  return null;
}

async function hydrateVaryRefs(src) {
  for (const r of src.charRefs) {
    r.b64 = await loadRefB64(r);
    if (!r.b64) throw new Error('原图的角色参考本地缓存已失效，请重新上传角色参考图或从素材库加载后再试');
  }
  for (const v of src.vibes) {
    if (!v.encOnly && !v.b64) v.b64 = await loadRefB64(v);
  }
}

/** 生成用的提示词：去掉停用的词（// 开头），把 __分类__ 换成词库里随机一条 */
function resolvedState(src = S) {
  src = library.withFixed(src); // 启用的固定词在这里拼进去，编辑框里不出现
  const missing = new Set();
  const pickSide = (side) => (name) => {
    const v = library.pickWild(name, side);
    if (v == null) missing.add(name);
    return v;
  };
  const rp = (text) => resolvePrompt(text || '', pickSide('pos'));
  const rn = (text) => resolvePrompt(text || '', pickSide('neg'));
  const out = {
    ...src,
    prompt: rp(src.prompt),
    negative: rn(src.negative),
    characters: src.characters.map((c) => ({ ...c, prompt: rp(c.prompt), negative: rn(c.negative) })),
  };
  if (missing.size) toast(`词库里没有这些分类：${[...missing].join('、')}，对应的随机词会原样发送`, 'error', 6000);
  return out;
}

async function addRecord(blob, info) {
  const owner = app.user?.id;
  const { thumb, width, height } = await makeThumb(blob);
  const rec = { id: uid(), owner, created: Date.now(), blob, thumb, width, height, ...info };
  if (!owner || owner !== app.user?.id) return rec; // 生成途中换了人，不写进下一个人的历史
  try {
    await store.putImage(rec);
  } catch (e) {
    console.warn(e);
    toast('保存到历史失败（浏览器存储不可用或已满）', 'error');
  }
  app.history.unshift(rec);
  renderHistory();
  return rec;
}

/** 检查当前参数能不能生成；能就返回空字符串 */
function generateProblem(src) {
  if (!library.withFixed(src).prompt.trim() && !src.characters.some((c) => c.enabled && c.prompt.trim())) return '先写点提示词';
  if (src.width % 64 || src.height % 64 || src.width * src.height > N.MAX_PIXELS) return '尺寸不合法：宽高需为 64 的倍数，且总像素不超过 3.1MP';
  return '';
}

/** 按给定参数生成并存进历史；src 默认是界面上的参数，助手生图时传入批准那一刻冻结的参数 */
async function generateWith(src, signal, opts = {}) {
  const R = opts.asIs ? src : resolvedState(src);
  const srcModel = N.modelById(src.modelId);
  const baseAction = N.actionOf(R);
  const bodyModel = baseAction === 'infill' && srcModel.v5 && srcModel.curated
    ? N.modelById('nai-diffusion-4-5-curated')
    : srcModel;
  const bodyCaps = N.capsOf(bodyModel);
  const seed = src.seed !== '' ? Number(src.seed) : randomSeed();
  const vibes = bodyCaps.vibe && baseAction !== 'infill' && src.vibes.length && !N.activeCharRefs(src.charRefs, bodyCaps, baseAction).length
    ? await encodeVibes(signal, src)
    : [];
  const baseLabel = opts.busy || (baseAction === 'infill' ? '局部重绘中' : baseAction === 'img2img' ? '图生图中' : '生成中');
  setBusyText(baseLabel);
  let blobs;
  const useStream = !!S.streamPreview && !opts.noStream;
  if (useStream) {
    const streamBody = N.buildGenerateBody(R, { seed, vibes, stream: true });
    let gotFrame = false;
    try {
      const res = await api.generateStream(streamBody, signal);
      blobs = await parseNaiStream(res, (ev) => {
        gotFrame = true;
        if (ev.type === 'intermediate') {
          showLivePreview(ev.blob, ev.step, R.steps, ev.sample, R.nSamples || 1, baseLabel);
        } else if (ev.type === 'final' && (R.nSamples || 1) > 1) {
          showLivePreview(ev.blob, R.steps - 1, R.steps, ev.sample, R.nSamples || 1, baseLabel);
        }
      });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      const fallbackable = !gotFrame && (e.status === undefined || [400, 404, 422, 501].includes(e.status));
      if (!fallbackable) throw e;
      console.warn('stream preview fallback:', e);
      clearLivePreview();
      setBusyText(baseLabel);
      blobs = await extractImages(await api.generate(N.buildGenerateBody(R, { seed, vibes }), signal));
    }
  } else {
    blobs = await extractImages(await api.generate(N.buildGenerateBody(R, { seed, vibes }), signal));
  }
  clearLivePreview();
  const params = snapshotParams(R);
  const refs = snapshotRefs(R);
  const recs = [];
  const tool = opts.tool || (baseAction === 'infill' ? '重绘' : baseAction === 'img2img' ? '图生图' : null);
  for (const [i, blob] of blobs.entries()) {
    const meta = await readNaiMeta(blob);
    recs.push(await addRecord(blob, { kind: 'gen', tool, params: { ...params, seed: meta?.seed ?? seed + i }, ...refs }));
  }
  showView(recs, 0);
  return recs;
}

async function generate() {
  if (app.busy) {
    app.busy.abort();
    return;
  }
  const problem = generateProblem(S);
  if (problem) {
    toast(problem, 'error');
    if (problem.startsWith('先写')) $('#prompt').focus();
    return;
  }
  const ok = await runTask('生成中', (signal) => generateWith(S, signal));
  if (ok) refreshSub();
}

/** 助手生图：参数是批准时冻结的，之后界面上再改也不影响这一次 */
async function agentGenerate(frozen) {
  const problem = generateProblem(frozen);
  if (problem) throw new Error(problem);
  if (app.busy) throw new Error('现在有别的生成任务在跑，等它结束再试');
  let recs = null;
  let err = null;
  const ok = await runTask('助手生图中', async (signal) => {
    try {
      recs = await generateWith(frozen, signal);
    } catch (e) {
      err = e;
      throw e;
    }
  });
  if (ok) {
    refreshSub();
    return recs;
  }
  if (err?.name === 'AbortError') throw new Error('用户取消了这次生成');
  throw err || new Error('没能提交生成任务');
}

/** 批量任务跑一次：和手动生成共用 runTask，所以生成按钮上的「取消」也能中断它 */
async function queueRun(state, label) {
  if (app.busy) return { ok: false, busy: true };
  const problem = generateProblem(state);
  if (problem) return { ok: false, error: new Error(problem) };
  let recs = null;
  let error = null;
  const ok = await runTask(label, async (signal) => {
    try {
      recs = await generateWith(state, signal);
    } catch (e) {
      error = e;
      throw e;
    }
  });
  if (ok) refreshSub();
  return { ok, recs: recs || [], error, aborted: error?.name === 'AbortError' };
}

function describeState(src) {
  const first = (t) => (t || '').split(/\r?\n/).map((x) => x.trim()).filter((x) => x && !x.startsWith('//')).join(' ');
  const title = first(src.prompt) || src.characters.filter((c) => c.enabled).map((c) => first(c.prompt)).find(Boolean) || '';
  const m = N.modelById(src.modelId);
  const n = src.nSamples || 1;
  const chars = src.characters.filter((c) => c.enabled).length;
  return {
    title: title.length > 120 ? `${title.slice(0, 120)}…` : title,
    sub: [`${m.label} ${m.sub || ''}`.trim(), `${src.width}×${src.height}`, n > 1 ? `每次 ${n} 张` : '', chars ? `${chars} 个角色` : '', src.base ? '图生图' : '', src.seed !== '' ? `种子 ${src.seed} 起` : ''].filter(Boolean).join(' · '),
  };
}

function paintQueueBtn() {
  const b = $('#queue-btn');
  if (!b) return;
  const q = queue.badge();
  b.querySelector('.q-badge').textContent = q.text;
  b.classList.toggle('running', q.running);
  b.classList.toggle('paused', q.paused);
  b.title = q.text ? `批量任务 ${q.text} 次${q.paused ? '（已暂停）' : ''}` : '批量任务：把当前设置排队生成多次';
}

/** 冻结一份生成参数：文字参数深拷贝，参考图沿用同一份（不会被助手改） */
const freezeState = () => ({ ...structuredClone(pick(S, PARAM_KEYS)), base: S.base, charRefs: S.charRefs.map((r) => ({ ...r })), vibes: [...S.vibes] });

/** 改参数（助手的修改、撤销都走这里）：提示词进撤销栈，换模型走 switchModel */
function applyParams(patch) {
  const p = structuredClone(patch);
  if (p.modelId && p.modelId !== S.modelId) switchModel(p.modelId);
  delete p.modelId;
  for (const k of ['prompt', 'negative']) {
    if (k in p) editPrompt($(`#${k}`), p[k] ?? '');
    delete p[k];
  }
  if (p.characters) p.characters = p.characters.map((c) => ({ enabled: true, prompt: '', negative: '', x: 0.5, y: 0.5, ...c, id: c.id || uid() }));
  Object.assign(S, pick(p, PARAM_KEYS));
  renderAll();
  save();
}

function costInfo(src = S) {
  if (!app.sub) return null;
  const est = N.estimateCost(src, app.sub);
  if (est.invalid) return { ...est, text: '超出上限', anlas: null };
  const c = N.capsOf(N.modelById(src.modelId));
  const action = N.actionOf(src);
  const usingVibes = c.vibe && action !== 'infill' && src.vibes.length && !N.activeCharRefs(src.charRefs, c, action).length;
  const extra = est.extra + (usingVibes ? src.vibes.filter((v) => v.cached === false).length * 2 : 0);
  let text;
  if (est.kind === 'free') text = extra ? `免费 + ${extra}` : '免费';
  else if (est.kind === 'allowance') text = extra ? `额度 + ${extra}` : 'V5 额度';
  else text = `≈ ${est.base + extra} Anlas`;
  return { ...est, extra, text, anlas: est.kind === 'anlas' ? est.base + extra : extra };
}

function updateCost() {
  const el = $('#cost');
  const est = costInfo();
  if (!est) {
    el.textContent = '';
    return;
  }
  el.textContent = est.text;
  el.title = `${est.discount && S.nSamples > 1 ? `Opus 免掉其中 1 张，其余每张 ${est.per} Anlas。` : ''}${COST_NOTE}`;
}

// ---------- 查看器与工具 ----------

function thumbUrl(rec) {
  let u = app.thumbUrls.get(rec.id);
  if (!u) {
    u = URL.createObjectURL(rec.thumb || rec.blob);
    app.thumbUrls.set(rec.id, u);
  }
  return u;
}

function showView(items, index = 0) {
  app.view = items.length ? { items, index } : null;
  paintView();
}

function paintView() {
  const img = $('#view-img');
  if (app.viewUrl) URL.revokeObjectURL(app.viewUrl);
  app.viewUrl = null;
  const rec = cur();
  $('#viewer').classList.remove('zoom');
  if (!rec) {
    img.hidden = true;
    img.removeAttribute('src');
    $('#empty').hidden = false;
    $('#batch').hidden = true;
    $('#view-meta').textContent = '';
  } else {
    app.viewUrl = URL.createObjectURL(rec.blob);
    img.src = app.viewUrl;
    img.hidden = false;
    img.classList.remove('reveal');
    void img.offsetWidth;
    img.classList.add('reveal');
    $('#empty').hidden = true;
    const { items, index } = app.view;
    $('#batch').hidden = items.length < 2;
    if (items.length > 1) {
      $('#batch').replaceChildren(...items.map((r, i) => h('button', {
        type: 'button', class: i === index ? 'on' : '',
        onclick: () => {
          if (app.liveActive) { app.liveHidden = true; paintLiveOverlay(); }
          app.view.index = i;
          paintView();
        },
      }, h('img', { src: thumbUrl(r), alt: '' }))),
      h('button', { type: 'button', class: 'batch-dl', title: `打包下载这 ${items.length} 张`, onclick: () => downloadMany(items) }, icon('download', 18)));
    }
    const p = rec.params;
    const meta = $('#view-meta');
    meta.replaceChildren(h('b', {}, `${rec.width}×${rec.height}`));
    if (rec.tool) meta.append(` · ${rec.tool}`);
    if (p) meta.append(` · ${N.modelById(p.modelId).label} ${N.modelById(p.modelId).sub} · seed ${p.seed}`);
    const refTag = rec.charRefs?.length ? '含角色参考' : rec.vibes?.length ? `含 ${rec.vibes.length} 张氛围参考` : '';
    meta.title = [meta.textContent, refTag, p?.prompt].filter(Boolean).join('\n');
  }
  for (const b of $('#tools').querySelectorAll('button')) b.disabled = !rec || (b.dataset.needParams && !rec.params);
  for (const el of $('#history').children) el.classList.toggle('on', el.dataset.id === rec?.id);
  paintToolCosts();
  paintStar();
}

// 收藏按钮：这张图已经在云端图库里就显示成实心星
async function paintStar() {
  const b = $('#star-btn');
  if (!b) return;
  const rec = cur();
  const label = b.querySelector('span:not(.icon)');
  // 上传原图要几秒，点下去先亮星，传完再变成「已收藏」
  const busy = !!rec && gallery.isSaving(rec);
  b.classList.toggle('saving', busy);
  if (busy) {
    b.classList.add('starred');
    label.textContent = '收藏中';
    b.title = '正在上传到云端图库';
    return;
  }
  const item = rec ? await gallery.savedItem(rec) : null;
  if (rec !== cur() || (rec && gallery.isSaving(rec))) return;
  b.classList.toggle('starred', !!item);
  label.textContent = item ? '已收藏' : '收藏';
  b.title = item ? '已在云端图库：点击查看、移动或删除' : '收藏到云端图库（存在服务器上，换设备也能看到）';
}

const COST_NOTE = '按 NAI 官网的计价公式估算，以实际扣费为准';
const costText = (c) => (c == null ? '不支持' : c === 0 ? '免费' : `${c} Anlas`);

// 2026-11 起放大接口在 image 域名，只收 image / model / declared_blur_sigma，倍数由 NAI 决定；
// 能放大的范围就是计价表覆盖的像素数（同 rhnu/nib 用的 novelai-bridge）
const UPSCALE_MODEL = 'nai-diffusion-5-curated';
const canUpscale = (r) => N.upscaleCost(r.width, r.height, app.sub) != null;

function varyRefLabel(picked) {
  if (!VARY.keepRefs) return '不带参考';
  if (picked.charSource) return picked.charSource === 'record' ? '含原图角色参考' : '含当前角色参考';
  if (picked.vibeSource) return picked.vibeSource === 'record' ? `含原图 ${picked.vibes.length} 张氛围参考` : `含当前 ${picked.vibes.length} 张氛围参考`;
  return '';
}

function toolCosts(r) {
  if (!r || !app.sub) return null;
  const varySrc = r.params ? varyState(r, fitBase(r)) : null;
  const varyPicked = r.params && VARY.keepRefs ? N.pickVaryRefs(r, S, varySrc.modelId) : null;
  return {
    upscale: canUpscale(r) ? N.upscaleCost(r.width, r.height, app.sub) : null,
    director: Object.fromEntries(N.DIRECTOR_TOOLS.map((t) => [t.id, N.directorCost(t.id, r.width, r.height, app.sub)])),
    vary: varySrc ? costInfo(varySrc) : null,
    varyRef: varyPicked ? varyRefLabel(varyPicked) : (r.params && !VARY.keepRefs ? '不带参考' : ''),
  };
}

function paintToolCosts() {
  const costs = toolCosts(cur());
  for (const b of $('#tools').querySelectorAll('[data-cost]')) {
    const tag = b.querySelector('.tool-cost');
    const label = b.querySelector('span:not(.icon)').textContent;
    if (!costs) {
      tag.textContent = '';
      b.title = label;
      continue;
    }
    if (b.dataset.cost === 'grid') {
      const v = costs.vary;
      tag.textContent = v ? v.text.replace(/^≈ /, '') : '';
      const refNote = costs.varyRef ? ` · ${costs.varyRef}` : '';
      const preset = VARY_PRESETS.find((p) => Math.abs(p.strength - VARY.strength) < 0.005 && Math.abs(p.noise - VARY.noise) < 0.005);
      const modeText = preset ? preset.label : `强度 ${VARY.strength}`;
      b.title = v
        ? `${label}（${modeText}，强度 ${VARY.strength} / 噪声 ${VARY.noise}，出 ${VARY.n} 张${refNote}）：${v.text}（${COST_NOTE}）`
        : label;
    } else if (b.dataset.cost === 'upscale') {
      tag.textContent = costText(costs.upscale);
      b.title = `${label}：${costText(costs.upscale)}（${COST_NOTE}）`;
    } else {
      // 菜单里每项各自标价，按钮上显示区间
      const vals = Object.values(costs.director).filter((c) => c != null);
      const lo = Math.min(...vals);
      const hi = Math.max(...vals);
      tag.textContent = !vals.length ? '不支持' : lo === hi ? costText(lo) : `${lo === 0 ? '免费' : lo}–${hi} Anlas`;
      b.title = `${label}：各工具价格见菜单（${COST_NOTE}）`;
    }
    tag.classList.toggle('free', tag.textContent === '免费');
  }
}

function fileName(r, used) {
  const ext = r.blob.type === 'image/webp' ? 'webp' : 'png';
  const base = `nai-${r.params?.seed ?? r.id}${r.toolId ? `-${r.toolId}` : ''}`;
  let name = `${base}.${ext}`;
  for (let i = 2; used?.has(name); i++) name = `${base}-${i}.${ext}`;
  used?.add(name);
  return name;
}

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function downloadCurrent() {
  saveBlob(cur().blob, fileName(cur()));
}

// 多张打成一个 zip，和官网的批量保存一样，不用一张张点
async function downloadMany(recs) {
  if (!recs.length) return;
  if (recs.length === 1) {
    saveBlob(recs[0].blob, fileName(recs[0]));
    return;
  }
  try {
    const used = new Set();
    const files = [];
    for (const r of recs) {
      files.push({ name: fileName(r, used), data: new Uint8Array(await r.blob.arrayBuffer()), date: new Date(r.created || Date.now()) });
    }
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    saveBlob(zipFiles(files), `nai-${stamp}-${recs.length}.zip`);
    toast(`已打包 ${recs.length} 张图片`, 'ok');
  } catch (e) {
    toast(`打包失败：${e.message}`, 'error');
  }
}

async function copyCurrent() {
  try {
    await navigator.clipboard.write([new ClipboardItem({ [cur().blob.type]: cur().blob })]);
    toast('已复制到剪贴板', 'ok');
  } catch {
    toast('复制失败：浏览器不允许（需要 HTTPS 或 localhost）', 'error');
  }
}

async function toolResult(r, blobs, tool, toolId) {
  const extra = {};
  if (r.charRefs !== undefined) extra.charRefs = structuredClone(r.charRefs);
  if (r.vibes !== undefined) extra.vibes = structuredClone(r.vibes);
  const recs = [];
  for (const b of blobs) recs.push(await addRecord(b, { kind: 'tool', tool, toolId, params: r.params, ...extra }));
  showView(recs);
}

async function upscaleCurrent() {
  const r = cur();
  if (!canUpscale(r)) {
    toast('图片已经很大了，不能再放大', 'error');
    return;
  }
  const ok = await runTask('放大', async (signal) => {
    const bytes = await api.upscale({ image: await blobToB64(r.blob), model: UPSCALE_MODEL, declared_blur_sigma: 0 }, signal);
    await toolResult(r, await extractImages(bytes), '放大', 'upscale');
  });
  if (ok) refreshSub();
}

// 变体：默认与 NAI 官网一致（强度 0.8、噪声 0.1、出 4 张、自动携带参考图），可按档位微调并按用户持久化
const VARY_STORAGE = 'nai-studio:vary';
const VARY_PRESETS = [
  { id: 'light', label: '轻微', desc: '保留构图细节', strength: 0.5, noise: 0.05 },
  { id: 'std', label: '标准', desc: '官网默认幅度', strength: 0.8, noise: 0.1 },
  { id: 'strong', label: '大幅', desc: '大胆重构画面', strength: 0.9, noise: 0.15 },
];
const defaultVary = () => ({ strength: 0.8, noise: 0.1, n: 4, keepRefs: true });
const VARY = defaultVary();
let varyPop = null;

function varyKey() {
  return app.user ? `${VARY_STORAGE}:${app.user.id}` : null;
}

function saveVaryConfig() {
  const k = varyKey();
  if (k) safeStorage(k, { strength: VARY.strength, noise: VARY.noise, n: VARY.n, keepRefs: VARY.keepRefs });
}

function loadVaryConfig() {
  Object.assign(VARY, defaultVary());
  const k = varyKey();
  const saved = k ? safeStorage(k) : null;
  if (!saved || typeof saved !== 'object') return;
  if (typeof saved.strength === 'number') VARY.strength = +clamp(saved.strength, 0.2, 0.98).toFixed(2);
  if (typeof saved.noise === 'number') VARY.noise = +clamp(saved.noise, 0, 0.5).toFixed(2);
  if ([1, 2, 4].includes(saved.n)) VARY.n = saved.n;
  if (typeof saved.keepRefs === 'boolean') VARY.keepRefs = saved.keepRefs;
}

function closeVaryPopover() {
  if (!varyPop) return;
  varyPop.remove();
  varyPop = null;
}

function openVaryPopover(anchor) {
  if (varyPop) {
    closeVaryPopover();
    return;
  }
  closeMenu();
  const pop = h('div', { class: 'vary-pop' });
  const costLine = h('div', { class: 'vary-pop-cost mono faint' });
  const presetBtns = [];
  const strSlider = slider({
    min: 0.2, max: 0.98, step: 0.01,
    get: () => VARY.strength,
    set: (v) => { VARY.strength = v; onVaryChange(); },
  });
  const noiseSlider = slider({
    min: 0, max: 0.5, step: 0.01,
    get: () => VARY.noise,
    set: (v) => { VARY.noise = v; onVaryChange(); },
  });

  function syncPop() {
    for (const [btn, p] of presetBtns) {
      btn.classList.toggle('on', Math.abs(p.strength - VARY.strength) < 0.005 && Math.abs(p.noise - VARY.noise) < 0.005);
    }
    strSlider.sync();
    noiseSlider.sync();
    const costs = toolCosts(cur());
    if (costs?.vary) {
      const refTxt = costs.varyRef ? ` · ${costs.varyRef}` : '';
      costLine.textContent = `预计 ${costs.vary.text}（出 ${VARY.n} 张${refTxt}）`;
    } else {
      costLine.textContent = `强度 ${VARY.strength} · 噪声 ${VARY.noise} · 出 ${VARY.n} 张`;
    }
  }

  function onVaryChange() {
    saveVaryConfig();
    paintToolCosts();
    syncPop();
  }

  const presetRow = h('div', { class: 'vary-presets' });
  for (const p of VARY_PRESETS) {
    const btn = h('button', {
      type: 'button', title: `${p.desc}（强度 ${p.strength} / 噪声 ${p.noise}）`,
      onclick: () => {
        VARY.strength = p.strength;
        VARY.noise = p.noise;
        onVaryChange();
      },
    }, h('b', {}, p.label), h('small', {}, `${p.strength}/${p.noise}`));
    presetBtns.push([btn, p]);
    presetRow.append(btn);
  }

  const countSeg = seg([[1, '1 张'], [2, '2 张'], [4, '4 张']], VARY.n, (n) => {
    VARY.n = n;
    onVaryChange();
  }, 'small');

  const keepChk = h('input', {
    type: 'checkbox', class: 'switch', checked: VARY.keepRefs,
    onchange: () => { VARY.keepRefs = keepChk.checked; onVaryChange(); },
  });

  pop.append(
    h('div', { class: 'vary-pop-head' }, h('b', {}, '变体档位设置'), h('button', { class: 'icon-btn', type: 'button', onclick: closeVaryPopover }, icon('x', 13))),
    presetRow,
    field('变化强度', strSlider),
    field('额外噪声', noiseSlider),
    h('div', { class: 'field' }, h('label', {}, '生成张数'), countSeg),
    h('label', { class: 'switch-row vary-ref-row' },
      h('span', {}, h('b', {}, '携带角色 / 氛围参考'), h('small', {}, '关闭可省参考费，单张符合条件可免单')),
      keepChk),
    h('div', { class: 'vary-pop-foot' },
      costLine,
      h('button', { class: 'btn primary small', type: 'button', onclick: () => { closeVaryPopover(); varyCurrent(); } }, icon('grid', 13), '立即变体')),
  );
  document.body.append(pop);
  varyPop = pop;
  syncPop();
  const r = anchor.getBoundingClientRect();
  const { offsetWidth: pw, offsetHeight: ph } = pop;
  pop.style.left = `${clamp(r.left + r.width / 2 - pw / 2, 10, innerWidth - pw - 10)}px`;
  pop.style.top = `${r.top - ph - 10 > 10 ? r.top - ph - 10 : Math.min(r.bottom + 10, innerHeight - ph - 10)}px`;
}

/** 记录太大（比如放大过）时按底图上限缩小后的尺寸 */
function fitBase(r) {
  let [w, hh] = [r.width, r.height];
  if (w % 64 || hh % 64 || w * hh > BASE_MAX_AREA) [w, hh] = fitDims(w, hh, Math.min(w * hh, BASE_MAX_AREA));
  return { width: w, height: hh, strength: VARY.strength, noise: VARY.noise, mask: null };
}

function varyState(r, base) {
  // 记录里存的是实际发出去的参数（随机词已抽好、固定词已拼上），原样用，缺的项拿当前设置补
  const modelId = r.params?.modelId || S.modelId;
  const { charRefs, vibes } = VARY.keepRefs ? N.pickVaryRefs(r, S, modelId) : { charRefs: [], vibes: [] };
  return {
    ...structuredClone(pick(S, PARAM_KEYS)),
    ...structuredClone(pick(r.params, PARAM_KEYS)),
    seed: '',
    nSamples: VARY.n,
    width: base?.width ?? r.params.width,
    height: base?.height ?? r.params.height,
    base: base || { strength: VARY.strength, noise: VARY.noise, mask: null },
    charRefs,
    vibes,
  };
}

async function varyCurrent() {
  const r = cur();
  if (!r?.params) return;
  if (app.busy) {
    toast('上一个任务还没结束', 'error');
    return;
  }
  const ok = await runTask('变体生成中', async (signal) => {
    const { b64, w, hh } = await baseImage(r.blob);
    const src = varyState(r, { b64, width: w, height: hh, strength: VARY.strength, noise: VARY.noise, mask: null });
    if (!src.prompt.trim() && !src.characters.some((c) => c.enabled && c.prompt.trim())) throw new Error('这张图没有记录提示词，没法做变体');
    await hydrateVaryRefs(src);
    await generateWith(src, signal, { tool: '变体', busy: '变体生成中', asIs: true });
  });
  if (ok) refreshSub();
}

async function runDirector(tool, extra = {}) {
  const r = cur();
  const ok = await runTask(tool.label, async (signal) => {
    const body = { req_type: tool.id, width: r.width, height: r.height, image: await blobToB64(r.blob), ...extra };
    await toolResult(r, await extractImages(await api.augment(body, signal)), tool.label, tool.id);
  });
  if (ok) refreshSub();
}

function openMenu(anchor, items) {
  const menu = $('#menu');
  menu.replaceChildren(...items.map((it) => h('button', { type: 'button', onclick: () => { closeMenu(); it.run(); } }, it.label, it.hint ? h('small', {}, it.hint) : null)));
  menu.style.maxHeight = '';
  menu.hidden = false;
  const r = anchor.getBoundingClientRect();
  const bottomSafe = innerWidth <= 820 ? 68 : 12;
  const spaceBelow = Math.max(120, innerHeight - r.bottom - bottomSafe - 8);
  const spaceAbove = Math.max(120, r.top - 16);
  const openAbove = menu.scrollHeight > spaceBelow && spaceAbove > spaceBelow;
  const maxH = Math.min(420, openAbove ? spaceAbove : spaceBelow);
  menu.style.maxHeight = `${Math.floor(maxH)}px`;
  const { offsetWidth: mw, offsetHeight: mh } = menu;
  menu.style.left = `${clamp(r.left + r.width / 2 - mw / 2, 8, innerWidth - mw - 8)}px`;
  menu.style.top = `${openAbove ? Math.max(8, r.top - mh - 8) : Math.min(innerHeight - bottomSafe - mh, r.bottom + 8)}px`;
}

function closeMenu() {
  $('#menu').hidden = true;
}

function openDirectorMenu(anchor) {
  const costs = toolCosts(cur());
  openMenu(anchor, N.DIRECTOR_TOOLS.map((t) => ({
    label: t.label,
    hint: costs ? costText(costs.director[t.id]) : '',
    run: () => (t.emotion ? emotionDialog(t) : t.prompt ? colorizeDialog(t) : runDirector(t)),
  })));
}

function defrySlider(state) {
  return field('弱化', slider({ min: 0, max: 5, step: 1, get: () => state.defry, set: (v) => { state.defry = v; } }));
}

function colorizeDialog(tool) {
  const st = { defry: 0 };
  const prompt = h('textarea', { class: 'tag-input', rows: 3, spellcheck: 'false', placeholder: '可选：描述想要的配色，如 blue hair, red eyes, white dress' });
  attachSuggest(prompt);
  const close = openModal({
    title: tool.label,
    body: [prompt, defrySlider(st), h('div', { class: 'hint', style: { margin: 0 } }, '弱化越高，上色效果越轻。')],
    foot: [
      h('button', { class: 'btn ghost', type: 'button', onclick: () => close() }, '取消'),
      h('button', { class: 'btn primary', type: 'button', onclick: () => { close(); runDirector(tool, { prompt: prompt.value.trim(), defry: st.defry }); } }, '开始'),
    ],
  });
  prompt.focus();
}

function emotionDialog(tool) {
  const st = { emotion: 'happy', defry: 0 };
  const grid = h('div', { class: 'emotions' });
  for (const [v, label] of N.EMOTIONS) {
    grid.append(h('button', {
      type: 'button', class: v === st.emotion ? 'on' : '', title: v,
      onclick: (e) => { st.emotion = v; for (const b of grid.children) b.classList.toggle('on', b === e.currentTarget); },
    }, label));
  }
  const extra = h('input', { placeholder: '可选：额外描述，如 blush, tears', spellcheck: 'false' });
  const close = openModal({
    title: tool.label,
    body: [grid, extra, defrySlider(st)],
    foot: [
      h('button', { class: 'btn ghost', type: 'button', onclick: () => close() }, '取消'),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: () => { close(); runDirector(tool, { prompt: `${st.emotion};;${extra.value.trim()},`, defry: st.defry }); },
      }, '开始'),
    ],
  });
}

function afterBulkChange() {
  if (S.base) {
    S.width = S.base.width;
    S.height = S.base.height;
  }
  for (const c of S.characters) c.id ||= uid();
  for (const v of S.vibes) v.cached = null;
  checkVibeCache();
  renderAll();
  save();
}

function reuseCurrent() {
  const p = cur().params;
  Object.assign(S, structuredClone(library.stripFixed(pick(p, PARAM_KEYS.filter((k) => k !== 'seed')))));
  afterBulkChange();
  toast('已复用参数（种子没变，需要的话点「用此种子」）', 'ok');
}

function useSeedCurrent() {
  S.seed = String(cur().params.seed);
  syncControls();
  save();
  toast(`种子已固定为 ${S.seed}`, 'ok');
}

// 把 NAI 官网 / 其他工具写进图片的参数转换成本页的设置
function parseMeta(c) {
  const p = {};
  const v4 = c.v4_prompt?.caption;
  const v4n = c.v4_negative_prompt?.caption;
  let prompt = String(v4?.base_caption ?? c.prompt ?? '').trim();
  p.quality = false;
  for (const suf of N.QUALITY_SUFFIXES) {
    if (prompt.endsWith(suf)) {
      prompt = prompt.slice(0, -suf.length).replace(/[\s,]+$/, '');
      p.quality = true;
      break;
    }
  }
  p.prompt = prompt;
  let neg = String(v4n?.base_caption ?? c.uc ?? '').trim();
  p.ucPreset = 'none';
  for (const pre of [...N.UC_PRESETS].sort((a, b) => b.text.length - a.text.length)) {
    if (pre.text && neg.startsWith(pre.text)) {
      p.ucPreset = pre.id;
      neg = neg.slice(pre.text.length).replace(/^[\s,]+/, '');
      break;
    }
  }
  p.negative = neg;
  Object.assign(p, library.stripFixed({ prompt: p.prompt, negative: p.negative }));
  const snap = (v) => (typeof v === 'number' ? +clamp(Math.round((v - 0.1) / 0.2) * 0.2 + 0.1, 0.1, 0.9).toFixed(1) : 0.5);
  p.characters = (v4?.char_captions || []).map((cc, i) => ({
    id: uid(), enabled: true, prompt: cc.char_caption || '', negative: v4n?.char_captions?.[i]?.char_caption || '',
    x: snap(cc.centers?.[0]?.x), y: snap(cc.centers?.[0]?.y),
  }));
  p.autoPosition = !c.v4_prompt?.use_coords;
  for (const [k, src] of [['width', 'width'], ['height', 'height'], ['steps', 'steps'], ['scale', 'scale'], ['cfgRescale', 'cfg_rescale']]) {
    if (typeof c[src] === 'number') p[k] = c[src];
  }
  if (N.SAMPLERS.some(([v]) => v === c.sampler)) p.sampler = c.sampler;
  if (N.NOISE_SCHEDULES.includes(c.noise_schedule)) p.noiseSchedule = c.noise_schedule;
  if (typeof c.seed === 'number') p.seed = String(c.seed);
  p.variety = c.skip_cfg_above_sigma != null;
  if (/V5/i.test(c._source) && !model().v5) p.modelId = 'nai-diffusion-5-full';
  else if (/V4\.5/i.test(c._source) && model().v5) p.modelId = 'nai-diffusion-4-5-full';
  return p;
}

// 先读 PNG 文本块，没有的话再读 alpha 通道里的隐写信息
async function readAnyMeta(blob) {
  const meta = await readNaiMeta(blob);
  if (meta) return meta;
  try {
    const s = await readStealthMeta(blob);
    const c = typeof s?.Comment === 'string' ? JSON.parse(s.Comment) : s?.Comment;
    if (c && typeof c === 'object') return { ...c, _source: s.Source || '' };
  } catch (e) {
    console.warn(e);
  }
  return null;
}

// [id, 名称, 对应的设置项, 图片里有没有这一项]
const IMPORT_GROUPS = [
  ['prompt', '提示词', ['prompt', 'quality'], (p) => p.prompt],
  ['negative', '负面提示词', ['negative', 'ucPreset'], (p) => p.negative || p.ucPreset !== 'none'],
  ['characters', '角色', ['characters', 'autoPosition'], (p) => p.characters.length],
  ['settings', '尺寸和参数', ['modelId', 'width', 'height', 'steps', 'scale', 'cfgRescale', 'sampler', 'noiseSchedule', 'variety'], () => true],
  ['seed', '种子（会固定种子）', ['seed'], (p) => p.seed],
];

async function handleImported(blob) {
  const rec = app.history.find((r) => r.blob === blob);
  if (rec) {
    showView([rec]);
    return;
  }
  const meta = await readAnyMeta(blob);
  importDialog(blob, meta && (meta.prompt || meta.v4_prompt) ? meta : null);
}

// 拖入的图片：meta 是图片里读到的参数；从云端图库取回：opts.params 已经是本页的设置格式
function importDialog(blob, meta, opts = {}) {
  const url = URL.createObjectURL(blob);
  const p = opts.params ? { characters: [], ucPreset: 'none', ...library.stripFixed(opts.params) } : meta ? parseMeta(meta) : null;
  const groups = p ? IMPORT_GROUPS.filter((g) => g[3](p)) : [];
  // 种子默认不导入：导进来就固定了，之后每张图构图都一样，很容易没注意到
  const picked = new Set(groups.map((g) => g[0]).filter((id) => id !== 'seed'));
  const info = [];
  if (p) {
    const facts = [p.width && p.height ? `${p.width}×${p.height}` : '', p.steps ? `${p.steps} 步` : '',
      p.scale != null ? `CFG ${p.scale}` : '', p.sampler || '', p.seed ? `seed ${p.seed}` : ''].filter(Boolean);
    info.push(h('div', { class: 'import-facts mono' }, facts.join(' · ')));
    if (meta?._source) info.push(h('div', { class: 'faint' }, meta._source));
    const block = (label, text) => text && info.push(h('div', { class: 'import-block' }, h('b', {}, label), h('p', {}, text)));
    block('提示词', p.prompt);
    block('负面', p.negative);
    p.characters.forEach((c, i) => block(`角色 ${i + 1}`, c.prompt));
  } else {
    info.push(h('p', { class: 'muted', style: { margin: 0 } }, '这张图里没有找到 NAI 的生成参数（可能被压缩或转存过）。可以把它当作底图或参考图。'));
  }
  const checks = groups.map(([id, label]) => h('label', { class: 'check' },
    h('input', { type: 'checkbox', checked: picked.has(id), onchange: (e) => { if (e.target.checked) picked.add(id); else picked.delete(id); } }),
    h('span', {}, label)));
  const act = (fn) => async () => {
    close();
    await fn();
  };
  const useRef = (tab, label, add) => act(async () => {
    if (!caps()[tab]) {
      toast(`当前模型不支持${label}，请先切到 V4.5`, 'error');
      return;
    }
    S.refTab = tab;
    renderTabs();
    await add([blob]);
    save();
  });
  const close = openModal({
    title: opts.params ? '取回参数' : p ? '读取图片参数' : '使用这张图片',
    cls: 'import-modal',
    body: [
      h('div', { class: 'import' }, h('img', { class: 'import-img', src: url, alt: '' }), h('div', { class: 'import-info' }, info)),
      checks.length ? h('div', { class: 'import-checks' }, h('span', { class: 'faint' }, '导入：'), checks) : null,
    ],
    foot: [
      h('button', { class: 'btn ghost', type: 'button', onclick: act(() => setBase(blob)) }, '设为底图'),
      h('button', { class: 'btn ghost', type: 'button', onclick: useRef('charRef', '角色参考', addCharRef) }, '角色参考'),
      h('button', { class: 'btn ghost', type: 'button', onclick: useRef('vibe', '氛围迁移', addVibes) }, '氛围参考'),
      p ? h('button', {
        class: 'btn primary', type: 'button',
        onclick: act(async () => {
          const keys = groups.filter((g) => picked.has(g[0])).flatMap((g) => g[2]);
          if (!keys.length) return;
          Object.assign(S, structuredClone(pick(p, keys)));
          afterBulkChange();
          if (opts.rec) showView([opts.rec]);
          else {
            const { width, height } = await makeThumb(blob, 8);
            showView([{ id: uid(), blob, width, height, params: snapshotParams(), tool: '导入' }]);
          }
          toast(opts.params ? '已取回所选参数' : '已导入所选参数', 'ok');
        }),
      }, opts.params ? '取回参数' : '导入参数') : null,
    ],
    onClose: () => setTimeout(() => URL.revokeObjectURL(url), 1000),
  });
}

// ---------- 历史 ----------

async function loadHistory() {
  const user = app.user;
  try {
    const all = await store.allImages();
    if (user !== app.user) return;
    // 旧版本的历史没有记录归属，只交给管理员，其他人看不到
    if (user.admin) {
      for (const r of all.filter((x) => !x.owner)) {
        r.owner = user.id;
        await store.putImage(r).catch(() => {});
      }
    }
    app.history = all.filter((r) => r.owner === user.id);
  } catch (e) {
    console.warn(e);
    app.history = [];
    toast('这个浏览器不能保存本地历史', 'error');
  }
  renderHistory();
  if (!app.view && app.history[0]) showView([app.history[0]]);
}

function visibleHistory() {
  return N.filterHistory(app.history, app.histQuery, app.histFilter);
}

function paintHistFilters() {
  const box = $('#hist-filters');
  if (!box) return;
  for (const b of box.children) b.classList.toggle('on', b.dataset.f === app.histFilter);
}

function renderHistory() {
  const grid = $('#history');
  const items = visibleHistory();
  const filtering = !!app.histQuery.trim() || app.histFilter !== 'all';
  grid.replaceChildren(...items.slice(0, 600).map((rec, idx) => {
    const el = h('div', {
      class: `hist-item${cur()?.id === rec.id ? ' on' : ''}${app.select?.has(rec.id) ? ' sel' : ''}`,
      draggable: 'true',
      title: rec.params?.prompt?.slice(0, 200) || '',
      onclick: (e) => {
        if (app.select) {
          pickRecord(idx, e.shiftKey);
          return;
        }
        if (app.liveActive) {
          app.liveHidden = true;
          paintLiveOverlay();
        }
        const i = app.view?.items.indexOf(rec) ?? -1;
        if (i >= 0) {
          app.view.index = i;
          paintView();
        } else showView([rec]);
      },
    },
    h('img', { src: thumbUrl(rec), alt: '', loading: 'lazy', draggable: 'false' }),
    rec.tool ? h('span', { class: 'tag' }, rec.tool) : null,
    h('span', { class: 'chk' }, icon('check', 13)),
    h('button', { class: 'del', type: 'button', title: '删除', onclick: (e) => { e.stopPropagation(); deleteRecord(rec); } }, icon('x', 12)));
    el.dataset.id = rec.id;
    el.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/x-nai-id', rec.id);
      e.dataTransfer.effectAllowed = 'copy';
    });
    return el;
  }));
  $('#hist-count').textContent = filtering ? `${items.length}/${app.history.length}` : (app.history.length || '');
  const empty = $('#hist-empty');
  empty.textContent = app.history.length ? '没有匹配的历史记录' : '生成的图片会保存在这个浏览器里';
  empty.hidden = items.length > 0;
  renderHistBar();
}

// ---------- 历史多选：批量下载 / 删除 ----------

function setSelecting(on) {
  app.select = on ? new Set() : null;
  app.lastPick = -1;
  renderHistory();
}

function pickRecord(idx, range) {
  const ids = visibleHistory().map((r) => r.id);
  if (range && app.lastPick >= 0) {
    const [a, b] = [Math.min(app.lastPick, idx), Math.max(app.lastPick, idx)];
    for (let i = a; i <= b; i++) app.select.add(ids[i]);
  } else if (app.select.has(ids[idx])) app.select.delete(ids[idx]);
  else app.select.add(ids[idx]);
  app.lastPick = idx;
  for (const el of $('#history').children) el.classList.toggle('sel', app.select.has(el.dataset.id));
  renderHistBar();
}

function renderHistBar() {
  const bar = $('#hist-bar');
  $('.history').classList.toggle('selecting', !!app.select);
  $('#hist-select').classList.toggle('on', !!app.select);
  bar.hidden = !app.select;
  if (!app.select) return;
  const vis = visibleHistory();
  const n = app.select.size;
  const all = vis.length > 0 && vis.every((r) => app.select.has(r.id));
  const chosen = () => app.history.filter((r) => app.select.has(r.id));
  bar.replaceChildren(
    h('div', { class: 'hist-bar-top' },
      h('span', {}, `已选 ${n} / ${vis.length}`),
      h('button', {
        class: 'text-btn', type: 'button',
        onclick: () => {
          if (all) {
            for (const r of vis) app.select.delete(r.id);
          } else {
            for (const r of vis) app.select.add(r.id);
          }
          renderHistory();
        },
      }, all ? '全不选' : '全选')),
    h('div', { class: 'hist-bar-btns' },
      h('button', { class: 'btn primary small', type: 'button', disabled: !n, onclick: () => downloadMany(chosen()) }, icon('download', 14), h('span', {}, '下载')),
      h('button', { class: 'btn ghost small', type: 'button', title: '收藏到云端图库', disabled: !n, onclick: (e) => gallery.saveWithPicker(chosen(), e.currentTarget) }, icon('star', 14)),
      h('button', { class: 'btn ghost small', type: 'button', title: '删除选中', disabled: !n, onclick: () => deleteRecords(chosen()) }, icon('trash', 14)),
      h('button', { class: 'btn ghost small', type: 'button', onclick: () => setSelecting(false) }, '完成')),
  );
}

async function forgetRecords(recs) {
  const gone = new Set(recs);
  for (const r of recs) {
    await store.deleteImage(r.id).catch(() => {});
    const u = app.thumbUrls.get(r.id);
    if (u) URL.revokeObjectURL(u);
    app.thumbUrls.delete(r.id);
    app.select?.delete(r.id);
  }
  app.history = app.history.filter((r) => !gone.has(r));
  if (app.view?.items.some((r) => gone.has(r))) {
    const items = app.view.items.filter((r) => !gone.has(r));
    showView(items, Math.max(0, Math.min(app.view.index, items.length - 1)));
  }
  renderHistory();
}

const deleteRecord = async (rec) => {
  const idx = app.history.indexOf(rec);
  const wasView = cur()?.id === rec.id;
  await forgetRecords([rec]);
  toast('已删除 1 张历史图片', 'info', 6000, {
    label: '撤销',
    run: async () => {
      if (app.history.some((x) => x.id === rec.id)) return;
      await store.putImage(rec).catch(() => {});
      const at = idx >= 0 ? Math.min(idx, app.history.length) : 0;
      app.history.splice(at, 0, rec);
      renderHistory();
      if (wasView || !app.view) showView([rec]);
      toast('已恢复图片', 'ok', 2000);
    },
  });
};

async function deleteRecords(recs) {
  if (!recs.length || !(await confirmDialog(`删除选中的 ${recs.length} 张图片？只影响本浏览器。`, '删除'))) return;
  await forgetRecords(recs);
}

async function clearHistory() {
  if (!app.history.length || !(await confirmDialog(`删除你的全部 ${app.history.length} 张历史图片？只影响本浏览器。`, '全部删除'))) return;
  await forgetRecords([...app.history]);
}

function navigate(delta) {
  const v = app.view;
  if (!v) return;
  if (v.items.length > 1) {
    v.index = (v.index + delta + v.items.length) % v.items.length;
    paintView();
    return;
  }
  const list = visibleHistory();
  const i = list.findIndex((r) => r.id === cur().id);
  const next = i >= 0 ? list[i + delta] : app.history[app.history.findIndex((r) => r.id === cur().id) + delta];
  if (next) showView([next]);
}

// ---------- 提示词补全 ----------

const sug = { ta: null, items: [], index: 0, ctl: null, skip: false, fallback: false };

function tokenAt(ta) {
  const pos = ta.selectionStart;
  if (pos !== ta.selectionEnd) return null;
  const text = ta.value;
  let start = pos;
  while (start > 0 && !/[,\n|]/.test(text[start - 1])) start--;
  let end = pos;
  while (end < text.length && !/[,\n|{}[\]:]/.test(text[end])) end++;
  const raw = text.slice(start, pos);
  const lead = raw.match(/^\s*(?:\/\/)?\s*(?:-?[\d.]+::)?[\s{}[\]]*/)[0];
  const word = raw.slice(lead.length);
  const w = word.trim();
  if ((w.length < 2 && !CJK.test(w)) || /::|[{}[\]]/.test(word)) return null;
  return { start: start + lead.length, end, word: word.trim() };
}

function attachSuggest(ta) {
  ta.addEventListener('input', () => {
    if (sug.skip) {
      sug.skip = false;
      return;
    }
    requestSuggest(ta);
  });
  ta.addEventListener('keydown', (e) => onSuggestKey(e, ta));
  ta.addEventListener('blur', () => setTimeout(() => sug.ta === ta && closeSuggest(), 150));
}

const requestSuggest = debounce(async (ta) => {
  const tok = tokenAt(ta);
  sug.ctl?.abort();
  if (!tok) {
    closeSuggest();
    return;
  }
  const ctl = (sug.ctl = new AbortController());
  const cn = CJK.test(tok.word);
  try {
    let tags;
    if (cn) {
      // 输入中文：查本地中英词库，选中后填英文 TAG
      const res = await api.tagSearch(tok.word, null, 12, ctl.signal);
      tags = res.items.map((t) => ({ tag: toPrompt(t.name), count: t.count, cn: t.cn, cat: t.cat }));
    } else {
      const res = await api.suggestTags(sug.fallback ? 'nai-diffusion-4-5-full' : S.modelId, tok.word, ctl.signal);
      tags = (res.tags || []).slice(0, 12).map((t) => ({ ...t, cn: tagPanel.cnOf(t.tag) }));
    }
    if (ctl.signal.aborted || document.activeElement !== ta) return;
    if (!tags.length) {
      closeSuggest();
      return;
    }
    Object.assign(sug, { ta, items: tags, index: 0 });
    paintSuggest();
    if (!cn && tags.some((t) => !t.cn) && (await tagPanel.translate(tags.map((t) => t.tag)))) {
      if (sug.ta !== ta || sug.items !== tags) return;
      for (const t of tags) t.cn = tagPanel.cnOf(t.tag);
      paintSuggest();
    }
  } catch (e) {
    // 某些模型可能没有补全数据，退回 V4.5 的词库
    if (!cn && e.name !== 'AbortError' && e.status >= 400 && e.status < 500 && !sug.fallback) sug.fallback = true;
    if (e.name !== 'AbortError') closeSuggest();
  }
}, 200);

function paintSuggest() {
  const el = $('#suggest');
  el.replaceChildren(...sug.items.map((t, i) => h('div', {
    class: `sg-item${i === sug.index ? ' on' : ''}`,
    onmousedown: (e) => { e.preventDefault(); pickSuggest(i); },
  }, h('span', { class: 'sg-tag' }, t.tag, t.cn ? h('small', {}, t.cn) : null), h('span', { class: 'n' }, fmtCount(t.count)))));
  el.hidden = false;
  const r = sug.ta.getBoundingClientRect();
  el.style.left = `${r.left}px`;
  el.style.width = `${Math.max(220, r.width)}px`;
  const below = innerHeight - r.bottom;
  if (below < 200 && r.top > below) {
    el.style.top = '';
    el.style.bottom = `${innerHeight - r.top + 4}px`;
  } else {
    el.style.bottom = '';
    el.style.top = `${r.bottom + 4}px`;
  }
  // 不用 scrollIntoView：它会连带滚动整个页面
  const on = el.children[sug.index];
  if (on.offsetTop < el.scrollTop) el.scrollTop = on.offsetTop;
  else if (on.offsetTop + on.offsetHeight > el.scrollTop + el.clientHeight) el.scrollTop = on.offsetTop + on.offsetHeight - el.clientHeight;
}

function closeSuggest() {
  sug.ta = null;
  sug.items = [];
  $('#suggest').hidden = true;
}

function onSuggestKey(e, ta) {
  if (sug.ta !== ta || !sug.items.length || e.ctrlKey || e.metaKey) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    sug.index = (sug.index + (e.key === 'ArrowDown' ? 1 : -1) + sug.items.length) % sug.items.length;
    paintSuggest();
  } else if (e.key === 'Enter' || e.key === 'Tab') {
    e.preventDefault();
    pickSuggest(sug.index);
  } else if (e.key === 'Escape') {
    e.stopPropagation();
    closeSuggest();
  }
}

function pickSuggest(i) {
  const ta = sug.ta;
  const tag = sug.items[i]?.tag;
  const tok = ta && tokenAt(ta);
  if (!tag || !tok) return closeSuggest();
  const after = ta.value.slice(tok.end);
  const sep = /^\s*,/.test(after) ? '' : ', ';
  ta.value = ta.value.slice(0, tok.start) + tag + sep + after;
  const caret = tok.start + tag.length + sep.length;
  ta.setSelectionRange(caret, caret);
  sug.skip = true;
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  closeSuggest();
}

// ---------- 账户 / 队列 / 登录 ----------

async function refreshSub() {
  try {
    app.sub = N.parseSubscription(await api.subscription());
    $('#stat-anlas').title = 'Anlas 余额';
  } catch (e) {
    $('#stat-anlas').title = `账户信息获取失败：${e.message}`;
    if (!app.subWarned) toast(`账户信息获取失败：${e.message}`, 'error', 6000);
    app.subWarned = true;
  }
  const s = app.sub;
  $('#anlas').textContent = s ? s.anlas.toLocaleString() : '—';
  $('#tier').textContent = s ? (s.active ? N.TIER_NAMES[s.tier] || `T${s.tier}` : '未订阅') : '';
  const u = s?.usage;
  $('#stat-usage').hidden = !u;
  if (u) {
    const pct = u.isNegative ? 0 : clamp(u.percent, 0, 100);
    $('#usage-bar').style.width = `${pct}%`;
    $('#usage-text').textContent = `${Math.round(pct)}%`;
    $('#stat-usage .battery').classList.toggle('low', pct < 10);
  }
  updateCost();
  paintToolCosts();
}

async function pollQueue() {
  const el = $('#stat-queue');
  try {
    app.queue = (await api.me()).queue;
    const q = app.queue;
    el.className = `stat ${q.busy || q.waiting ? 'busy' : 'idle'}`;
    $('#queue-text').textContent = q.busy ? (q.waiting ? `生成中 · 排队 ${q.waiting}` : '生成中') : '空闲';
  } catch {
    el.className = 'stat down';
    $('#queue-text').textContent = '离线';
  }
  paintBusyText();
}

// 读取当前用户自己的设置；旧版本所有人共用一份，只迁移给管理员
function loadUserState() {
  let saved = safeStorage(stateKey());
  const legacy = safeStorage(STATE_STORAGE);
  if (legacy && app.user.admin) {
    saved ||= legacy;
    safeStorage(STATE_STORAGE, null);
  }
  Object.assign(S, defaults(), pick(saved || {}, PERSIST));
  if (!N.MODELS.some((m) => m.id === S.modelId)) S.modelId = defaults().modelId;
  if (!Array.isArray(S.characters)) S.characters = [];
  for (const c of S.characters) c.id ||= uid();
  loadVaryConfig();
  renderAll();
  paintToolCosts();
  persist();
}

// 退出或换人时清掉上一个人的界面，避免看到别人的图和提示词
function resetUserView() {
  app.select = null;
  app.histQuery = '';
  app.histFilter = 'all';
  const hs = $('#hist-search');
  if (hs) hs.value = '';
  paintHistFilters();
  closeVaryPopover();
  clearLivePreview();
  Object.assign(VARY, defaultVary());
  for (const u of app.thumbUrls.values()) URL.revokeObjectURL(u);
  app.thumbUrls.clear();
  refCache.clear();
  for (const r of [...S.charRefs, ...S.vibes]) if (r.url) URL.revokeObjectURL(r.url);
  app.history = [];
  showView([]);
  renderHistory();
  library.reset();
  gallery.reset();
  queue.reset();
  assets.reset();
  booru.reset();
  comic.reset();
  agent.reset();
  resetHistories();
  Object.assign(S, defaults());
  renderAll();
  for (const id of ['#user-name', '#user-avatar']) $(id).textContent = '';
  if ($('#no-log-prompt')) $('#no-log-prompt').checked = false;
  shell?.stop();
  $('#manage-link').hidden = true;
}

function syncPrivacyControls() {
  const chk = $('#no-log-prompt');
  if (chk) chk.checked = !!app.user?.noLogPrompt;
  const modalChk = $('#modal-no-log-prompt');
  if (modalChk) modalChk.checked = !!app.user?.noLogPrompt;
}

async function setNoLogPrompt(on, sourceChk = null) {
  if (!app.user) return;
  const prev = !!app.user.noLogPrompt;
  try {
    const res = await api.mePreferences({ no_log_prompt: !!on });
    app.user.noLogPrompt = !!res.preferences?.no_log_prompt;
    syncPrivacyControls();
    toast(app.user.noLogPrompt ? '已开启：你的提示词将不会记录到服务端日志' : '已关闭：按服务端日志策略记录提示词', 'ok', 2800);
  } catch (e) {
    app.user.noLogPrompt = prev;
    if (sourceChk) sourceChk.checked = prev;
    syncPrivacyControls();
    toast(e.message || '保存设置失败', 'error');
  }
}

async function openSettingsModal() {
  if (!app.user) return;
  let meData = null;
  try {
    meData = await api.me();
    app.user.noLogPrompt = !!meData.preferences?.no_log_prompt;
    app.user.logPromptServer = !!meData.log_prompt_server;
    app.user.quota = meData.quota || null;
    syncPrivacyControls();
  } catch (e) {
    toast(e.message || '读取个人设置失败', 'error');
  }

  const quota = meData?.quota || app.user.quota || {};
  const usage = quota.usage || {};
  const limits = quota.limits || {};
  const isAdmin = !!app.user.admin;

  const periods = [
    ['daily', '今日用量'],
    ['monthly', '本月用量'],
    ['total', '累计用量'],
  ];
  const metrics = [
    ['images', '生图张数', '张'],
    ['anlas', '估算 Anlas', '点'],
    ['v5_quota', 'V5 额度', '张'],
  ];

  const quotaCards = periods.map(([pk, plabel]) => {
    const u = usage[pk] || {};
    const lim = limits[pk] || {};
    return h('div', { class: 'set-q-card' },
      h('div', { class: 'set-q-title' }, plabel),
      ...metrics.map(([mk, mlabel, unit]) => {
        const usedVal = Number(u[mk] || 0);
        const limitVal = isAdmin ? 0 : Number(lim[mk] || 0);
        const pct = limitVal > 0 ? Math.min(100, Math.round((usedVal / limitVal) * 100)) : 0;
        const valText = limitVal > 0 ? `${usedVal.toLocaleString()} / ${limitVal.toLocaleString()} ${unit}` : `${usedVal.toLocaleString()} ${unit}`;
        return h('div', { class: 'set-q-row' },
          h('div', { class: 'set-q-line' },
            h('span', {}, mlabel),
            h('span', { class: `mono${limitVal > 0 && usedVal >= limitVal ? ' bad' : ''}` }, valText),
          ),
          limitVal > 0
            ? h('div', { class: 'set-q-bar' }, h('i', { class: usedVal >= limitVal ? 'bad' : pct >= 85 ? 'warn' : '', style: { width: `${pct}%` } }))
            : h('div', { class: 'set-q-unlim' }, isAdmin ? '管理员无上限' : '未设上限'),
        );
      }),
    );
  });

  const modalChk = h('input', {
    id: 'modal-no-log-prompt',
    type: 'checkbox',
    class: 'switch',
    checked: !!app.user.noLogPrompt,
    onchange: (e) => setNoLogPrompt(e.target.checked, e.target),
  });

  const serverNote = app.user.logPromptServer
    ? '当前管理员已开启服务端提示词日志；开启此开关后，服务端将自动跳过记录你的提示词。'
    : '当前管理员未开启服务端提示词日志；你也可以预先勾选此开关，即使日后服务端开启也不会记录你的提示词。';

  const close = openModal({
    title: '个人设置与配额',
    cls: 'settings-modal',
    body: [
      h('div', { class: 'set-user' },
        h('span', { class: 'avatar' }, app.user.name.slice(0, 1)),
        h('div', {},
          h('b', {}, app.user.name),
          h('small', { class: 'muted' }, isAdmin ? '管理员 · 不受用量限额拦截' : '普通用户'),
        ),
      ),
      h('div', { class: 'set-sec' },
        h('h3', {}, '日志隐私'),
        h('label', { class: 'switch-row set-priv-row' },
          h('span', {},
            h('b', {}, '提示词不记录到日志'),
            h('small', {}, '仅屏蔽正面、负面、角色及导演工具提示词文本；模型、尺寸、步数、Anlas 消耗等参数仍正常记录。设置保存在服务器，换设备或使用第三方工具同样生效。'),
          ),
          modalChk,
        ),
        h('div', { class: 'hint', style: { marginTop: '6px' } }, serverNote),
      ),
      h('div', { class: 'set-sec' },
        h('h3', {}, '我的用量与限额'),
        h('div', { class: 'set-q-grid' }, ...quotaCards),
      ),
    ],
    foot: [h('button', { class: 'btn primary', type: 'button', onclick: () => close() }, '完成')],
  });
}

async function enter() {
  const me = await api.me();
  safeStorage(KEY_STORAGE, app.key);
  const nextId = me.id || me.user;
  const switchedUser = !!(app.user && app.user.id !== nextId);
  if (switchedUser) resetUserView();
  app.user = {
    id: nextId,
    name: me.user,
    admin: !!me.is_admin,
    noLogPrompt: !!me.preferences?.no_log_prompt,
    logPromptServer: !!me.log_prompt_server,
    quota: me.quota || null,
  };
  syncPrivacyControls();
  loadUserState();
  library.load();
  gallery.load();
  assets.load();
  agent.load();
  $('#login').hidden = true;
  $('#user-name').textContent = me.user;
  $('#manage-link').hidden = !me.is_admin;
  $('#user-avatar').textContent = me.user.slice(0, 1);
  app.queue = me.queue;
  pollQueue();
  refreshSub();
  loadHistory();
  clearInterval(app.pollTimer);
  app.pollTimer = setInterval(() => !document.hidden && pollQueue(), 4000);
  shell?.start();
}

function showLogin(err = '') {
  $('#login').hidden = false;
  $('#login-error').textContent = err;
  setTimeout(() => $('#login-key').focus(), 50);
}

function logout(msg = '') {
  persist();
  safeStorage(KEY_STORAGE, null);
  app.key = '';
  app.user = null;
  clearInterval(app.pollTimer);
  app.busy?.abort();
  resetUserView();
  tagPanel.reset();
  showLogin(msg);
}

async function onLogin(e) {
  e.preventDefault();
  const key = $('#login-key').value.trim();
  if (!key) return;
  const btn = e.target.querySelector('button');
  btn.disabled = true;
  app.key = key;
  try {
    await enter();
    $('#login-key').value = '';
  } catch (err) {
    app.key = '';
    $('#login-error').textContent = err.status === 401 ? '密钥不对' : err.message;
  } finally {
    btn.disabled = false;
  }
}

// ---------- 全局事件 ----------

// 新版里切到图库等页面时，创作区的快捷键和拖放也要停
const modalOpen = () => !!document.querySelector('.overlay:not(#login)') || (shell ? !shell.workActive() : false);
const inEditable = (el) => el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

function setupGlobal() {
  addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types.includes('Files') && !e.dataTransfer?.types.includes('text/x-nai-id')) return;
    if (modalOpen()) return;
    dragDepth++;
    $('#drop-hint').hidden = false;
  });
  addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $('#drop-hint').hidden = true;
  });
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('drop', async (e) => {
    e.preventDefault();
    resetDrop();
    if (modalOpen()) return;
    const [blob] = await blobsFromDrop(e);
    if (blob) handleImported(blob);
  });
  addEventListener('paste', (e) => {
    const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith('image/'));
    if (file && !modalOpen()) {
      e.preventDefault();
      handleImported(file);
    }
  });
  addEventListener('mousedown', (e) => {
    if (!$('#menu').hidden && !$('#menu').contains(e.target)) closeMenu();
    if (varyPop && !varyPop.contains(e.target) && !$('#vary-opt-btn')?.contains(e.target)) closeVaryPopover();
  });
  addEventListener('resize', () => { closeMenu(); closeVaryPopover(); closeSuggest(); });
  addEventListener('pagehide', persist);
  $('.controls-scroll').addEventListener('scroll', closeSuggest);
  addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      if ($('#login').hidden && !modalOpen() && !app.busy) generate();
      return;
    }
    if (e.key === 'Escape') {
      closeMenu();
      closeVaryPopover();
      $('#viewer').classList.remove('zoom');
      if (app.select && !modalOpen()) setSelecting(false);
    }
    if (inEditable(e.target) || modalOpen()) return;
    if (e.key === 'ArrowLeft') navigate(-1);
    if (e.key === 'ArrowRight') navigate(1);
  });
}

async function boot() {
  buildStatic();
  bindControls();
  setupGlobal();
  renderAll();
  paintView();
  if (!app.key) {
    showLogin();
    return;
  }
  try {
    await enter();
  } catch (e) {
    showLogin(e.status === 401 ? '密钥已失效，请重新输入' : e.message);
  }
}

boot();
