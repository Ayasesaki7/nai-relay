// 批量任务：把当前设置冻结成一组任务排队，按顺序一张张生成。
// 队列只在这个页面里（刷新或关掉页面就没了），中转那边本来就是一次跑一张，所以这里也串行。
import { h, icon, uid, clamp } from './util.js';

const MAX_RUNS = 100;
const STATUS = { wait: '等待', run: '生成中', done: '完成', fail: '失败', pause: '已暂停' };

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
  const Q = { jobs: [], paused: false, active: null, streak: 0, timer: 0 };
  const ui = { close: null, list: null, head: null, runs: 4 };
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
    schedule(r.ok ? 300 : 1500);
  }

  function add(count) {
    const state = deps.freeze();
    const problem = deps.problem(state);
    if (problem) {
      toast(problem, 'error');
      return false;
    }
    const total = clamp(Math.round(count) || 1, 1, MAX_RUNS);
    Q.jobs.push({ id: uid(), state, total, done: 0, recs: [], spent: 0, status: 'wait', error: '', cost: deps.cost(state), ...deps.describe(state) });
    if (Q.paused) toast('批量任务现在是暂停状态，点「继续」开始跑', 'info', 3000);
    changed();
    schedule();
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
    return h('div', { class: 'q-add' },
      h('div', { class: 'q-add-what' },
        h('b', {}, '当前设置'),
        h('span', { class: 'q-title', title: d.title }, problem || d.title || '（无提示词）'),
        h('small', {}, d.sub)),
      h('div', { class: 'q-add-go' },
        h('label', {}, '跑', input, '次'),
        h('button', { class: 'btn primary small', type: 'button', disabled: !!problem, onclick: go }, icon('plus', 14), '加入队列'),
        note));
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
      h('small', { class: 'faint' }, '消耗按 NAI 计价公式估算；大家共用一个账号，余额变化里也包含别人的生成。队列只保存在这个页面，刷新会清空。'));
  }

  function paint() {
    if (!ui.close) return;
    ui.head.replaceChildren(headRow());
    ui.list.replaceChildren(...(Q.jobs.length ? Q.jobs.map(jobRow) : [h('p', { class: 'faint q-empty' }, '还没有任务。上面设好次数，点「加入队列」。提示词里的 __随机词__ 每次都会重新抽。')]));
  }

  function open() {
    if (ui.close) return;
    ui.head = h('div');
    ui.list = h('div', { class: 'q-list' });
    ui.close = deps.openModal({
      title: '批量任务',
      wide: true,
      cls: 'queue-modal',
      body: h('div', { class: 'q-wrap' }, addRow(), ui.head, ui.list),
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

  return { open, add, reset, badge, isRunning: () => !!Q.active, setPaused, stats, jobs: () => Q.jobs };
}
