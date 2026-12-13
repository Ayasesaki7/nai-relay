// NovelAI 模型知识 + 请求体构造 + API 封装
// 能力表与请求格式参照 NAIWeaver / NekoAI-API 对 NAI 官方前端的抓取（2026-08）

export const MODELS = [
  { id: 'nai-diffusion-5-full', inpaint: 'nai-diffusion-5-full-inpainting', label: 'V5', sub: 'Full', v5: true, curated: false },
  // 官方前端暂时把 V5 Curated 的重绘路由到 V4.5 Curated inpainting
  { id: 'nai-diffusion-5-curated', inpaint: 'nai-diffusion-4-5-curated-inpainting', label: 'V5', sub: 'Curated', v5: true, curated: true },
  { id: 'nai-diffusion-4-5-full', inpaint: 'nai-diffusion-4-5-full-inpainting', label: 'V4.5', sub: 'Full', v5: false, curated: false },
  { id: 'nai-diffusion-4-5-curated', inpaint: 'nai-diffusion-4-5-curated-inpainting', label: 'V4.5', sub: 'Curated', v5: false, curated: true },
];

export const modelById = (id) => MODELS.find((m) => m.id === id) || MODELS[2];

const CAPS = {
  v45: {
    vibe: true, charRef: true, charRefInpainting: true, charRefFidelity: true, charRefStrengthMax: 1,
    outfitRef: false, variety: true, noiseSchedule: true, transparency: false, autoText: false, maxCharacters: 6,
  },
  v5: {
    vibe: false, charRef: true, charRefInpainting: false, charRefFidelity: false, charRefStrengthMax: 5,
    outfitRef: true, variety: false, noiseSchedule: false, transparency: true, autoText: true, maxCharacters: 32,
  },
};
export const capsOf = (model) => (model.v5 ? CAPS.v5 : CAPS.v45);

export const DEFAULTS = {
  v45: { steps: 23, scale: 5 },
  v5: { steps: 23, scale: 7 },
};

export const SAMPLERS = [
  ['k_euler_ancestral', 'Euler Ancestral'],
  ['k_euler', 'Euler'],
  ['k_dpmpp_2s_ancestral', 'DPM++ 2S Ancestral'],
  ['k_dpmpp_2m_sde', 'DPM++ 2M SDE'],
  ['k_dpmpp_2m', 'DPM++ 2M'],
  ['k_dpmpp_sde', 'DPM++ SDE'],
];

export const NOISE_SCHEDULES = ['karras', 'exponential', 'polyexponential'];

export const SIZES = [
  { label: '竖图', w: 832, h: 1216 },
  { label: '横图', w: 1216, h: 832 },
  { label: '方图', w: 1024, h: 1024 },
  { label: '大竖', w: 1024, h: 1536 },
  { label: '大横', w: 1536, h: 1024 },
  { label: '大方', w: 1472, h: 1472 },
  { label: '壁纸竖', w: 1088, h: 1920 },
  { label: '壁纸横', w: 1920, h: 1088 },
];

export const MAX_PIXELS = 3145728;
export const FREE_PIXELS = 1024 * 1024;

const UC_HEAVY = 'lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, too many watermarks, negative space, blank page';
export const UC_PRESETS = [
  { id: 'heavy', label: '重度', text: UC_HEAVY },
  { id: 'light', label: '轻度', text: 'lowres, bad hands, bad anatomy, artistic error, sepia, white haze, worst quality, very displeasing, jpeg artifacts, 0::ai-generated::' },
  { id: 'human', label: '人物', text: `${UC_HEAVY}, @_@, mismatched pupils, glowing eyes, bad anatomy` },
  { id: 'furry', label: '兽人', text: '{worst quality}, distracting watermark, unfinished, bad quality, {widescreen}, upscale, {sequence}, {{grandfathered content}}, blurred foreground, chromatic aberration, sketch, everyone, [sketch background], simple, [flat colors], ych (character), outline, multiple scenes, [[horror (theme)]], comic' },
  { id: 'none', label: '无', text: '' },
];

const qualitySuffix = (model) =>
  !model.v5 && model.curated
    ? 'very aesthetic, masterpiece, no text, -0.8::feet::, rating:general'
    : 'very aesthetic, masterpiece, no text';

export const REF_TYPES = [
  ['character', '角色'],
  ['style', '风格'],
  ['character&style', '角色+风格'],
  ['costume', '服装'],
];

export function refTypesFor(caps) {
  return caps?.outfitRef ? REF_TYPES : REF_TYPES.filter(([k]) => k !== 'costume');
}

export function refBaseCaption(ref, caps) {
  const type = ref?.type || 'character&style';
  if (!caps?.outfitRef) return type === 'costume' ? 'character' : type;
  const preferOutfit = ref?.preferSameOutfit ?? (type === 'character&style');
  if (type === 'character') return preferOutfit ? 'character_mainoutfit' : 'character';
  if (type === 'character&style') return preferOutfit ? 'character&style' : 'character&style_anyoutfit';
  return type;
}

export function activeCharRefs(charRefs, caps, action = 'generate') {
  if (!caps?.charRef || !Array.isArray(charRefs)) return [];
  if (action === 'infill' && !caps.charRefInpainting) return [];
  return charRefs.filter((r) => r && r.enabled !== false && (caps.outfitRef || r.type !== 'costume'));
}

export const DIRECTOR_TOOLS = [
  { id: 'bg-removal', label: '去除背景' },
  { id: 'lineart', label: '提取线稿' },
  { id: 'sketch', label: '转为素描' },
  { id: 'colorize', label: '线稿上色', prompt: true, defry: true },
  { id: 'emotion', label: '修改表情', emotion: true },
  { id: 'declutter', label: '去除杂物' },
];

export const EMOTIONS = [
  ['neutral', '平静'], ['happy', '开心'], ['sad', '难过'], ['angry', '生气'], ['scared', '害怕'],
  ['surprised', '惊讶'], ['tired', '疲惫'], ['excited', '兴奋'], ['nervous', '紧张'], ['thinking', '思考'],
  ['confused', '困惑'], ['shy', '害羞'], ['disgusted', '嫌弃'], ['smug', '得意'], ['bored', '无聊'],
  ['laughing', '大笑'], ['irritated', '烦躁'], ['aroused', '兴奋（成人）'], ['embarrassed', '尴尬'],
  ['worried', '担心'], ['love', '爱慕'], ['determined', '坚定'], ['hurt', '受伤'], ['playful', '调皮'],
];

// ---------- 请求体 ----------

const clean = (s) => (s || '').replace(/\\/g, '').trim();

export function joinTags(a, b) {
  a = (a || '').trim();
  b = (b || '').trim();
  if (!a) return b;
  if (!b) return a;
  return a.replace(/[\s,]+$/, '') + ', ' + b;
}

// V5：提示词里引号包住的文字会被收集成 teXt: 块，和官网行为一致
function applyAutoText(prompt, extra) {
  if (/(?:^|[\n,])\s*text\s*:/i.test(prompt)) return prompt;
  const re = /"([^"\n]+)"|「([^」\n]+)」/g;
  const found = [];
  for (const src of [prompt, ...extra]) {
    for (const m of src.matchAll(re)) {
      const t = (m[1] ?? m[2] ?? '').trim();
      if (t) found.push(t);
    }
  }
  if (!found.length) return prompt;
  const trimmed = prompt.trimEnd();
  return `${trimmed}${trimmed.endsWith(',') ? ' ' : ', '}teXt: ${found.join('\n\n')}`;
}

export function actionOf(s) {
  if (!s.base) return 'generate';
  return s.base.mask ? 'infill' : 'img2img';
}

/**
 * 变体使用的参考图：
 * - 原图生成时记录了参考图快照（含空数组），沿用原图那一份，避免切去别的角色后回头做变体串角；
 * - 旧历史、导入图片、云端图库等没有记录快照时，补用当前面板上的参考图；
 * - 按模型能力裁剪，并保持角色参考优先于氛围参考。
 */
export function pickVaryRefs(rec, current, modelId) {
  const c = capsOf(modelById(modelId));
  const hasSavedChar = Array.isArray(rec?.charRefs);
  const hasSavedVibe = Array.isArray(rec?.vibes);
  const rawChar = hasSavedChar ? rec.charRefs : (current?.charRefs || []);
  const charRefs = c.charRef
    ? rawChar.filter((x) => x && x.enabled !== false && (c.outfitRef || x.type !== 'costume')).map((x) => ({ ...x }))
    : [];
  const rawVibe = hasSavedVibe ? rec.vibes : (current?.vibes || []);
  const vibes = c.vibe && !charRefs.length ? rawVibe.map((x) => ({ ...x })) : [];
  return {
    charRefs,
    vibes,
    charSource: charRefs.length ? (hasSavedChar ? 'record' : 'current') : null,
    vibeSource: vibes.length ? (hasSavedVibe ? 'record' : 'current') : null,
  };
}

/**
 * 根据界面状态构造 /ai/generate-image 请求体。
 * vibes: [{ encoded, strength, info }]，已经过 encode-vibe 编码
 */
export function buildGenerateBody(s, { seed, vibes = [], stream = false }) {
  const model = modelById(s.modelId);
  const action = actionOf(s);
  // V5 Curated 的重绘实际打到 V4.5 Curated 模型上，请求体也要按 V4.5 构造
  const bodyModel = action === 'infill' && model.v5 && model.curated ? modelById('nai-diffusion-4-5-curated') : model;
  const caps = capsOf(bodyModel);

  const transparent = s.transparent && caps.transparency;
  const chars = s.characters
    .filter((c) => c.enabled && c.prompt.trim())
    .slice(0, caps.maxCharacters)
    .map((c) => ({ prompt: clean(c.prompt), uc: clean(c.negative), center: { x: c.x, y: c.y } }));

  let prompt = clean(s.prompt);
  let suffix = s.quality ? qualitySuffix(bodyModel) : '';
  if (transparent) suffix = joinTags('transparent background', suffix);
  prompt = joinTags(prompt, suffix);
  if (caps.autoText) prompt = applyAutoText(prompt, chars.map((c) => c.prompt));

  const preset = UC_PRESETS.find((p) => p.id === s.ucPreset);
  const negative = joinTags(preset ? preset.text : '', clean(s.negative));

  const sampler = s.sampler;
  const p = {
    params_version: bodyModel.v5 ? 4 : 3,
    width: s.width,
    height: s.height,
    scale: s.scale,
    sampler,
    steps: s.steps,
    seed,
    n_samples: s.nSamples,
    noise_schedule: caps.noiseSchedule && NOISE_SCHEDULES.includes(s.noiseSchedule) ? s.noiseSchedule : 'karras',
    dynamic_thresholding: false,
    cfg_rescale: s.cfgRescale,
    uc: negative,
    v4_prompt: {
      caption: { base_caption: prompt, char_captions: chars.map((c) => ({ char_caption: c.prompt, centers: [c.center] })) },
      use_coords: chars.length > 0 && !s.autoPosition,
      use_order: true,
    },
    v4_negative_prompt: {
      caption: { base_caption: negative, char_captions: chars.map((c) => ({ char_caption: c.uc, centers: [c.center] })) },
      legacy_uc: false,
    },
  };
  if (!bodyModel.v5) {
    p.sm = false; // V4+ 发 true 会 500
    p.sm_dyn = false;
  }
  if (caps.variety) p.skip_cfg_above_sigma = s.variety ? 58 : null;
  if (chars.length) p.characterPrompts = chars.map((c) => ({ ...c, enabled: true }));
  if (bodyModel.v5 && sampler === 'k_euler_ancestral') {
    p.deliberate_euler_ancestral_bug = false;
    p.prefer_brownian = true;
  }
  if (transparent) {
    p.straight_alpha = true;
    p.tag_hint_transparent_background = true;
  }

  if (action !== 'generate') {
    p.image = s.base.b64;
    p.strength = s.base.strength;
    p.add_original_image = true;
  }
  if (action === 'img2img') {
    p.noise = s.base.noise;
    p.extra_noise_seed = seed;
  }
  if (action === 'infill') p.mask = s.base.mask;

  // 精准参考与 Vibe 互斥：两者都发会返回损坏的图片，与官网一致优先精准参考；V5 局部重绘暂不支持精准参考
  const refs = activeCharRefs(s.charRefs, caps, action);
  if (refs.length) {
    p.director_reference_images = refs.map((r) => (bodyModel.v5 && r.b64V5 ? r.b64V5 : r.b64));
    p.director_reference_descriptions = refs.map((r) => ({ caption: { base_caption: refBaseCaption(r, caps), char_captions: [] }, legacy_uc: false }));
    p.director_reference_strength_values = refs.map((r) => Math.min(caps.charRefStrengthMax || 1, Math.max(0, Number(r.strength ?? 1))));
    p.director_reference_secondary_strength_values = refs.map((r) => (caps.charRefFidelity ? +(1 - (r.fidelity ?? 0.8)).toFixed(3) : 0)); // 接口上 fidelity 是反的，V5 固定为 0 (fidelity=1)
    p.director_reference_information_extracted = refs.map(() => 1);
  } else if (caps.vibe && vibes.length) {
    p.reference_image_multiple = vibes.map((v) => v.encoded);
    p.reference_strength_multiple = vibes.map((v) => v.strength);
    p.reference_information_extracted_multiple = vibes.map((v) => v.info);
    p.normalize_reference_strength_multiple = true;
  }
  if (stream) p.stream = 'msgpack';

  return {
    input: prompt,
    model: action === 'infill' ? model.inpaint : model.id,
    action,
    parameters: p,
  };
}

// ---------- 点数估算 ----------
// 照搬 Aaalice_NAI_Launcher (lib/core/services/anlas_calculator.dart) 的精确公式，结果仍以实际扣费为准

const AREA_COEFF = 2.951823174884865e-6;
const STEP_AREA_COEFF = 5.753298233447344e-7;
const MAX_PER_SAMPLE_COST = 140;
const UPSCALE_OPUS_FREE_PIXELS = 640 * 640;

const stepCost = (area, steps, stepFactor = 1) => Math.ceil(AREA_COEFF * area + STEP_AREA_COEFF * area * steps * stepFactor);
const opusActive = (sub) => !!(sub?.isOpus && sub.active);
// V5 的免费张数走额度，额度用完（isNegative）就不再免费
const v5AllowanceOut = (sub) => !!sub?.usage?.isNegative;

export function estimateCost(s, sub) {
  const model = modelById(s.modelId);
  const action = actionOf(s);
  const bodyModel = action === 'infill' && model.v5 && model.curated ? modelById('nai-diffusion-4-5-curated') : model;
  const caps = capsOf(bodyModel);
  const n = Math.max(0, Number(s.nSamples) || 0);
  const area = s.width * s.height;
  // img2img 与 infill 均按底图 strength 折算；文生图 strength = 1
  const strength = s.base ? (Number(s.base.strength) || 1) : 1;
  const multiplier = model.v5 ? 1.5 : 1.0;
  let per = stepCost(area, s.steps) * multiplier;
  per = Math.max(Math.ceil(per * strength), 2);
  const invalid = per > MAX_PER_SAMPLE_COST;
  const refs = activeCharRefs(s.charRefs, caps, action).length;
  // infill 模式下不计 Vibe 费用
  const vibes = caps.vibe && action !== 'infill' && !refs ? s.vibes.length : 0;
  // 精准参考：每张参考图每样本 +5；Vibe：单次请求超过 4 张后每张 +2
  const extra = refs * 5 * n + Math.max(0, vibes - 4) * 2;
  // Opus：1MP 以内、28 步以内时，每批免掉第 1 张基础费（精准参考不再取消 Opus 基础免费，其附加费单独叠加）
  const discount = opusActive(sub) && area <= FREE_PIXELS && s.steps <= 28 && !(model.v5 && v5AllowanceOut(sub));
  const paid = discount ? Math.max(n - 1, 0) : n;
  const base = invalid ? 0 : per * paid;
  let kind = 'anlas';
  if (invalid) kind = 'invalid';
  else if (discount && paid === 0) kind = model.v5 ? 'allowance' : 'free';
  return { kind, base, extra, total: base + extra, per, discount, invalid };
}

const UPSCALE_TIERS = [[1048576, 1], [1747627, 2], [2446678, 3], [3145728, 4]];

/** 放大：按输入像素分档计费；Opus 用户 ≤ 640×640 免费；超出 3MP 返回 null */
export function upscaleCost(w, h, sub = null) {
  const area = w * h;
  if (!area || area <= 0) return null;
  if (opusActive(sub) && area <= UPSCALE_OPUS_FREE_PIXELS) return 0;
  for (const [limit, price] of UPSCALE_TIERS) if (area <= limit) return price;
  return null;
}

/**
 * 导演工具（augment-image）：按 28 步线性公式算（低于 65536 像素按 65536 计）；
 * Opus 在 ≤1024×1024 免费，但去除背景一律收费（cost * 3 + 5）。
 */
export function directorCost(tool, w, h, sub) {
  let area = w * h;
  if (!area || area <= 0) return null;
  if (area < 65536) area = 65536;
  const per = Math.max(stepCost(area, 28), 2);
  if (tool === 'bg-removal') return per * 3 + 5;
  return opusActive(sub) && area <= FREE_PIXELS ? 0 : per;
}

export const QUALITY_SUFFIXES = [
  'very aesthetic, masterpiece, no text, -0.8::feet::, rating:general',
  'very aesthetic, masterpiece, no text',
  'very aesthetic, amazing quality, no text',
];

// ---------- API ----------

export class ApiError extends Error {
  constructor(status, message, data = null) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export function createApi(getKey, onUnauthorized) {
  const encPath = (id, model, info) => `/proxy/assets/items/${id}/encoding?model=${encodeURIComponent(model)}&info=${(+info).toFixed(2)}`;
  // 二进制上传格式：4 字节长度 + meta JSON，4 字节长度 + 缩略图，剩下是原图
  function uploadFrame(meta, thumb, image) {
    const mb = new TextEncoder().encode(JSON.stringify(meta));
    const head = new DataView(new ArrayBuffer(4));
    head.setUint32(0, mb.length);
    const th = new DataView(new ArrayBuffer(4));
    th.setUint32(0, thumb ? thumb.size : 0);
    return new Blob([head, mb, th, thumb || new Blob(), image || new Blob()]);
  }

  async function request(method, path, { json, body, signal, binary = false, blob = false, stream = false } = {}) {
    const headers = { Authorization: `Bearer ${getKey()}` };
    if (json !== undefined) headers['Content-Type'] = 'application/json';
    if (body !== undefined) headers['Content-Type'] = 'application/octet-stream';
    let res;
    try {
      res = await fetch(path, { method, headers, body: json !== undefined ? JSON.stringify(json) : body, signal });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw new ApiError(0, '网络错误，连不上中转服务');
    }
    if (!res.ok) {
      let msg = res.statusText;
      let j = null;
      try {
        j = await res.json();
        msg = j.message || (typeof j.detail === 'string' ? j.detail : '') || msg;
      } catch {}
      if (res.status === 401 && msg === 'Invalid proxy key') onUnauthorized();
      // 助手的报错服务器已经写好了中文，不要套 NAI 的解释（429、402 意思不一样）
      throw new ApiError(res.status, path.startsWith('/proxy/agent/') ? msg : explain(res.status, msg, j), j);
    }
    if (stream) return res;
    if (blob) return res.blob();
    return binary ? new Uint8Array(await res.arrayBuffer()) : res.json();
  }
  return {
    me: () => request('GET', '/proxy/me'),
    mePreferences: (body) => request('PATCH', '/proxy/me/preferences', { json: body }),
    subscription: () => request('GET', '/user/subscription'),
    generate: (body, signal) => request('POST', '/ai/generate-image', { json: body, signal, binary: true }),
    generateStream: (body, signal) => request('POST', '/ai/generate-image-stream', { json: body, signal, stream: true }),
    encodeVibe: (body, signal) => request('POST', '/ai/encode-vibe', { json: body, signal, binary: true }),
    augment: (body, signal) => request('POST', '/ai/augment-image', { json: body, signal, binary: true }),
    upscale: (body, signal) => request('POST', '/ai/upscale', { json: body, signal, binary: true }),
    suggestTags: (model, prompt, signal) =>
      request('GET', `/ai/generate-image/suggest-tags?model=${encodeURIComponent(model)}&prompt=${encodeURIComponent(prompt)}&lang=en`, { signal }),
    tagSearch: (q, cat, limit, signal) =>
      request('GET', `/proxy/tags/search?q=${encodeURIComponent(q)}${cat == null ? '' : `&cat=${cat}`}&limit=${limit}`, { signal }),
    tagLookup: (names) => request('POST', '/proxy/tags/lookup', { json: { names } }),
    tagDetail: (name) => request('GET', `/proxy/tags/detail?name=${encodeURIComponent(name)}`),
    userdataGet: (kind) => request('GET', `/proxy/userdata/${kind}`),
    userdataPut: (kind, rev, data) => request('PUT', `/proxy/userdata/${kind}`, { json: { rev, data } }),
    galleryList: () => request('GET', '/proxy/gallery'),
    galleryAdd: (meta, thumb, image, signal) => request('POST', '/proxy/gallery/items', { body: uploadFrame(meta, thumb, image), signal }),
    galleryFile: (id, thumb, signal) => request('GET', `/proxy/gallery/items/${id}/${thumb ? 'thumb' : 'image'}`, { blob: true, signal }),
    galleryBatch: (op, ids, album) => request('POST', '/proxy/gallery/batch', { json: { op, ids, album } }),
    galleryAlbum: (op, id, name) => (op === 'create' ? request('POST', '/proxy/gallery/albums', { json: { name } })
      : op === 'rename' ? request('PATCH', `/proxy/gallery/albums/${id}`, { json: { name } })
        : request('DELETE', `/proxy/gallery/albums/${id}`)),
    // 参考素材库：同样的上传格式，没有原图（只导入了编码的氛围）时图片部分为空
    assetList: () => request('GET', '/proxy/assets'),
    assetAdd: (meta, thumb, image) => request('POST', '/proxy/assets/items', { body: uploadFrame(meta, thumb, image) }),
    assetFile: (id, thumb) => request('GET', `/proxy/assets/items/${id}/${thumb ? 'thumb' : 'image'}`, { blob: true }),
    assetEncoding: (id, model, info) => request('GET', encPath(id, model, info), { binary: true }),
    assetPutEncoding: (id, model, info, bytes) => request('PUT', encPath(id, model, info), { body: bytes }),
    assetUpdate: (id, body) => request('PATCH', `/proxy/assets/items/${id}`, { json: body }),
    assetBatch: (op, ids, category) => request('POST', '/proxy/assets/batch', { json: { op, ids, category } }),
    // 灵感画廊：图片站的列表和图片都经服务器代取
    booruSources: () => request('GET', '/proxy/booru/sources'),
    booruPosts: (params, signal) => request('GET', `/proxy/booru/posts?${new URLSearchParams(params)}`, { signal }),
    booruImage: (url, signal) => request('GET', `/proxy/booru/image?u=${encodeURIComponent(url)}`, { blob: true, signal }),
    // 生图助手：大模型连接存在服务器上，对话经服务器转发（流式）
    agentConfig: () => request('GET', '/proxy/agent/config'),
    agentSave: (id, body) => (id ? request('PATCH', `/proxy/agent/connections/${id}`, { json: body }) : request('POST', '/proxy/agent/connections', { json: body })),
    agentDelete: (id) => request('DELETE', `/proxy/agent/connections/${id}`),
    agentModels: (id) => request('GET', `/proxy/agent/connections/${id}/models`),
    /** 表单还没保存时拉模型列表；id 是正在编辑的连接（key 留空时用它已保存的） */
    agentProbeModels: (body) => request('POST', '/proxy/agent/connections/models', { json: body }),
    agentChat: (body, signal) => request('POST', '/proxy/agent/chat', { json: body, signal, stream: true }),
    agentSkills: () => request('GET', '/proxy/agent/skills'),
  };
}

export function explain(status, msg, data = null) {
  if (status === 401) return msg === 'Invalid proxy key' ? '访问密钥无效' : `NAI 鉴权失败：${msg}`;
  if (status === 402) return `Anlas 不足或订阅无效：${msg}`;
  if (status === 429) {
    if (data?.source === 'proxy' || /^(?:已达到|鉴权失败)/.test(msg || '')) return msg;
    return `NAI 限流（可能有人在官网同时生成）：${msg}`;
  }
  if (status === 503) return '排队超时，前面的生成还没结束';
  if (status === 413 || status === 507) return msg;
  return `${status} ${msg}`;
}

export function parseSubscription(j) {
  if (!j || typeof j !== 'object') return null;
  let anlas = 0;
  const steps = j.trainingStepsLeft;
  if (typeof steps === 'number') anlas = steps;
  else if (steps && typeof steps === 'object') anlas = (steps.fixedTrainingStepsLeft || 0) + (steps.purchasedTrainingSteps || 0);
  const u = j.usage;
  return {
    tier: j.tier ?? 0,
    isOpus: (j.tier ?? 0) >= 3,
    active: !!j.active,
    anlas,
    usage: u && typeof u.percent === 'number' ? { percent: u.percent, isNegative: !!u.isNegative } : null,
  };
}

export const TIER_NAMES = ['Paper', 'Tablet', 'Scroll', 'Opus'];

// ---------- 本地历史筛选与检索 ----------

export const HISTORY_FILTERS = [
  ['all', '全部'],
  ['gen', '生图'],
  ['vary', '变体'],
  ['upscale', '放大'],
  ['inpaint', '重绘'],
  ['charRef', '角色参考'],
  ['v5', 'V5'],
  ['v45', 'V4.5'],
];

function matchHistoryKind(r, kind) {
  if (!kind || kind === 'all') return true;
  if (kind === 'gen') return r.kind === 'gen' && !r.tool;
  if (kind === 'vary') return r.tool === '变体';
  if (kind === 'upscale') return r.tool === '放大';
  if (kind === 'inpaint') return r.tool === '重绘' || r.tool === '图生图';
  if (kind === 'charRef') return Array.isArray(r.charRefs) && r.charRefs.length > 0;
  if (kind === 'v5') return !!r.params?.modelId && modelById(r.params.modelId).v5;
  if (kind === 'v45') return !!r.params?.modelId && !modelById(r.params.modelId).v5;
  return true;
}

function historyHaystack(r) {
  const p = r.params || {};
  const parts = [p.prompt, p.negative, r.tool];
  if (p.seed != null && p.seed !== '') parts.push(String(p.seed));
  if (p.modelId) {
    const m = modelById(p.modelId);
    parts.push(p.modelId, m.label, `${m.label} ${m.sub}`);
  }
  if (Array.isArray(p.characters)) {
    for (const c of p.characters) parts.push(c?.prompt, c?.negative);
  }
  if (Array.isArray(r.charRefs)) {
    for (const x of r.charRefs) parts.push(x?.name);
  }
  if (Array.isArray(r.vibes)) {
    for (const x of r.vibes) parts.push(x?.name);
  }
  return parts.filter(Boolean).join('\n').toLowerCase();
}

export function filterHistory(items, query = '', kind = 'all') {
  const terms = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  return (items || []).filter((r) => {
    if (!matchHistoryKind(r, kind)) return false;
    if (!terms.length) return true;
    const hay = historyHaystack(r);
    return terms.every((t) => hay.includes(t));
  });
}
