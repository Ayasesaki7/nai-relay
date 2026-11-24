import { h, safeStorage } from './util.js';
const $ = (selector) => document.querySelector(selector);
const storage = 'nai-studio:key';
let key = safeStorage(storage) || '', state = null, statsData = null, statsWin = 'today', busy = false;

function notice(text, error = false) {
  $('#notice').textContent = text;
  $('#notice').hidden = !text;
  $('#notice').classList.toggle('error', error);
}
function showLogin() {
  state = null;
  statsData = null;
  $('#dashboard').hidden = true;
  $('#auth').hidden = false;
  $('#logout').hidden = true;
  $('#owner-name').textContent = '';
  $('#keys').replaceChildren();
  $('#pst').value = '';
  $('#secret').close();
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
  const anlas = typeof steps === 'number' ? steps : (steps?.fixedTrainingStepsLeft || 0) + (steps?.purchasedTrainingSteps || 0);
  $('#subscription').textContent = `${names[value.tier] || '未知等级'} · ${value.active ? '订阅有效' : '未激活订阅'} · Anlas ${anlas.toLocaleString()}${value.checked_at ? ' · ' + new Date(value.checked_at).toLocaleString() : ''}`;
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
  $('#stats-kpis').replaceChildren(
    kpi('生图请求', `${t.gen_ok || 0}`, t.gen_err ? `失败 ${t.gen_err} 次` : '全部成功'),
    kpi('估算产出张数', `${t.images || 0}`, '按请求 n_samples 统计'),
    kpi('放大 / 导演 / 编码', `${t.tool_ok || 0}`, t.tool_err ? `失败 ${t.tool_err} 次` : '正常'),
    kpi('助手调用', `${t.agent_ok || 0}`, t.agent_err ? `失败 ${t.agent_err} 次` : '正常'),
    kpi('整体成功率', okRate, totalReq ? `平均耗时 ${t.avg_dur || 0}s` : '暂无记录'),
  );
  const rows = (win.users || []).map((u) => {
    const pct = `${((u.fail_rate || 0) * 100).toFixed(1)}%`;
    const cls = u.fail_rate >= 0.2 ? 'badge-bad' : u.fail_rate > 0 ? 'badge-warn' : 'badge-ok';
    return h('tr', {},
      h('td', {}, h('b', {}, u.user)),
      h('td', {}, `${u.gen_ok}${u.gen_err ? ` (+${u.gen_err} 失败)` : ''}`),
      h('td', {}, `${u.images}`),
      h('td', {}, `${u.tool_ok}${u.tool_err ? ` (+${u.tool_err} 失败)` : ''}`),
      h('td', {}, `${u.agent_ok}${u.agent_err ? ` (+${u.agent_err} 失败)` : ''}`),
      h('td', { class: cls }, pct),
      h('td', {}, u.avg_dur ? `${u.avg_dur}s` : '—'),
      h('td', {}, h('code', {}, u.last_at || '—')),
    );
  });
  $('#stats-users').replaceChildren(...(rows.length ? rows : [h('tr', {}, h('td', { colspan: 8, class: 'muted' }, '当前时间段还没有请求记录。'))]));
  const errs = statsData.recent_errors || [];
  $('#stats-errs-wrap').hidden = !errs.length;
  if (errs.length) {
    $('#stats-errs-sum').textContent = `近期失败记录（最近 ${errs.length} 条）`;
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
function secret(name, value) {
  $('#secret-name').textContent = name;
  $('#secret-value').value = value;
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
  subscription(state.subscription);
  paintGelbooru(state.gelbooru);
  $('#keys').replaceChildren();
  for (const item of state.keys) {
    const actions = h('div', { class: 'row' });
    function button(label, action, disabled = false) {
      actions.append(h('button', { type: 'button', disabled, onclick: run(action) }, label));
    }
    button('查看 / 复制', async () => secret(item.name, (await api(`/keys/${item.id}/secret`)).key));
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
    $('#keys').append(h('tr', {}, h('td', {}, item.name), h('td', {}, item.owner ? '管理员' : '生图'),
      h('td', {}, item.enabled ? '已启用' : '已停用'), h('td', {}, h('code', {}, item.masked)), h('td', {}, actions)));
  }
}
async function check() {
  const result = await api('/upstream/check', {});
  subscription(result.subscription);
  $('#pst-mask').textContent = result.upstream;
}
$('#login').onsubmit = run(async () => {
  key = $('#login-key').value.trim();
  try { await load(); await Promise.all([check(), loadStats()]); } finally { $('#login-key').value = ''; }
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
$('#stats-win').onclick = (e) => {
  const b = e.target.closest('button[data-win]');
  if (!b) return;
  statsWin = b.dataset.win;
  paintStats();
};
$('#stats-refresh').onclick = run(loadStats);
$('#check').onclick = run(check);
$('#close').onclick = () => $('#secret').close();
$('#secret').addEventListener('close', () => { $('#secret-value').value = ''; });
$('#copy').onclick = run(async () => {
  try { await navigator.clipboard.writeText($('#secret-value').value); notice('Key 已复制。'); }
  catch { $('#secret-value').select(); notice('请使用复制快捷键复制所选 Key。'); }
});
$('#logout').onclick = () => { key = ''; safeStorage(storage, null); showLogin(); };
if (key) run(async () => { await load(); await Promise.all([check(), loadStats()]); })();
