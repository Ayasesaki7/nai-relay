import { h, safeStorage } from './util.js';
const $ = (selector) => document.querySelector(selector);
const storage = 'nai-studio:key';
let key = safeStorage(storage) || '', state = null, statsData = null, logsData = null, statsWin = 'today', busy = false;
let qdState = null;

function notice(text, error = false) {
  $('#notice').textContent = text;
  $('#notice').hidden = !text;
  $('#notice').classList.toggle('error', error);
}
function showLogin() {
  state = null;
  statsData = null;
  logsData = null;
  $('#dashboard').hidden = true;
  $('#auth').hidden = false;
  $('#logout').hidden = true;
  $('#owner-name').textContent = '';
  $('#keys').replaceChildren();
  $('#logs-body').replaceChildren();
  $('#pst').value = '';
  $('#secret').close();
  $('#quota-dialog').close();
}
async function api(path = '', body, method) {
  const response = await fetch('/proxy/manage' + path, {
    method: method || (body === undefined ? 'GET' : 'POST'), credentials: 'omit',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store',
  });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) showLogin();
    throw new Error(result.detail || result.message || '请求失败');
  }
  return result;
}
function run(action) {
  return async (event) => {
    event?.preventDefault();
    if (busy) return;
    busy = true;
    notice('');
    const button = event?.submitter || event?.currentTarget;
    const disabled = button?.disabled;
    if (button?.tagName === 'BUTTON') button.disabled = true;
    try { await action(); } catch (error) { notice(error.message, true); }
    finally { busy = false; if (button?.tagName === 'BUTTON') button.disabled = disabled; }
  };
}
function subscription(value) {
  if (!value) return;
  const names = ['Paper', 'Tablet', 'Scroll', 'Opus'];
  const steps = value.trainingStepsLeft;
  let anlasText = '0';
  if (typeof steps === 'number') {
    anlasText = steps.toLocaleString();
  } else if (steps && typeof steps === 'object') {
    const fixed = steps.fixedTrainingStepsLeft || 0;
    const purchased = steps.purchasedTrainingSteps || 0;
    const total = fixed + purchased;
    anlasText = purchased ? `${total.toLocaleString()}（固定 ${fixed.toLocaleString()} + 购买 ${purchased.toLocaleString()}）` : total.toLocaleString();
  }
  $('#subscription').textContent = `${names[value.tier] || '未知等级'} · ${value.active ? '订阅有效' : '未激活订阅'} · Anlas ${anlasText}${value.checked_at ? ' · ' + new Date(value.checked_at).toLocaleString() : ''}`;
  const u = value.usage;
  const meter = $('#v5-meter');
  if (u && typeof u.percent === 'number') {
    const pct = u.isNegative ? 0 : Math.max(0, Math.min(100, u.percent));
    meter.hidden = false;
    $('#v5-bar').classList.toggle('low', pct < 10 || !!u.isNegative);
    $('#v5-bar-fill').style.width = `${pct}%`;
    $('#v5-pct').textContent = u.isNegative ? '0%（已用完）' : `${Math.round(pct)}% 剩余`;
  } else {
    meter.hidden = true;
  }
}
function paintGelbooru(gb) {
  const el = $('#gb-status');
  const clearBtn = $('#gb-clear');
  if (!gb?.configured) {
    el.replaceChildren(h('span', { class: 'badge-warn' }, '未配置'), ' · 灵感画廊中的 Gelbooru 暂不可用（Danbooru / Safebooru 正常可用）。');
    clearBtn.disabled = true;
    return;
  }
  const src = gb.source === 'panel' ? '管理面板配置' : '环境变量 .env';
  el.replaceChildren(
    h('span', { class: 'badge-ok' }, '已启用'),
    `（${src}）· User ID: `, h('code', {}, gb.user_id),
    ' · API Key: ', h('code', {}, gb.key_masked),
  );
  $('#gb-uid').value = gb.user_id || '';
  clearBtn.disabled = gb.source !== 'panel';
}
function paintStats() {
  if (!statsData) return;
  for (const b of $('#stats-win').children) b.classList.toggle('on', b.dataset.win === statsWin);
  $('#stats-at').textContent = statsData.generated_at ? `更新于 ${statsData.generated_at}` : '';
  const win = statsData.windows?.[statsWin] || { total: {}, users: [] };
  const t = win.total || {};
  const totalReq = (t.total_ok || 0) + (t.total_err || 0);
  const okRate = totalReq ? `${((1 - (t.fail_rate || 0)) * 100).toFixed(1)}%` : '—';
  const kpi = (label, val, sub = '') => h('div', { class: 'kpi' }, h('small', {}, label), h('b', {}, val), sub ? h('span', { class: 'sub' }, sub) : null);
  const v5Left = state?.subscription?.usage && typeof state.subscription.usage.percent === 'number'
    ? `官方剩余 ${state.subscription.usage.isNegative ? 0 : Math.round(state.subscription.usage.percent)}%`
    : (t.v5_images ? `V5 共生成 ${t.v5_images} 张` : 'Opus 免单消耗');
  $('#stats-kpis').replaceChildren(
    kpi('生图请求', `${t.gen_ok || 0}`, t.gen_err ? `失败 ${t.gen_err} 次` : '全部成功'),
    kpi('产出张数', `${t.images || 0}`, t.v5_images ? `其中 V5 ${t.v5_images} 张` : '按 n_samples 统计'),
    kpi('估算点数消耗', `${(t.anlas || 0).toLocaleString()}`, '含生图 / 参考 / 工具 / 编码'),
    kpi('V5 额度消耗', `${(t.v5_quota || 0).toLocaleString()}`, v5Left),
    kpi('放大 / 导演 / 编码', `${t.tool_ok || 0}`, t.tool_err ? `失败 ${t.tool_err} 次` : '正常'),
    kpi('助手调用', `${t.agent_ok || 0}`, t.agent_err ? `失败 ${t.agent_err} 次` : '正常'),
    kpi('整体成功率', okRate, [totalReq ? `均耗 ${t.avg_dur || 0}s` : '暂无记录', t.quota_blocked ? `超限拦截 ${t.quota_blocked}` : ''].filter(Boolean).join(' · ')),
  );
  const rows = (win.users || []).map((u) => {
    const pct = `${((u.fail_rate || 0) * 100).toFixed(1)}%`;
    const cls = u.fail_rate >= 0.2 ? 'badge-bad' : u.fail_rate > 0 ? 'badge-warn' : 'badge-ok';
    const v5Text = (u.v5_quota || u.v5_images) ? `${u.v5_quota || 0} / ${u.v5_images || 0}` : '0';
    return h('tr', {},
      h('td', {}, h('b', {}, u.user)),
      h('td', {}, `${u.gen_ok}${u.gen_err ? ` (+${u.gen_err} 失败)` : ''}`),
      h('td', {}, `${u.images}`),
      h('td', { class: 'mono' }, `${(u.anlas || 0).toLocaleString()}`),
      h('td', { class: 'mono', title: '消耗 V5 额度次数 / V5 总出图张数' }, v5Text),
      h('td', {}, `${u.tool_ok}${u.tool_err ? ` (+${u.tool_err} 失败)` : ''}`),
      h('td', {}, `${u.agent_ok}${u.agent_err ? ` (+${u.agent_err} 失败)` : ''}`),
      h('td', { class: cls }, pct),
      h('td', {}, u.avg_dur ? `${u.avg_dur}s` : '—'),
      h('td', {}, h('code', {}, u.last_at || '—')),
    );
  });
  $('#stats-users').replaceChildren(...(rows.length ? rows : [h('tr', {}, h('td', { colspan: 10, class: 'muted' }, '当前时间段还没有请求记录。'))]));
  const errs = statsData.recent_errors || [];
  $('#stats-errs-wrap').hidden = !errs.length;
  if (errs.length) {
    $('#stats-errs-sum').textContent = `近期失败与拦截记录（最近 ${errs.length} 条）`;
    $('#stats-errs').replaceChildren(...errs.map((e) => h('li', {},
      h('span', { class: 't' }, e.time),
      h('span', { class: 'u' }, e.user),
      `${e.path || e.kind} [${e.status ?? 'err'}] ${e.error || ''}`,
    )));
  }
}
async function loadStats() {
  statsData = await api('/stats');
  paintStats();
}

const PERIOD_LABELS = { daily: '日', monthly: '月', total: '总' };
const METRIC_LABELS = { images: ['张数', '张'], anlas: ['点数', '点'], v5_quota: ['V5', '张'] };

function formatLimitBadges(limits, usage) {
  const parts = [];
  let hit = false;
  for (const p of ['daily', 'monthly', 'total']) {
    const plim = limits?.[p] || {};
    const puse = usage?.[p] || {};
    const items = [];
    for (const m of ['images', 'anlas', 'v5_quota']) {
      const lim = Number(plim[m] || 0);
      if (lim > 0) {
        const used = Number(puse[m] || 0);
        if (used >= lim) hit = true;
        const [ml, unit] = METRIC_LABELS[m];
        items.push(`${ml} ${used}/${lim}${unit}`);
      }
    }
    if (items.length) parts.push(`${PERIOD_LABELS[p]}: ${items.join(' · ')}`);
  }
  return { parts, hit };
}

function renderQuotaCell(item) {
  const q = state?.quotas?.[item.id] || {};
  const d = q.daily || { images: 0, anlas: 0, v5_quota: 0 };
  const todayLine = `今日 ${d.images || 0} 张 · ${(d.anlas || 0).toLocaleString()} 点 · V5 ${d.v5_quota || 0}`;
  if (item.owner) {
    return h('div', { class: 'q-cell' },
      h('div', {}, todayLine),
      h('div', { class: 'muted' }, '管理员不受限制'),
    );
  }
  const { parts, hit } = formatLimitBadges(item.limits, q);
  return h('div', { class: 'q-cell' },
    h('div', {}, todayLine, hit ? h('span', { class: 'pill bad' }, '已达上限') : null),
    h('div', { class: 'muted' }, parts.length ? parts.join(' | ') : '限额：不限'),
  );
}

function emptyLimits() {
  return {
    daily: { images: 0, anlas: 0, v5_quota: 0 },
    monthly: { images: 0, anlas: 0, v5_quota: 0 },
    total: { images: 0, anlas: 0, v5_quota: 0 },
  };
}
function cloneLimits(raw) {
  const out = emptyLimits();
  for (const p of ['daily', 'monthly', 'total']) {
    for (const m of ['images', 'anlas', 'v5_quota']) {
      out[p][m] = Number(raw?.[p]?.[m] || 0);
    }
  }
  return out;
}

function syncQuotaDialogFields() {
  if (!qdState) return;
  const p = qdState.period;
  for (const b of $('#qd-tabs').children) b.classList.toggle('on', b.dataset.period === p);
  const curLim = qdState.draft[p];
  const curUse = qdState.usage?.[p] || {};
  for (const m of ['images', 'anlas', 'v5_quota']) {
    const inp = $(`#qd-lim-${m}`);
    inp.value = curLim[m] > 0 ? String(curLim[m]) : '';
    const usedEl = $(`#qd-used-${m}`);
    usedEl.textContent = qdState.mode === 'user' ? `当前已用：${Number(curUse[m] || 0).toLocaleString()}` : '';
  }
}

function readQuotaDialogInputs() {
  if (!qdState) return;
  const p = qdState.period;
  for (const m of ['images', 'anlas', 'v5_quota']) {
    const raw = $(`#qd-lim-${m}`).value.trim();
    const val = raw ? Math.max(0, Math.min(10000000, parseInt(raw, 10) || 0)) : 0;
    qdState.draft[p][m] = val;
  }
}

function openQuotaDialog({ mode, item = null }) {
  qdState = {
    mode,
    item,
    period: 'daily',
    draft: cloneLimits(mode === 'user' ? item.limits : state?.default_limits),
    usage: mode === 'user' ? (state?.quotas?.[item.id] || {}) : null,
  };
  $('#qd-title').textContent = mode === 'user' ? `配额限制 · ${item.name}` : '默认限额设置';
  $('#qd-sub').textContent = mode === 'user'
    ? '设置此 Key 在各周期的上限（0 或留空表示不限制）。超过任一上限将拦截请求并返 429。'
    : '新创建的普通 Key 将自动继承此默认限额；也可以勾选下方选项一次性应用到所有现有普通用户。';
  $('#qd-apply-wrap').hidden = mode !== 'default';
  $('#qd-apply-all').checked = false;
  $('#qd-reset').hidden = mode !== 'user';
  syncQuotaDialogFields();
  $('#quota-dialog').showModal();
}

const EVT_LABELS = {
  request: ['请求', ''],
  quota_exceeded: ['超限拦截', 'bad'],
  auth_fail: ['鉴权失败', 'warn'],
  auth_rate_limit: ['爆破限流', 'bad'],
  blocked: ['非法路径', 'warn'],
  queue_timeout: ['排队超时', 'warn'],
  upstream_error: ['上游报错', 'bad'],
  agent: ['助手', ''],
  manage: ['管理审计', 'priv'],
  user_pref: ['隐私设置', 'priv'],
};

function paintLogs() {
  const items = logsData?.items || [];
  const rows = items.map((ev) => {
    const [evtText, evtCls] = EVT_LABELS[ev.evt] || [ev.evt, ''];
    const detailParts = [];
    if (ev.method || ev.path) detailParts.push(`${ev.method || ''} ${ev.path || ''}`.trim());
    if (ev.model) detailParts.push(ev.model);
    if (ev.width && ev.height) detailParts.push(`${ev.width}×${ev.height}`);
    if (ev.steps) detailParts.push(`${ev.steps}步`);
    if (ev.n_samples > 1) detailParts.push(`${ev.n_samples}张`);
    if (ev.req_type) detailParts.push(ev.req_type);
    if (ev.evt === 'manage' && ev.action) detailParts.push(`${ev.action}${ev.target ? ' → ' + ev.target : ''}`);
    if (ev.evt === 'quota_exceeded') detailParts.push(`${ev.period || ''} ${ev.metric || ''} (${ev.used ?? 0}/${ev.limit ?? 0})`);
    if (ev.ip) detailParts.push(`IP ${ev.ip}`);

    const promptNodes = [];
    if (ev.prompt_hidden) promptNodes.push(h('div', { class: 'log-prompt' }, '[提示词已按个人隐私设置隐藏]'));
    else {
      if (ev.prompt) promptNodes.push(h('div', { class: 'log-prompt' }, `正面: ${ev.prompt}`));
      if (ev.negative) promptNodes.push(h('div', { class: 'log-prompt' }, `负面: ${ev.negative}`));
      if (ev.char_prompts) promptNodes.push(h('div', { class: 'log-prompt' }, `角色: ${ev.char_prompts}`));
    }
    if (ev.error) promptNodes.push(h('div', { class: 'log-prompt badge-bad' }, `错误: ${ev.error}`));

    const costParts = [];
    if (ev.anlas) costParts.push(`${ev.anlas} 点`);
    if (ev.v5_quota) costParts.push(`V5 ${ev.v5_quota}`);

    const statusText = ev.aborted ? '中断' : (ev.status ?? '—');
    const isErr = ev.aborted || ev.error || (ev.evt === 'request' && ev.status !== 200) || (ev.evt === 'agent' && ev.status !== 'ok') || ['quota_exceeded', 'auth_fail', 'auth_rate_limit', 'blocked', 'queue_timeout', 'upstream_error'].includes(ev.evt);

    return h('tr', {},
      h('td', {}, h('code', {}, ev.time)),
      h('td', {}, h('span', { class: `pill ${evtCls}`, style: { marginLeft: 0 } }, evtText)),
      h('td', {}, ev.user || '—'),
      h('td', { class: 'log-detail' }, h('div', {}, detailParts.join(' · ') || '—'), ...promptNodes),
      h('td', { class: 'mono' }, costParts.join(' / ') || '—'),
      h('td', { class: isErr ? 'badge-bad mono' : 'mono' }, `${statusText}${ev.dur != null ? ` · ${ev.dur}s` : ''}`),
    );
  });
  $('#logs-body').replaceChildren(...(rows.length ? rows : [h('tr', {}, h('td', { colspan: 6, class: 'muted' }, '没有匹配的日志记录。'))]));
}

async function loadLogs() {
  const params = new URLSearchParams({ limit: '100' });
  const evt = $('#log-evt').value;
  const user = $('#log-user').value;
  const q = $('#log-q').value.trim();
  const onlyErr = $('#log-err').checked;
  if (evt) params.set('evt', evt);
  if (user) params.set('user', user);
  if (q) params.set('q', q);
  if (onlyErr) params.set('only_err', 'true');
  logsData = await api('/logs?' + params.toString());
  paintLogs();
}

function secret(name, value) {
  $('#secret-name').textContent = name;
  $('#secret-value').value = value;
  $('#api-origin').textContent = location.origin;
  $('#secret').showModal();
}
async function load() {
  state = await api();
  safeStorage(storage, key);
  $('#auth').hidden = true;
  $('#dashboard').hidden = false;
  $('#logout').hidden = false;
  $('#pst-mask').textContent = state.upstream;
  $('#owner-name').textContent = state.keys.find((item) => item.id === state.current_id)?.name + ' · 管理员';
  $('#log-prompt-toggle').checked = !!state.log_prompt;
  const prevUser = $('#log-user').value;
  $('#log-user').replaceChildren(
    h('option', { value: '' }, '全部使用者'),
    ...state.keys.map((k) => h('option', { value: k.name }, k.name)),
  );
  $('#log-user').value = state.keys.some((k) => k.name === prevUser) ? prevUser : '';
  subscription(state.subscription);
  paintGelbooru(state.gelbooru);
  $('#keys').replaceChildren();
  for (const item of state.keys) {
    const actions = h('div', { class: 'row' });
    function button(label, action, disabled = false) {
      actions.append(h('button', { type: 'button', disabled, onclick: run(action) }, label));
    }
    button('查看 / 复制', async () => secret(item.name, (await api(`/keys/${item.id}/secret`)).key));
    button('限额', () => openQuotaDialog({ mode: 'user', item }), item.owner);
    button('改名', async () => {
      const name = prompt('新的使用者名称', item.name);
      if (name === null) return;
      await api(`/keys/${item.id}`, { name }, 'PATCH'); await load();
    });
    button(item.enabled ? '停用' : '启用', async () => {
      await api(`/keys/${item.id}`, { enabled: !item.enabled }, 'PATCH'); await load();
    }, item.owner);
    button('轮换', async () => {
      if (!confirm(`轮换 ${item.name} 的 Key？旧 Key 将立即失效。`)) return;
      const replacement = prompt('填写新 Key（至少 10 位）；留空自动生成', '');
      if (replacement === null) return;
      const result = await api(`/keys/${item.id}/rotate`, { key: replacement.trim() });
      await load(); secret(item.name, result.key);
    }, item.owner);
    button('删除', async () => {
      if (prompt(`输入名称「${item.name}」确认删除此 Key`) !== item.name) return;
      await api(`/keys/${item.id}`, {}, 'DELETE'); await load();
    }, item.owner);
    const roleCell = h('td', {},
      item.owner ? '管理员' : '生图',
      item.no_log_prompt ? h('span', { class: 'pill priv', title: '该用户已开启个人隐私：不记录提示词到日志' }, '提示词已隐藏') : null,
    );
    $('#keys').append(h('tr', {},
      h('td', {}, item.name),
      roleCell,
      h('td', {}, item.enabled ? '已启用' : '已停用'),
      h('td', {}, renderQuotaCell(item)),
      h('td', {}, h('code', {}, item.masked)),
      h('td', {}, actions),
    ));
  }
}
async function check() {
  const result = await api('/upstream/check', {});
  subscription(result.subscription);
  if (state) state.subscription = result.subscription;
  $('#pst-mask').textContent = result.upstream;
  paintStats();
}
$('#login').onsubmit = run(async () => {
  key = $('#login-key').value.trim();
  try { await load(); await Promise.all([check(), loadStats(), loadLogs()]); } finally { $('#login-key').value = ''; }
});
$('#upstream').onsubmit = run(async () => {
  try {
    await api('/upstream', { token: $('#pst').value.trim() });
    await load(); notice('官方 PST 已更新并验证，即时生效。');
  } finally { $('#pst').value = ''; }
});
$('#create').onsubmit = run(async () => {
  try {
    const result = await api('/keys', { name: $('#new-name').value.trim(), key: $('#custom-key').value.trim() });
    $('#new-name').value = ''; await load(); secret(result.name, result.key);
  } finally { $('#custom-key').value = ''; }
});
$('#booru-form').onsubmit = run(async () => {
  try {
    const result = await api('/booru', { user_id: $('#gb-uid').value.trim(), api_key: $('#gb-key').value.trim() });
    paintGelbooru(result.gelbooru);
    notice('Gelbooru 配置已保存，灵感画廊立即生效。');
  } finally { $('#gb-key').value = ''; }
});
$('#gb-clear').onclick = run(async () => {
  if (!confirm('清除管理面板里保存的 Gelbooru API Key？')) return;
  const result = await api('/booru', { user_id: '', api_key: '' });
  $('#gb-uid').value = '';
  $('#gb-key').value = '';
  paintGelbooru(result.gelbooru);
  notice('已清除管理面板里的 Gelbooru 配置。');
});
$('#log-prompt-toggle').onchange = run(async () => {
  const next = $('#log-prompt-toggle').checked;
  try {
    const res = await api('/logging', { log_prompt: next });
    $('#log-prompt-toggle').checked = !!res.log_prompt;
    notice(res.log_prompt ? '已开启全局提示词日志（个人端勾选隐私保护的用户仍会跳过）。' : '已关闭全局提示词日志。');
  } catch (e) {
    $('#log-prompt-toggle').checked = !next;
    throw e;
  }
});
$('#default-quota-btn').onclick = () => openQuotaDialog({ mode: 'default' });
$('#qd-tabs').onclick = (e) => {
  const b = e.target.closest('button[data-period]');
  if (!b || !qdState) return;
  readQuotaDialogInputs();
  qdState.period = b.dataset.period;
  syncQuotaDialogFields();
};
$('#qd-cancel').onclick = () => $('#quota-dialog').close();
$('#qd-save').onclick = run(async () => {
  if (!qdState) return;
  readQuotaDialogInputs();
  if (qdState.mode === 'user') {
    await api(`/keys/${qdState.item.id}`, { limits: qdState.draft }, 'PATCH');
    $('#quota-dialog').close();
    await load();
    notice(`已更新 ${qdState.item.name} 的配额限制。`);
  } else {
    const applyAll = $('#qd-apply-all').checked;
    await api('/quotas/default', { limits: qdState.draft, apply_all: applyAll });
    $('#quota-dialog').close();
    await load();
    notice(applyAll ? '默认限额已保存并应用到所有普通用户。' : '默认限额已保存（新创建的普通 Key 将继承此设置）。');
  }
});
$('#qd-reset').onclick = run(async () => {
  if (!qdState || qdState.mode !== 'user') return;
  if (!confirm(`确定清空 ${qdState.item.name} 的今日、本月及累计已用计数？`)) return;
  await api(`/keys/${qdState.item.id}/quota/reset`, {});
  await load();
  qdState.usage = state?.quotas?.[qdState.item.id] || {};
  syncQuotaDialogFields();
  notice(`已重置 ${qdState.item.name} 的已用计数。`);
});
$('#stats-win').onclick = (e) => {
  const b = e.target.closest('button[data-win]');
  if (!b) return;
  statsWin = b.dataset.win;
  paintStats();
};
$('#stats-refresh').onclick = run(loadStats);
$('#log-refresh').onclick = run(loadLogs);
$('#log-evt').onchange = run(loadLogs);
$('#log-user').onchange = run(loadLogs);
$('#log-err').onchange = run(loadLogs);
$('#log-q').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); run(loadLogs)(); } };
$('#check').onclick = run(check);
$('#close').onclick = () => $('#secret').close();
$('#secret').addEventListener('close', () => { $('#secret-value').value = ''; });
$('#copy').onclick = run(async () => {
  try { await navigator.clipboard.writeText($('#secret-value').value); notice('Key 已复制。'); }
  catch { $('#secret-value').select(); notice('请使用复制快捷键复制所选 Key。'); }
});
$('#logout').onclick = () => { key = ''; safeStorage(storage, null); showLogin(); };
if (key) run(async () => { await load(); await Promise.all([check(), loadStats(), loadLogs()]); })();
