// 生图助手：对话循环在浏览器里跑，工具直接读写生图页的参数；服务器只负责转发、保管 key 和限额
// 设计参考 rhnu/nib：先读后改、改完即保存、出图前审批（参数冻结）、看过图才评价、工具结果只当数据

import { h, icon, uid, clamp } from './util.js';
import * as N from './nai.js';
import { createDoc } from './library.js';
import { addTo, removeFrom } from './prompt.js';
import { createSkills } from './skills.js';
import { DEFAULT_SYSTEM, buildSystemPrompt, availableTools } from './agent-prompt.js';

export { DEFAULT_SYSTEM } from './agent-prompt.js';

/** 单次请求最多带几张图给模型（默认兼容旧测试；用户可在前端 0~MAX_IMAGE_CONTEXT 间自由调整）。 */
export const MAX_SEND_IMAGES = 16;
export const MAX_IMAGE_CONTEXT = 24;
export const DEFAULT_IMAGE_CONTEXT = 8;
export const DEFAULT_COMPACT_THRESHOLD = 75;

/**
 * 历史消息最多带多少字符（约等于 token 数 × 2，中文更接近 ×1）。
 * 太小会丢上下文，太大顶穿上游窗口——超了以后网关常常直接 502，
 * 看起来像服务抽风，实际是请求太长。12 万字符约 5~6 万 token 的历史，
 * 加上系统提示和工具定义，仍在常见网关的安全范围内。
 */
export const MAX_HISTORY_CHARS = 120000;

/** 按模型名推断上下文窗口大小（token）；用户填了自定义上限（>=16k）时以用户为准 */
export function inferContextLimit(model, overrideLimit = 0) {
  const custom = Number(overrideLimit) || 0;
  if (custom >= 16000) return clamp(Math.round(custom), 16000, 2000000);
  const m = String(model || '').toLowerCase();
  if (m.includes('gemini')) return 1000000;
  if (m.includes('claude')) return 200000;
  if (/gpt-5|codex|\bo3\b|\bo4\b/.test(m)) return 400000;
  if (/qwen3|kimi|moonshot/.test(m)) return 256000;
  return 128000;
}

/** 格式化 token 数量（Codex 同款紧凑写法：312k / 1M / 850） */
export function fmtTokens(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  if (v < 1000) return String(v);
  if (v < 10000) return `${(v / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  if (v < 1000000) return `${Math.round(v / 1000)}k`;
  const m = v / 1000000;
  return `${m >= 10 || Number.isInteger(m) ? Math.round(m) : m.toFixed(1)}M`;
}

/** 估算文本 token 数：中文字约 0.85 token，英文/符号约 0.28 token */
export function estimateTextTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if ((code >= 0x3000 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) cjk++;
  }
  return Math.ceil(cjk * 0.85 + (s.length - cjk) * 0.28);
}

/** 估算单条消息占用的 token（pickedImages 传入时只计入实际会发送的最近 X 张图） */
export function estimateMessageTokens(m, pickedImages = null) {
  if (!m || m.role === 'note') return 0;
  let t = 16;
  t += estimateTextTokens(m.text);
  t += estimateTextTokens(m.reasoning);
  t += estimateTextTokens(m.result);
  if (m.skill?.text) t += estimateTextTokens(m.skill.text) + 40;
  for (const c of m.calls || []) t += estimateTextTokens(c.name) + estimateTextTokens(JSON.stringify(c.args || {})) + 16;
  const imgs = m.images || [];
  let active = 0;
  for (const img of imgs) {
    if (!img?.data) continue;
    if (!pickedImages || pickedImages.has(img)) active++;
  }
  t += active * 1200;
  return t;
}

/**
 * 挑出本次请求要带的图片：从最新往回数，最多 max 张。
 *
 * 对话一长，历史图全塞给上游必然超出图片数限制（Mistral 直接用 20 张拒绝）。
 * 返回 Set，发送时据此决定哪些图真的发出去；没被选中的图会在文字里留一句说明。
 */
export function pickImages(messages, max = MAX_SEND_IMAGES, vision = true) {
  const picked = new Set();
  if (!vision || max <= 0) return picked;
  for (let i = messages.length - 1; i >= 0 && picked.size < max; i--) {
    const imgs = messages[i].images || [];
    for (let j = imgs.length - 1; j >= 0 && picked.size < max; j--) {
      if (imgs[j].data) picked.add(imgs[j]);
    }
  }
  return picked;
}

/**
 * 选择安全的自动压缩切分点：保留末尾至少 keepRecent 条，且绝不切断 assistant(calls) -> tool 配对。
 * 返回切分下标 cut（压缩 messages[compactedUpTo .. cut)），若可压缩内容过少返回 null。
 */
export function selectCompactBoundary(messages, compactedUpTo = 0, keepRecent = 6) {
  const list = messages || [];
  const start = clamp(compactedUpTo || 0, 0, list.length);
  const maxCut = list.length - Math.max(1, keepRecent);
  if (maxCut <= start) return null;
  let cut = maxCut;
  // 不能从 tool 结果中间切开
  while (cut < list.length && list[cut].role === 'tool') cut++;
  // 也不能把带 calls 的 assistant 留在切分点之前而工具结果落在后面
  while (cut > start && list[cut - 1].role === 'assistant' && list[cut - 1].calls?.length) cut--;
  // 优先对齐到 user 消息起点，保证压缩后对话轮次整洁
  let aligned = cut;
  while (aligned > start && list[aligned]?.role !== 'user') aligned--;
  const countReal = (end) => list.slice(start, end).filter((m) => m.role !== 'note').length;
  if (aligned > start && countReal(aligned) >= 4) cut = aligned;
  if (cut <= start || cut >= list.length || countReal(cut) < 4) return null;
  return cut;
}

/** 计算当前会话的上下文占用统计（供 Codex 圆环、悬停提示与自动压缩判断共用） */
export function computeContextStats(chat, opts = {}) {
  const messages = chat?.messages || [];
  const compactedUpTo = clamp(chat?.compactedUpTo || 0, 0, messages.length);
  const activeSlice = messages.slice(compactedUpTo);
  const vision = opts.vision !== false;
  const maxImages = clamp(Math.round(Number(opts.imageContext ?? DEFAULT_IMAGE_CONTEXT)), 0, MAX_IMAGE_CONTEXT);
  const picked = pickImages(activeSlice, maxImages, vision);
  const totalImages = messages.reduce((n, m) => n + (m.images || []).filter((x) => x?.data || x?.keep).length, 0);
  const activeImages = picked.size;
  const limit = inferContextLimit(opts.model, opts.contextLimit);
  const thresholdPct = clamp(Math.round(Number(opts.compactThreshold ?? DEFAULT_COMPACT_THRESHOLD)), 40, 95);
  const thresholdTokens = Math.round(limit * (thresholdPct / 100));

  const u = chat?.usage;
  let used = 0;
  let exact = false;
  if (u && typeof u.in === 'number' && u.in > 0 && u.compactedUpTo === compactedUpTo && u.maxImages === maxImages && u.vision === vision && u.msgLen <= messages.length) {
    let delta = 0;
    for (let i = u.msgLen; i < messages.length; i++) delta += estimateMessageTokens(messages[i], picked);
    used = u.in + (u.out || 0) + delta;
    exact = u.msgLen === messages.length;
  } else {
    const baseTokens = Number(opts.baseTokens ?? 3200);
    const summaryTokens = chat?.summary ? estimateTextTokens(chat.summary) + 60 : 0;
    const msgTokens = activeSlice.reduce((s, m) => s + estimateMessageTokens(m, picked), 0);
    used = Math.round(baseTokens + summaryTokens + msgTokens);
  }
  const pct = limit > 0 ? Math.round((used / limit) * 100) : 0;
  const autoCompact = opts.autoCompact !== false;
  const shouldCompact = autoCompact && used >= thresholdTokens && selectCompactBoundary(messages, compactedUpTo) != null;
  return {
    used, limit, pct, pctClamped: clamp(pct, 0, 100), exact,
    totalImages, activeImages, maxImages, vision,
    autoCompact, thresholdPct, thresholdTokens, shouldCompact, compactedUpTo,
  };
}

/** 构造发往后端 /proxy/agent/chat 的标准消息数组（支持自动压缩摘要 + 最近 X 张图裁剪 + 兜底预算裁剪） */
export function buildWiredMessages(chat, opts = {}) {
  const messages = chat?.messages || [];
  const compactedUpTo = clamp(chat?.compactedUpTo || 0, 0, messages.length);
  const vision = opts.vision !== false;
  const maxImages = clamp(Math.round(Number(opts.imageContext ?? DEFAULT_IMAGE_CONTEXT)), 0, MAX_IMAGE_CONTEXT);
  const tail = trimHistory(messages.slice(compactedUpTo), opts.budgetChars || MAX_HISTORY_CHARS);
  const budget = pickImages(tail, maxImages, vision);
  const out = [];

  const firstReal = tail.find((m) => m.role !== 'note');
  if (chat?.summary && compactedUpTo > 0) {
    out.push({
      role: 'user',
      text: `<conversation_summary>\n${chat.summary}\n</conversation_summary>\n以上是前 ${compactedUpTo} 条对话自动压缩后的摘要，请延续其中的设定与决定继续处理后续对话。`,
      images: [],
    });
    if (!firstReal || firstReal.role === 'user') {
      out.push({ role: 'assistant', text: '收到，已掌握前期对话摘要，继续处理。' });
    }
  }

  let pendingNotice = '';
  for (const m of tail) {
    if (m.role === 'note') {
      if (m.text?.includes('省略')) pendingNotice = m.text;
      continue;
    }
    if (m.role === 'user') {
      const all = m.images || [];
      const imgs = vision ? all.filter((x) => x.data && budget.has(x)) : [];
      const dropped = vision ? all.filter((x) => x.data && !budget.has(x)).length : 0;
      const expired = all.length - all.filter((x) => x.data).length;
      const notes = [
        dropped ? `\n（这条消息另有 ${dropped} 张较早的图超出「最近 ${maxImages} 张」图片上下文，未随本次请求发送；需要时可用 list_results / view_image 查看）` : '',
        expired ? `\n（这条消息原有 ${expired} 张图，已过期删除）` : '',
        !vision && all.length ? `\n（用户附了 ${all.length} 张图，但关闭了看图，图没有发给你）` : '',
      ].join('');
      const pre = (pendingNotice ? `${pendingNotice}\n\n` : '')
        + (m.skill ? `<skill name="${m.skill.name}">\n${m.skill.text}\n</skill>\n\n用户点名使用技能「${m.skill.name}」，按上面的说明处理${m.text ? '下面的请求' : ''}。\n\n` : '');
      pendingNotice = '';
      out.push({ role: 'user', text: pre + (m.text || '') + notes, images: imgs.map((x) => ({ mime: x.mime, data: x.data })) });
    } else if (m.role === 'assistant') {
      if (!m.text && !m.calls?.length) continue;
      const a = { role: 'assistant', text: m.text || '' };
      if (m.reasoning) a.reasoning = m.reasoning;
      if (m.sig) a.sig = m.sig;
      if (m.calls?.length) a.calls = m.calls.map((c) => ({ id: c.id, name: c.name, args: c.args || {}, ...(c.sig ? { sig: c.sig } : {}) }));
      out.push(a);
    } else if (m.role === 'tool') {
      const imgs = vision ? (m.images || []).filter((x) => x.data && budget.has(x)) : [];
      const dropped = vision ? (m.images || []).filter((x) => x.data && !budget.has(x)).length : 0;
      const note = !vision && m.images?.length
        ? '\n（用户关闭了看图，图片没有发给你）'
        : dropped ? `\n（另有 ${dropped} 张较早的结果图超出「最近 ${maxImages} 张」图片上下文，未随本次请求发送；需要时可用 list_results / view_image 查看）` : '';
      out.push({ role: 'tool', id: m.id, name: m.name, result: (m.result || '') + note, images: imgs.map((x) => ({ mime: x.mime, data: x.data })) });
    }
  }
  return out;
}

/**
 * 一条消息按字符估的重量（粗略换算 token 用）。
 * 图片不按 base64 长度算——那会严重高估，单张按一个固定值计。
 */
export function msgWeight(m) {
  let n = (m.text || '').length + (m.reasoning || '').length + (m.result || '').length;
  for (const c of m.calls || []) n += JSON.stringify(c.args || {}).length + 20;
  n += (m.images?.length || 0) * 4000;
  return n + 40;
}

/**
 * 按预算裁掉最早的历史，只留最近的对话。
 *
 * 规则：
 *   - 从最新往回收，超出预算就停，保证最近的消息一定在
 *   - 不从中间切断 tool_call / tool 结果这一组，否则上游会判格式错误
 *   - 被裁掉的部分换成一条说明，模型知道自己漏了前文
 * 返回裁过的消息数组；没超预算时原样返回。
 */
export function trimHistory(messages, budget = MAX_HISTORY_CHARS) {
  if (!messages?.length) return messages || [];
  const total = messages.reduce((n, m) => n + msgWeight(m), 0);
  if (total <= budget) return messages;

  let used = 0;
  let start = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const w = msgWeight(messages[i]);
    if (used + w > budget) break;
    used += w;
    start = i;
  }
  // 不能从一个 tool 结果开始，否则它的调用的不在窗口里，配对就断了
  while (start < messages.length && messages[start].role === 'tool') start++;
  // 也不能让窗口的开头是一串没有结果的调用：往回找到它的调用者并一起丢掉
  while (start > 0 && (messages[start - 1].role === 'assistant' && messages[start - 1].calls?.length)) start--;
  if (start <= 0) return messages;

  const kept = messages.slice(start);
  const dropped = start;
  return [{
    role: 'note',
    text: `（前面的 ${dropped} 条对话为了让请求放得下已经省略。需要旧内容时让用户往上翻，或从生成历史里重新查看。）`,
  }, ...kept];
}

/**
 * 用户插话时，把这一轮里还没跑的工具补成「已取消」的结果。
 *
 * 上游要求每个 tool_call 都有对应的结果消息；少一条就判格式错误，
 * 整个对话会卡死。所以被打断的调用必须原样回填，只是内容写取消。
 */
export function cancelCalls(calls) {
  return (calls || []).map((c) => ({
    role: 'tool', id: c.id, name: c.name,
    result: JSON.stringify({ canceled: true, error: '用户插话了，这个工具没有执行' }),
    error: true,
  }));
}

/**
 * 从队列里取出该插队的消息（mode === 'guide'），并返回剩下的队列。
 *
 * 排队（mode === 'queue'）的不动：它们要等这一轮彻底结束才轮到。
 * 这些消息在被模型读到之前，用户可以随时改或撤回，所以这里只做筛选，
 * 不碰内容。
 */
export function takeGuides(queue) {
  const list = queue || [];
  return {
    ready: list.filter((q) => q.mode === 'guide'),
    rest: list.filter((q) => q.mode !== 'guide'),
  };
}

/**
 * 撤回一条排队消息。文字和图片都清空的编辑结果视为撤回。
 * 返回新的队列，不改原数组。
 */
export function dropQueued(queue, id) {
  return (queue || []).filter((q) => q.id !== id);
}

/**
 * 保存排队消息的编辑结果。内容清空时按撤回处理。
 * 返回 { queue, removed }，removed 表示这条被撤掉了。
 */
export function saveQueued(queue, id, text) {
  const body = (text || '').trim();
  const target = (queue || []).find((q) => q.id === id);
  if (!target) return { queue: queue || [], removed: false };
  if (!body && !target.images?.length) {
    return { queue: dropQueued(queue, id), removed: true };
  }
  return {
    queue: queue.map((q) => (q.id === id ? { ...q, text: body, editing: false } : q)),
    removed: false,
  };
}

export function hasGuides(queue) {
  return (queue || []).some((q) => q.mode === 'guide' && (q.text || q.images?.length));
}

/**
 * 生成引导插队时追加到 chat.messages 的标准消息序列：
 * 严格保证「未执行的 tool_call 取消结果」全部排在用户引导消息之前，
 * 绝不产生 assistant(calls) -> user -> tool 的非法顺序。
 */
export function buildGuideInterruptMessages(remainingCalls, guides) {
  const out = [];
  const rest = remainingCalls || [];
  if (rest.length) {
    out.push(...cancelCalls(rest));
    out.push({ role: 'note', text: `用户插话，${rest.length} 个工具没有执行` });
  }
  for (const q of guides || []) {
    if (!q.text && !q.images?.length) continue;
    out.push({
      role: 'user',
      text: q.text || '',
      ...(q.skill ? { skill: q.skill } : {}),
      images: q.images || [],
    });
  }
  return out;
}

const MAX_CHATS = 10;
const MAX_MSG_IMAGES = 4;
const SEND_SIDE = 1536; // 发给模型的图最长边
const KEEP_SIDE = 512; // 存到服务器的对话里，图片缩到这么大
const TOOL_TEXT_MAX = 8000;
const DOC_SOFT_MAX = 12 << 20;
const APPROVAL_MS = 5 * 60 * 1000;
// 单次出图预计消耗超过这个 Anlas 数时，审批卡要高亮提示，免得一下子扣掉一大笔。
const COST_WARN = 20;
const PERMS = [['ask', '每次询问'], ['auto', '自动批准'], ['deny', '不允许']];
const PERM_HINT = {
  ask: '助手想出图时弹出审批卡片，你点「批准」才会提交。',
  auto: '直接按当时的参数自动出图，不用你点批准（随时可点「停止」中断）。没人看着时连续自动出图可能被 NovelAI 当成机器操作、限制账号，建议只在你守着的时候开。',
  deny: '助手只改参数，不能出图，要出图你自己点「生成」。',
};
const TAG_CATS = { general: 0, artist: 1, copyright: 3, character: 4, meta: 5 };
const CAT_NAMES = Object.fromEntries(Object.entries(TAG_CATS).map(([k, v]) => [v, k]));

/** 思考强度的中文名；服务器给每种连接列出能选哪些 */
const EFFORT_LABEL = { off: '关闭', none: '关闭', minimal: '最少', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' };

// ---------- 工具定义（发给模型的 JSON Schema，只用 Gemini 也支持的关键字） ----------

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const num = (description, extra = {}) => ({ type: 'number', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const bool = (description) => ({ type: 'boolean', description });
const obj = (properties, required = []) => ({ type: 'object', properties, required });

const TOOL_DEFS = [
  {
    name: 'inspect_creation',
    description: '读取当前创作：模型、正负提示词、角色、尺寸与采样参数、参考图数量、预计消耗。修改前必须先调用。',
    parameters: obj({}),
  },
  {
    name: 'edit_prompt',
    description: '修改主提示词、负面提示词或某个角色的提示词。add/remove 按 TAG 去重增删；replace 把原文中的 find 换成 text；set 整段替换。'
      + '提示词用英文 Danbooru TAG，逗号分隔，下划线写成空格；拿不准的 TAG 先用 search_tags / lookup_tags 查，优先用量高的写法。'
      + 'NAI 语法：{tag} 加强、[tag] 减弱（可叠加），1.3::tag:: 精确权重（负数表示去除），__分类名__ 生成时从用户词库随机取一条，// 开头的段不发送。',
    parameters: obj({
      target: str('改哪里', { enum: ['prompt', 'negative', 'character'] }),
      index: int('target=character 时的角色序号（从 0 开始）'),
      field: str('target=character 时改角色的正面还是负面提示词', { enum: ['prompt', 'negative'] }),
      mode: str('修改方式', { enum: ['add', 'remove', 'replace', 'set'] }),
      text: str('要添加/删除/替换成/设置的内容'),
      find: str('mode=replace 时，原文里要被替换的片段（必须原样存在）'),
    }, ['target', 'mode', 'text']),
  },
  {
    name: 'edit_characters',
    description: '增加、删除、修改、移动角色。位置 x/y 取 0~1（0.1、0.3、0.5、0.7、0.9 五档），只有关闭自动定位时才生效。'
      + '多人画面每个人物一个角色，主提示词只写人数（如 2girls）、场景、画风、构图等整体内容。',
    parameters: obj({
      action: str('操作', { enum: ['add', 'remove', 'update', 'move'] }),
      index: int('要删除/修改/移动的角色序号（从 0 开始）'),
      prompt: str('角色正面提示词'),
      negative: str('角色负面提示词'),
      enabled: bool('是否启用这个角色'),
      x: num('横向位置 0~1'),
      y: num('纵向位置 0~1'),
      to: int('action=move 时移到的新序号'),
    }, ['action']),
  },
  {
    name: 'set_generation_settings',
    description: '修改生成参数，只传要改的项。',
    parameters: obj({
      model: str('模型', { enum: N.MODELS.map((m) => m.id) }),
      width: int('宽，64 的倍数'),
      height: int('高，64 的倍数；宽×高不超过 3145728'),
      steps: int('步数 1~50'),
      scale: num('提示词引导 CFG 0~10'),
      sampler: str('采样器', { enum: N.SAMPLERS.map((s) => s[0]) }),
      noise_schedule: str('噪声计划（仅 V4.5）', { enum: N.NOISE_SCHEDULES }),
      cfg_rescale: num('CFG 重缩放 0~1'),
      seed: str('种子：整数，或 random 表示每次随机'),
      n_samples: int('一次出几张 1~4'),
      uc_preset: str('负面预设', { enum: N.UC_PRESETS.map((p) => p.id) }),
      quality_tags: bool('是否自动加质量词'),
      variety: bool('Variety+（仅 V4.5）'),
      transparent: bool('透明背景（仅 V5）'),
      auto_position: bool('角色自动定位'),
    }),
  },
  {
    name: 'search_tags',
    description: '在本站 TAG 词典里搜索（英文前缀或中文翻译都可以），返回 TAG、中文、使用量。',
    parameters: obj({
      query: str('关键词'),
      category: str('只搜某类', { enum: Object.keys(TAG_CATS) }),
      limit: int('最多几条，默认 15，最大 40'),
    }, ['query']),
  },
  {
    name: 'lookup_tags',
    description: '批量确认 TAG 是否存在，返回类别、中文、使用量。',
    parameters: obj({ names: { type: 'array', items: { type: 'string' }, description: 'TAG 列表，最多 60 个' } }, ['names']),
  },
  {
    name: 'search_library',
    description: '搜索用户的个人词库：收藏的词、分类（可用 __分类名__ 随机取词）、提示词预设。',
    parameters: obj({ query: str('关键词，留空列出全部') }),
  },
  {
    name: 'save_to_library',
    description: '把一段提示词收藏到用户词库。只有用户要求收藏时才调用。',
    parameters: obj({ text: str('要收藏的提示词'), category: str('分类名，留空为未分类') }, ['text']),
  },
  {
    name: 'list_snapshots',
    description: '列出用户保存的提示词快照。',
    parameters: obj({ limit: int('最多几条，默认 20') }),
  },
  {
    name: 'save_snapshot',
    description: '把当前提示词保存为快照。',
    parameters: obj({ name: str('快照名') }),
  },
  {
    name: 'apply_snapshot',
    description: '恢复一个快照（会先自动备份当前提示词）。',
    parameters: obj({ id: str('快照 id，来自 list_snapshots') }, ['id']),
  },
  {
    name: 'search_booru',
    description: '在 Danbooru / Safebooru 图站搜图找参考，返回每张图的 TAG。Danbooru 最多 2 个 TAG。要看图用 view_image(source=booru)。',
    parameters: obj({
      tags: str('空格分隔的 TAG（下划线写法，如 hatsune_miku）'),
      source: str('图站，默认 danbooru', { enum: ['danbooru', 'safebooru'] }),
      mode: str('排序，默认 latest', { enum: ['latest', 'popular', 'random', 'score'] }),
      rating: str('分级，逗号分隔 g,s,q,e，默认 g,s'),
      page: int('页码，默认 1'),
    }),
  },
  {
    name: 'list_results',
    description: '列出最近生成的图片（本浏览器的历史），返回 id、时间、尺寸、种子、提示词开头。',
    parameters: obj({ limit: int('最多几条，默认 10，最大 30') }),
  },
  {
    name: 'view_image',
    description: '查看一张图片。source=result 看生成历史里的图（id 来自 list_results 或 generate_image），source=booru 看 search_booru 的结果（id 形如 danbooru:123）。',
    parameters: obj({ source: str('来源', { enum: ['result', 'booru'] }), id: str('图片 id') }, ['source', 'id']),
  },
  {
    name: 'generate_image',
    description: '按当前参数出图。会消耗 Anlas 或额度，需要用户批准；批准那一刻的参数会被冻结。'
      + '成本：Opus 在 1MP 以内（如 832×1216）、28 步以内、不带角色参考时每批免一张，超过 28 步或超出 1MP 才扣点数。'
      + '所以默认压着 28 步走；要加步数、放大尺寸或多出几张时，先说清会多花多少，别让用户莫名被扣一大笔。'
      + '一次调用只出一张（n_samples 为 1 时）；用户要「几种情景 / 多个分镜」时，不要靠调高 n_samples 或连开多次调用来解决，'
      + '用 plan 声明意图：sequential = 写一张、出一张、看结果再写下一张（连贯场景首选，也能让用户中途改主意）；'
      + 'batch = 先把几张提示词都写好再批量入队（出量快，但一次性花掉多张的点数）。',
    parameters: obj({
      reason: str('一句话说明为什么现在出图'),
      plan: str('多张图的推进方式：sequential 逐张生成；batch 先把提示词都写好再批量入队。只出一张可不填', { enum: ['sequential', 'batch'] }),
      scenes: { type: 'array', items: { type: 'string' }, description: 'plan=batch 时填：要批量出的几段提示词（每段都会各自入队）' },
    }),
  },
];

const COMIC_TOOL_DEFS = [
  {
    name: 'inspect_comic',
    description: '查看漫画分镜排版工作室的当前状态：所有可用模板（14 套，含四格/日漫/斜切/动态条漫）、总图数（上限 60 张）、所有页面、每格是否已填图及建议的 NAI 生图尺寸、以及已有对白气泡。操作漫画前先调用。',
    parameters: obj({}),
  },
  {
    name: 'edit_comic_layout',
    description: '操控漫画排版布局：打开漫画页面（open）、切换模板（switch_template）、新增页（add_page）、复制页（duplicate_page）、删页（delete_page）、切页（select_page）、长条漫增删格（add_strip_panel/remove_strip_panel）、或调整纸张底色/边框/格距/画幅（set_style）。',
    parameters: obj({
      action: str('布局动作', { enum: ['open', 'switch_template', 'add_page', 'duplicate_page', 'delete_page', 'select_page', 'add_strip_panel', 'remove_strip_panel', 'set_style'] }),
      page_index: int('目标页码（从 0 开始，默认当前页）'),
      template_id: str('模板 id（来自 inspect_comic，如 4koma-v、manga-5-classic、diag-4-action、webtoon-dynamic）'),
      panel_index: int('remove_strip_panel 时的格序号（从 0 开始）'),
      count: int('add_strip_panel 时一次追加几格（默认 1）'),
      preset_id: str('画幅预设 id', { enum: ['b5', 'koma', 'square', 'spread', 'webtoon'] }),
      bg: str('纸张底色十六进制，如 #ffffff 或 #16171d'),
      border_color: str('边框色十六进制，如 #111216'),
      border: int('边框粗细 0~12'),
      gutter: int('格间距 0~44'),
      pad: int('页边距 0~64'),
      order_tag: str('分镜序号角标', { enum: ['none', 'rtl', 'ltr'] }),
    }, ['action']),
  },
  {
    name: 'edit_comic_panels',
    description: '对漫画分镜格批量填图、调构图、互换或清空。强烈建议把整页多格写进同一个 ops 数组一次性提交，并传 return_preview=true 改完直接看带坐标标尺的成页预览图，省去额外步骤。fill 的 result_id 来自 list_results 或 generate_image。',
    parameters: obj({
      page_index: int('目标页码（从 0 开始，默认当前页）'),
      return_preview: bool('执行完毕后是否直接返回带 #1/#2 编号与 0.25/0.5/0.75 坐标网格的预览图，省去再调一次 preview_comic_page（推荐 true）'),
      ops: {
        type: 'array',
        description: '批量分镜操作列表，按顺序执行',
        items: obj({
          action: str('操作类型', { enum: ['fill', 'swap', 'transform', 'clear'] }),
          panel_index: int('目标格序号（从 0 开始）'),
          result_id: str('action=fill 时填入的历史图片 id'),
          to_panel_index: int('action=swap 时的另一格序号'),
          fit: str('显示方式：cover 铺满裁剪 / contain 完整无裁剪', { enum: ['cover', 'contain'] }),
          zoom: num('缩放倍率 1~3.5'),
          pan_x: num('水平平移 -1~1'),
          pan_y: num('垂直平移 -1~1（正值偏向上半身/人物头部）'),
          flip_x: bool('是否水平翻转'),
          aspect: str('长条漫单格比例', { enum: ['auto', '3:4', '4:5', '1:1', '4:3', '16:9'] }),
        }, ['action', 'panel_index']),
      },
    }, ['ops']),
  },
  {
    name: 'edit_comic_bubbles',
    description: '一次性批量添加、替换、修改（拖动/缩放/旋转/改尾巴/换样式/改字）或删除漫画矢量对白气泡。'
      + '【提速要点】1) 务必把整页所有气泡放进同一个 bubbles 数组一次提交，绝不要每个气泡单独调用一次；'
      + '2) 传 return_preview=true 可在改完当场直接拿到带 0.25/0.5/0.75 坐标标尺与 B0/B1 红色徽标的成页图，1~2 步即可完美排版；'
      + '3) 省略 rw/rh 时会自动按字数计算紧凑合身尺寸；也可直接传 anchor（如 top-right / top-left）一键贴边避脸；'
      + '4) mode=update 可直接用预览图上的红色编号 bubble_index（0 对应 B0）或 id 批量精调 dx/dy 平移、scale 缩放倍率、rotation 旋转（-180~180 全样式生效）。'
      + '支持 12 种样式：speech/rounded/thought/shout/whisper/wavy/flash/double/burst/cloud_rect/caption/sfx。'
      + '注意：replace_page 必须传非空 bubbles 数组；清空请用 clear_page。',
    parameters: obj({
      page_index: int('目标页码（从 0 开始，默认当前页）'),
      mode: str('写入方式', { enum: ['replace_page', 'add', 'update', 'remove', 'clear_page'] }),
      return_preview: bool('执行完毕后是否直接附带返回带坐标标尺与 B0/B1 编号的成页预览图（推荐 true，大幅提速）'),
      ids: { type: 'array', items: { type: 'string' }, description: 'mode=remove 时要删除的气泡 id 列表' },
      bubble_indices: { type: 'array', items: { type: 'integer' }, description: 'mode=remove 时要删除的气泡编号列表（对应预览图 B0/B1）' },
      bubbles: {
        type: 'array',
        description: '气泡数组（一次放入本页所有要新增/替换/修改的气泡）',
        items: obj({
          id: str('mode=update 时目标气泡 id（与 bubble_index 二选一）'),
          bubble_index: int('mode=update 时目标气泡编号（0 对应预览图红标 B0，比抄 id 更快更准）'),
          panel_index: int('所属分镜格序号（从 0 开始，对应预览图 #1 减 1）'),
          style: str('气泡样式（12 种）', { enum: ['speech', 'rounded', 'thought', 'shout', 'whisper', 'wavy', 'flash', 'double', 'burst', 'cloud_rect', 'caption', 'sfx'] }),
          text: str('台词文字（支持 \\n 换行）'),
          vertical: bool('true=日漫竖排，false=横排'),
          anchor: str('快捷贴边留白锚点（省略 rx/ry 时自动贴边并朝中心指向尾巴）', { enum: ['top-right', 'top-left', 'top-center', 'mid-right', 'mid-left', 'bottom-right', 'bottom-left', 'bottom-center'] }),
          rx: num('气泡中心在该分镜格内的水平相对位置 0~1（对照预览图 0.25/0.5/0.75 标尺）'),
          ry: num('气泡中心在该分镜格内的垂直相对位置 0~1'),
          rw: num('气泡宽度占该格比例（可省略，自动按字数计算紧凑尺寸）'),
          rh: num('气泡高度占该格比例（可省略，自动按字数计算紧凑尺寸）'),
          tail_rx: num('气泡尖角指向说话人嘴部的格内相对 X（0~1）；无尾巴传 null'),
          tail_ry: num('气泡尖角指向说话人嘴部的格内相对 Y（0~1）；无尾巴传 null'),
          x: num('整页归一化中心 X（0~1，与 dx/rx 任选其一）'),
          y: num('整页归一化中心 Y（0~1，与 dy/ry 任选其一）'),
          w: num('整页归一化宽度（0.05~0.90）'),
          h: num('整页归一化高度（0.04~0.90）'),
          tail_x: num('整页归一化尾巴指向 X（0~1）'),
          tail_y: num('整页归一化尾巴指向 Y（0~1）'),
          dx: num('mode=update 相对水平拖动偏移（如 0.05 向右移 5%，尾巴同步跟随）'),
          dy: num('mode=update 相对垂直拖动偏移（如 -0.05 向上移 5%，尾巴同步跟随）'),
          scale: num('mode=update 整体缩放倍率（0.3~2.5，如 0.75 缩小到 75%）'),
          rotation: int('旋转角度 -180~180 度（顺时针为正，全部 12 种样式生效）'),
          font_size: int('0=自动适配字号；或指定 10~96'),
          bg: str('气泡背景色，如 #ffffff'),
          color: str('文字颜色，如 #111216'),
          stroke: str('描边/边框色，如 #111216'),
        }),
      },
    }, ['mode']),
  },
  {
    name: 'preview_comic_page',
    description: '把漫画指定页渲染成图发给你查看：每格左上角标有 #1/#2 编号、内部附 0.25/0.5/0.75 浅青色坐标标尺、每个气泡左上角标有 B0/B1 编号，方便一步精准读出坐标并批量排版。',
    parameters: obj({
      page_index: int('要看的页码（从 0 开始，默认当前页）'),
      start_panel: int('长条漫起始格序号（默认 0）'),
      count: int('长条漫一次截取几格（1~8，默认 5）'),
      show_panel_numbers: bool('是否叠加 #1/#2、坐标标尺与 B0/B1 徽标，默认 true'),
    }),
  },
];

const TOOL_LABELS = {
  inspect_creation: '读取当前创作', edit_prompt: '修改提示词', edit_characters: '修改角色', set_generation_settings: '修改生成参数',
  search_tags: '搜索 TAG', lookup_tags: '确认 TAG', search_library: '查词库', save_to_library: '收藏到词库',
  list_snapshots: '查看快照', save_snapshot: '保存快照', apply_snapshot: '恢复快照', search_booru: '图站搜图',
  list_results: '查看生成历史', view_image: '看图', generate_image: '出图', list_skills: '查看技能', read_skill: '读取技能',
  inspect_comic: '查看漫画排版', edit_comic_layout: '调整漫画布局', edit_comic_panels: '操作漫画分镜',
  edit_comic_bubbles: '编辑漫画气泡', preview_comic_page: '预览漫画成页',
};

// ---------- 小工具 ----------

const snap = (v) => +(0.1 + 0.2 * clamp(Math.round((Number(v) - 0.1) / 0.2), 0, 4)).toFixed(1);
const capText = (s, max = TOOL_TEXT_MAX) => (s.length > max ? `${s.slice(0, max)}…（结果太长，已截断）` : s);
const imgCount = (msgs) => msgs.reduce((n, m) => n + (m.images || []).filter((x) => x.data).length, 0);
const modelName = (id) => { const m = N.modelById(id); return `${m.label} ${m.sub}`; };

async function toJpeg(blob, side) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, side / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * s));
  c.height = Math.max(1, Math.round(bmp.height * s));
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; // 透明图垫白底
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  const out = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.86));
  const buf = new Uint8Array(await out.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** 一张图：发送用大图，存档用小图 */
async function makeImage(blob) {
  const [data, keep] = await Promise.all([toJpeg(blob, SEND_SIDE), toJpeg(blob, KEEP_SIDE)]);
  return { mime: 'image/jpeg', data, keep };
}

const imgUrl = (img) => `data:${img.mime};base64,${img.keep || img.data}`;

/** 只认少量 Markdown：段落、标题、列表、代码块、行内代码、粗体；全部用 DOM 生成，不拼 HTML */
function md(text) {
  const out = [];
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const LIST = /^\s*([-*•]|\d+[.)])\s+/;
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (/^\s*```/.test(l)) {
      const buf = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
      i++;
      out.push(h('pre', {}, h('code', {}, buf.join('\n'))));
    } else if (!l.trim()) i++;
    else if (/^#{1,4}\s/.test(l)) out.push(h('p', { class: 'ag-hd' }, inline(lines[i++].replace(/^#+\s+/, ''))));
    else if (LIST.test(l)) {
      const ordered = /^\s*\d/.test(l);
      const items = [];
      while (i < lines.length && LIST.test(lines[i])) items.push(h('li', {}, inline(lines[i++].replace(LIST, ''))));
      out.push(h(ordered ? 'ol' : 'ul', {}, items));
    } else {
      const p = h('p');
      let first = true;
      while (i < lines.length && lines[i].trim() && !/^\s*```/.test(lines[i]) && !LIST.test(lines[i]) && !/^#{1,4}\s/.test(lines[i])) {
        if (!first) p.append(h('br'));
        p.append(...inline(lines[i++]));
        first = false;
      }
      out.push(p);
    }
  }
  return out;
}

function inline(s) {
  const parts = [];
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
  let last = 0;
  let m;
  while ((m = re.exec(s))) {
    if (m.index > last) parts.push(s.slice(last, m.index));
    parts.push(m[0][0] === '`' ? h('code', {}, m[0].slice(1, -1)) : h('b', {}, m[0].slice(2, -2)));
    last = re.lastIndex;
  }
  if (last < s.length) parts.push(s.slice(last));
  return parts;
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

const normDoc = (d) => {
  const s = d?.settings || {};
  const rawImgCtx = Number(s.imageContext);
  const rawCtxLim = Number(s.contextLimit);
  const rawThr = Number(s.compactThreshold);
  return {
    v: 1,
    settings: {
      conn: typeof s.conn === 'string' ? s.conn : '',
      models: s.models && typeof s.models === 'object' ? s.models : {},
      efforts: s.efforts && typeof s.efforts === 'object' ? s.efforts : {},
      // 「自动批准」改成默认关：这版之前选过的会退回「每次询问」，要用户在这版里亲手再选一次（autoGenOk 记下）
      permission: PERMS.some((p) => p[0] === s.permission) && (s.permission !== 'auto' || s.autoGenOk === true) ? s.permission : 'ask',
      autoGenOk: s.autoGenOk === true,
      preamble: typeof s.preamble === 'string' ? s.preamble : '',
      system: typeof s.system === 'string' ? s.system : '',
      unlock: s.unlock !== false,
      vision: s.vision !== false,
      imageContext: Number.isFinite(rawImgCtx) ? clamp(Math.round(rawImgCtx), 0, MAX_IMAGE_CONTEXT) : DEFAULT_IMAGE_CONTEXT,
      contextLimit: Number.isFinite(rawCtxLim) && rawCtxLim >= 16000 ? clamp(Math.round(rawCtxLim), 16000, 2000000) : 0,
      autoCompact: s.autoCompact !== false,
      compactThreshold: Number.isFinite(rawThr) ? clamp(Math.round(rawThr), 40, 95) : DEFAULT_COMPACT_THRESHOLD,
    },
    chats: Array.isArray(d?.chats) ? d.chats.filter((c) => c && c.id && Array.isArray(c.messages)).slice(0, MAX_CHATS) : [],
  };
};

/** 存档版对话：图片换成小图，并剥离页面运行期 queue */
const lite = (chat) => {
  const { queue: _q, ...rest } = chat;
  return {
    ...rest,
    messages: chat.messages.map((m) => (m.images?.length ? { ...m, images: m.images.map((x) => ({ mime: x.mime, data: x.keep || x.data })) } : m)),
  };
};

/**
 * deps: api, toast, openModal, confirmDialog, openMenu, getKey, isAdmin()
 *   getState() 当前参数（只读），captureState() 可比较的参数快照，applyParams(patch)
 *   freezeState()，generateProblem(src)，costInfo(src)，agentGenerate(frozen) → 记录
 *   getHistory() 生成历史，library（词库的助手接口）
 */
export function createAgent(deps) {
  const { api, toast } = deps;
  const doc = createDoc({
    api,
    kind: 'agent',
    normalize: normDoc,
    onChange: () => paintStatus(),
    onError: (m) => toast(m, 'error'),
  });
  const skills = createSkills({
    api, toast, openModal: deps.openModal, confirmDialog: deps.confirmDialog, openMenu: deps.openMenu, isAdmin: deps.isAdmin,
    onChange: () => paintHint(),
  });
  addEventListener('pagehide', () => { const k = deps.getKey(); if (k) { doc.beacon(k); skills.beacon(k); } });

  const ui = {
    root: null, list: null, ta: null, sendBtn: null, stopBtn: null, qTray: null,
    connSel: null, modelIn: null, modelList: null, title: null,
    thumbs: null, undoBar: null, status: null, slashBox: null, slashSel: 0,
    ctxWrap: null, ctxBtn: null, ctxTip: null, ctxPop: null, ctxOpen: false, footHint: null,
    open: false, config: null, configErr: '', chat: null, draft: [], run: null, lastRun: null,
    approvals: new Map(), booru: new Map(), paintQueued: false, openSet: new Set(), stick: false, models: {},
  };

  const chatQueue = (chat = ui.chat) => (chat ? (chat.queue ||= []) : []);
  const setChatQueue = (next, chat = ui.chat) => { if (chat) chat.queue = next; };

  // ---------- 存档 ----------

  const settings = () => doc.data.settings;
  const setSettings = (patch) => doc.state === 'ready' && doc.mutate((d) => Object.assign(d.settings, patch));

  function persistChat(chat) {
    if (doc.state !== 'ready' || !chat.messages.length) return;
    const copy = lite(chat);
    doc.mutate((d) => {
      d.chats = [copy, ...d.chats.filter((c) => c.id !== chat.id)].sort((a, b) => b.at - a.at).slice(0, MAX_CHATS);
      // 太大就从最旧的对话开始丢图片；如果单段超长对话自己超了，也从最旧消息起清理缩略图
      let size = JSON.stringify(d).length;
      for (let i = d.chats.length - 1; i >= 1 && size > DOC_SOFT_MAX; i--) {
        d.chats[i] = { ...d.chats[i], messages: d.chats[i].messages.map((m) => (m.images?.length ? { ...m, images: m.images.map((x) => ({ mime: x.mime, data: '' })) } : m)) };
        size = JSON.stringify(d).length;
      }
      if (size > DOC_SOFT_MAX && d.chats[0]) {
        const keepRecent = pickImages(d.chats[0].messages, Math.max(settings().imageContext || DEFAULT_IMAGE_CONTEXT, 8), true);
        d.chats[0] = {
          ...d.chats[0],
          messages: d.chats[0].messages.map((m) => (m.images?.length
            ? { ...m, images: m.images.map((x) => (keepRecent.has(x) ? x : { mime: x.mime, data: '' })) }
            : m)),
        };
      }
    });
  }

  function deleteChat(id) {
    doc.mutate((d) => { d.chats = d.chats.filter((c) => c.id !== id); });
    if (ui.chat?.id === id) newChat();
    else paintAll();
  }

  // ---------- 连接 ----------

  async function loadConfig() {
    try {
      ui.config = await api.agentConfig();
      ui.configErr = '';
    } catch (e) {
      ui.configErr = e.message;
    }
    paintBar();
    if (!ui.chat?.messages.length) paintList();
  }

  const conns = () => ui.config?.connections || [];
  function currentConn() {
    const list = conns();
    return list.find((c) => c.id === settings().conn) || list[0] || null;
  }
  const currentModel = (c = currentConn()) => (c ? settings().models[c.id] || c.model : '');
  const effortsOf = (c) => (c && ui.config?.presets?.[c.preset]?.efforts) || [];
  /** 这个连接选的思考强度；空 = 不传，用模型自己的默认 */
  const currentEffort = (c = currentConn()) => {
    const v = c ? settings().efforts?.[c.id] : '';
    return v && effortsOf(c).includes(v) ? v : '';
  };

  // ---------- 发给服务器的对话 ----------

  function wire(chat, vision = true) {
    return buildWiredMessages(chat, {
      vision,
      imageContext: settings().imageContext,
      budgetChars: MAX_HISTORY_CHARS,
    });
  }

  /** 中途停止时，没跑完的工具调用补一条结果，保证下次请求格式完整 */
  function closeDangling(chat) {
    const done = new Set(chat.messages.filter((m) => m.role === 'tool').map((m) => m.id));
    for (let i = 0; i < chat.messages.length; i++) {
      const m = chat.messages[i];
      if (m.role !== 'assistant' || !m.calls?.length) continue;
      const missing = m.calls.filter((c) => !done.has(c.id));
      if (!missing.length) continue;
      let j = i + 1;
      while (j < chat.messages.length && chat.messages[j].role === 'tool') j++;
      chat.messages.splice(j, 0, ...missing.map((c) => ({ role: 'tool', id: c.id, name: c.name, result: JSON.stringify({ error: '用户中止了，这个工具没有执行' }), error: true })));
      for (const c of missing) done.add(c.id);
    }
  }

  // ---------- 工具 ----------

  function guardEdit() {
    const run = ui.run;
    const now = JSON.stringify(deps.captureState());
    if (!run.known) throw new Error('先调用 inspect_creation 读取当前创作，再修改');
    if (run.known !== now) {
      run.known = null;
      throw new Error('用户刚在界面上改过参数，先重新调用 inspect_creation 看最新内容');
    }
  }
  function afterEdit() {
    ui.run.known = JSON.stringify(deps.captureState());
    ui.run.changed = true;
  }

  /** 用户启用的固定词：生图时自动加，不在 prompt 里，助手别把它们重复写进提示词 */
  function fixedWords() {
    const list = deps.library?.fixed?.() || [];
    return list.length ? { fixed_words: { note: '用户启用的固定词，生成时自动拼到 prompt / negative 的前面(prefix)或后面(suffix)，不在上面的 prompt 里，不要重复写进去', items: list } } : {};
  }

  function inspect() {
    const s = deps.getState();
    const m = N.modelById(s.modelId);
    const c = N.capsOf(m);
    ui.run.known = JSON.stringify(deps.captureState());
    const settingsOut = {
      width: s.width, height: s.height, steps: s.steps, scale: s.scale, sampler: s.sampler, cfg_rescale: s.cfgRescale,
      seed: s.seed === '' ? 'random' : Number(s.seed), n_samples: s.nSamples, uc_preset: s.ucPreset, quality_tags: s.quality,
    };
    if (c.noiseSchedule) settingsOut.noise_schedule = s.noiseSchedule;
    if (c.variety) settingsOut.variety = s.variety;
    if (c.transparency) settingsOut.transparent = s.transparent;
    return {
      model: { id: m.id, name: modelName(m.id) },
      capabilities: { ...c },
      assistant: {
        vision: settings().vision,
        generation_permission: settings().permission,
        creation_mode: settings().unlock ? '扩展创作模式（开启）' : '常规模式',
      },
      prompt: s.prompt,
      negative: s.negative,
      ...fixedWords(),
      characters: s.characters.map((x, i) => ({
        index: i, enabled: x.enabled !== false, prompt: x.prompt, negative: x.negative, ...(s.autoPosition ? {} : { x: x.x, y: x.y }),
      })),
      auto_position: s.autoPosition,
      settings: settingsOut,
      references: {
        base_image: s.base ? (s.base.mask ? '有（局部重绘，尺寸跟随底图，不能改）' : '有（图生图，尺寸跟随底图，不能改）') : '无',
        character_refs: c.charRef
          ? (s.base?.mask && !c.charRefInpainting && s.charRefs.some((r) => r.enabled !== false)
            ? `已设置 ${s.charRefs.filter((r) => r.enabled !== false).length} 张（当前模型在局部重绘中不支持精准参考，重绘时会自动跳过）`
            : s.charRefs.map((r) => ({
              name: r.name || r.fileName || undefined,
              enabled: r.enabled !== false,
              type: r.type || 'character&style',
              prefer_same_outfit: c.outfitRef && (r.type === 'character' || r.type === 'character&style')
                ? (r.preferSameOutfit ?? (r.type === 'character&style'))
                : undefined,
              strength: r.strength ?? 1,
              ...(c.charRefFidelity ? { fidelity: r.fidelity ?? 0.8 } : {}),
            })))
          : '当前模型不支持',
        vibes: c.vibe ? s.vibes.length : '当前模型不支持',
      },
      estimated_cost: deps.costInfo(s)?.text || '未知',
      limits: { max_characters: c.maxCharacters, max_pixels: N.MAX_PIXELS, common_sizes: N.SIZES.map((x) => `${x.label} ${x.w}x${x.h}`) },
    };
  }

  function editPrompt(a) {
    guardEdit();
    const s = deps.getState();
    const text = String(a.text ?? '');
    if (text.length > 8000) throw new Error('内容太长了');
    let cur;
    let ch = null;
    const field = a.field === 'negative' ? 'negative' : 'prompt';
    if (a.target === 'character') {
      ch = s.characters[a.index];
      if (!ch) throw new Error(`没有第 ${a.index} 个角色，现在共有 ${s.characters.length} 个（序号从 0 开始）`);
      cur = ch[field] || '';
    } else if (a.target === 'prompt' || a.target === 'negative') cur = s[a.target] || '';
    else throw new Error('target 只能是 prompt、negative、character');
    let next;
    if (a.mode === 'set') next = text;
    else if (a.mode === 'add') next = addTo(cur, text);
    else if (a.mode === 'remove') next = removeFrom(cur, text);
    else if (a.mode === 'replace') {
      if (!a.find || !cur.includes(a.find)) throw new Error('原文里找不到 find 指定的内容，先 inspect_creation 看看原文');
      next = cur.split(a.find).join(text);
    } else throw new Error('mode 只能是 add、remove、replace、set');
    if (next === cur) return { changed: false, value: cur };
    if (ch) deps.applyParams({ characters: s.characters.map((x) => (x === ch ? { ...x, [field]: next } : x)) });
    else deps.applyParams({ [a.target]: next });
    afterEdit();
    return { changed: true, value: next };
  }

  function editCharacters(a) {
    guardEdit();
    const s = deps.getState();
    const max = N.capsOf(N.modelById(s.modelId)).maxCharacters;
    const list = structuredClone(s.characters);
    const at = (i) => {
      if (!Number.isInteger(i) || !list[i]) throw new Error(`没有第 ${i} 个角色，现在共有 ${list.length} 个（序号从 0 开始）`);
      return list[i];
    };
    const fill = (ch) => {
      for (const k of ['prompt', 'negative']) if (a[k] != null) ch[k] = String(a[k]).slice(0, 8000);
      if (a.enabled != null) ch.enabled = !!a.enabled;
      if (a.x != null) ch.x = snap(a.x);
      if (a.y != null) ch.y = snap(a.y);
    };
    if (a.action === 'add') {
      if (list.length >= max) throw new Error(`当前模型最多 ${max} 个角色`);
      const ch = { id: uid(), enabled: true, prompt: '', negative: '', x: 0.5, y: 0.5 };
      fill(ch);
      list.push(ch);
    } else if (a.action === 'remove') list.splice(list.indexOf(at(a.index)), 1);
    else if (a.action === 'update') fill(at(a.index));
    else if (a.action === 'move') {
      const ch = at(a.index);
      if (!Number.isInteger(a.to) || a.to < 0 || a.to >= list.length) throw new Error('to 超出范围');
      list.splice(a.index, 1);
      list.splice(a.to, 0, ch);
    } else throw new Error('action 只能是 add、remove、update、move');
    deps.applyParams({ characters: list });
    afterEdit();
    return { characters: list.map((x, i) => ({ index: i, enabled: x.enabled !== false, prompt: x.prompt, negative: x.negative })) };
  }

  function setSettingsTool(a) {
    guardEdit();
    const s = deps.getState();
    const p = {};
    const errs = [];
    const modelId = a.model ?? s.modelId;
    if (!N.MODELS.some((m) => m.id === modelId)) errs.push('model 不对');
    const c = N.capsOf(N.modelById(modelId));
    if (a.model != null) p.modelId = a.model;
    if (a.width != null || a.height != null) {
      if (s.base) errs.push('当前用了底图（图生图/重绘），尺寸跟随底图，不能改');
      const w = Number(a.width ?? s.width);
      const hh = Number(a.height ?? s.height);
      if (!Number.isInteger(w) || !Number.isInteger(hh) || w % 64 || hh % 64 || w < 64 || hh < 64 || w * hh > N.MAX_PIXELS) {
        errs.push('宽高要是 64 的倍数，且宽×高不超过 3145728');
      } else Object.assign(p, { width: w, height: hh });
    }
    const range = (k, key, lo, hi, isInt) => {
      if (a[k] == null) return;
      const v = Number(a[k]);
      if (!Number.isFinite(v) || v < lo || v > hi || (isInt && !Number.isInteger(v))) errs.push(`${k} 要在 ${lo}~${hi} 之间`);
      else p[key] = isInt ? v : +v.toFixed(2);
    };
    range('steps', 'steps', 1, 50, true);
    range('scale', 'scale', 0, 10, false);
    range('cfg_rescale', 'cfgRescale', 0, 1, false);
    range('n_samples', 'nSamples', 1, 4, true);
    if (a.sampler != null) N.SAMPLERS.some((x) => x[0] === a.sampler) ? (p.sampler = a.sampler) : errs.push('sampler 不对');
    if (a.noise_schedule != null) {
      if (!c.noiseSchedule) errs.push('当前模型不能设噪声计划');
      else if (N.NOISE_SCHEDULES.includes(a.noise_schedule)) p.noiseSchedule = a.noise_schedule;
      else errs.push('noise_schedule 不对');
    }
    if (a.uc_preset != null) N.UC_PRESETS.some((x) => x.id === a.uc_preset) ? (p.ucPreset = a.uc_preset) : errs.push('uc_preset 不对');
    if (a.seed != null) {
      const v = String(a.seed).trim().toLowerCase();
      if (v === 'random' || v === '' || v === '-1') p.seed = '';
      else if (/^\d{1,10}$/.test(v) && Number(v) <= 4294967295) p.seed = String(Number(v));
      else errs.push('seed 要是 0~4294967295 的整数或 random');
    }
    const flag = (k, key, ok, why) => {
      if (a[k] == null) return;
      if (!ok && a[k]) errs.push(why);
      else p[key] = !!a[k];
    };
    flag('quality_tags', 'quality', true);
    flag('auto_position', 'autoPosition', true);
    flag('variety', 'variety', c.variety, 'Variety+ 只有 V4.5 支持');
    flag('transparent', 'transparent', c.transparency, '透明背景只有 V5 支持');
    if (errs.length) throw new Error(errs.join('；'));
    if (!Object.keys(p).length) return { changed: false };
    deps.applyParams(p);
    afterEdit();
    return { changed: true, now: inspect().settings, model: modelName(deps.getState().modelId) };
  }

  async function searchTags(a) {
    const q = String(a.query || '').trim();
    if (!q) throw new Error('query 不能为空');
    const cat = a.category ? TAG_CATS[a.category] : undefined;
    const r = await api.tagSearch(q, cat, clamp(Number(a.limit) || 15, 1, 40));
    return { items: (r.items || []).map((x) => ({ tag: x.name.replace(/_/g, ' '), category: CAT_NAMES[x.cat] || x.cat, cn: x.cn || undefined, count: x.count })) };
  }

  async function lookupTags(a) {
    const names = (Array.isArray(a.names) ? a.names : []).map((x) => String(x).trim().toLowerCase().replace(/ /g, '_')).filter(Boolean).slice(0, 60);
    if (!names.length) throw new Error('names 不能为空');
    const r = await api.tagLookup(names);
    const found = [];
    const missing = [];
    for (const n of names) {
      const x = r[n];
      if (x) found.push({ tag: n.replace(/_/g, ' '), category: CAT_NAMES[x.cat] || x.cat, cn: x.cn || undefined, count: x.count });
      else missing.push(n.replace(/_/g, ' '));
    }
    return { found, missing };
  }

  async function searchBooru(a) {
    const src = a.source === 'safebooru' ? 'safebooru' : 'danbooru';
    const rating = String(a.rating || 'g,s').split(',').map((x) => x.trim()).filter((x) => 'gsqe'.includes(x) && x).join(',') || 'g,s';
    const r = await api.booruPosts({ src, tags: String(a.tags || '').trim(), mode: a.mode || 'latest', rating, page: clamp(Number(a.page) || 1, 1, 100) });
    const items = (r.items || []).slice(0, 20);
    for (const x of items) ui.booru.set(`${x.src}:${x.id}`, x);
    return {
      items: items.map((x) => ({
        id: `${x.src}:${x.id}`, rating: x.rating, size: x.width ? `${x.width}x${x.height}` : undefined,
        artist: x.tags?.artist?.slice(0, 3), character: x.tags?.character?.slice(0, 5), copyright: x.tags?.copyright?.slice(0, 3),
        general: x.tags?.general?.slice(0, 40),
      })),
    };
  }

  function listResults(a) {
    const n = clamp(Number(a.limit) || 10, 1, 30);
    return {
      items: deps.getHistory().slice(0, n).map((r) => ({
        id: r.id, time: new Date(r.created).toLocaleString('zh-CN', { hour12: false }), kind: r.tool || r.kind, size: `${r.width}x${r.height}`,
        seed: r.params?.seed, model: r.params?.modelId ? modelName(r.params.modelId) : undefined,
        prompt: (r.params?.prompt || '').slice(0, 200) || undefined, characters: r.params?.characters?.length || undefined,
      })),
    };
  }

  async function viewImage(a, _chat) {
    const s = settings();
    if (!s.vision || s.imageContext === 0) throw new Error('用户关闭了看图或把图片上下文设为 0，不能看图');
    let blob;
    let info;
    if (a.source === 'result') {
      const r = deps.getHistory().find((x) => x.id === a.id);
      if (!r) throw new Error('历史里没有这张图，先用 list_results 看看');
      blob = r.blob;
      info = { id: r.id, size: `${r.width}x${r.height}`, seed: r.params?.seed };
    } else if (a.source === 'booru') {
      const x = ui.booru.get(String(a.id));
      if (!x) throw new Error('没有这张图，id 要来自本次对话里 search_booru 的结果');
      blob = await api.booruImage(x.sample || x.file);
      info = { id: a.id, size: x.width ? `${x.width}x${x.height}` : undefined };
    } else throw new Error('source 只能是 result 或 booru');
    const img = await makeImage(blob);
    return { result: { ok: true, ...info, note: `图片附在后面（当前模型最多查看最近 ${s.imageContext} 张图）` }, images: [img] };
  }

  async function generateImage(a, call, signal) {
    const perm = settings().permission;
    if (perm === 'deny') throw new Error('用户在助手设置里关闭了出图，请让用户自己点「生成」');
    const frozen = deps.freezeState();
    const problem = deps.generateProblem(frozen);
    if (problem) throw new Error(problem);
    // batch：把 scenes 里每段提示词各入队一次，队列按顺序出图，不占当前画布。
    if (a.plan === 'batch' && Array.isArray(a.scenes) && a.scenes.length) {
      return batchGenerate(a, call, frozen, signal);
    }
    const cost = deps.costInfo(frozen);
    let ok;
    if (perm === 'auto') ok = 'auto';
    else ok = await askApproval(call, frozen, cost, signal);
    if (ok === 'guided') return { approved: false, guided: true, message: '用户发来了新的引导指示，暂停这次出图，请先按用户接下来的新指示调整。' };
    if (ok === 'timeout') return { approved: false, message: '用户 5 分钟内没有批准，这次没有出图。不要重复请求，等用户回复。' };
    if (!ok) return { approved: false, message: '用户拒绝了，这次没有出图。不要重复请求，问问用户想怎么调整。' };
    ui.run.gens++;
    const recs = await deps.agentGenerate(frozen);
    const plan = a.plan === 'sequential' ? 'sequential' : undefined;
    return {
      approved: true, generated: recs.length, plan,
      results: recs.map((r) => ({ id: r.id, seed: r.params?.seed })),
      hint: [
        settings().vision && settings().imageContext > 0 ? '图已存进生成历史。要评价效果，先用 view_image(source=result) 看图。' : '图已存进生成历史。用户关闭了看图，你看不到图，不要评价画面，让用户自己看。',
        plan ? '这一张出来之后，先看结果再决定下一张怎么改写，别把剩下几张一次性堆给用户。' : '',
      ].filter(Boolean).join(' '),
    };
  }

  /** batch：每段提示词各自入队一张，队列依次跑完。 */
  async function batchGenerate(a, call, frozen, signal) {
    const scenes = a.scenes
      .filter((s) => typeof s === 'string' && s.trim())
      .slice(0, 12);
    if (!scenes.length) throw new Error('scenes 是空的，至少给一段提示词');
    const states = scenes.map((text) => ({ ...structuredClone(frozen), prompt: text.trim() }));
    const problems = states.map((st) => deps.generateProblem(st)).filter(Boolean);
    if (problems.length) throw new Error(`有场景参数不对：${problems[0]}`);
    const cost = deps.costInfo(states[0]);
    const total = cost?.anlas ? cost.anlas * states.length : null;
    const ok = settings().permission === 'auto'
      ? 'auto'
      : await askApproval(call, states[0], {
        ...cost,
        text: total ? `共 ${states.length} 张，预计 ${total} Anlas` : `共 ${states.length} 张`,
        anlas: total ?? cost?.anlas ?? 0,
      }, signal, {
        title: `助手想批量出 ${states.length} 张图`,
        scenes,
      });
    if (ok === 'guided') return { approved: false, guided: true, message: '用户发来了新的引导指示，暂停这批出图，请先按用户接下来的新指示调整。' };
    if (ok === 'timeout') return { approved: false, message: '用户 5 分钟内没有批准，这批没有入队。' };
    if (!ok) return { approved: false, message: '用户拒绝了，这批没有入队。问问用户想改哪一段提示词。' };
    ui.run.gens++;
    const added = deps.enqueueBatch ? deps.enqueueBatch(states) : 0;
    if (!added) throw new Error('入队失败，可能参数有问题');
    return {
      approved: true, generated: 0, queued: added,
      hint: `已把 ${added} 个任务放进批量队列，会按顺序一张张出，用户可以在队列里暂停、调整顺序或取消。这一轮不要重复调用 generate_image。`,
    };
  }

  function askApproval(call, frozen, cost, signal, extra = {}) {
    return new Promise((resolve) => {
      const done = (v) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        ui.approvals.delete(call.id);
        paintList();
        resolve(v);
      };
      const onAbort = () => done(false);
      const timer = setTimeout(() => done('timeout'), APPROVAL_MS);
      signal.addEventListener('abort', onAbort);
      ui.approvals.set(call.id, { frozen, cost, done, until: Date.now() + APPROVAL_MS, ...extra });
      paintList();
      if (!ui.open) toast('助手想出图，打开助手面板批准', 'info', 6000);
    });
  }

  const TOOLS = {
    inspect_creation: () => inspect(),
    edit_prompt: (a) => editPrompt(a),
    edit_characters: (a) => editCharacters(a),
    set_generation_settings: (a) => setSettingsTool(a),
    search_tags: (a) => searchTags(a),
    lookup_tags: (a) => lookupTags(a),
    search_library: (a) => deps.library.search(String(a.query || ''), 30),
    save_to_library: (a) => deps.library.favorite(a.text, a.category || ''),
    list_snapshots: (a) => ({ items: deps.library.snapshots(clamp(Number(a.limit) || 20, 1, 50)) }),
    save_snapshot: (a) => deps.library.saveSnapshot(a.name),
    apply_snapshot: (a) => {
      guardEdit();
      const r = deps.library.restoreSnapshot(String(a.id));
      afterEdit();
      return r;
    },
    search_booru: (a) => searchBooru(a),
    list_results: (a) => listResults(a),
    view_image: (a, ctx) => viewImage(a, ctx.chat),
    generate_image: (a, ctx) => generateImage(a, ctx.call, ctx.signal),
    ...(deps.comic ? {
      inspect_comic: () => deps.comic.inspect(),
      edit_comic_layout: (a) => deps.comic.editLayout(a),
      edit_comic_panels: async (a) => {
        const res = await deps.comic.editPanels(a);
        const s = settings();
        if (a.return_preview && s.vision && s.imageContext > 0) {
          const { blob } = await deps.comic.previewPage({ page_index: res.page_index, show_panel_numbers: true });
          return { result: { ...res, preview_attached: true }, images: [await makeImage(blob)] };
        }
        return res;
      },
      edit_comic_bubbles: async (a) => {
        const res = deps.comic.editBubbles(a);
        const s = settings();
        if (a.return_preview && s.vision && s.imageContext > 0) {
          const { blob } = await deps.comic.previewPage({ page_index: res.page_index, show_panel_numbers: true });
          return { result: { ...res, preview_attached: true }, images: [await makeImage(blob)] };
        }
        return res;
      },
      preview_comic_page: async (a) => {
        const s = settings();
        if (!s.vision || s.imageContext === 0) throw new Error('用户关闭了看图或把图片上下文设为 0，不能预览漫画图');
        const { blob, info } = await deps.comic.previewPage(a);
        const img = await makeImage(blob);
        return { result: { ok: true, ...info }, images: [img] };
      },
    } : {}),
    ...skills.run,
  };

  function activeTools(s) {
    const visionOn = s.vision && s.imageContext > 0;
    const comicDefs = deps.comic ? COMIC_TOOL_DEFS.filter((t) => visionOn || t.name !== 'preview_comic_page') : [];
    return availableTools([...TOOL_DEFS, ...comicDefs, ...skills.tools()], { ...s, vision: visionOn });
  }

  async function runTool(call, chat, signal) {
    const fn = TOOLS[call.name];
    try {
      if (!fn) throw new Error(`没有 ${call.name} 这个工具`);
      if (call.args?._invalid != null) throw new Error('参数不是合法的 JSON，请重新调用');
      const r = await fn(call.args || {}, { call, chat, signal });
      if (r && r.images) return { result: capText(JSON.stringify(r.result)), images: r.images };
      return { result: capText(JSON.stringify(r ?? { ok: true }), call.name === 'read_skill' ? 60000 : TOOL_TEXT_MAX) };
    } catch (e) {
      if (signal.aborted) throw Object.assign(new Error('已停止'), { name: 'AbortError' });
      return { result: JSON.stringify({ error: e.message || String(e) }), error: true };
    }
  }

  // ---------- 上下文统计与自动压缩 ----------

  function ctxStats(chat = ui.chat) {
    const s = settings();
    const c = currentConn();
    const prompt = buildSystemPrompt({
      preamble: s.preamble, system: s.system, unlock: s.unlock,
      vision: s.vision && s.imageContext > 0, permission: s.permission, skillCatalog: skills.catalogText(),
    });
    const tools = activeTools(s);
    const baseTokens = estimateTextTokens(prompt.system) + estimateTextTokens(JSON.stringify(tools)) + 400;
    return computeContextStats(chat, {
      model: currentModel(c),
      vision: s.vision,
      imageContext: s.imageContext,
      contextLimit: s.contextLimit,
      autoCompact: s.autoCompact,
      compactThreshold: s.compactThreshold,
      baseTokens,
    });
  }

  function compactTranscript(chat, cut) {
    const start = clamp(chat.compactedUpTo || 0, 0, cut);
    const lines = [];
    if (chat.summary) lines.push(`[已有前期摘要]\n${chat.summary}\n`);
    for (const m of chat.messages.slice(start, cut)) {
      if (m.role === 'note') continue;
      if (m.role === 'user') {
        const imgs = (m.images || []).length ? ` [附 ${m.images.length} 张图]` : '';
        lines.push(`用户：${(m.text || '').slice(0, 1500)}${imgs}`);
      } else if (m.role === 'assistant') {
        const calls = (m.calls || []).map((c) => `${c.name}(${JSON.stringify(c.args || {}).slice(0, 260)})`).join(', ');
        const body = (m.text || '').slice(0, 1500);
        if (body || calls) lines.push(`助手：${body}${calls ? ` [调用工具: ${calls}]` : ''}`);
      } else if (m.role === 'tool') {
        const imgs = (m.images || []).length ? ` [返回 ${m.images.length} 张图]` : '';
        lines.push(`工具(${m.name})：${(m.result || '').slice(0, 600)}${imgs}`);
      }
    }
    const raw = lines.join('\n');
    return raw.length > 48000 ? `${raw.slice(0, 48000)}\n…（中间过长部分已截断）` : raw;
  }

  async function compactChat(chat, signal, { manual = false } = {}) {
    const c = currentConn();
    if (!c) {
      if (manual) toast('先添加一个大模型连接', 'error');
      return false;
    }
    const cut = selectCompactBoundary(chat.messages, chat.compactedUpTo || 0, manual ? 2 : 6);
    if (cut == null) {
      if (manual) toast('当前对话还很短，不需要压缩', 'info');
      return false;
    }
    const s = settings();
    const transcript = compactTranscript(chat, cut);
    const res = await api.agentChat({
      conn: c.id,
      model: currentModel(c),
      unlock: s.unlock,
      system: '你是对话上下文压缩助手。请把用户与生图助手的历史对话提炼成精炼、高信息密度的中文摘要，供后续继续创作使用。务必保留：1) 用户目标、偏好、禁忌与当前进展；2) 角色设定、外貌/服装/场景/画风约定；3) 关键提示词决定、已出图结果 ID 与用户反馈；4) 未完成的计划或待办。不要废话，控制在 800 字以内。',
      messages: [{ role: 'user', text: `请压缩整理以下对话片段：\n\n${transcript}`, images: [] }],
      tools: [],
    }, signal);
    let summary = '';
    for await (const ev of readSse(res)) {
      if (ev.t === 'text') summary += ev.d;
      else if (ev.t === 'error') throw new Error(ev.message || '压缩上下文失败');
    }
    summary = summary.trim();
    if (!summary) return false;
    chat.summary = summary;
    chat.compactedUpTo = cut;
    chat.usage = null;
    chat.at = Date.now();
    persistChat(chat);
    paintList();
    paintCtx();
    return true;
  }

  async function manualCompact() {
    if (ui.run || !ui.chat) return;
    const ctl = new AbortController();
    const run = { ctl, chat: ui.chat, before: deps.captureState(), changed: false, gens: 0, known: null, compacting: true };
    ui.run = run;
    ui.ctxOpen = false;
    paintAll();
    try {
      const ok = await compactChat(ui.chat, ctl.signal, { manual: true });
      if (ok) toast('上下文已压缩，界面历史完整保留', 'ok');
    } catch (e) {
      if (e.name !== 'AbortError') toast(`压缩失败：${e.message || e}`, 'error', 5000);
    } finally {
      if (ui.run === run) {
        ui.run = null;
        paintAll();
      }
    }
  }

  // ---------- 对话循环 ----------

  async function streamOnce(chat, msg, signal) {
    const c = currentConn();
    const s = settings();
    const vision = s.vision && s.imageContext > 0;
    const prompt = buildSystemPrompt({ preamble: s.preamble, system: s.system, unlock: s.unlock, vision, permission: s.permission, skillCatalog: skills.catalogText() });
    const res = await api.agentChat({
      conn: c.id, model: currentModel(c), effort: currentEffort(c) || undefined,
      chat_id: chat.id,
      unlock: prompt.unlock,
      system: prompt.system,
      messages: wire(chat, s.vision),
      tools: activeTools(s),
    }, signal);
    let finished = false;
    for await (const ev of readSse(res)) {
      if (ev.t === 'text') msg.text += ev.d;
      else if (ev.t === 'think') msg.reasoning += ev.d;
      else if (ev.t === 'sig') msg.sig = ev.d;
      else if (ev.t === 'tool') {
        let args = ev.args;
        if (typeof args === 'string') { try { args = JSON.parse(args || '{}'); } catch { args = { _invalid: args }; } }
        msg.calls.push({ id: ev.id || `call_${uid()}`, name: String(ev.name || ''), args: args && typeof args === 'object' ? args : {}, ...(ev.sig ? { sig: ev.sig } : {}) });
      } else if (ev.t === 'error') throw new Error(ev.message || '大模型出错了');
      else if (ev.t === 'done') {
        finished = true;
        if (ev.finish === 'length' || ev.finish === 'MAX_TOKENS') msg.cut = true;
        if (ev.usage && typeof ev.usage.in === 'number' && ev.usage.in > 0) {
          chat.usage = {
            in: ev.usage.in,
            out: ev.usage.out || 0,
            msgLen: chat.messages.length,
            compactedUpTo: chat.compactedUpTo || 0,
            maxImages: s.imageContext,
            vision: s.vision,
          };
          paintCtx();
        }
      }
      paintSoon();
    }
    if (!finished && !signal.aborted) throw new Error('回答中途断了，可以再发一次');
  }

  /** 把当前对话队列里的「引导」消息（严格排在 tool 结果之后）写入 chat.messages */
  function flushGuides(chat, remainingCalls = []) {
    const qList = chatQueue(chat);
    if (!hasGuides(qList)) return 0;
    const { ready, rest } = takeGuides(qList);
    setChatQueue(rest, chat);
    const appended = buildGuideInterruptMessages(remainingCalls, ready);
    if (appended.length) {
      chat.messages.push(...appended);
      chat.at = Date.now();
      const lastUser = [...appended].reverse().find((m) => m.role === 'user');
      if (lastUser && !chat.title) chat.title = (lastUser.text || '图片').slice(0, 40);
    }
    paintList();
    paintQueueTray();
    paintCtx();
    return ready.length;
  }

  async function runLoop(chat) {
    const ctl = new AbortController();
    const run = {
      ctl, chat, before: deps.captureState(), changed: false, gens: 0, known: null,
      stepCtl: null, guidedAbort: false, userStopped: false, failed: false, compacting: false, compactedThisRun: false,
    };
    ui.run = run;
    ui.lastRun = null;
    paintAll();
    try {
      for (let step = 0; ; step++) {
        // 自动压缩检查：达到用户设定的阈值时，在发起本轮请求前静默摘要更早对话
        if (!run.compactedThisRun && ctxStats(chat).shouldCompact) {
          run.compacting = true;
          paintList();
          try {
            const did = await compactChat(chat, ctl.signal);
            if (did) run.compactedThisRun = true;
          } catch (ce) {
            if (ctl.signal.aborted) throw ce;
            console.warn('auto compact skipped:', ce);
          } finally {
            run.compacting = false;
            paintList();
          }
        }

        const msg = { role: 'assistant', text: '', reasoning: '', calls: [] };
        chat.messages.push(msg);
        paintList();
        const stepCtl = new AbortController();
        const onOuterAbort = () => stepCtl.abort();
        ctl.signal.addEventListener('abort', onOuterAbort, { once: true });
        run.stepCtl = stepCtl;
        run.guidedAbort = false;
        let guidedMidStream = false;
        try {
          await streamOnce(chat, msg, stepCtl.signal);
        } catch (e) {
          if (e.name === 'AbortError' && run.guidedAbort && !ctl.signal.aborted) {
            guidedMidStream = true;
          } else {
            throw e;
          }
        } finally {
          ctl.signal.removeEventListener('abort', onOuterAbort);
          run.stepCtl = null;
          run.guidedAbort = false;
          if (!msg.text && !msg.reasoning && !msg.calls.length) chat.messages.splice(chat.messages.indexOf(msg), 1);
          else if (guidedMidStream) msg.interrupted = true;
          chat.at = Date.now();
          paintList();
          paintCtx();
        }

        // 流式输出中被用户点击「引导」打断：先补齐任何部分产生的 tool_call 取消结果，再追加用户引导消息并立即进入下一轮
        if (guidedMidStream) {
          flushGuides(chat, msg.calls);
          persistChat(chat);
          continue;
        }

        if (!msg.calls.length) {
          // 刚好在流结束瞬间有引导消息：直接接着跑，不要退出循环
          if (flushGuides(chat)) {
            persistChat(chat);
            continue;
          }
          break;
        }

        let interrupted = false;
        for (let ci = 0; ci < msg.calls.length; ci++) {
          const call = msg.calls[ci];
          // 每个工具开跑前先看一眼：若有引导消息，先补齐剩余未执行工具的取消结果，再追加用户引导消息
          if (hasGuides(chatQueue(chat))) {
            flushGuides(chat, msg.calls.slice(ci));
            interrupted = true;
            break;
          }
          const out = await runTool(call, chat, ctl.signal);
          chat.messages.push({ role: 'tool', id: call.id, name: call.name, ...out });
          paintList();
          paintCtx();
          // 工具跑完（比如审批被引导取消）后立刻检查是否已有引导，避免再执行后续工具
          if (ci + 1 < msg.calls.length && hasGuides(chatQueue(chat))) {
            flushGuides(chat, msg.calls.slice(ci + 1));
            interrupted = true;
            break;
          }
        }
        // 所有工具执行完后兜底检查引导消息（此时所有 tool_call 都已有结果，可直接追加 user 引导）
        if (!interrupted && hasGuides(chatQueue(chat))) flushGuides(chat);
        persistChat(chat);
      }
    } catch (e) {
      if (e.name === 'AbortError' || ctl.signal.aborted) {
        run.userStopped = true;
        chat.messages.push({ role: 'note', text: '已停止' });
      } else {
        run.failed = true;
        chat.messages.push({ role: 'note', text: e.message || String(e), error: true });
      }
    } finally {
      if (ui.run !== run) return; // 期间退出登录或换了人：旧对话不再保存
      for (const a of ui.approvals.values()) a.done(false);
      closeDangling(chat);
      if (run.changed) {
        const after = deps.captureState();
        if (JSON.stringify(after) !== JSON.stringify(run.before)) ui.lastRun = { chatId: chat.id, before: run.before, after };
      }
      ui.run = null;
      chat.at = Date.now();
      persistChat(chat);
      paintAll();
      loadConfig(); // 刷新共享连接的今日用量
      // 只有正常结束这一轮时才自动续发队列；用户主动点停止或出错时保留队列卡片由用户决定
      if (!run.userStopped && !run.failed && chatQueue(chat).length) {
        setTimeout(() => { void drainQueue(chat); }, 250);
      }
    }
  }

  /** 这一轮结束后，把剩下的排队消息接着发出去（可指定单条 id 手动触发）。 */
  async function drainQueue(chat = ui.chat, onlyId = null) {
    if (ui.run || !chat || chat !== ui.chat) return;
    const c = currentConn();
    if (!c || doc.state !== 'ready') return;
    const list = chatQueue(chat);
    let next = null;
    if (onlyId) {
      const idx = list.findIndex((x) => x.id === onlyId);
      if (idx >= 0) next = list.splice(idx, 1)[0];
    } else {
      while (list.length) {
        const head = list.shift();
        if (head.text || head.images?.length) { next = head; break; }
      }
    }
    paintQueueTray();
    if (!next || (!next.text && !next.images?.length)) return;
    chat.messages.push({
      role: 'user',
      text: next.text || '',
      ...(next.skill ? { skill: next.skill } : {}),
      images: next.images || [],
    });
    chat.title ||= (next.text || '图片').slice(0, 40);
    chat.conn = c.id;
    chat.model = currentModel(c);
    chat.at = Date.now();
    ui.stick = true;
    persistChat(chat);
    paintList();
    paintCtx();
    await runLoop(chat);
  }

  /** Claude Code 风格：把队列中的某条（默认最新一条）拉回输入框重新编辑 */
  function recallQueued(id = null) {
    const list = chatQueue();
    if (!list.length) return false;
    const idx = id ? list.findIndex((x) => x.id === id) : list.length - 1;
    if (idx < 0) return false;
    const [q] = list.splice(idx, 1);
    const recalled = q.skill ? `/${q.skill.name}${q.text ? ` ${q.text}` : ''}` : (q.text || '');
    ui.ta.value = ui.ta.value.trim() ? `${ui.ta.value.trimEnd()}\n${recalled}` : recalled;
    if (q.images?.length) {
      const room = Math.max(0, MAX_MSG_IMAGES - ui.draft.length);
      if (room > 0) ui.draft.push(...q.images.slice(0, room));
    }
    paintQueueTray();
    paintThumbs();
    autoGrow();
    ui.ta.focus();
    ui.ta.setSelectionRange(ui.ta.value.length, ui.ta.value.length);
    return true;
  }

  /** 触发「引导」：只改模式并通知当前运行态在安全点/流式中断点生效，绝不直接篡改正在运行的 chat.messages */
  function triggerGuide(q) {
    q.mode = 'guide';
    paintQueueTray();
    if (!ui.run || ui.run.chat !== ui.chat) return;
    // 1. 正在等用户批准出图：立即取消审批让工具返回 guided，紧接着自动注入引导
    if (ui.approvals.size) {
      for (const a of [...ui.approvals.values()]) a.done('guided');
      return;
    }
    // 2. 正在流式生成文字/思考：立即打断当前这一步流式响应，保留已有文本并携带引导重跑
    if (ui.run.stepCtl) {
      ui.run.guidedAbort = true;
      ui.run.stepCtl.abort();
    }
    // 3. 正在执行常规短工具：等当前工具返回（通常 <1s）后立刻在检查点取消剩余工具并注入引导
  }

  function stopRun() {
    if (!ui.run) return;
    ui.run.userStopped = true;
    ui.run.ctl.abort();
  }

  async function send(mode = 'queue') {
    const text = ui.ta.value.trim();
    if (!text && !ui.draft.length) return;
    const picked = skills.slash(text);
    if (!picked && /^\/\S+$/.test(text)) {
      toast(`没有启用叫「${text.slice(1)}」的技能`, 'error');
      return;
    }
    // 助手还在跑的时候：入队停靠在输入框上方的队列栏（Enter 排队，Ctrl+Enter 或点「插队」立刻引导）
    if (ui.run) {
      const chat = ui.run.chat;
      const item = {
        id: uid(),
        text: picked ? picked.rest : text,
        ...(picked ? { skill: picked.skill } : {}),
        images: ui.draft.splice(0),
        mode: mode === 'guide' ? 'guide' : 'queue',
        at: Date.now(),
      };
      chatQueue(chat).push(item);
      ui.ta.value = '';
      hideSlash();
      autoGrow();
      paintThumbs();
      if (item.mode === 'guide') triggerGuide(item);
      else paintQueueTray();
      return;
    }
    const c = currentConn();
    if (!c) {
      toast('先添加一个大模型连接', 'error');
      openSettings();
      return;
    }
    if (doc.state !== 'ready') {
      toast(doc.state === 'error' ? `对话记录没能载入：${doc.failed}` : '还在载入对话记录，稍等一下', 'error');
      if (doc.state === 'error') doc.load();
      return;
    }
    const chat = ui.chat;
    chat.messages.push(picked ? { role: 'user', text: picked.rest, skill: picked.skill, images: ui.draft.splice(0) } : { role: 'user', text, images: ui.draft.splice(0) });
    chat.title ||= (text || '图片').slice(0, 40);
    hideSlash();
    chat.conn = c.id;
    chat.model = currentModel(c);
    chat.at = Date.now();
    ui.ta.value = '';
    ui.stick = true;
    autoGrow();
    paintThumbs();
    persistChat(chat);
    paintCtx();
    await runLoop(chat);
  }

  function undoLast() {
    const r = ui.lastRun;
    if (!r) return;
    if (JSON.stringify(deps.captureState()) !== JSON.stringify(r.after)) {
      ui.lastRun = null;
      paintUndo();
      toast('你之后又改过参数，不能整轮撤销了；可以用提示词框的撤销', 'error', 5000);
      return;
    }
    deps.applyParams(r.before);
    ui.lastRun = null;
    paintUndo();
    toast('已撤销这轮助手的修改', 'ok');
  }

  // ---------- 图片附件 ----------

  async function addFiles(files) {
    const imgs = [...files].filter((f) => /^image\//.test(f.type));
    if (!imgs.length) return;
    if (!settings().vision) {
      toast('已关闭看图，图片不会发给模型。要发图先在助手设置里打开', 'error');
      return;
    }
    const room = MAX_MSG_IMAGES - ui.draft.length;
    if (room <= 0) {
      toast(`一条消息最多 ${MAX_MSG_IMAGES} 张图`, 'error');
      return;
    }
    if (imgs.length > room) toast(`一条消息最多 ${MAX_MSG_IMAGES} 张图，多的没加`, 'error');
    for (const f of imgs.slice(0, room)) {
      try {
        ui.draft.push(await makeImage(f));
      } catch {
        toast('这张图读不出来', 'error');
      }
    }
    paintThumbs();
  }

  function pickFiles() {
    const inp = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', multiple: true });
    inp.addEventListener('change', () => addFiles(inp.files));
    inp.click();
  }

  // ---------- 界面 ----------

  function build() {
    ui.title = h('span', { class: 'ag-title' });
    ui.status = h('span', { class: 'ag-status faint small' });
    ui.connSel = h('select', { class: 'mini-select ag-conn', title: '大模型连接', onchange: () => { setSettings({ conn: ui.connSel.value }); paintBar(); } });
    ui.modelList = h('datalist', { id: 'ag-models' });
    ui.modelIn = h('input', {
      class: 'ag-model', list: 'ag-models', placeholder: '模型', spellcheck: 'false', title: '模型名，可以从列表选，也可以手填',
      onchange: () => {
        const c = currentConn();
        if (!c) return;
        const v = ui.modelIn.value.trim();
        setSettings({ models: { ...settings().models, [c.id]: v && v !== c.model ? v : undefined } });
        paintBar();
      },
    });
    ui.effortSel = h('select', {
      class: 'mini-select ag-effort', title: '思考强度：默认就是不传，用模型自己的设置',
      onchange: () => {
        const c = currentConn();
        if (!c) return;
        setSettings({ efforts: { ...settings().efforts, [c.id]: ui.effortSel.value || undefined } });
      },
    });
    ui.list = h('div', { class: 'ag-list' });
    ui.thumbs = h('div', { class: 'ag-thumbs' });
    ui.undoBar = h('div', { class: 'ag-undo', hidden: true });
    ui.ta = h('textarea', {
      class: 'ag-input', rows: 1, placeholder: '想要什么画面？或让助手改提示词…', title: 'Enter 发送，Shift+Enter 换行，可以粘贴图片',
      oninput: () => { autoGrow(); paintSlash(); },
      onkeydown: (e) => {
        e.stopPropagation();
        const sug = ui.slashBox && !ui.slashBox.hidden ? [...ui.slashBox.children] : [];
        if (sug.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
          e.preventDefault();
          ui.slashSel = (ui.slashSel + (e.key === 'ArrowDown' ? 1 : -1) + sug.length) % sug.length;
          sug.forEach((b, i) => b.classList.toggle('on', i === ui.slashSel));
        } else if (sug.length && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.isComposing))) {
          e.preventDefault();
          sug[ui.slashSel].click();
        } else if (sug.length && e.key === 'Escape') {
          hideSlash();
        } else if (e.key === 'ArrowUp' && !ui.ta.value && !ui.draft.length && chatQueue().length) {
          e.preventDefault();
          recallQueued();
        } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing && ui.run) {
          e.preventDefault();
          send('guide');
        } else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          send('queue');
        } else if (e.key === 'Escape') {
          if (ui.ctxOpen) { ui.ctxOpen = false; paintCtxPop(); }
          else close();
        }
      },
      onpaste: (e) => {
        const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
        e.stopPropagation();
        if (files.length) {
          e.preventDefault();
          addFiles(files);
        }
      },
    });
    ui.sendBtn = h('button', { class: 'icon-btn ag-send', type: 'button', onclick: () => send('queue') }, icon('send', 16));
    ui.stopBtn = h('button', { class: 'icon-btn ag-stop', type: 'button', hidden: true, title: '停止当前生成（保留待发队列）', onclick: () => stopRun() }, icon('stop', 15));
    ui.qTray = h('div', { class: 'ag-qtray', hidden: true });
    ui.slashBox = h('div', { class: 'ag-slash', hidden: true });
    ui.ctxTip = h('div', { class: 'ag-ctx-tip' });
    ui.ctxPop = h('div', { class: 'ag-ctx-pop', hidden: true });
    ui.ctxBtn = h('button', {
      class: 'ag-ctx-btn', type: 'button', 'aria-label': '上下文窗口与图片上下文设置',
      onclick: (e) => { e.stopPropagation(); ui.ctxOpen = !ui.ctxOpen; paintCtxPop(); },
    });
    ui.ctxWrap = h('div', { class: 'ag-ctx-wrap' }, ui.ctxBtn, ui.ctxTip, ui.ctxPop);
    ui.footHint = h('span', { class: 'ag-foot-hint faint small' });
    ui.modelPickBtn = h('button', {
      class: 'icon-btn ag-model-dd', type: 'button', title: '从已知模型列表选择（手机端同样可用）',
      onclick: (e) => {
        const c = currentConn();
        if (!c) return;
        const preset = ui.config?.presets?.[c.preset];
        const known = [...new Set([...(preset?.models || []), ...(ui.models?.[c.id] || [])])];
        const cur = currentModel(c);
        if (!known.length) {
          void fetchModels(e.currentTarget);
          return;
        }
        const items = known.map((m) => ({
          label: `${m === cur ? '● ' : ''}${m}`,
          run: () => {
            ui.modelIn.value = m;
            setSettings({ models: { ...settings().models, [c.id]: m && m !== c.model ? m : undefined } });
            paintBar();
          },
        }));
        items.push({ label: '↻ 从服务商刷新模型列表…', run: () => void fetchModels(e.currentTarget) });
        deps.openMenu(e.currentTarget, items);
      },
    }, icon('down', 13));
    const root = h('aside', { class: 'agent-panel', hidden: true, 'aria-label': '生图助手' },
      h('div', { class: 'ag-head' },
        icon('sparkles', 16), ui.title, ui.status,
        h('div', { class: 'ag-head-btns' },
          h('button', { class: 'icon-btn', type: 'button', title: '历史对话', onclick: (e) => chatsMenu(e.currentTarget) }, icon('list')),
          h('button', { class: 'icon-btn', type: 'button', title: '新对话', onclick: () => !ui.run && newChat() }, icon('plus')),
          h('button', { class: 'icon-btn', type: 'button', title: '助手设置', onclick: () => openSettings() }, icon('sliders')),
          h('button', { class: 'icon-btn', type: 'button', title: '关闭', onclick: () => close() }, icon('x')))),
      h('div', { class: 'ag-bar' },
        ui.connSel,
        h('div', { class: 'ag-model-box' }, ui.modelIn, ui.modelPickBtn),
        ui.modelList,
        ui.effortSel,
        h('button', { class: 'icon-btn ag-fetch-btn', type: 'button', title: '获取并选择模型列表', onclick: (e) => fetchModels(e.currentTarget) }, icon('reuse', 14))),
      ui.list,
      ui.undoBar,
      h('div', { class: 'ag-compose' },
        ui.slashBox,
        ui.qTray,
        ui.thumbs,
        h('div', { class: 'ag-row' },
          ui.attachBtn = h('button', { class: 'icon-btn', type: 'button', title: `添加图片（每条最多 ${MAX_MSG_IMAGES} 张，也可以直接粘贴）`, onclick: pickFiles }, icon('image')),
          ui.ta, ui.sendBtn, ui.stopBtn),
        h('div', { class: 'ag-foot' }, ui.ctxWrap, ui.footHint)));
    root.addEventListener('mousedown', (e) => {
      if (ui.ctxOpen && !ui.ctxWrap.contains(e.target)) {
        ui.ctxOpen = false;
        paintCtxPop();
      }
    });
    for (const ev of ['dragenter', 'dragover']) root.addEventListener(ev, (e) => { e.preventDefault(); e.stopPropagation(); });
    root.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      addFiles(e.dataTransfer?.files || []);
    });
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !document.querySelector('.overlay')) {
        if (ui.ctxOpen) { ui.ctxOpen = false; paintCtxPop(); }
        else close();
      }
    });
    (deps.mount?.() || document.body).append(root);
    ui.root = root;
  }

  function paintSlash() {
    const list = skills.suggest(ui.ta.value);
    ui.slashBox.hidden = !list.length;
    if (!list.length) return;
    ui.slashSel = clamp(ui.slashSel, 0, list.length - 1);
    ui.slashBox.replaceChildren(...list.map((e, i) => h('button', {
      type: 'button', class: i === ui.slashSel ? 'on' : '',
      onmousedown: (ev) => ev.preventDefault(),
      onclick: () => { ui.ta.value = `/${e.name} `; hideSlash(); autoGrow(); ui.ta.focus(); },
    }, h('b', {}, `/${e.name}`), h('span', { class: 'faint small' }, e.description))));
  }

  function hideSlash() {
    if (ui.slashBox) ui.slashBox.hidden = true;
    ui.slashSel = 0;
  }

  function paintHint() {
    if (!ui.ta) return;
    ui.ta.placeholder = skills.active().length ? '想要什么画面？打 / 使用技能…' : '想要什么画面？或让助手改提示词…';
  }

  function autoGrow() {
    const ta = ui.ta;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 180)}px`;
  }

  function paintStatus() {
    if (!ui.status) return;
    const [t, cls] = doc.status();
    ui.status.textContent = t === '已保存到服务器' ? '' : t;
    ui.status.className = `ag-status small ${cls === 'bad' ? 'bad' : 'faint'}`;
    if (doc.state === 'ready' && !ui.chat) newChat();
    if (ui.attachBtn) ui.attachBtn.hidden = !settings().vision;
  }

  function paintBar() {
    if (!ui.root) return;
    const list = conns();
    const c = currentConn();
    ui.connSel.replaceChildren(...(list.length
      ? list.map((x) => h('option', { value: x.id, selected: c?.id === x.id },
        `${x.name}${x.mine ? '' : '（共享）'}${x.used_today != null ? ` ${x.used_today}/${x.daily_limit}` : ''}`))
      : [h('option', { value: '' }, ui.configErr ? `载入失败：${ui.configErr}` : ui.config ? '还没有连接，点右上角设置添加' : '载入中…')]));
    ui.connSel.disabled = !list.length;
    ui.modelIn.disabled = !c;
    if (ui.modelPickBtn) ui.modelPickBtn.disabled = !c;
    ui.modelIn.value = currentModel(c);
    const preset = c && ui.config?.presets?.[c.preset];
    const known = new Set([...(preset?.models || []), ...(ui.models?.[c?.id] || [])]);
    ui.modelList.replaceChildren(...[...known].map((m) => h('option', { value: m })));
    ui.attachBtn.hidden = !settings().vision;
    const efforts = effortsOf(c);
    ui.effortSel.hidden = !efforts.length;
    ui.effortSel.replaceChildren(h('option', { value: '' }, '思考：默认'),
      ...efforts.map((e) => h('option', { value: e }, `思考：${EFFORT_LABEL[e] || e}`)));
    ui.effortSel.value = currentEffort(c);
    paintCtx();
  }

  async function fetchModels(anchor = null) {
    const c = currentConn();
    if (!c) return;
    try {
      const r = await api.agentModels(c.id);
      const list = r.items || [];
      ui.models = { ...ui.models, [c.id]: list };
      paintBar();
      if (anchor && list.length) {
        const cur = currentModel(c);
        deps.openMenu(anchor, list.map((m) => ({
          label: `${m === cur ? '● ' : ''}${m}`,
          run: () => {
            ui.modelIn.value = m;
            setSettings({ models: { ...settings().models, [c.id]: m && m !== c.model ? m : undefined } });
            paintBar();
          },
        })));
      } else {
        toast(`找到 ${list.length} 个模型，点模型框右侧箭头选择`, 'ok');
      }
    } catch (e) {
      toast(e.message, 'error', 6000);
    }
  }

  function paintSoon() {
    if (ui.paintQueued) return;
    ui.paintQueued = true;
    requestAnimationFrame(() => {
      ui.paintQueued = false;
      paintList();
    });
  }

  function makeCtxRange(min, max, step, value, onInput) {
    const inp = h('input', { type: 'range', min, max, step, value });
    const syncFill = (v) => inp.style.setProperty('--p', `${((v - min) / (max - min)) * 100}%`);
    syncFill(value);
    inp.addEventListener('input', () => {
      const v = Number(inp.value);
      syncFill(v);
      onInput(v);
    });
    return inp;
  }

  function paintCtx() {
    if (!ui.ctxBtn || !ui.root) return;
    const st = ctxStats();
    const r = 7;
    const circ = +(2 * Math.PI * r).toFixed(2);
    const dash = +(circ * (1 - st.pctClamped / 100)).toFixed(2);
    const level = st.pct >= st.thresholdPct ? 'bad' : st.pct >= Math.max(55, st.thresholdPct - 15) ? 'warn' : 'ok';
    ui.ctxBtn.className = `ag-ctx-btn ${level}${ui.ctxOpen ? ' on' : ''}`;
    ui.ctxBtn.innerHTML = `<svg class="ag-ctx-svg" viewBox="0 0 18 18" width="18" height="18"><circle class="ag-ctx-track" cx="9" cy="9" r="${r}"/><circle class="ag-ctx-arc" cx="9" cy="9" r="${r}" stroke-dasharray="${circ}" stroke-dashoffset="${dash}"/></svg><span class="ag-ctx-lbl">${st.vision ? `近 ${st.maxImages} 图` : '未看图'}</span>`;
    ui.ctxTip.replaceChildren(
      h('div', { class: 'ag-ctx-tip-hd' }, '上下文窗口：'),
      h('div', { class: `ag-ctx-tip-pct ${level}` }, `${st.pct}% 已用`),
      h('div', { class: 'ag-ctx-tip-sub mono' }, `${st.exact ? '已用' : '约用'} ${fmtTokens(st.used)} 标记，共 ${fmtTokens(st.limit)}`),
      h('div', { class: 'ag-ctx-tip-meta' },
        st.vision
          ? `图片上下文：最近 ${st.maxImages} 张（已带 ${st.activeImages} / 会话共 ${st.totalImages} 张）`
          : '看图已关闭（不发送图片）'),
      h('div', { class: 'ag-ctx-tip-meta' },
        st.autoCompact ? `自动压缩阈值：${st.thresholdPct}%（约 ${fmtTokens(st.thresholdTokens)}）` : '自动压缩：已关闭'),
      h('div', { class: 'ag-ctx-tip-foot' }, '点击快速调节或手动压缩'),
    );
    if (ui.ctxOpen) paintCtxPop();
  }

  function paintCtxPop() {
    if (!ui.ctxPop) return;
    ui.ctxPop.hidden = !ui.ctxOpen;
    ui.ctxBtn?.classList.toggle('on', ui.ctxOpen);
    if (!ui.ctxOpen) return;
    const s = settings();
    const st = ctxStats();
    const canCompact = !ui.run && !!ui.chat && selectCompactBoundary(ui.chat.messages, ui.chat.compactedUpTo || 0, 2) != null;

    const imgVal = h('span', { class: 'mono small' }, `${s.imageContext} 张`);
    const imgRange = makeCtxRange(0, MAX_IMAGE_CONTEXT, 1, s.imageContext, (v) => {
      imgVal.textContent = `${v} 张`;
      setSettings({ imageContext: v });
      paintCtx();
    });

    const thrVal = h('span', { class: 'mono small' }, `${s.compactThreshold}%`);
    const thrRange = makeCtxRange(40, 95, 5, s.compactThreshold, (v) => {
      thrVal.textContent = `${v}%`;
      setSettings({ compactThreshold: v });
      paintCtx();
    });

    const LIMIT_OPTS = [
      [0, `自动（${fmtTokens(inferContextLimit(currentModel(), 0))}）`],
      [64000, '64k'],
      [128000, '128k'],
      [200000, '200k'],
      [256000, '256k'],
      [400000, '400k'],
      [1000000, '1M'],
    ];
    const limitSel = h('select', {
      class: 'mini-select',
      onchange: () => { setSettings({ contextLimit: Number(limitSel.value) || 0 }); paintCtx(); },
    }, LIMIT_OPTS.map(([v, label]) => h('option', { value: String(v), selected: s.contextLimit === v }, label)));
    if (s.contextLimit && !LIMIT_OPTS.some(([v]) => v === s.contextLimit)) {
      limitSel.append(h('option', { value: String(s.contextLimit), selected: true }, `${fmtTokens(s.contextLimit)}（自定义）`));
    }

    const autoChk = h('input', {
      type: 'checkbox', class: 'switch', checked: s.autoCompact,
      onchange: () => { setSettings({ autoCompact: autoChk.checked }); paintCtx(); },
    });

    ui.ctxPop.replaceChildren(
      h('div', { class: 'ag-ctx-pop-hd' },
        h('b', {}, '上下文与图片窗口'),
        h('span', { class: 'mono faint small' }, `${fmtTokens(st.used)} / ${fmtTokens(st.limit)}`)),
      h('div', { class: 'ag-ctx-row' },
        h('div', { class: 'ag-ctx-row-hd' }, h('span', {}, '图片上下文（只看最近 X 张）'), imgVal),
        imgRange,
        h('small', { class: 'faint' }, '超出 X 张的旧图自动省略不发给模型，可无限看图不再卡 24 张')),
      h('div', { class: 'ag-ctx-row ag-ctx-inline' },
        h('span', {}, '上下文上限'),
        limitSel),
      h('div', { class: 'ag-ctx-row ag-ctx-inline' },
        h('span', {}, '超阈值自动压缩'),
        autoChk),
      h('div', { class: 'ag-ctx-row' },
        h('div', { class: 'ag-ctx-row-hd' }, h('span', {}, '自动压缩阈值'), thrVal),
        thrRange),
      h('div', { class: 'ag-ctx-pop-foot' },
        h('button', {
          class: 'btn small primary block', type: 'button', disabled: !canCompact,
          onclick: () => manualCompact(),
        }, ui.run?.compacting ? '正在压缩…' : '立即压缩早期对话')));
  }

  function paintQueueTray() {
    if (!ui.qTray) return;
    const list = chatQueue();
    ui.qTray.hidden = !list.length;
    if (ui.footHint) {
      const running = !!ui.run;
      ui.footHint.textContent = running
        ? (list.length ? 'Enter 排队 · Ctrl+Enter 插队 · ↑ 拉回编辑' : 'Enter 排队 · Ctrl+Enter 插队引导')
        : (list.length ? '↑ 拉回编辑队列 · 点发送继续' : 'Enter 发送 · Shift+Enter 换行');
    }
    if (!list.length) {
      ui.qTray.replaceChildren();
      return;
    }
    const running = !!ui.run;
    const head = h('div', { class: 'ag-qtray-hd' },
      h('span', { class: 'ag-qtray-title' }, running ? `待发送队列 (${list.length})` : `已暂停队列 (${list.length})`),
      h('span', { class: 'ag-qtray-hd-acts' },
        !running ? h('button', { class: 'text-btn', type: 'button', onclick: () => void drainQueue(ui.chat) }, '继续发送') : null,
        h('button', { class: 'text-btn muted', type: 'button', onclick: () => { setChatQueue([]); paintQueueTray(); } }, '清空')));
    const rows = list.map((q) => {
      const guiding = q.mode === 'guide';
      const preview = [q.skill ? `/${q.skill.name}` : '', q.text || ''].filter(Boolean).join(' ') || '（仅图片）';
      return h('div', { class: `ag-qitem${guiding ? ' guiding' : ''}` },
        h('span', { class: 'ag-qitem-ic' }, guiding ? '⚡' : '↳'),
        h('span', { class: 'ag-qitem-text', title: preview }, preview),
        q.images?.length ? h('span', { class: 'ag-qitem-img' }, `${q.images.length}图`) : null,
        h('span', { class: 'ag-qitem-acts' },
          running && !guiding
            ? h('button', { class: 'ag-qact steer', type: 'button', title: '立刻打断当前进度并按这条指令继续', onclick: () => triggerGuide(q) }, '插队')
            : null,
          running && guiding
            ? h('span', { class: 'ag-qact-tag' }, '引导中')
            : null,
          !running
            ? h('button', { class: 'ag-qact steer', type: 'button', onclick: () => void drainQueue(ui.chat, q.id) }, '发送')
            : null,
          h('button', { class: 'icon-btn ag-qic', type: 'button', title: '拉回输入框编辑（空输入框按 ↑）', onclick: () => recallQueued(q.id) }, icon('up', 12)),
          h('button', { class: 'icon-btn ag-qic', type: 'button', title: '移出队列', onclick: () => { setChatQueue(dropQueued(chatQueue(), q.id)); paintQueueTray(); } }, icon('x', 12))));
    });
    ui.qTray.replaceChildren(head, h('div', { class: 'ag-qtray-list' }, rows));
  }

  function paintAll() {
    if (!ui.root) return;
    ui.title.textContent = ui.chat?.title || '生图助手';
    paintBar();
    paintList();
    paintQueueTray();
    paintUndo();
    paintThumbs();
    paintStatus();
    paintCtx();
    const running = !!ui.run;
    ui.stopBtn.hidden = !running;
    ui.sendBtn.title = running ? '加入待发队列（Enter 排队 / Ctrl+Enter 立刻插队引导）' : '发送（Enter）';
    ui.sendBtn.classList.toggle('queued', running);
  }

  function paintUndo() {
    const r = ui.lastRun;
    const ok = r && r.chatId === ui.chat?.id && !ui.run;
    ui.undoBar.hidden = !ok;
    if (ok) {
      ui.undoBar.replaceChildren(h('span', { class: 'muted small' }, '这轮助手改了参数'),
        h('button', { class: 'btn small ghost', type: 'button', onclick: undoLast }, icon('undo', 13), h('span', {}, '撤销这轮修改')));
    }
  }

  function paintThumbs() {
    ui.thumbs.hidden = !ui.draft.length;
    ui.thumbs.replaceChildren(...ui.draft.map((img, i) => h('div', { class: 'ag-thumb' },
      h('img', { src: imgUrl(img), alt: '' }),
      h('button', { type: 'button', title: '移除', onclick: () => { ui.draft.splice(i, 1); paintThumbs(); } }, icon('x', 12)))));
  }

  function paintList() {
    if (!ui.root || !ui.open) return;
    const chat = ui.chat;
    const atBottom = ui.list.scrollHeight - ui.list.scrollTop - ui.list.clientHeight < 60;
    const results = new Map(chat ? chat.messages.filter((m) => m.role === 'tool').map((m) => [m.id, m]) : []);
    const els = [];
    const msgs = chat?.messages || [];
    const cutAt = chat?.summary && chat?.compactedUpTo > 0 ? clamp(chat.compactedUpTo, 0, msgs.length) : 0;
    if (!chat || !msgs.length) els.push(emptyState());
    for (let idx = 0; idx < msgs.length; idx++) {
      if (cutAt && idx === cutAt) {
        els.push(keepOpen(h('details', { class: 'ag-compact-div', open: ui.openSet.has('compact-summary') }), 'compact-summary',
          h('summary', {}, `已压缩前 ${cutAt} 条对话为摘要（点击展开查看）`),
          h('div', { class: 'ag-compact-body' }, md(chat.summary))));
      }
      const m = msgs[idx];
      if (m.role === 'user') {
        els.push(h('div', { class: `ag-msg user${cutAt && idx < cutAt ? ' compacted' : ''}` },
          m.images?.length ? h('div', { class: 'ag-imgs' }, m.images.map((x) => (x.data || x.keep ? h('img', { src: imgUrl(x), alt: '' }) : h('span', { class: 'faint small' }, '（图片已过期）')))) : null,
          m.skill ? h('div', { class: 'ag-skill-chip' }, icon('book', 12), h('span', {}, m.skill.name)) : null,
          m.text ? h('div', { class: 'ag-text' }, m.text) : null));
      } else if (m.role === 'assistant') {
        const live = ui.run && m === msgs[msgs.length - 1];
        els.push(h('div', { class: `ag-msg bot${cutAt && idx < cutAt ? ' compacted' : ''}` },
          m.reasoning ? keepOpen(h('details', { class: 'ag-think', open: (live && !m.text && !m.calls.length) || ui.openSet.has(m) }), m,
            h('summary', {}, live && !m.text && !m.calls.length ? '思考中…' : '思考过程'), h('div', { class: 'ag-think-body' }, m.reasoning)) : null,
          m.text ? h('div', { class: 'ag-md' }, md(m.text)) : null,
          m.cut ? h('div', { class: 'faint small' }, '（回答被截断了）') : null,
          m.interrupted ? h('div', { class: 'faint small' }, '（已按引导打断）') : null,
          m.calls.map((c) => toolRow(c, results.get(c.id)))));
      } else if (m.role === 'note') {
        els.push(h('div', { class: `ag-note${m.error ? ' bad' : ''}` }, m.text));
      }
    }
    if (cutAt && cutAt === msgs.length) {
      els.push(keepOpen(h('details', { class: 'ag-compact-div', open: ui.openSet.has('compact-summary') }), 'compact-summary',
        h('summary', {}, `已压缩前 ${cutAt} 条对话为摘要（点击展开查看）`),
        h('div', { class: 'ag-compact-body' }, md(chat.summary))));
    }
    if (ui.run?.compacting) {
      els.push(h('div', { class: 'ag-note' }, '上下文达到阈值，正在自动压缩早期对话…'));
    }
    const last = msgs[msgs.length - 1];
    if (ui.run && !ui.run.compacting && (!last || last.role !== 'assistant' || (!last.text && !last.reasoning && !last.calls.length) || results.has(last.calls?.at(-1)?.id))) {
      els.push(h('div', { class: 'ag-typing' }, h('i'), h('i'), h('i')));
    }
    ui.list.replaceChildren(...els);
    if (atBottom || ui.stick) ui.list.scrollTop = ui.list.scrollHeight;
    ui.stick = false;
  }

  function keepOpen(el, key, ...children) {
    el.append(...children.flat().filter(Boolean));
    el.addEventListener('toggle', () => (el.open ? ui.openSet.add(key) : ui.openSet.delete(key)));
    return el;
  }

  function emptyState() {
    const tips = ['帮我写一张雨夜街头的少女，赛博朋克风格', '把雨夜重逢写成三格分镜，保持角色和服装一致，先不出图', '看看我现在的提示词有什么可以改进的', '去 Danbooru 找几张初音未来的图参考一下 TAG'];
    return h('div', { class: 'ag-empty' },
      h('p', { class: 'muted' }, '我可以帮你构思角色、写剧情和分镜、改提示词、查 TAG、看图，并按你的出图权限生成。'),
      !conns().length && ui.config ? h('button', { class: 'btn primary small', type: 'button', onclick: () => openSettings() }, '添加大模型连接') : null,
      h('div', { class: 'ag-tips' }, tips.map((t) => h('button', { class: 'chip', type: 'button', onclick: () => { ui.ta.value = t; autoGrow(); ui.ta.focus(); } }, t))));
  }

  function toolRow(call, res) {
    const label = TOOL_LABELS[call.name] || call.name;
    const pending = ui.approvals.get(call.id);
    const state = pending ? 'wait' : !res ? 'run' : res.error ? 'bad' : 'ok';
    let summary = '';
    let skipped = false;
    if (res && !res.error) {
      try {
        const r = JSON.parse(res.result);
        skipped = r.approved === false;
        if (call.name === 'generate_image') summary = r.approved ? `出了 ${r.generated} 张` : (r.guided ? '因引导暂停' : '没有出图');
        else if (r.changed === false) summary = '没有变化';
        else if (call.name === 'read_skill') summary = `${r.skill} · ${r.path}`;
      } catch {}
    } else if (res?.error) {
      try { summary = JSON.parse(res.result).error; } catch { summary = '失败'; }
    }
    const argText = Object.keys(call.args || {}).length ? JSON.stringify(call.args, null, 1) : '';
    return h('div', { class: `ag-tool ${skipped ? 'skip' : state}` },
      keepOpen(h('details', { open: ui.openSet.has(call.id) }), call.id,
        h('summary', {},
          h('span', { class: 'ag-dot' }), h('b', {}, label),
          summary ? h('span', { class: 'ag-sum' }, summary) : null,
          !res && !pending ? h('span', { class: 'faint' }, ' 运行中…') : null),
        argText ? h('pre', { class: 'ag-pre' }, argText) : null,
        res ? h('pre', { class: 'ag-pre' }, res.result.length > 3000 ? `${res.result.slice(0, 3000)}…` : res.result) : null),
      res?.images?.length ? h('div', { class: 'ag-imgs' }, res.images.map((x) => (x.data || x.keep ? h('img', { src: imgUrl(x), alt: '' }) : null))) : null,
      pending ? approvalCard(call, pending) : null);
  }

  function approvalCard(call, p) {
    const f = p.frozen;
    const chars = f.characters.filter((c) => c.enabled !== false && c.prompt.trim());
    const left = Math.max(0, Math.round((p.until - Date.now()) / 60000));
    const anlas = p.cost?.anlas ?? 0;
    const pricey = anlas > COST_WARN;
    const perSample = f.nSamples > 1 && anlas ? Math.round((anlas / f.nSamples) * 10) / 10 : null;
    const costBits = [
      p.cost?.text || '成本未知',
      perSample ? `（每张约 ${perSample} Anlas）` : '',
    ].join('');
    return h('div', { class: `ag-approve${pricey ? ' ag-approve-pricey' : ''}` },
      h('div', { class: 'ag-ap-head' }, h('b', {}, p.title || '助手想按下面的参数出图'), h('span', { class: 'ag-cost' }, costBits)),
      pricey ? h('div', { class: 'ag-cost-warn' }, `注意：这一次预计消耗 ${anlas} Anlas，超过 ${COST_WARN} 点。觉得不值就点拒绝，让它改小尺寸、降到 28 步以内，或只出 1 张再看。`) : null,
      call.args?.reason ? h('div', { class: 'muted small' }, call.args.reason) : null,
      p.scenes?.length ? h('ol', { class: 'ag-scene-list' }, p.scenes.map((s) => h('li', {}, s.slice(0, 160)))) : null,
      h('div', { class: 'ag-ap-grid' },
        h('span', {}, '模型'), h('span', {}, modelName(f.modelId)),
        h('span', {}, '尺寸'), h('span', {}, `${f.width}×${f.height} · ${f.nSamples} 张`),
        h('span', {}, '参数'), h('span', {}, `${f.steps} 步 · CFG ${f.scale} · ${N.SAMPLERS.find((s) => s[0] === f.sampler)?.[1] || f.sampler}`),
        h('span', {}, '种子'), h('span', {}, f.seed === '' ? '随机' : f.seed),
        h('span', {}, '提示词'), h('span', { class: 'ag-ap-prompt' }, f.prompt.slice(0, 400) || '（空）'),
        chars.length ? [h('span', {}, '角色'), h('span', {}, chars.map((c, i) => `${i + 1}. ${c.prompt.slice(0, 80)}`).join('\n'))] : null,
        f.base ? [h('span', {}, '底图'), h('span', {}, '使用当前底图')] : null),
      h('div', { class: 'faint small' }, `批准后按这组参数提交，之后再改界面也不影响这一次。约 ${left || 1} 分钟内有效。`),
      h('div', { class: 'ag-ap-btns' },
        h('button', { class: 'btn small ghost', type: 'button', onclick: () => p.done(false) }, '拒绝'),
        h('button', { class: 'btn small primary', type: 'button', onclick: () => p.done(true) }, icon('check', 13), h('span', {}, '批准'))));
  }

  function chatsMenu(anchor) {
    const chats = doc.data.chats;
    const items = chats.map((c) => ({
      label: `${c.id === ui.chat?.id ? '● ' : ''}${c.title || '未命名'}`,
      hint: new Date(c.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
      run: () => !ui.run && openChat(c.id),
    }));
    if (ui.chat?.messages.length) items.push({ label: '删除当前对话', run: () => !ui.run && deleteChat(ui.chat.id) });
    if (!items.length) items.push({ label: '还没有历史对话', run: () => {} });
    deps.openMenu(anchor, items);
  }

  function newChat() {
    if (ui.run) return;
    ui.ctxOpen = false;
    ui.chat = { id: uid(), title: '', at: Date.now(), messages: [], queue: [] };
    ui.lastRun = null;
    ui.booru.clear();
    ui.openSet.clear();
    if (ui.root) paintAll();
  }

  function openChat(id) {
    const c = doc.data.chats.find((x) => x.id === id);
    if (!c) return;
    ui.ctxOpen = false;
    ui.chat = { ...structuredClone(c), queue: [] };
    ui.lastRun = null;
    ui.booru.clear();
    ui.openSet.clear();
    ui.stick = true;
    paintAll();
  }

  // ---------- 设置 ----------

  function openSettings() {
    if (!ui.config) loadConfig();
    skills.load();
    const body = h('div', { class: 'ag-settings' });
    const close = deps.openModal({ title: '助手设置', body, cls: 'ag-modal' });
    const paint = () => {
      const list = conns();
      const s = settings();
      const pre = h('textarea', {
        class: 'ag-sys', rows: 6, spellcheck: 'false', value: s.preamble || '',
        placeholder: '留空不生效。可填你的前置自定义指令、常驻角色设定或世界观，会拼在默认生图提示词之前，且不受下方「恢复默认」影响。',
      });
      const sys = h('textarea', { class: 'ag-sys', rows: 10, spellcheck: 'false', value: s.system || DEFAULT_SYSTEM });
      body.replaceChildren(
        h('div', { class: 'ag-sec' }, h('b', {}, '大模型连接'),
          h('p', { class: 'faint small' }, 'key 只保存在服务器上，网页里看不到完整的 key。DeepSeek、OpenAI 兼容接口和 Vertex AI（Gemini）都支持识图。'),
          h('div', { class: 'ag-conns' },
            list.length ? list.map((c) => h('div', { class: 'ag-conn-row' },
              h('div', {},
                h('b', {}, c.name), ' ', h('span', { class: 'faint small' }, c.label),
                c.shared ? h('span', { class: 'ag-badge' }, c.mine ? '已共享' : '管理员共享') : null,
                h('div', { class: 'faint small mono' }, [c.model, c.base_url, c.mine ? c.key_hint : null,
                  c.shared && c.daily_limit ? `每人每天 ${c.daily_limit} 次${c.used_today != null ? `，今天用了 ${c.used_today}` : ''}` : null].filter(Boolean).join(' · '))),
              c.mine ? h('div', { class: 'ag-conn-btns' },
                h('button', { class: 'icon-btn', type: 'button', title: '编辑', onclick: () => connForm(c, refresh) }, icon('edit', 14)),
                h('button', { class: 'icon-btn', type: 'button', title: '删除', onclick: () => removeConn(c, refresh) }, icon('trash', 14))) : null))
              : h('p', { class: 'muted small' }, ui.configErr ? `载入失败：${ui.configErr}` : ui.config ? '还没有连接。' : '载入中…')),
          h('button', { class: 'btn dashed small', type: 'button', onclick: () => connForm(null, refresh) }, icon('plus', 13), h('span', {}, '添加连接'))),
        h('div', { class: 'ag-sec' }, h('b', {}, '出图权限'),
          h('div', { class: 'seg' }, PERMS.map(([id, label]) => h('button', {
            type: 'button', class: s.permission === id ? 'on' : '',
            onclick: () => { setSettings(id === 'auto' ? { permission: id, autoGenOk: true } : { permission: id }); paint(); },
          }, label))),
          h('p', { class: 'faint small' }, PERM_HINT[s.permission])),
        h('div', { class: 'ag-sec' }, h('b', {}, '创作模式'),
          h('label', { class: 'switch-row' },
            h('div', {}, h('b', {}, '扩展创作模式'),
              h('small', {}, s.unlock
                ? '已开启：启用服务端配置的扩展创作层与场景词表（未配置私有扩展模块时自动回退为常规规则）；应用规则与工具权限不受影响'
                : '已关闭：只按常规创作规则工作')),
            h('input', {
              type: 'checkbox', class: 'switch', checked: s.unlock,
              onchange: (e) => { setSettings({ unlock: e.target.checked }); paint(); toast(e.target.checked ? '已开启扩展创作模式' : '已关闭扩展创作模式', 'ok'); },
            }))),
        h('div', { class: 'ag-sec' }, h('b', {}, '看图与上下文管理'),
          h('label', { class: 'switch-row' },
            h('div', {}, h('b', {}, '让模型看图'),
              h('small', {}, s.vision
                ? '附带的图、出图结果、图站的图都会发给模型看'
                : '已关闭：图片一张都不发给模型，它只看提示词和 TAG。适合模型会审查图片、但 NAI 能正常出的内容')),
            h('input', { type: 'checkbox', class: 'switch', checked: s.vision, onchange: (e) => { setSettings({ vision: e.target.checked }); paint(); paintBar(); paintCtx(); } })),
          (() => {
            const val = h('span', { class: 'mono small' }, `${s.imageContext} 张`);
            const rng = makeCtxRange(0, MAX_IMAGE_CONTEXT, 1, s.imageContext, (v) => {
              val.textContent = `${v} 张`;
              setSettings({ imageContext: v });
              paintCtx();
            });
            return h('div', { class: 'ag-ctx-card' },
              h('div', { class: 'ag-ctx-row-hd' }, h('b', {}, '图片上下文数量（只看最近 X 张）'), val),
              rng,
              h('small', { class: 'faint' }, '对话总图片数不设上限；每次发给模型时自动只附带最近 X 张图（0–24），更早的图自动改为文字说明，省 token 且不再卡 24 张。'));
          })(),
          h('label', { class: 'switch-row' },
            h('div', {}, h('b', {}, '上下文自动压缩'),
              h('small', {}, s.autoCompact
                ? `已开启：上下文用量达到 ${s.compactThreshold}% 时自动摘要早期对话，界面记录保持完整`
                : '已关闭：达到上限时仅按字符预算截断旧消息')),
            h('input', { type: 'checkbox', class: 'switch', checked: s.autoCompact, onchange: (e) => { setSettings({ autoCompact: e.target.checked }); paint(); paintCtx(); } })),
          (() => {
            const thrVal = h('span', { class: 'mono small' }, `${s.compactThreshold}%`);
            const thrRng = makeCtxRange(40, 95, 5, s.compactThreshold, (v) => {
              thrVal.textContent = `${v}%`;
              setSettings({ compactThreshold: v });
              paintCtx();
            });
            const limIn = h('input', {
              type: 'number', min: 0, max: 2000, step: 16,
              value: s.contextLimit ? Math.round(s.contextLimit / 1000) : '',
              placeholder: `留空自动（当前模型约 ${fmtTokens(inferContextLimit(currentModel(), 0))}）`,
              onchange: () => {
                const k = Math.round(Number(limIn.value) || 0);
                setSettings({ contextLimit: k >= 16 ? clamp(k * 1000, 16000, 2000000) : 0 });
                paintCtx();
              },
            });
            return h('div', { class: 'ag-ctx-card' },
              h('div', { class: 'ag-ctx-row-hd' }, h('b', {}, '自动压缩触发阈值'), thrVal),
              thrRng,
              h('div', { class: 'field' }, h('label', {}, '窗口上限 (k)'), limIn));
          })()),
        skills.section(() => { if (body.isConnected) paint(); paintHint(); }),
        h('div', { class: 'ag-sec' }, h('b', {}, '自定义前置提示词'),
          h('p', { class: 'faint small' }, '可选扩展位：会拼在「系统提示词」之前，适合放你自己的前置规则、常驻角色卡或世界观，不覆盖默认生图规则。'),
          pre,
          h('div', { class: 'ag-row-end' },
            h('button', { class: 'btn small ghost', type: 'button', onclick: () => { setSettings({ preamble: '' }); paint(); toast('已清空前置提示词', 'ok'); } }, '清空'),
            h('button', { class: 'btn small primary', type: 'button', onclick: () => {
              const v = pre.value.trim();
              if (v.length > 20000) return toast('太长了（最多 20000 字）', 'error');
              setSettings({ preamble: v });
              toast('已保存前置提示词', 'ok');
            } }, '保存前置'))),
        h('div', { class: 'ag-sec' }, h('b', {}, '系统提示词'),
          h('p', { class: 'faint small' }, '默认包含人物定义与角色驱动、画面构思、分镜连续性、NAI V4.5/V5 提示词和看图迭代。可整段替换；应用边界与看图状态另行附加。恢复默认不影响上方前置提示词。'),
          sys,
          h('div', { class: 'ag-row-end' },
            h('button', { class: 'btn small ghost', type: 'button', onclick: () => { setSettings({ system: '' }); paint(); toast('已恢复默认', 'ok'); } }, '恢复默认'),
            h('button', { class: 'btn small primary', type: 'button', onclick: () => {
              const v = sys.value.trim();
              if (v.length > 20000) return toast('太长了（最多 20000 字）', 'error');
              setSettings({ system: v === DEFAULT_SYSTEM.trim() ? '' : v });
              toast('已保存', 'ok');
            } }, '保存提示词'))));
    };
    const refresh = async () => {
      await loadConfig();
      if (body.isConnected) paint();
    };
    paint();
    if (!ui.config) refresh();
    return close;
  }

  async function removeConn(c, after) {
    if (!(await deps.confirmDialog(`删除连接「${c.name}」？服务器上保存的 key 也会删掉。`, '删除'))) return;
    try {
      await api.agentDelete(c.id);
      toast('已删除', 'ok');
      after();
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  function connForm(old, after) {
    const presets = ui.config?.presets || {};
    const st = {
      preset: old?.preset || 'deepseek',
      auth: old?.auth || 'sa',
      fetched: null, // 拉取到的模型名
      fetching: false,
    };
    const name = h('input', { value: old?.name || '', placeholder: '自己起个名字', maxlength: 40 });
    const baseUrl = h('input', { value: old?.base_url || '', placeholder: 'https://…/v1', spellcheck: 'false' });
    const key = h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false' });
    const sa = h('textarea', { rows: 5, spellcheck: 'false', placeholder: '把服务账号 JSON 文件的内容粘贴到这里，或者点下面选择文件' });
    const project = h('input', { value: old?.project || '', placeholder: '留空则用 JSON 里的 project_id', spellcheck: 'false' });
    const location = h('input', { value: old?.location || 'global', placeholder: 'global 或 us-central1 等', spellcheck: 'false' });
    const modelIn = h('input', { value: old?.model || '', spellcheck: 'false', list: 'ag-form-models' });
    const modelList = h('datalist', { id: 'ag-form-models' });
    const shared = h('input', { type: 'checkbox', class: 'switch', checked: !!old?.shared });
    const limit = h('input', { type: 'number', min: 0, max: 100000, value: old?.daily_limit ?? 50 });
    const err = h('div', { class: 'error-text' });
    const body = h('div', { class: 'ag-form' });
    const fetchBtn = h('button', { class: 'btn small ghost', type: 'button', title: '用上面填的地址和 key 向服务商要模型列表', onclick: () => fetchModels() });
    const pickModel = () => {
      if (!st.fetched) return null;
      if (!st.fetched.items.length) return h('small', { class: 'faint' }, '服务商没返回模型，直接手填吧');
      const cur = modelIn.value.trim();
      const sel = h('select', {
        class: 'ag-model-pick',
        onchange: () => { if (sel.value) { modelIn.value = sel.value; modelIn.dataset.touched = '1'; } },
      }, h('option', { value: '' }, `从拉取到的 ${st.fetched.items.length} 个模型里选…`),
      st.fetched.items.map((m) => h('option', { value: m, selected: m === cur }, m)));
      return h('div', {}, sel, st.fetched.fallback ? h('small', { class: 'faint' }, '没拉到实时列表，这是常用的几个') : null);
    };
    const fileBtn = h('button', {
      class: 'btn small ghost', type: 'button',
      onclick: () => {
        const inp = h('input', { type: 'file', accept: '.json,application/json' });
        inp.addEventListener('change', async () => { if (inp.files[0]) sa.value = await inp.files[0].text(); });
        inp.click();
      },
    }, icon('upload', 13), h('span', {}, '选择 JSON 文件'));
    const row = (label, el, hint) => h('div', { class: 'field col' }, h('label', {}, label), el, hint ? h('small', { class: 'faint' }, hint) : null);
    const paint = () => {
      const p = presets[st.preset] || {};
      if (!old && !modelIn.dataset.touched) modelIn.value = p.models?.[0] || '';
      modelList.replaceChildren(...[...new Set([...(p.models || []), ...(st.fetched?.items || [])])].map((m) => h('option', { value: m })));
      fetchBtn.replaceChildren(icon('download', 13), h('span', {}, st.fetching ? '拉取中…' : '拉取'));
      fetchBtn.disabled = st.fetching;
      const vertex = st.preset === 'vertex';
      const useSa = vertex && st.auth === 'sa';
      const keyHint = old ? `留空表示不改（当前 ${old.key_hint || '已保存'}）；换了地址或认证方式必须重填` : '';
      key.placeholder = old ? '留空不改' : vertex ? 'Vertex Express 模式的 API key' : 'sk-…';
      sa.placeholder = old && useSa ? `留空表示不改（当前 ${old.key_hint || '服务账号'}）` : '把服务账号 JSON 文件的内容粘贴到这里，或者点下面选择文件';
      // replaceChildren 会把 null 写成文字「null」，先滤掉
      body.replaceChildren(...[
        row('类型', h('div', { class: 'seg' }, Object.entries(presets).map(([id, x]) => h('button', {
          type: 'button', class: st.preset === id ? 'on' : '', disabled: !!old && old.preset !== id,
          onclick: () => { if (st.preset !== id) st.fetched = null; st.preset = id; paint(); },
        }, x.label)))),
        row('名称', name),
        st.preset === 'openai' ? row('接口地址', h('div', {}, baseUrl,
          h('div', { class: 'chips ag-tpl' }, (p.templates || []).map((t) => h('button', {
            class: 'chip', type: 'button',
            onclick: () => { baseUrl.value = t.base_url; if (!name.value.trim()) name.value = t.name; },
          }, t.name)))), '填到 /v1 为止，不要带 /chat/completions') : null,
        vertex ? row('认证方式', h('div', { class: 'seg' },
          h('button', { type: 'button', class: st.auth === 'sa' ? 'on' : '', onclick: () => { st.auth = 'sa'; paint(); } }, '服务账号 JSON'),
          h('button', { type: 'button', class: st.auth === 'key' ? 'on' : '', onclick: () => { st.auth = 'key'; paint(); } }, 'API key（Express）'))) : null,
        useSa ? row('服务账号', h('div', {}, sa, fileBtn), 'Google Cloud 控制台 → IAM → 服务账号 → 密钥 → 添加 JSON 密钥；需要 Vertex AI User 权限') : row('Key', key, keyHint),
        useSa ? row('项目 ID', project) : null,
        vertex && st.auth === 'sa' ? row('区域', location, 'Gemini 3 预览版一般要用 global') : null,
        row('默认模型', h('div', { class: 'ag-model-row' }, h('div', { class: 'ag-model-line' }, modelIn, fetchBtn), modelList, pickModel()),
          st.preset === 'openai' ? '先填好地址和 key 再点「拉取」；要选支持识图和工具调用的模型' : '填好 key 后点「拉取」可以看到服务商现在有哪些模型'),
        deps.isAdmin() ? h('label', { class: 'switch-row' },
          h('div', {}, h('b', {}, '共享给所有人'), h('small', {}, '其他用户能用这个连接，但看不到 key 和地址')), shared) : null,
        deps.isAdmin() && shared.checked ? row('每人每天', limit, '每个人每天最多请求几次（助手每一步算一次），0 为不限') : null,
        err].filter(Boolean));
    };
    modelIn.addEventListener('input', () => { modelIn.dataset.touched = '1'; });
    shared.addEventListener('change', paint);
    const collect = () => {
      const b = { name: name.value.trim() || presets[st.preset]?.label, model: modelIn.value.trim() };
      if (!old) b.preset = st.preset;
      if (st.preset === 'openai') b.base_url = baseUrl.value.trim();
      if (st.preset === 'vertex') {
        b.auth = st.auth;
        if (st.auth === 'sa') {
          b.location = location.value.trim() || 'global';
          if (project.value.trim()) b.project = project.value.trim();
        }
      }
      const k = (st.preset === 'vertex' && st.auth === 'sa' ? sa.value : key.value).trim();
      if (k) b.key = k;
      if (deps.isAdmin()) {
        b.shared = shared.checked;
        b.daily_limit = shared.checked ? clamp(Math.round(Number(limit.value) || 0), 0, 100000) : 0;
      }
      return b;
    };
    async function fetchModels() {
      err.textContent = '';
      const b = collect();
      if (old) b.id = old.id;
      st.fetching = true;
      paint();
      try {
        const r = await api.agentProbeModels(b);
        st.fetched = { items: r.items || [], fallback: !!r.fallback };
        if (!modelIn.value.trim() && st.fetched.items[0]) modelIn.value = st.fetched.items[0];
      } catch (e) {
        err.textContent = `拉取失败：${e.message}`;
      } finally {
        st.fetching = false;
        paint();
      }
    }
    const save = async () => {
      err.textContent = '';
      const b = collect();
      btn.disabled = true;
      try {
        const c = await api.agentSave(old?.id, b);
        if (!old) setSettings({ conn: c.id });
        toast(old ? '已保存' : '已添加', 'ok');
        closeForm();
        after();
      } catch (e) {
        err.textContent = e.message;
      } finally {
        btn.disabled = false;
      }
    };
    const btn = h('button', { class: 'btn primary', type: 'button', onclick: save }, old ? '保存' : '添加');
    paint();
    const closeForm = deps.openModal({
      title: old ? '编辑连接' : '添加连接', body,
      foot: [h('button', { class: 'btn ghost', type: 'button', onclick: () => closeForm() }, '取消'), btn],
    });
  }

  // ---------- 对外 ----------

  function open() {
    if (!ui.root) build();
    ui.open = true;
    ui.root.hidden = false;
    document.body.classList.add('agent-on');
    if (doc.state === 'idle' || doc.state === 'error') doc.load();
    if (!ui.chat && doc.state === 'ready') newChat();
    loadConfig();
    skills.load();
    paintAll();
    setTimeout(() => ui.ta.focus(), 30);
  }

  function close() {
    if (!ui.root) return;
    ui.ctxOpen = false;
    paintCtxPop();
    ui.open = false;
    ui.root.hidden = true;
    document.body.classList.remove('agent-on');
    deps.onClose?.();
  }

  async function getLlmRuntime() {
    if (!ui.config) await loadConfig();
    if (doc.state === 'idle' || doc.state === 'error') await doc.load();
    const c = currentConn();
    if (!c) return null;
    const s = settings();
    const vision = s.vision && s.imageContext > 0;
    const prompt = buildSystemPrompt({
      preamble: s.preamble,
      system: s.system,
      unlock: s.unlock,
      vision,
      permission: 'deny',
      skillCatalog: skills.catalogText(),
    });
    return {
      conn: c.id,
      connName: c.name,
      model: currentModel(c),
      unlock: prompt.unlock,
      system: prompt.system,
      effort: currentEffort(c),
      vision,
    };
  }

  return {
    open,
    close,
    toggle: () => (ui.open ? close() : open()),
    load: () => { doc.load(); skills.load(); },
    getLlmRuntime,
    reset() {
      ui.run?.ctl.abort();
      ui.run = null;
      for (const a of ui.approvals.values()) a.done(false);
      doc.reset();
      skills.reset();
      Object.assign(ui, { config: null, configErr: '', chat: null, draft: [], lastRun: null, models: {} });
      ui.booru.clear();
      close();
    },
    busy: () => !!ui.run,
  };
}
