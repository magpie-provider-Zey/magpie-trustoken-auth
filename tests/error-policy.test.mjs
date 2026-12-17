// tests/error-policy.test.mjs —— 401/402/403/404/429/5xx 分类、Sign-In 头、重试（2026-12-17）

import test from "node:test"
import assert from "node:assert/strict"

import {
  classifyHttpError,
  rewriteHttpError,
  isSignInExpiredEvidence,
  SIGN_IN_HEADER,
} from "../src/status.mjs"
import { makeLoader } from "../src/hooks/loader.mjs"
import { createRequestGate } from "../src/infra/request-gate.mjs"

const noWaitGate = (extra = {}) =>
  createRequestGate({ minIntervalMs: 0, jitterMs: 0, maxWaitMs: 0, rateCooldownMs: 0, forbiddenCooldownMs: 0, ...extra })

function resp(status, body, headers = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

test("error-policy: 401 有登录失效证据 → Sign-In: expired；证据不足不打标", async () => {
  assert.equal(isSignInExpiredEvidence("无权进行此操作，access token 无效"), true)
  assert.equal(isSignInExpiredEvidence("model not allowed for this token"), false)

  const yes = await rewriteHttpError(resp(401, { error: { message: "access_token 已失效，请重新登录" } }))
  assert.equal(yes.status, 401)
  assert.equal(yes.headers.get(SIGN_IN_HEADER), "expired")
  assert.equal(yes.headers.get("x-trustoken-error-kind"), "sign_in_expired")
  assert.match((await yes.json()).error.message, /重新登录/)

  const no = await rewriteHttpError(resp(401, { error: { message: "model not permitted" } }))
  assert.equal(no.status, 401)
  assert.equal(no.headers.get(SIGN_IN_HEADER), null, "证据不足绝不能标死整个账号")
  assert.equal(no.headers.get("x-trustoken-error-kind"), "unauthorized")
})

test("error-policy: 403 拆风控 / 内容过滤 / 权限，都不是登录失效", async () => {
  const risk = await rewriteHttpError(resp(403, { message: "触发风控拦截，请稍后" }))
  assert.equal(risk.headers.get("x-trustoken-error-kind"), "risk_control")
  assert.match((await risk.json()).error.message, /风控/)
  assert.equal(risk.headers.get(SIGN_IN_HEADER), null)

  const content = await rewriteHttpError(resp(403, { message: "content policy violation 内容过滤" }))
  assert.equal(content.headers.get("x-trustoken-error-kind"), "content_filter")
  assert.match((await content.json()).error.message, /内容过滤/)

  const perm = await rewriteHttpError(resp(403, { message: "无权访问该模型，permission denied" }))
  assert.equal(perm.headers.get("x-trustoken-error-kind"), "permission")
  assert.match((await perm.json()).error.message, /权限不足/)

  assert.equal(classifyHttpError(403, "risk blocked").kind, "risk_control")
})

test("error-policy: 402 额度、404 模型不可用、429 保留 Retry-After + 中文、5xx 上游", async () => {
  const quota = await rewriteHttpError(resp(402, { message: "insufficient balance" }))
  assert.equal(quota.status, 402)
  assert.match((await quota.json()).error.message, /额度不足/)

  const model = await rewriteHttpError(resp(404, { message: "model_not_found" }))
  assert.equal(model.headers.get("x-trustoken-error-kind"), "model_unavailable")
  assert.match((await model.json()).error.message, /模型不可用/)

  const rate = await rewriteHttpError(resp(429, { message: "too many requests" }, { "retry-after": "17" }))
  assert.equal(rate.status, 429)
  assert.equal(rate.headers.get("retry-after"), "17", "Retry-After 必须保留")
  const rateBody = await rate.json()
  assert.match(rateBody.error.message, /限流/)
  assert.match(rateBody.error.message, /Retry-After/)

  const up = await rewriteHttpError(resp(503, { message: "upstream unavailable" }))
  assert.equal(up.status, 503)
  assert.equal(up.headers.get("x-trustoken-error-kind"), "upstream")
  assert.match((await up.json()).error.message, /上游服务异常/)
})

test("error-policy: 错误响应里的凭据先脱敏", async () => {
  const secret = "Bearer sk-supersecret1234567890"
  const out = await rewriteHttpError(
    resp(500, { message: `upstream error with ${secret} and access_token=abcdef123456` }),
  )
  const text = await out.text()
  assert.ok(!text.includes("sk-supersecret1234567890"))
  assert.ok(!text.includes("abcdef123456"))
  assert.ok(text.includes("[REDACTED]"))
})

test("loader: 401/403 走分类，2xx 不读 body 行为不回归", async () => {
  const gate = noWaitGate()
  let calls = 0
  const loader = makeLoader({}, {
    gate,
    fetch: async () => {
      calls += 1
      return resp(401, { error: { message: "access token invalid" } }, { "x-upstream": "1" })
    },
  })
  const l = await loader(async () => ({ type: "oauth", apiKey: "K" }))
  const res = await l.fetch("https://api.trustoken.cn/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get(SIGN_IN_HEADER), "expired")
  assert.equal(res.headers.get("x-upstream"), "1")
  assert.equal(calls, 1, "401 不做自动重试")
})

test("loader: 未输出前对 500 / 429 重试一次，400 不重试", async () => {
  const calls = []
  const up = makeLoader({}, {
    gate: noWaitGate(),
    fetch: async () => {
      calls.push("up")
      return calls.length === 1 ? resp(500, { message: "boom" }) : resp(200, { ok: true }, { "content-type": "application/json" })
    },
  })
  const l1 = await up(async () => ({ type: "oauth", apiKey: "K1" }))
  const r1 = await l1.fetch("https://api.trustoken.cn/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(r1.status, 200)
  assert.equal(calls.length, 2)

  const calls2 = []
  const rate = makeLoader({}, {
    gate: noWaitGate(),
    fetch: async () => {
      calls2.push("r")
      return calls2.length === 1
        ? resp(429, { message: "slow down" }, { "retry-after": "0" })
        : resp(200, { ok: true }, { "content-type": "application/json" })
    },
  })
  const l2 = await rate(async () => ({ type: "oauth", apiKey: "K2" }))
  const r2 = await l2.fetch("https://api.trustoken.cn/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(r2.status, 200)
  assert.equal(calls2.length, 2)

  const calls3 = []
  const bad = makeLoader({}, {
    gate: noWaitGate(),
    fetch: async () => {
      calls3.push("bad")
      return resp(400, { error: { message: "invalid_text_request" } })
    },
  })
  const l3 = await bad(async () => ({ type: "oauth", apiKey: "K3" }))
  const r3 = await l3.fetch("https://api.trustoken.cn/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(r3.status, 400)
  assert.equal(calls3.length, 1)
})

test("loader: 429 Retry-After 过大（>10s）不空等，直接回本地 429=429", async () => {
  let calls = 0
  const gate = createRequestGate({ minIntervalMs: 0, jitterMs: 0, maxWaitMs: 10_000 })
  const loader = makeLoader({}, {
    gate,
    fetch: async () => {
      calls += 1
      return resp(429, { message: "slow down" }, { "retry-after": "60" })
    },
  })
  const l = await loader(async () => ({ type: "oauth", apiKey: "K-cool" }))
  const res = await l.fetch("https://api.trustoken.cn/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("x-trustoken-error-kind"), "local_cooldown")
  assert.ok(Number(res.headers.get("retry-after")) >= 50)
  assert.match((await res.json()).error.message, /本地冷却/)
  assert.equal(calls, 1, "冷却期间不再打上游")

  const res2 = await l.fetch("https://api.trustoken.cn/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(res2.headers.get("x-trustoken-error-kind"), "local_cooldown")
  assert.equal(calls, 1)
})
