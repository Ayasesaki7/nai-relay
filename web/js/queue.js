// 批量任务：把当前设置冻结成一组任务排队，按顺序一张张生成；支持 1–2 轴变参矩阵（XYZ 对比）。
// 队列只在这个页面里（刷新或关掉页面就没了），中转那边本来就是一次跑一张，所以这里也串行。
import { h, icon, uid, clamp, randomSeed } from './util.js';
import { joinTags, SAMPLERS } from './nai.js';

// NovelAI 不希望无人值守地连续自动出图（可能被当成机器操作限制账号），
// 所以一次最多排 20 次，两张之间随机隔 3–6 秒，不一张接一张地连发。
const MAX_RUNS = 20;
export const MAX_MATRIX = 20;
export const GAP_MIN_MS = 3000;
export const GAP_MAX_MS = 6000;
const STATUS = { wait: '等待', run: '生成中', done: '完成', fail: '失败', pause: '已暂停' };

export const MATRIX_AXES = [
  { id: 'prompt_add', label: '追加提示词', multi: true, placeholder: '每行或用 | 分隔，如：\nsunset, warm light\nnight sky, moonlight', quick: ['sunset, warm lighting\nnight sky, moonlight\ncloudy sky, soft light'] },
  { id: 'prompt_replace', label: '替换提示词', multi: true, hasFind: true, placeholder: '每行或用 | 分隔替换词，如：\nblue dress\nwhite dress\nblack dress', quick: [] },
  { id: 'scale', label: '提示词引导 (CFG)', placeholder: '逗号或换行分隔，如：4, 5, 6, 7', quick: ['4, 5, 6, 7', '4.5, 5.5, 6.5, 7.5'] },
  { id: 'steps', label: '步数', placeholder: '如：20, 24, 28', quick: ['20, 24, 28', '18, 23, 28, 36'] },
  { id: 'cfgRescale', label: '引导重缩放', placeholder: '如：0, 0.1, 0.2, 0.3', quick: ['0, 0.1, 0.2, 0.3'] },
  { id: 'sampler', label: '采样器', placeholder: '如：Euler A, DPM++ 2M, DPM++ 2S A', quick: ['k_euler_ancestral, k_dpmpp_2m, k_dpmpp_2s_ancestral', 'k_euler, k_euler_ancestral, k_dpmpp_2m_sde'] },
  { id: 'strength', label: '底图强度', placeholder: '需先设底图，如：0.4, 0.6, 0.8', quick: ['0.4, 0.6, 0.8', '0.5, 0.65, 0.8, 0.9'] },
  { id: 'seed', label: '指定种子', placeholder: '逗号或换行分隔多个种子', quick: [] },
  { id: 'char0', label: '角色 1 追加词', multi: true, placeholder: '每行或 | 分隔，给第 1 个启用角色追加词', quick: ['smile, happy\nserious, looking away\nblush, shy'] },
];

const MULTI_AXES = new Set(['prompt_add', 'prompt_replace', 'char0']);

export function parseAxisValues(raw, type) {
  if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean);
  const sep = MULTI_AXES.has(type) ? /[\r\n|]+/ : /[\r\n|,，;；]+/;
  return String(raw || '').split(sep).map((x) => x.trim()).filter(Boolean);
}

function resolveSampler(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  const exact = SAMPLERS.find(([id, label]) => id.toLowerCase() === s || label.toLowerCase() === s);
  if (exact) return exact;
  const norm = s.replace(/[\s_-]+/g, '');
  if (norm === 'eulera' || norm === 'eulerancestral') return SAMPLERS[0];
  if (norm === 'euler') return SAMPLERS[1];
  if (norm === 'dpm++2sa' || norm === 'dpmpp2sa' || norm === 'dpm++2sancestral') return SAMPLERS[2];
  if (norm === 'dpm++2msde' || norm === 'dpmpp2msde') return SAMPLERS[3];
  if (norm === 'dpm++2m' || norm === 'dpmpp2m') return SAMPLERS[4];
  if (norm === 'dpm++sde' || norm === 'dpmppsde') return SAMPLERS[5];
  return null;
}

function cloneForMatrix(baseState) {
  return {
    ...baseState,
    characters: Array.isArray(baseState.characters) ? baseState.characters.map((c) => ({ ...c })) : [],
    base: baseState.base ? { ...baseState.base } : null,
    charRefs: Array.isArray(baseState.charRefs) ? baseState.charRefs.map((r) => ({ ...r })) : [],
    vibes: Array.isArray(baseState.vibes) ? [...baseState.vibes] : [],
  };
}

function shortVal(s, max = 24) {
  const t = String(s).trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function applyAxis(st, axis, rawVal) {
  const { type, find = '' } = axis;
  if (type === 'prompt_add') {
    st.prompt = joinTags(st.prompt, rawVal);
    return { label: `+${shortVal(rawVal)}` };
  }
  if (type === 'prompt_replace') {
    const key = String(find || '').trim();
    if (!key) return { error: '「替换提示词」需要填写要查找的关键词' };
    st.prompt = String(st.prompt || '').split(key).join(rawVal);
    for (const c of st.characters) {
      if (c.enabled) c.prompt = String(c.prompt || '').split(key).join(rawVal);
    }
    return { label: shortVal(rawVal) };
  }
  if (type === 'scale') {
    const v = Number(rawVal);
    if (!Number.isFinite(v)) return { error: `CFG 取值无效：${rawVal}` };
    const n = +clamp(v, 0, 10).toFixed(2);
    st.scale = n;
    return { label: `CFG ${n}` };
  }
  if (type === 'steps') {
    const v = Number(rawVal);
    if (!Number.isFinite(v)) return { error: `步数取值无效：${rawVal}` };
    const n = clamp(Math.round(v), 1, 50);
    st.steps = n;
    return { label: `${n}步` };
  }
  if (type === 'cfgRescale') {
    const v = Number(rawVal);
    if (!Number.isFinite(v)) return { error: `引导重缩放取值无效：${rawVal}` };
    const n = +clamp(v, 0, 1).toFixed(2);
    st.cfgRescale = n;
    return { label: `RS ${n}` };
  }
  if (type === 'sampler') {
    const found = resolveSampler(rawVal);
    if (!found) return { error: `不认识的采样器：${rawVal}` };
    st.sampler = found[0];
    return { label: found[1] };
  }
  if (type === 'strength') {
    if (!st.base) return { error: '「底图强度」需要先在左侧设置底图' };
    const v = Number(rawVal);
    if (!Number.isFinite(v)) return { error: `底图强度取值无效：${rawVal}` };
    const n = +clamp(v, 0.01, 0.99).toFixed(2);
    st.base = { ...st.base, strength: n };
    return { label: `强度 ${n}` };
  }
  if (type === 'seed') {
    const v = Number(rawVal);
    if (!Number.isFinite(v) || v < 0) return { error: `种子取值无效：${rawVal}` };
    const n = Math.floor(v) % 4294967296;
    st.seed = String(n);
    return { label: `seed ${n}` };
  }
  if (type === 'char0') {
    const target = st.characters.find((c) => c.enabled) || st.characters[0];
    if (!target) return { error: '「角色 1 追加词」需要先添加一个角色' };
    target.prompt = joinTags(target.prompt, rawVal);
    return { label: `角1+${shortVal(rawVal, 18)}` };
  }
  return { error: `不支持的参数轴：${type}` };
}

/**
 * 构造 1–2 轴参数矩阵的笛卡尔积状态列表（上限 MAX_MATRIX = 20）。
 * 返回 { items: [{ state, label, x, y }], total, truncated, seed, error }
 */
export function buildMatrixStates(baseState, cfg, opts = {}) {
  const xAxis = cfg?.x || {};
  const yAxis = cfg?.y && cfg.y.type && cfg.y.type !== 'none' ? cfg.y : null;
  const xVals = parseAxisValues(xAxis.values, xAxis.type);
  const yVals = yAxis ? parseAxisValues(yAxis.values, yAxis.type) : [];
  if (!xVals.length) return { items: [], total: 0, truncated: false, seed: null, error: '请至少填写 X 轴的一个取值' };
  if (yAxis && !yVals.length) return { items: [], total: 0, truncated: false, seed: null, error: '已启用 Y 轴，请填写至少一个取值（或把 Y 轴设为不启用）' };

  const hasSeedAxis = xAxis.type === 'seed' || yAxis?.type === 'seed';
  const lockSeed = !!cfg.lockSeed && !hasSeedAxis;
  let sharedSeed = null;
  if (lockSeed) {
    if (baseState.seed !== '' && baseState.seed != null) sharedSeed = String(baseState.seed);
    else sharedSeed = String(opts.defaultSeed ?? cfg.baseSeed ?? randomSeed());
  }

  const total = xVals.length * (yVals.length || 1);
  const items = [];
  const yLoop = yVals.length ? yVals : [null];
  for (const yv of yLoop) {
    for (const xv of xVals) {
      if (items.length >= MAX_MATRIX) break;
      const st = cloneForMatrix(baseState);
      if (sharedSeed != null) st.seed = sharedSeed;
      const rx = applyAxis(st, xAxis, xv);
      if (rx.error) return { items: [], total, truncated: false, seed: sharedSeed, error: rx.error };
      const labels = [rx.label];
      if (yAxis && yv != null) {
        const ry = applyAxis(st, yAxis, yv);
        if (ry.error) return { items: [], total, truncated: false, seed: sharedSeed, error: ry.error };
        labels.push(ry.label);
      }
      items.push({ state: st, label: labels.join(' · '), x: xv, y: yv });
    }
    if (items.length >= MAX_MATRIX) break;
  }
  return { items, total, truncated: total > MAX_MATRIX, seed: sharedSeed, error: '' };
}

/**
 * deps: toast, openModal, confirmDialog,
 *       freeze()                 冻结当前界面上的生成参数
 *       problem(state)           参数有问题时返回原因，否则空字符串
 *       cost(state)              { anlas, text } 每次的估算消耗；拿不到账户信息时返回 null
 *       describe(state)          { title, sub } 用来在列表里认出这组任务
 *       run(state, label)        生成一次 → { ok, recs, error, aborted }
 *       isBusy()                 有别的生成在跑（手动生成、助手生图）
 *       abort()                  取消正在跑的那一次
 *       showRecords(recs)        在查看器里打开结果
 *       anlas()                  当前 Anlas 余额，未知时 null
 *       onChange()               队列状态变了（刷新按钮上的进度）
 */
export function createQueue(deps) {
  const Q = { jobs: [], paused: false, active: null, streak: 0, timer: 0, nextAt: 0 };
  const gap = deps.gap || (() => GAP_MIN_MS + Math.random() * (GAP_MAX_MS - GAP_MIN_MS));
  const ui = {
    close: null, list: null, head: null, runs: 4, tab: 'single',
    matrix: {
      x: { type: 'scale', values: '4, 5, 6, 7', find: '' },
      y: { type: 'none', values: '', find: '' },
      lockSeed: true,
    },
  };
  const { toast } = deps;

  const left = (j) => j.total - j.done;
  const pending = () => Q.jobs.filter((j) => (j.status === 'wait' || j.status === 'run') && left(j) > 0);
  const nextJob = () => Q.jobs.find((j) => j.status === 'wait' && left(j) > 0);

  function stats() {
    let runs = 0;
    let done = 0;
    let images = 0;
    let failed = 0;
    let spent = 0;
    let need = 0;
    let unknown = false;
    for (const j of Q.jobs) {
      runs += j.total;
      done += j.done;
      images += j.recs.length;
      spent += j.spent;
      if (j.status === 'fail') failed++;
      if (j.status === 'wait' || j.status === 'run') {
        if (j.cost) need += j.cost.anlas * left(j);
        else unknown = true;
      }
    }
    return { runs, done, images, failed, spent, need, unknown, waiting: pending().length };
  }

  function changed() {
    deps.onChange();
    paint();
  }

  // ---------- 运行 ----------

  function schedule(ms = 0) {
    clearTimeout(Q.timer);
    Q.timer = setTimeout(tick, ms);
  }

  async function tick() {
    if (Q.active || Q.paused) return;
    const job = nextJob();
    if (!job) return;
    // 上一张出完还没隔够间隔：加任务、继续、重试都会立刻 schedule()，这里统一挡住
    const wait = Q.nextAt - Date.now();
    if (wait > 0) return schedule(wait);
    if (deps.isBusy()) return schedule(1500); // 等手动生成或助手生图结束
    Q.active = job;
    job.status = 'run';
    job.error = '';
    changed();
    const k = job.done;
    const state = { ...job.state };
    // 固定种子时每次 +1，不然一组任务跑出来全是同一张
    if (state.seed !== '' && state.seed != null) state.seed = String((Number(state.seed) + k) % 4294967296);
    const all = stats();
    const r = await deps.run(state, `批量 ${all.done + 1} / ${all.runs}`);
    Q.active = null;
    if (!Q.jobs.includes(job)) {
      // 跑的途中被删掉了
    } else if (r.busy) {
      job.status = 'wait'; // 刚好被手动生成抢先了，等它结束
    } else if (r.ok) {
      job.done++;
      job.recs.push(...r.recs);
      if (job.cost) job.spent += job.cost.anlas;
      job.status = left(job) > 0 ? 'wait' : 'done';
      Q.streak = 0;
      Q.nextAt = Date.now() + gap();
    } else if (r.aborted) {
      job.status = 'wait';
      if (!Q.paused) {
        Q.paused = true;
        toast('已暂停批量任务，点「继续」接着跑', 'info', 4000);
      }
    } else {
      job.status = 'fail';
      job.error = r.error?.message || String(r.error || '生成失败');
      Q.streak++;
      if (Q.streak >= 2 || r.error?.status === 402 || r.error?.status === 401) {
        Q.paused = true;
        toast('连续失败，批量任务已暂停。看一下失败原因再继续', 'error', 7000);
      }
    }
    changed();
    if (!pending().length && !Q.paused && Q.jobs.length) {
      const s = stats();
      toast(`批量任务跑完了：成功 ${s.done} 次，共 ${s.images} 张${s.failed ? `，${s.failed} 组失败` : ''}`, s.failed ? 'info' : 'ok', 6000);
    }
    schedule(r.ok ? Math.max(0, Q.nextAt - Date.now()) : 1500);
  }

  function add(count) {
    return addState(deps.freeze(), count);
  }

  /**
   * 用指定状态入队。批量出不同提示词时，由调用方逐个构造 state 推进来，
   * 这样不用改动当前画布，也不会互相覆盖。
   */
  function addState(state, count, meta = null) {
    const problem = deps.problem(state);
    if (problem) {
      toast(problem, 'error');
      return false;
    }
    const total = clamp(Math.round(count) || 1, 1, MAX_RUNS);
    const desc = deps.describe(state);
    Q.jobs.push({
      id: uid(), state, total, done: 0, recs: [], spent: 0, status: 'wait', error: '',
      cost: deps.cost(state), tag: meta?.tag || '', ...desc,
    });
    if (Q.paused && !meta?.silent) toast('批量任务现在是暂停状态，点「继续」开始跑', 'info', 3000);
    if (!meta?.silent) {
      changed();
      schedule();
    }
    return true;
  }

  function setPaused(p) {
    Q.paused = p;
    if (!p) {
      Q.streak = 0;
      schedule();
    }
    changed();
  }

  function move(job, d) {
    const i = Q.jobs.indexOf(job);
    const j = i + d;
    if (i < 0 || j < 0 || j >= Q.jobs.length) return;
    [Q.jobs[i], Q.jobs[j]] = [Q.jobs[j], Q.jobs[i]];
    changed();
  }

  async function cancel(job) {
    const running = Q.active === job;
    if (running && !(await deps.confirmDialog('这组任务正在生成，取消会中断当前这一张。确定取消？', '取消任务'))) return;
    Q.jobs = Q.jobs.filter((x) => x !== job);
    if (running) deps.abort(); // tick 会发现任务已经删掉，不会把它当成暂停
    changed();
  }

  function retry(job) {
    job.status = 'wait';
    job.error = '';
    if (Q.paused && !Q.active) Q.paused = false;
    Q.streak = 0;
    changed();
    schedule();
  }

  function again(job) {
    Q.jobs.push({ ...job, id: uid(), done: 0, recs: [], spent: 0, status: 'wait', error: '', cost: deps.cost(job.state) });
    changed();
    schedule();
  }

  function clearFinished() {
    Q.jobs = Q.jobs.filter((j) => j.status !== 'done');
    changed();
  }

  function reset() {
    clearTimeout(Q.timer);
    if (Q.active) deps.abort();
    Object.assign(Q, { jobs: [], paused: false, active: null, streak: 0 });
    ui.close?.();
    deps.onChange();
  }

  // ---------- 界面 ----------

  const anlasText = (n) => `${Math.round(n).toLocaleString()} Anlas`;

  function addRow() {
    const state = deps.freeze();
    const d = deps.describe(state);
    const cost = deps.cost(state);
    const problem = deps.problem(state);
    const input = h('input', { type: 'number', min: 1, max: MAX_RUNS, value: ui.runs, class: 'q-runs', title: `每组最多 ${MAX_RUNS} 次` });
    const note = h('small', { class: 'q-note' });
    const paintNote = () => {
      const n = clamp(Math.round(+input.value) || 1, 1, MAX_RUNS);
      ui.runs = n;
      const imgs = n * (state.nSamples || 1);
      let t = `共 ${imgs} 张`;
      if (+input.value > MAX_RUNS) t += `（每组最多 ${MAX_RUNS} 次）`;
      if (cost) t += cost.anlas ? `，约 ${anlasText(cost.anlas * n)}` : `，${cost.text}`;
      const bal = deps.anlas();
      if (cost && bal != null && cost.anlas * n + stats().need > bal) t += '（超过当前余额）';
      note.textContent = t;
      note.classList.toggle('warn', t.endsWith('（超过当前余额）'));
    };
    input.addEventListener('input', paintNote);
    paintNote();
    const go = () => {
      if (add(+input.value)) toast(`已加入批量任务：${ui.runs} 次`, 'ok', 1800);
    };
    input.addEventListener('keydown', (e) => e.key === 'Enter' && go());
    // 种子固定时每组都从同一个种子起跑，换了提示词构图和动作也基本不变，要说清楚
    const fixed = state.seed !== '' && state.seed != null;
    const seedWarn = fixed && deps.clearSeed ? h('div', { class: 'q-seed-warn' },
      h('span', {}, `种子固定为 ${state.seed}：每组都从这个种子开始（每次 +1），换提示词后构图和动作也会很像。想要每张都不一样，改成随机。`),
      h('button', { class: 'btn small', type: 'button', onclick: () => { deps.clearSeed(); row.replaceWith(addRow()); } }, '改成随机')) : null;
    const row = h('div', { class: 'q-add' },
      h('div', { class: 'q-add-what' },
        h('b', {}, '当前设置'),
        h('span', { class: 'q-title', title: d.title }, problem || d.title || '（无提示词）'),
        h('small', {}, d.sub)),
      h('div', { class: 'q-add-go' },
        h('label', {}, '跑', input, '次'),
        h('button', { class: 'btn primary small', type: 'button', disabled: !!problem, onclick: go }, icon('plus', 14), '加入队列'),
        note),
      seedWarn);
    return row;
  }

  function matrixRow() {
    const baseState = deps.freeze();
    const baseProblem = deps.problem(baseState);
    const m = ui.matrix;

    function axisEditor(axisKey, title, allowNone) {
      const cfg = m[axisKey];
      const sel = h('select', { class: 'q-axis-sel' });
      if (allowNone) sel.append(h('option', { value: 'none' }, '不启用（仅单轴）'));
      for (const a of MATRIX_AXES) sel.append(h('option', { value: a.id }, a.label));
      sel.value = cfg.type;

      const findInp = h('input', {
        type: 'text', class: 'q-axis-find', value: cfg.find || '',
        placeholder: '查找原提示词里的关键词（如 red dress）', spellcheck: 'false',
        oninput: () => { cfg.find = findInp.value; paintPreview(); },
      });
      const valInp = h('textarea', {
        class: 'q-axis-val', rows: 2, value: cfg.values || '', spellcheck: 'false',
        oninput: () => { cfg.values = valInp.value; paintPreview(); },
      });
      const quickBox = h('div', { class: 'q-quick' });
      const body = h('div', { class: 'q-axis-body' }, findInp, valInp, quickBox);

      const syncAxis = () => {
        const meta = MATRIX_AXES.find((a) => a.id === cfg.type);
        body.hidden = cfg.type === 'none';
        if (!meta) return;
        findInp.hidden = !meta.hasFind;
        valInp.placeholder = meta.placeholder;
        quickBox.replaceChildren(...(meta.quick || []).map((preset) => h('button', {
          type: 'button', class: 'btn ghost small',
          onclick: () => { cfg.values = preset; valInp.value = preset; paintPreview(); },
        }, preset.replace(/\n/g, ' | ').slice(0, 28))));
        quickBox.hidden = !(meta.quick && meta.quick.length);
      };

      sel.addEventListener('change', () => {
        cfg.type = sel.value;
        syncAxis();
        paintPreview();
      });
      syncAxis();
      return h('div', { class: 'q-axis' },
        h('div', { class: 'q-axis-head' }, h('b', {}, title), sel),
        body);
    }

    const lockChk = h('input', {
      type: 'checkbox', checked: !!m.lockSeed,
      onchange: () => { m.lockSeed = lockChk.checked; paintPreview(); },
    });
    const note = h('div', { class: 'q-preview' });
    const goBtn = h('button', { class: 'btn primary small', type: 'button' }, icon('grid', 14), '批量加入队列');

    const buildPreview = (seedOverride) => buildMatrixStates(baseState, m, { defaultSeed: seedOverride ?? 123456789 });

    function paintPreview() {
      if (baseProblem) {
        note.textContent = baseProblem;
        note.className = 'q-preview warn';
        goBtn.disabled = true;
        return;
      }
      const res = buildPreview();
      if (res.error) {
        note.textContent = res.error;
        note.className = 'q-preview warn';
        goBtn.disabled = true;
        return;
      }
      const n = res.items.length;
      const imgs = res.items.reduce((sum, it) => sum + (it.state.nSamples || 1), 0);
      let anlas = 0;
      let anyUnknown = false;
      for (const it of res.items) {
        const c = deps.cost(it.state);
        if (c) anlas += c.anlas;
        else anyUnknown = true;
      }
      const parts = [`将入队 ${n} 组（共 ${imgs} 张）`];
      if (!anyUnknown) parts.push(anlas ? `约 ${anlasText(anlas)}` : '免费 / 走额度');
      if (res.truncated) parts.push(`已按上限 ${MAX_MATRIX} 组截断（原 ${res.total} 组）`);
      const bal = deps.anlas();
      const over = !anyUnknown && bal != null && anlas + stats().need > bal;
      if (over) parts.push('超过当前余额');
      note.textContent = parts.join(' · ');
      note.className = `q-preview${over || res.truncated ? ' warn' : ''}`;
      goBtn.disabled = !n;
      goBtn.lastChild.textContent = `批量加入队列 (${n} 组)`;
    }

    goBtn.addEventListener('click', () => {
      const fresh = deps.freeze();
      const res = buildMatrixStates(fresh, m);
      if (res.error) {
        toast(res.error, 'error');
        return;
      }
      let added = 0;
      for (const it of res.items) {
        if (addState(it.state, 1, { tag: it.label, silent: true })) added++;
      }
      if (added) {
        if (Q.paused) toast('批量任务现在是暂停状态，点「继续」开始跑', 'info', 3000);
        changed();
        schedule();
        toast(`已加入 ${added} 组变参任务${res.seed ? `（锁定种子 ${res.seed}）` : ''}`, 'ok', 2800);
      }
    });

    paintPreview();
    return h('div', { class: 'q-matrix' },
      h('div', { class: 'q-axes' }, axisEditor('x', 'X 轴（必选）', false), axisEditor('y', 'Y 轴（可选）', true)),
      h('div', { class: 'q-matrix-foot' },
        h('label', { class: 'check' }, lockChk, h('span', {}, '锁定相同种子（纯参数对比）')),
        h('span', { class: 'grow' }),
        note,
        goBtn));
  }

  function jobRow(j) {
    const i = Q.jobs.indexOf(j);
    const active = Q.active === j;
    const status = j.status === 'wait' && Q.paused && left(j) > 0 ? 'pause' : j.status;
    const pct = j.total ? (j.done / j.total) * 100 : 0;
    const btn = (ic, title, fn, on = true) => (on ? h('button', { class: 'icon-btn', type: 'button', title, onclick: fn }, icon(ic, 15)) : null);
    return h('div', { class: `q-job ${status}`, 'data-id': j.id },
      h('div', { class: 'q-main' },
        h('div', { class: 'q-line' },
          h('span', { class: `q-st ${status}` }, active ? `${STATUS.run} ${j.done + 1}/${j.total}` : STATUS[status]),
          j.tag ? h('span', { class: 'q-tag', title: j.tag }, j.tag) : null,
          h('span', { class: 'q-title', title: j.title }, j.title || '（无提示词）')),
        h('small', { class: 'q-sub' },
          `${j.sub} · ${j.done}/${j.total} 次`,
          j.recs.length ? ` · ${j.recs.length} 张` : '',
          j.cost ? ` · ${j.cost.anlas ? `每次约 ${j.cost.anlas}` : j.cost.text}` : ''),
        j.error ? h('small', { class: 'q-err' }, `失败原因：${j.error}`) : null,
        h('div', { class: 'q-bar' }, h('i', { style: { width: `${pct}%` } }))),
      h('div', { class: 'q-acts' },
        btn('image', '查看这组生成的图', () => { ui.close?.(); deps.showRecords(j.recs); }, j.recs.length > 0),
        btn('reuse', '重试（接着跑剩下的次数）', () => retry(j), j.status === 'fail'),
        btn('plus', '再排一组同样的', () => again(j), j.status === 'done'),
        btn('up', '上移', () => move(j, -1), i > 0),
        btn('down', '下移', () => move(j, 1), i < Q.jobs.length - 1),
        btn('x', active ? '取消（中断当前这张）' : j.status === 'done' ? '从列表移除' : '取消这组任务', () => cancel(j))));
  }

  function headRow() {
    const s = stats();
    const parts = [`进度 ${s.done} / ${s.runs} 次`, `${s.images} 张`];
    if (s.failed) parts.push(`${s.failed} 组失败`);
    parts.push(`已用约 ${anlasText(s.spent)}`);
    if (s.waiting) parts.push(s.unknown ? '剩余消耗未知' : `还需约 ${anlasText(s.need)}`);
    const pct = s.runs ? (s.done / s.runs) * 100 : 0;
    const any = s.waiting > 0 || Q.paused;
    return h('div', { class: 'q-head' },
      h('div', { class: 'q-head-line' },
        h('span', { class: 'q-sum' }, parts.join(' · ')),
        any ? h('button', { class: 'btn small', type: 'button', onclick: () => setPaused(!Q.paused) },
          icon(Q.paused ? 'play' : 'pause', 14), Q.paused ? '继续' : (Q.active ? '跑完这张后暂停' : '暂停')) : null,
        Q.jobs.some((j) => j.status === 'done')
          ? h('button', { class: 'btn ghost small', type: 'button', onclick: clearFinished }, '清除已完成') : null),
      h('div', { class: 'q-bar big' }, h('i', { style: { width: `${pct}%` } })),
      h('small', { class: 'faint' }, `每张出完会随机隔 ${GAP_MIN_MS / 1000}–${GAP_MAX_MS / 1000} 秒再跑下一张，免得被 NovelAI 当成机器连发。消耗按 NAI 计价公式估算；大家共用一个账号，余额变化里也包含别人的生成。队列只保存在这个页面，刷新会清空。`));
  }

  function paint() {
    if (!ui.close) return;
    ui.head.replaceChildren(headRow());
    ui.list.replaceChildren(...(Q.jobs.length ? Q.jobs.map(jobRow) : [h('p', { class: 'faint q-empty' }, '还没有任务。上面设好次数或变参矩阵，点「加入队列」。提示词里的 __随机词__ 每次都会重新抽。')]));
  }

  function open() {
    if (ui.close) return;
    ui.head = h('div');
    ui.list = h('div', { class: 'q-list' });
    const pane = h('div');
    const tabs = h('div', { class: 'seg small q-tabs' });
    const setTab = (t) => {
      ui.tab = t;
      for (const b of tabs.children) b.classList.toggle('on', b.dataset.t === t);
      pane.replaceChildren(t === 'matrix' ? matrixRow() : addRow());
    };
    tabs.append(
      h('button', { type: 'button', 'data-t': 'single', onclick: () => setTab('single') }, '单组排队'),
      h('button', { type: 'button', 'data-t': 'matrix', onclick: () => setTab('matrix') }, '变参矩阵 (XYZ)'),
    );
    setTab(ui.tab);
    ui.close = deps.openModal({
      title: '批量任务',
      wide: true,
      cls: 'queue-modal',
      body: h('div', { class: 'q-wrap' }, tabs, pane, ui.head, ui.list),
      onClose: () => { ui.close = null; },
    });
    paint();
  }

  /** 生成按钮旁边的小徽标：「3/10」 */
  function badge() {
    const s = stats();
    if (!s.waiting) return { text: '', running: false, paused: false };
    return { text: `${s.done}/${s.runs}`, running: !!Q.active, paused: Q.paused };
  }

  window.addEventListener('beforeunload', (e) => {
    if (pending().length) e.preventDefault();
  });

  return { open, add, addState, reset, badge, isRunning: () => !!Q.active, setPaused, stats, jobs: () => Q.jobs };
}
