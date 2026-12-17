// src/models.mjs —— 把 /v1/models 的原始条目转成 magpie 要的形状
//
// 三条实测规则：
//   ① 模型级错误用 404，不要 401（401 会停整个账号）
//   ② 图片能力按 trustoken 自己声明的 modalities 写死：声明里没有 image 就 false
//   ③ 上下文窗口：trustoken /v1/models 对 6 个模型返回 1e11（1000 亿）这类占位值，
//      不能直接用；超过 10M 的一律按静态表（1M / 256K）截断。
//
// 2026-12-18 对齐 magpie 前端规则：
//   · >= 1M 的上下文统一归一成 1_000_000（前端 ctxShort(1_048_576) 会显示 1.0M）；
//   · < 1M 保留真实值，并在 model.tag 写 K 值（256K / 259K / 400K…），已有 tag 合并到 16 字内；
//   · limit.output 只取上游真实字段（max_tokens / max_output_tokens / features.limit(s).output），
//     取不到就不写，不猜；
//   · 未知动态模型不写猜的默认倍率；只对 CATALOG 里实测过的模型写 rate；
//   · 账号级过滤：能拿到 /api/token 的 model_limits 或 /api/user/self 的 group + /api/pricing
//     的 enable_groups 就按账号权限过滤；拿不到就只信 /v1/models 与显式不可用字段；
//     过滤结果为空时回退原目录（不让账号看到空模型表）。

import { MODELS, modelEntry, BASE, staticModels } from "./context.mjs"
import {
  canonicalModelId,
  isUnavailableModelId,
  capabilitiesFor,
  apiIdOf,
  catalogEntry,
  catalogRateOf,
  normalizeContext,
  mergeContextTag,
} from "./catalog.mjs"

const STATIC_CONTEXT = new Map(MODELS.map(([id, , ctx]) => [id, ctx]))
const STATIC_VISION = new Map(MODELS.map(([id, , , vision]) => [id, !!vision]))
const STATIC_NAME = new Map(MODELS.map(([id, name]) => [id, name]))

/** 不像 chat 模型的 id：embedding / rerank / 语音 —— 列出来选中必报错 */
const NOT_CHAT = /embed|rerank|tts|whisper|asr/i

/** 生图模型：chat 列表里不列（选中必 400） */
const IMAGE_LIKE = /(^|[-_/])(image|imagen|imagine|dall-e|flux|seedream|cogview|sdxl|stable-diffusion|wanx|kolors|hidream|banana)/i

const MAX_AMOUNT = 10_000_000
const LEGACY_OUTPUT_CAP = 384_000

/**
 * 候选值逐个尝试：跳过缺失 / 非法 / 非有限正数 / 超过上限（占位值）的字段，
 * 返回第一个落在 (0, max] 内的有效数字；全部无效返回 0（不猜）。
 */
function firstValidAmount(values, max = MAX_AMOUNT) {
  for (const value of values) {
    if (value === null || value === undefined || value === "") continue
    if (typeof value === "boolean" || typeof value === "object") continue
    const n = Number(value)
    if (Number.isFinite(n) && n > 0 && n <= max) return n
  }
  return 0
}

function alnum(value) {
  return String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")
}

/** 显示名必须包含模型 id 的字母数字串，否则 magpie 前端 rawId 会把 id 小字外露 */
export function displayNameFor(id, candidate) {
  const rawId = String(id ?? "").trim()
  const name = String(candidate ?? "").trim()
  if (!rawId) return name
  if (!name) return rawId
  const idKey = alnum(rawId)
  if (!idKey || alnum(name).includes(idKey)) return name
  return `${name} (${rawId})`
}

export function isUsable(m) {
  const id = String(m?.id ?? "").trim()
  if (!id) return false
  if (isUnavailableModelId(id) || isUnavailableModelId(canonicalModelId(id))) return false
  if (NOT_CHAT.test(id)) return false
  if (IMAGE_LIKE.test(id)) return false
  if (m?.available === false || m?.enabled === false || m?.visible === false) return false
  if (m?.presentation && typeof m.presentation === "object" && m.presentation.visible === false) return false
  const status = String(m?.status ?? "").trim().toLowerCase()
  if (status === "disabled" || status === "deprecated" || status === "inactive" || status === "unavailable") return false
  const tags = Array.isArray(m?.tags) ? m.tags : []
  if (tags.some((t) => /vip|lock|pay|premium|disabled|unavailable/i.test(String(t?.value ?? t)))) return false
  return true
}

/**
 * 把上游的 features 翻成「能收图吗」。
 * trustoken 的 modalities.input 里有 image 才算；没写 / 没有 features 一律 false。
 * 这正好满足本项目的一条硬约定：deepseek-flash（公开 id deepseek-v4.1-flash-1214）
 * 官方支持图片，但 trustoken 没开，写 false 就不会把图片发出去（发出去会被路由到
 * glm-5.3-flash，见 README）。
 */
export function visionOf(m) {
  const mods = m?.features?.modalities?.input
  if (Array.isArray(mods)) return mods.includes("image")
  return STATIC_VISION.get(canonicalModelId(String(m?.id ?? ""))) === true
}

/**
 * 上下文：兼容 features.limit.context 与 features.limits.context（上游文档与实现写法不一致）；
 * 依次尝试全部候选字段，跳过超过 10M 的占位值，取第一个有效值；都没有才退回静态表，
 * 静态表也没有就不猜（返回 0）。>= 1M 归一到 1_000_000。
 */
export function contextOf(m) {
  const id = canonicalModelId(String(m?.id ?? "").trim())
  const raw = firstValidAmount([
    m?.features?.limit?.context,
    m?.features?.limits?.context,
    m?.limit?.context,
    m?.context_length,
    m?.max_input_tokens,
  ])
  if (raw > 0) return normalizeContext(raw)
  return normalizeContext(STATIC_CONTEXT.get(id) ?? 0)
}

/**
 * 输出上限：只认上游真实字段（features.limit(s).output、max_tokens / max_output_tokens 等）。
 * 依次尝试全部候选字段，跳过占位值；都取不到就返回 0，调用方不写 limit.output —— 绝不猜。
 */
export function outputOf(m) {
  return firstValidAmount([
    m?.features?.limit?.output,
    m?.features?.limits?.output,
    m?.features?.max_tokens,
    m?.features?.max_output_tokens,
    m?.limit?.output,
    m?.max_output_tokens,
    m?.max_tokens,
  ])
}

export function nameOf(m) {
  const id = canonicalModelId(String(m?.id ?? "").trim())
  // 目录里的模型以 catalog 显示名为准（保证显示名包含公开 id 的字母数字串，UI 不外露 raw id）
  const staticName = STATIC_NAME.get(id)
  if (staticName) return staticName
  return displayNameFor(id, m?.name ?? m?.display_name ?? m?.id ?? "")
}

/**
 * 组装 magpie 的模型表。
 * 上游 live 的旧 id / 别名统一归一成公开 id；只输出公开 id，apiId/api.id 指回上游真实 id。
 * @param {object[]} live  /v1/models 的 data
 * @param {(id:string,name:string,vision:boolean,opts:object)=>object} entry
 */
export function buildModels(live, entry = modelEntry) {
  const out = {}
  for (const m of live || []) {
    if (!isUsable(m)) continue
    const rawId = String(m?.id ?? "").trim()
    const id = canonicalModelId(rawId)
    if (!id || out[id]) continue
    const rate = catalogRateOf(id)
    const caps = capabilitiesFor(id)
    // live features 只覆盖上下文/视觉/输出/已有 tag；reasoning/toolcall 等仍按 catalog 的逐模型能力
    out[id] = entry(id, nameOf(m), visionOf(m), {
      context: contextOf(m),
      output: outputOf(m),
      rate,
      capabilities: caps,
      existingTag: typeof m?.tag === "string" ? m.tag : "",
    })
  }
  return out
}

/**
 * 把旧版本快照 / 外部模型表里的键与条目归一到当前公开 id（例如旧快照里的 deepseek-flash）。
 * 重新过滤不可用条目，并刷新 name / limit.context / limit.output / tag / rate：
 *   · >= 1M 的上下文归一成 1_000_000；< 1M 重新合并 K tag（先剥离旧 K 片段）；
 *   · 真实上游 output（例如 384_000）与旧版猜测值无法从数值本身可靠区分，默认保留；
 *     只有调用方显式声明来源是旧默认（legacyOutput:true）时，才清掉恰好等于
 *     min(384_000, context) 的旧猜测值；其余无效/占位 output 一律省略；
 *   · 未知模型不再保留猜的默认倍率。
 */
export function normalizeModelTable(models, { legacyOutput = false } = {}) {
  if (!models || typeof models !== "object" || Array.isArray(models)) return null
  const out = {}
  for (const [key, value] of Object.entries(models)) {
    if (!value || typeof value !== "object") continue
    const rawId = String(value.id ?? key ?? "").trim()
    if (!rawId) continue
    if (!isUsable({ ...value, id: rawId })) continue
    const id = canonicalModelId(rawId)
    if (!id || out[id]) continue
    const known = catalogEntry(id)
    const staticName = STATIC_NAME.get(id)
    const rawCtx = Number(value.limit?.context)
    const ctxSource = rawCtx > 0 && rawCtx <= MAX_AMOUNT ? rawCtx : (STATIC_CONTEXT.get(id) ?? 0)
    const ctx = normalizeContext(ctxSource)
    const rawOut = Number(value.limit?.output)
    const legacyGuess = Math.min(LEGACY_OUTPUT_CAP, rawCtx > 0 ? rawCtx : (STATIC_CONTEXT.get(id) ?? 1_000_000))
    const outValid = Number.isFinite(rawOut) && rawOut > 0 && rawOut <= MAX_AMOUNT
    const output = outValid && !(legacyOutput === true && rawOut === legacyGuess) ? rawOut : 0
    const limit = {}
    const inputLimit = Number(value.limit?.input)
    if (Number.isFinite(inputLimit) && inputLimit > 0) limit.input = inputLimit
    if (ctx > 0) limit.context = ctx
    if (output > 0) limit.output = output
    const mergedTag = mergeContextTag(ctx, value.tag)
    const upstreamId = apiIdOf(id) || id
    const next = {
      ...value,
      id,
      name: staticName ?? displayNameFor(id, value.name ?? rawId),
    }
    if (Object.keys(limit).length) next.limit = limit
    else delete next.limit
    if (mergedTag) next.tag = mergedTag
    else delete next.tag
    if (known) next.rate = known.rate.input
    else delete next.rate
    if (upstreamId !== id) next.apiId = upstreamId
    else delete next.apiId
    if (value.api && typeof value.api === "object") {
      next.api = { ...value.api, id: upstreamId }
    }
    out[id] = next
  }
  return out
}

/**
 * 动态目录优先的三态合并：
 *   · live 里有可用模型（buildModels 非空）→ **只**返回 live 的模型。
 *     上游已下架但静态表还留着的项（hy3 / hy4-preview / kimi/kimi-k3 之类）随之消失，
 *     不会出现在 magpie 模型表里被选中；live 缺字段仍由 nameOf/visionOf/contextOf 兜底。
 *   · live 为空 / 全是不可用条目 → 退回静态表兜底（未登录、接口抖动时不返回空表）。
 *   · live 里账号没权限的模型不会凭空冒出来。
 */
export function mergeModels(live, access = null) {
  const built = buildModels(live)
  if (Object.keys(built).length > 0) {
    if (access) {
      const filtered = filterModelsByAccess(built, access)
      if (Object.keys(filtered).length > 0) return filtered
    }
    return built
  }
  return staticModels()
}

// ── 账号级可用模型过滤 ────────────────────────────────────────────────
//
// 拿不到账号权限字段时返回 null（调用方不做额外过滤，只信 /v1/models + isUsable）；
// 拿到了就按 token.model_limits 与 group + /api/pricing.enable_groups 的交集过滤。
// 过滤结果为空时由调用方回退原目录，避免把账号的模型表清空。

function normKey(value) {
  return String(value ?? "").trim().replace(/^sk-/, "")
}

function normFieldName(key) {
  return String(key ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")
}

/** 字段名大小写 / 下划线不敏感读取（enable_groups / enableGroups / Enable_Groups 都认） */
function fieldValue(row, names) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return undefined
  const map = new Map()
  for (const [key, value] of Object.entries(row)) map.set(normFieldName(key), value)
  for (const name of names) {
    const key = normFieldName(name)
    if (map.has(key)) return map.get(key)
  }
  return undefined
}

/** 标量文本：字符串 / 数字直接转；对象尽力从 name/id/code/value 里取，拿不到返回空串 */
function scalarText(value) {
  if (typeof value === "string") return value.trim()
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const key of ["name", "id", "code", "value"]) {
      const inner = fieldValue(value, [key])
      if (typeof inner === "string" && inner.trim()) return inner.trim()
      if (typeof inner === "number" && Number.isFinite(inner)) return String(inner)
    }
  }
  return ""
}

function truthyFlag(value) {
  if (value === true || value === 1) return true
  if (typeof value === "number") return false
  const text = String(value ?? "").trim().toLowerCase()
  return text === "1" || text === "true" || text === "yes" || text === "on"
}

function parseModelList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v ?? "").trim()).filter(Boolean)
  if (typeof value === "string") {
    const text = value.trim()
    if (!text) return []
    if (text.startsWith("[")) {
      try {
        const parsed = JSON.parse(text)
        if (Array.isArray(parsed)) return parseModelList(parsed)
      } catch {}
    }
    return text.split(/[,\s]+/).map((v) => v.trim()).filter(Boolean)
  }
  return []
}

const PRICING_NAME_FIELDS = ["model_name", "modelName", "model", "id", "name"]

function rowHasName(row) {
  return PRICING_NAME_FIELDS.some((field) => scalarText(fieldValue(row, [field])) !== "")
}

function objectRowsOf(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return []
  return Object.entries(obj).map(([key, row]) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return row
    if (rowHasName(row)) return row
    return { ...row, model_name: key }
  })
}

function rowsOf(value) {
  if (Array.isArray(value)) return value
  if (Array.isArray(value?.data)) return value.data
  if (Array.isArray(value?.data?.items)) return value.data.items
  if (Array.isArray(value?.items)) return value.items
  if (value?.data && typeof value.data === "object") return objectRowsOf(value.data)
  return []
}

/**
 * 从 /api/token 列表里找当前 apiKey 对应的令牌：
 *   · group：令牌分组（new-api 令牌分组会覆盖用户分组）；
 *   · modelLimits：model_limits_enabled 为真且 model_limits 非空时的允许模型集合。
 * 找不到对应令牌或没有限制字段时返回 null。
 */
export function tokenAccessOf(tokens, apiKey) {
  const rows = rowsOf(tokens)
  if (rows.length === 0) return null
  const key = normKey(apiKey)
  if (!key) return null
  const match = rows.find((t) => t && typeof t === "object" && normKey(fieldValue(t, ["key", "api_key", "apiKey", "token"])) === key)
  if (!match) return null
  const group = scalarText(fieldValue(match, ["group", "group_name"]))
  let modelLimits = null
  if (truthyFlag(fieldValue(match, ["model_limits_enabled", "modelLimitsEnabled", "limits_enabled"]))) {
    const list = parseModelList(fieldValue(match, ["model_limits", "modelLimits"]))
    if (list.length > 0) {
      modelLimits = new Set(list.map((id) => canonicalModelId(id)).filter(Boolean))
    }
  }
  return { modelLimits, group }
}

/**
 * 从 /api/pricing 的 enable_groups（或 groups）字段按账号分组筛出可用模型。
 * 行里缺 model_name/id 时允许由调用方（fetchPricing）按对象键补好 model_name。
 * 没有 enable_groups 字段或没有分组时返回 null（不据此过滤）。
 */
export function groupAllowedModels(pricing, group) {
  const g = scalarText(group).toLowerCase()
  if (!g) return null
  const rows = rowsOf(pricing)
  if (rows.length === 0) return null
  let sawGroups = false
  const allowed = new Set()
  for (const row of rows) {
    if (!row || typeof row !== "object") continue
    const groups = fieldValue(row, ["enable_groups", "enableGroups", "groups"])
    if (!Array.isArray(groups)) continue
    sawGroups = true
    if (groups.some((x) => scalarText(x).toLowerCase() === g)) {
      const rawName = fieldValue(row, ["model_name", "modelName", "model", "id", "name"])
      const name = scalarText(rawName)
      if (name) allowed.add(canonicalModelId(name))
    }
  }
  return sawGroups ? allowed : null
}

/** 按账号权限过滤模型表；空集合表示「有过滤条件但一个都不允许」，由调用方决定回退 */
export function filterModelsByAccess(models, access = {}) {
  if (!models || typeof models !== "object") return {}
  const limits = access?.modelLimits instanceof Set ? access.modelLimits : null
  const allowed = access?.allowedModels instanceof Set ? access.allowedModels : null
  if (!limits && !allowed) return models
  const out = {}
  for (const [id, entry] of Object.entries(models)) {
    const canon = canonicalModelId(id)
    if (limits && !limits.has(canon) && !limits.has(id)) continue
    if (allowed && !allowed.has(canon) && !allowed.has(id)) continue
    out[id] = entry
  }
  return out
}

/**
 * 读取账号可用模型线索（best-effort，失败一律当拿不到）：
 *   /api/token 的 model_limits / group、/api/user/self 的 group、/api/pricing 的 enable_groups。
 * 没有账号登录令牌（纯 API Key 登录）或三路都没拿到可用字段时返回 null。
 */
export async function loadAccountAccess({ auth, apiKey, fetchSelf, fetchTokenList, fetchPricing } = {}) {
  const token =
    String(auth?.accountToken ?? "").trim() ||
    (auth?.type === "api" ? "" : String(auth?.refresh ?? "").trim())
  if (!token) return null
  const uid = auth?.uid
  const settle = (fn) =>
    typeof fn === "function" ? Promise.resolve().then(() => fn(token, uid)).catch(() => null) : Promise.resolve(null)
  const [self, tokens, pricing] = await Promise.all([settle(fetchSelf), settle(fetchTokenList), settle(fetchPricing)])
  const selfData = self && typeof self === "object" && self.data && typeof self.data === "object" ? self.data : self
  const tokenInfo = tokenAccessOf(tokens, apiKey)
  const selfGroup = scalarText(
    fieldValue(selfData, ["group", "user_group", "userGroup", "plan", "level"]),
  )
  const group = tokenInfo?.group || selfGroup
  const modelLimits = tokenInfo?.modelLimits ?? null
  const allowedModels = groupAllowedModels(pricing, group)
  if (!modelLimits && !allowedModels) return null
  return { modelLimits, allowedModels }
}

export { modelEntry, BASE }
