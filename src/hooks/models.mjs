// ⑦ provider.models(provider, { auth }) —— 每账号的模型目录（带 TTL 缓存 / single-flight / last-good）
//
// 四态：
//   ① 内存缓存命中（TTL 10 分钟，上限 64 个账号）→ 直接返回（不重复请求上游）
//   ② 并发请求同一个账号 → 共用一次 in-flight（single-flight）
//   ③ 上游失败 / 返回空 → 失败**不缓存**：退回该账号上次成功快照（store.mjs 的
//      readSnapshot/writeSnapshot；只存模型元数据，不存 token / 不存凭据），再退回静态表
//   ④ 成功 → buildModels(live)（live 优先，live 里没有的静态项不出现），
//      能拿到账号权限线索（/api/token 的 model_limits、/api/user/self 的 group +
//      /api/pricing 的 enable_groups）就按账号过滤；过滤结果为空回退原目录。
//      只有真正的 live 账号目录才写缓存/快照；静态兜底不冒充账号成功快照写入。
//
// 注意：登录失效不在这里抛 signIn:"expired"（上游 401/403 也可能只是网关/WAF 抖动）。
// 静态表兜底，账号状态交给 usage/refresh 判。

import { staticModels } from "../context.mjs"
import { fetchV1Models, fetchSelf, fetchTokenList, fetchPricing } from "../api.mjs"
import { buildModels, filterModelsByAccess, loadAccountAccess, normalizeModelTable } from "../models.mjs"
import { accountKeyOf } from "../infra/request-gate.mjs"
import { readSnapshot, writeSnapshot } from "../store.mjs"

export const MODEL_CACHE_TTL_MS = 10 * 60_000
export const MODEL_CACHE_MAX = 64
export const ACCESS_TIMEOUT_MS = 4_000

function withTimeout(promise, ms) {
  if (!(ms > 0)) return promise
  return new Promise((resolve) => {
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => done(null), ms)
    timer.unref?.()
    Promise.resolve(promise).then(done, () => done(null))
  })
}

export function makeModels(c, deps = {}) {
  const fetcher = deps.fetchV1Models ?? ((apiKey) => fetchV1Models(apiKey))
  const readSelf = deps.fetchSelf ?? ((token, uid) => fetchSelf(token, uid))
  const readTokens = deps.fetchTokenList ?? ((token, uid) => fetchTokenList(token, uid))
  const readPricing = deps.fetchPricing ?? ((token, uid) => fetchPricing(token, uid))
  const accessLoader =
    deps.loadAccountAccess ??
    ((auth, apiKey) =>
      loadAccountAccess({ auth, apiKey, fetchSelf: readSelf, fetchTokenList: readTokens, fetchPricing: readPricing }))
  const accessTimeoutMs = deps.accessTimeoutMs ?? ACCESS_TIMEOUT_MS
  const now = deps.now ?? (() => Date.now())
  const ttlMs = deps.ttlMs ?? MODEL_CACHE_TTL_MS
  const maxCache = deps.maxCache ?? MODEL_CACHE_MAX
  const readSnap = deps.readSnapshot ?? ((siteId) => readSnapshot(siteId))
  const writeSnap = deps.writeSnapshot ?? ((siteId, models) => writeSnapshot(siteId, models))
  const log = deps.onWriteError ?? (() => {})

  /** @type {Map<string, { models: object, at: number }>} */
  const cache = new Map()
  /** @type {Map<string, Promise<object>>} */
  const inflight = new Map()

  const touch = (key, entry) => {
    if (cache.has(key)) cache.delete(key)
    cache.set(key, entry)
    while (cache.size > Math.max(1, maxCache)) {
      const oldest = cache.keys().next().value
      cache.delete(oldest)
    }
  }

  const snapshotOf = (key) => {
    try {
      const snap = readSnap(`trustoken-${key}`)
      const models = normalizeModelTable(snap?.models)
      if (!models || typeof models !== "object" || Array.isArray(models)) return null
      if (Object.keys(models).length === 0) return null
      return models
    } catch {
      return null
    }
  }

  return async (_provider, { auth } = {}) => {
    const fallback = staticModels()
    if (!auth) return fallback

    const apiKey = auth.type === "api" ? auth.key : auth.apiKey || auth.access
    if (!apiKey) return fallback
    const key = accountKeyOf(apiKey)

    const hit = cache.get(key)
    if (hit && now() - hit.at < ttlMs) {
      touch(key, hit)
      return hit.models
    }

    const pending = inflight.get(key)
    if (pending) return pending

    const task = (async () => {
      const accessPromise = Promise.resolve()
        .then(() => accessLoader(auth, apiKey))
        .catch(() => null)
      const filteredByAccess = (models, access) => {
        if (!access) return models
        const filtered = filterModelsByAccess(models, access)
        return Object.keys(filtered).length > 0 ? filtered : models
      }
      const snapshotWithAccess = async () => {
        const snap = snapshotOf(key)
        if (!snap) return null
        const access = await withTimeout(accessPromise, Math.min(accessTimeoutMs, 1_500))
        return filteredByAccess(snap, access)
      }
      let live
      try {
        live = await fetcher(apiKey)
      } catch {
        // 失败不缓存：下次调用会重新拉
        return (await snapshotWithAccess()) ?? fallback
      }
      if (!Array.isArray(live) || live.length === 0) {
        // 空目录不算成功：不写缓存、不更新快照
        return (await snapshotWithAccess()) ?? fallback
      }
      const built = buildModels(live)
      if (Object.keys(built).length === 0) {
        // live 全是不可用条目：按「过滤结果为空回退原目录」走快照/静态兜底；
        // 静态兜底不写缓存/账号快照，避免冒充账号成功目录
        return (await snapshotWithAccess()) ?? fallback
      }
      const access = await withTimeout(accessPromise, accessTimeoutMs)
      const models = filteredByAccess(built, access)
      touch(key, { models, at: now() })
      try {
        const ok = writeSnap(`trustoken-${key}`, models)
        if (ok === false) log("模型目录快照未落盘")
      } catch (e) {
        log(`模型目录快照写失败：${String(e?.message ?? e).slice(0, 120)}`)
      }
      return models
    })().finally(() => {
      if (inflight.get(key) === task) inflight.delete(key)
    })
    inflight.set(key, task)
    return task
  }
}
