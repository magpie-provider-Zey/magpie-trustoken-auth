// src/catalog.mjs —— 模型目录唯一事实源（MODELS + RATES + 别名 + 不可用名单 + 能力）
//
// 以前静态模型表在 context.mjs、倍率表在 rates.mjs，两张表要手工同步；
// 现在都从 CATALOG 派生。改模型只改这一处。
// 实测数据来源与口径见 src/rates.mjs 顶部与 docs/internals.md（2026-10-29 倍率实测，
// 2026-12-17 /v1/models 12 个 id 对齐）。

/** 每个模型的倍率（quota/token）与能力；listed=false 的条目只保留倍率，不进静态模型表 */
export const CATALOG = Object.freeze([
  {
    id: "auto",
    name: "Auto（动态优选）",
    context: 1_000_000,
    vision: false,
    rate: { input: 0.7502, output: 2.9983 },
    capabilities: { reasoning: true, toolcall: true, efforts: ["low", "medium", "high"] },
  },
  {
    // 公开 id 按显示名选定（显示名的字母数字串包含 id 的字母数字串）；
    // 上游 /v1/models 与请求体仍用真实 id `deepseek-flash`（见 apiId 与 loader 映射）。
    id: "deepseek-v4.1-flash-1214",
    name: "DeepSeek V4.1 Flash 1214",
    apiId: "deepseek-flash",
    context: 1_000_000,
    vision: false,
    rate: { input: 0.7498, output: 2.9984 },
    capabilities: { reasoning: true, toolcall: true, efforts: ["low", "medium", "high"] },
  },
  {
    id: "qwen3.8-flash",
    name: "Qwen 3.8 Flash",
    context: 1_000_000,
    vision: true,
    rate: { input: 0.7471, output: 2.2538 },
    capabilities: { reasoning: true, toolcall: true, efforts: ["low", "medium", "high"] },
  },
  {
    id: "hy4-flash",
    name: "Hunyuan HY4 Flash",
    context: 1_000_000,
    vision: false,
    rate: { input: 0.75, output: 3.0 },
    capabilities: { reasoning: true, toolcall: true, efforts: ["low", "medium", "high"] },
  },
  {
    id: "deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
    context: 1_000_000,
    vision: false,
    rate: { input: 0.75, output: 3.0 },
    capabilities: { reasoning: true, toolcall: true, efforts: ["low", "medium", "high"] },
  },
  {
    id: "Doubao-Seed-2.1-Pro",
    name: "Doubao Seed 2.1 Pro",
    context: 256_000,
    vision: false,
    rate: { input: 2.25, output: 11.5 },
    capabilities: { reasoning: true, toolcall: true, efforts: ["low", "medium", "high"] },
  },
  {
    id: "Doubao-Seed-2.1-Turbo",
    name: "Doubao Seed 2.1 Turbo",
    context: 256_000,
    vision: false,
    rate: { input: 2.2498, output: 11.5001 },
    capabilities: { reasoning: true, toolcall: true, efforts: ["low", "medium", "high"] },
  },
  {
    id: "glm-5.2",
    name: "GLM 5.2",
    context: 1_000_000,
    vision: false,
    rate: { input: 0.75, output: 3.0 },
    capabilities: { reasoning: true, toolcall: true, efforts: ["low", "medium", "high"] },
  },
  {
    id: "glm-5.3-flash",
    name: "GLM 5.3 Flash",
    context: 1_000_000,
    vision: false,
    rate: { input: 0.75, output: 3.0 },
    capabilities: { reasoning: true, toolcall: true, efforts: ["low", "medium", "high"] },
  },
  {
    id: "kimi-k3.1-pro",
    name: "Kimi K3.1 Pro",
    context: 1_000_000,
    vision: false,
    rate: { input: 0.75, output: 3.0 },
    capabilities: { reasoning: true, toolcall: true, efforts: ["low", "medium", "high"] },
  },
  {
    id: "qwen3.8-max",
    name: "Qwen 3.8 Max",
    context: 1_000_000,
    vision: false,
    rate: { input: 0.75, output: 3.0 },
    capabilities: { reasoning: true, toolcall: true, efforts: ["low", "medium", "high"] },
  },
  {
    id: "xiaomi/mimo-v2.5-pro",
    name: "Xiaomi MiMo v2.5 Pro",
    context: 256_000,
    vision: false,
    rate: { input: 0.75, output: 3.0 },
    capabilities: { reasoning: true, toolcall: true, efforts: ["low", "medium", "high"] },
  },
  // 历史实测过、但已不在当前 /v1/models 目录里的条目：只保留倍率查询，不进静态模型表
  {
    id: "glm-4.5-air",
    name: "GLM 4.5 Air",
    context: 256_000,
    vision: false,
    listed: false,
    rate: { input: 0.8768, output: 5.9828 },
    capabilities: { reasoning: true, toolcall: true },
  },
])

/** 静态模型表形状 [id, 显示名, 上下文窗口, 是否图片输入]（只取 listed 不为 false 的） */
export const MODELS = Object.freeze(
  CATALOG.filter((e) => e.listed !== false).map((e) => [e.id, e.name, e.context, !!e.vision]),
)

/** 倍率表（由 CATALOG 生成，键与历史 RATES 一致） */
export const RATES = Object.freeze(
  Object.fromEntries(CATALOG.map((e) => [e.id, { input: e.rate.input, output: e.rate.output }])),
)

/** 模型 tag 最多 16 个 Unicode 字符（与 magpie 宿主 tagOf 的截断口径一致） */
export const TAG_MAX_CHARS = 16

/**
 * 上下文窗口归一：>= 1,000,000 统一写成 1,000,000，让前端 ctxShort 显示 1M 而不是 1.0M；
 * < 1M 保留原值。无效值返回 0（不猜）。
 */
export function normalizeContext(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n >= 1_000_000 ? 1_000_000 : n
}

/** 不满 1M 的模型用模型 tag 显示 K 值（magpie 前端只给 >=1M 画上下文徽章） */
export function contextTagFor(context) {
  const n = Number(context)
  if (!Number.isFinite(n) || n <= 0 || n >= 1_000_000) return ""
  const k = Math.round(n / 1_000)
  return k > 0 ? `${k}K` : ""
}

const OLD_CONTEXT_TAG = /^\d+K$/i

/**
 * 截断模型 tag：总长（UTF-16 口径）不超过 max，且不切开代理对（emoji 等）。
 * 先 trim，再按码点累加；放不下下一个码点时停止。
 */
export function clipModelTag(value, max = TAG_MAX_CHARS) {
  const text = String(value ?? "").trim()
  if (text.length <= max) return text
  let out = ""
  for (const ch of text) {
    if (out.length + ch.length > max) break
    out += ch
  }
  return out.trim()
}

/**
 * 剥离已有 tag 里的旧上下文 K 片段（<1M 与 >=1M 都用）：旧版本可能写入
 * 「256K」「256K · fast」「259K · 256K · fa」之类，先剥掉纯 K 片段再与新 K 合并，
 * 避免出现重复 K 或把有效信息挤出 16 字。
 */
function stripOldContextTags(value) {
  const text = String(value ?? "").trim()
  if (!text) return ""
  const parts = text
    .split(/\s*[·•|,;/]\s*/)
    .map((part) =>
      part
        .split(/\s+/)
        .filter((token) => token && !OLD_CONTEXT_TAG.test(token))
        .join(" "),
    )
    .map((part) => part.trim())
    .filter(Boolean)
  const seen = new Set()
  const kept = []
  for (const part of parts) {
    const key = part.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    kept.push(part)
  }
  return kept.join(" · ")
}

/**
 * 合并上下文 K tag 与已有 tag：
 *   · 先剥离已有旧 K 片段（<1M 与 >=1M 一致），保留其它 tag 信息并去重；
 *   · 不满 1M：优先 `K · 原tag`，放不下 16 字时优先紧凑形式 `K·原tag`；
 *     仍放不下时保留 K，把原 tag 截短并以 `…` 结尾；截断按代理对安全处理；
 *   · 原 tag 为空只写 K；>= 1M 不写 K tag，只保留（剥离旧 K 后的）原 tag。
 */
export function mergeContextTag(context, existingTag) {
  const kept = stripOldContextTags(existingTag)
  const kTag = contextTagFor(context)
  if (!kTag) return clipModelTag(kept)
  if (!kept) return clipModelTag(kTag)
  const spaced = `${kTag} · ${kept}`
  if (spaced.length <= TAG_MAX_CHARS) return spaced
  const compact = `${kTag}·${kept}`
  if (compact.length <= TAG_MAX_CHARS) return compact
  const prefix = `${kTag}·`
  const room = TAG_MAX_CHARS - prefix.length - 1
  if (room <= 0) return clipModelTag(kTag)
  const head = clipModelTag(kept, room)
  if (!head) return clipModelTag(prefix)
  return `${prefix}${head}…`
}

/** 目录里实测过的模型才返回倍率；未知模型返回 0（调用方省略 rate，不写猜测值） */
export function catalogRateOf(id) {
  const entry = catalogEntry(id)
  const rate = Number(entry?.rate?.input)
  return Number.isFinite(rate) && rate > 0 ? rate : 0
}

/**
 * 明确下架的模型 id：测试与过滤都用这一份，不再散落正则或注释。
 * live /v1/models 若还回这些 id，也不列进 magpie 模型表。
 */
export const UNAVAILABLE_MODEL_IDS = Object.freeze(["hy3", "hy4-preview", "kimi/kimi-k3", "kimi-k3"])

/**
 * 显式别名（历史名 / 上游旧名 → 当前目录 id）。
 * 用于请求 id 映射、live 目录去重、回显归一；未在表里的 id 一律透传，不猜。
 * 2026-12-17：旧公开 id `deepseek-flash` 与历史别名都归到新公开 id；
 * 请求侧再由 `apiId` 映射回上游真实 id `deepseek-flash`。
 */
export const MODEL_ALIASES = Object.freeze({
  "deepseek-flash": "deepseek-v4.1-flash-1214",
  "deepseek-v4.1-flash": "deepseek-v4.1-flash-1214",
  "deepseek-v4.1-flash-1017": "deepseek-v4.1-flash-1214",
  "hunyuan-4-flash": "hy4-flash",
  "glm-5.3": "glm-5.3-flash",
  "kimi-k3": "kimi-k3.1-pro",
  "kimi-k3-pro": "kimi-k3.1-pro",
})

/**
 * 上游可能回显的「槽位名」：response.model 如果是这些值而不是请求的模型，
 * 视为槽位回声，重写成请求的模型。未知值不动（真实换模型必须可见）。
 */
export const ECHO_SLOT_LABELS = Object.freeze(["auto", "default", "trustoken", "aipy", "aipy-pro"])

/** 已知假标签（目前无实测假标签；保留空表，真遇到再往这里加，不要宽泛匹配） */
export const FAKE_SERVED_MODEL_LABELS = Object.freeze({})

export function catalogEntry(id) {
  const raw = String(id ?? "").trim()
  if (!raw) return null
  const direct = CATALOG.find((e) => e.id === raw)
  if (direct) return direct
  const canonical = canonicalModelId(raw)
  const byCanonical = CATALOG.find((e) => e.id === canonical)
  if (byCanonical) return byCanonical
  return CATALOG.find((e) => e.apiId && e.apiId === raw) ?? null
}

/**
 * 公开 id / 别名 / 上游 id → 上游真实请求 id。
 * 目录里的条目用 `apiId`（未写就是自身 id）；未知 id 原样返回。
 */
export function apiIdOf(id) {
  const raw = String(id ?? "").trim()
  const entry = catalogEntry(raw)
  return entry?.apiId ?? entry?.id ?? raw
}

/**
 * 请求体里的 model → 上游真实 id。
 * 只处理目录里认识的公开 id / 别名（含可选的 `trustoken/` 前缀）；
 * 已是上游 id 或未知 id 返回 null，调用方保持原请求不动。
 */
export function upstreamModelOfRequest(id) {
  const raw = String(id ?? "").trim()
  if (!raw) return null
  const bare = raw.replace(/^(?:trustoken|aipy-pro|aipy)\//i, "")
  const entry = catalogEntry(bare)
  if (!entry) return null
  const upstream = entry.apiId ?? entry.id
  return upstream === raw ? null : upstream
}

export function capabilitiesFor(id) {
  const e = catalogEntry(String(id ?? ""))
  return e ? { reasoning: true, toolcall: true, ...e.capabilities } : { reasoning: true, toolcall: true }
}

export function isUnavailableModelId(id) {
  return UNAVAILABLE_MODEL_IDS.includes(String(id ?? "").trim())
}

export function canonicalModelId(id) {
  const raw = String(id ?? "").trim()
  return MODEL_ALIASES[raw] ?? raw
}

/**
 * 请求 / 回显标签 → 目录公开 id。
 * 认公开 id、MODEL_ALIASES 别名、上游 apiId、显示名与 trustoken/ 等前缀（大小写不敏感）；
 * 未知模型原样返回（trim 后），不猜、不把别的模型归到目录条目。
 */
export function publicModelIdOf(id) {
  const raw = String(id ?? "").trim()
  if (!raw) return ""
  const bare = raw.replace(/^(?:trustoken|aipy-pro|aipy)\//i, "").trim()
  if (!bare) return raw
  const entry = catalogEntry(bare) ?? catalogEntry(bare.toLowerCase())
  if (entry) return entry.id
  const lower = bare.toLowerCase()
  const byName = CATALOG.find((e) => String(e.name ?? "").toLowerCase() === lower)
  if (byName) return byName.id
  return bare
}
