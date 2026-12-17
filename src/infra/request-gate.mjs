// src/infra/request-gate.mjs —— 插件内的请求闸门：按账号冷却 + 并发上限 + 节流抖动 + Retry-After
//
// 照 marvis src/marvis/request-gate.mjs 的思路，但按 trustoken 的账号模型拆开：
//   · 每个账号（key = 凭据哈希，绝不用 provider id）各有 cooldownUntil；
//   · 全局串行节流（最小起始间隔 + 随机抖动），并把同时在飞的请求数限制在 maxConcurrent；
//   · 402 额度 / 403 风控或拒绝 / 429 限流 → 记冷却；429 优先取 Retry-After（封顶 30 分钟）；
//   · 冷却剩余 > maxWaitMs（默认 10 秒）时不空等：acquire 直接返回 blocked，由调用方回 429。

import { createHash } from "node:crypto"

function envNumber(name, fallback) {
  const raw = process.env[name]
  if (raw === undefined || raw === "") return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}

/** 凭据 → 稳定的账号键；绝不把原始 token 写进日志或缓存键 */
export function accountKeyOf(secret) {
  return createHash("sha256").update(String(secret ?? "")).digest("hex").slice(0, 16)
}

/**
 * 解析 Retry-After：纯数字秒，或 HTTP-date。返回毫秒（>=0）；解析不了返回 0。
 */
export function parseRetryAfter(value, now = Date.now()) {
  if (value === undefined || value === null) return 0
  const raw = String(value).trim()
  if (!raw) return 0
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const sec = Number(raw)
    return Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : 0
  }
  const at = Date.parse(raw)
  if (!Number.isFinite(at)) return 0
  return Math.max(0, at - now)
}

export const DEFAULT_MIN_INTERVAL_MS = 120
export const DEFAULT_JITTER_MS = 80
export const DEFAULT_MAX_CONCURRENT = 4
export const DEFAULT_QUOTA_COOLDOWN_MS = 30 * 60_000
export const DEFAULT_RATE_COOLDOWN_MS = 60_000
export const DEFAULT_FORBIDDEN_COOLDOWN_MS = 60_000
export const DEFAULT_MAX_COOLDOWN_MS = 30 * 60_000
export const DEFAULT_MAX_WAIT_MS = 10_000

export function createRequestGate({
  minIntervalMs = envNumber("TRUSTOKEN_MIN_INTERVAL_MS", DEFAULT_MIN_INTERVAL_MS),
  jitterMs = envNumber("TRUSTOKEN_JITTER_MS", DEFAULT_JITTER_MS),
  maxConcurrent = envNumber("TRUSTOKEN_MAX_CONCURRENT", DEFAULT_MAX_CONCURRENT),
  quotaCooldownMs = DEFAULT_QUOTA_COOLDOWN_MS,
  rateCooldownMs = DEFAULT_RATE_COOLDOWN_MS,
  forbiddenCooldownMs = DEFAULT_FORBIDDEN_COOLDOWN_MS,
  maxCooldownMs = DEFAULT_MAX_COOLDOWN_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
} = {}) {
  let chain = Promise.resolve()
  let lastStartAt = -Infinity
  let active = 0
  const waiters = []
  /** @type {Map<string, { until: number, streak: number, lastAt: number }>} */
  const cooldowns = new Map()

  const slotOf = (key) => {
    let s = cooldowns.get(key)
    if (!s) {
      s = { until: 0, streak: 0, lastAt: 0 }
      cooldowns.set(key, s)
    }
    return s
  }

  const remaining = (key) => {
    const s = cooldowns.get(key)
    if (!s) return 0
    return Math.max(0, s.until - now())
  }

  async function takeConcurrency() {
    if (active < Math.max(1, maxConcurrent)) {
      active += 1
      return
    }
    await new Promise((resolve) => waiters.push(resolve))
    active += 1
  }

  function releaseConcurrency() {
    active = Math.max(0, active - 1)
    const next = waiters.shift()
    if (next) next()
  }

  async function pace() {
    let release
    const previous = chain
    chain = new Promise((resolve) => {
      release = resolve
    })
    try {
      await previous
      const jitter = jitterMs > 0 ? Math.floor(random() * (jitterMs + 1)) : 0
      const wait = Math.max(0, lastStartAt + minIntervalMs + jitter - now())
      if (wait > 0) await sleep(wait)
      lastStartAt = now()
    } finally {
      release()
    }
  }

  return {
    /**
     * 申请一次出站名额。返回：
     *   { blocked: true, retryAfterMs, cooldownRemaining }  —— 冷却太久，不空等
     *   { blocked: false, release() }                      —— 可以发请求，用完必须 release()
     */
    async acquire(accountKey = "global") {
      const key = String(accountKey || "global")
      const left = remaining(key)
      if (left > 0) {
        if (left > maxWaitMs) {
          return { blocked: true, retryAfterMs: left, cooldownRemaining: left }
        }
        await sleep(left)
      }
      await pace()
      await takeConcurrency()
      // 等锁期间别的调用可能又记了冷却
      const leftAfter = remaining(key)
      if (leftAfter > maxWaitMs) {
        releaseConcurrency()
        return { blocked: true, retryAfterMs: leftAfter, cooldownRemaining: leftAfter }
      }
      let released = false
      return {
        blocked: false,
        release() {
          if (released) return
          released = true
          releaseConcurrency()
        },
      }
    },

    /** 记一次上游响应：402/403/429 进入账号冷却 */
    noteResponse(accountKey, status, headers) {
      const key = String(accountKey || "global")
      const code = Number(status)
      if (code !== 402 && code !== 403 && code !== 429) {
        if (code >= 200 && code < 300) {
          const s = cooldowns.get(key)
          if (s) s.streak = 0
        }
        return 0
      }
      const at = now()
      const s = slotOf(key)
      if (at - s.lastAt > Math.max(rateCooldownMs * 2, 60_000)) s.streak = 0
      s.streak += 1
      s.lastAt = at
      let ra = 0
      let hasRa = false
      try {
        const rawRa = headers?.get?.("retry-after") ?? headers?.["retry-after"]
        hasRa = rawRa !== undefined && rawRa !== null && String(rawRa).trim() !== ""
        ra = parseRetryAfter(rawRa, at)
      } catch {
        ra = 0
      }
      let base
      if (code === 402) base = quotaCooldownMs
      else if (code === 429) base = hasRa ? ra : rateCooldownMs
      else base = hasRa ? ra : forbiddenCooldownMs
      const cap = Math.max(0, maxCooldownMs)
      const backoff = code === 429 ? base : Math.min(cap, base * 2 ** Math.min(s.streak - 1, 4))
      const cooldown = Math.min(cap, Math.max(0, backoff))
      s.until = Math.max(s.until, at + cooldown)
      return Math.max(0, s.until - at)
    },

    remaining,
    reset() {
      chain = Promise.resolve()
      lastStartAt = -Infinity
      active = 0
      waiters.length = 0
      cooldowns.clear()
    },
    snapshot() {
      return {
        minIntervalMs,
        jitterMs,
        maxConcurrent,
        maxWaitMs,
        active,
        cooldowns: Object.fromEntries([...cooldowns].map(([k, v]) => [k, { ...v }])),
      }
    },
  }
}

/** 插件内共享的默认闸门（loader 与 checkin 共用；测试可注入独立实例） */
export const sharedRequestGate = createRequestGate()
