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

test("error-model: classifyHttpError 带模型 id 时文案写明模型，rewriteHttpError 头/体都带", async () => {
  const c = classifyHttpError(429, "too many requests", null, "deepseek-flash")
  assert.equal(c.kind, "rate_limit")
  assert.match(c.message, /^模型 deepseek-flash：上游限流（429）/)
  const noModel = classifyHttpError(429, "too many requests")
  assert.ok(!noModel.message.includes("模型 "), "不传模型 id 时文案保持原样")

  const rate = await rewriteHttpError(resp(429, { error: { message: "too many requests" } }, { "retry-after": "17" }), "deepseek-flash")
  assert.equal(rate.status, 429)
  assert.equal(rate.headers.get("x-magpie-error-model"), "deepseek-flash")
  const body = await rate.json()
  assert.equal(body.error.model, "deepseek-flash")
  assert.match(body.error.message, /模型 deepseek-flash：上游限流/)
  assert.match(body.error.message, /Retry-After/)

  const model = await rewriteHttpError(resp(404, { message: "model_not_found" }), "qwen3.8-flash")
  assert.equal(model.headers.get("x-magpie-error-model"), "qwen3.8-flash")
  const mbody = await model.json()
  assert.equal(mbody.error.model, "qwen3.8-flash")
  assert.match(mbody.error.message, /模型 qwen3\.8-flash：模型不可用（404）/)

  // 模型 id 进头/体/文案前脱敏
  const dirty = await rewriteHttpError(resp(429, { message: "slow" }), "sk-abcdefghijklmnopqrstuvwxyz123456")
  assert.equal(dirty.headers.get("x-magpie-error-model"), "[REDACTED]")
  assert.equal((await dirty.json()).error.model, "[REDACTED]")
})

test("loader: 上游 429/404/400 响应带出实际发往上游的模型 id（公开 id 也映射回上游 id）", async () => {
  const cases = [
    [429, { error: { message: "您已达到总请求数限制：1分钟内最多请求60次" } }, 429, "deepseek-flash"],
    [404, { message: "model_not_found" }, 404, "deepseek-flash"],
    [400, { error: { code: "bad_response_status_code", message: "bad response status code 400" } }, 502, "deepseek-flash"],
    [400, { error: { message: "invalid_text_request" } }, 400, "deepseek-flash"],
  ]
  for (const [upStatus, upBody, outStatus, upModel] of cases) {
    const loader = makeLoader({}, {
      gate: noWaitGate(),
      fetch: async () => resp(upStatus, upBody),
    })
    const l = await loader(async () => ({ type: "oauth", apiKey: "K-EM" }))
    const r = await l.fetch("https://api.trustoken.cn/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "deepseek-v4.1-flash-1214", messages: [] }),
    })
    assert.equal(r.status, outStatus, `${upStatus} -> ${outStatus}`)
    assert.equal(r.headers.get("x-magpie-error-model"), upModel, `${upStatus} 响应头要带模型 id`)
    if (upStatus === 400 && outStatus === 502) {
      const j = await r.json()
      assert.equal(j.error.model, upModel, "翻译后 502 错误体要带模型 id")
    } else if (upStatus === 400 && outStatus === 400) {
      const j = await r.json()
      assert.equal(j.error.model, upModel, "原样放行的 400 错误体也要带模型 id")
      assert.equal(j.error.message, "invalid_text_request", "原错误信息保持")
    } else {
      const j = await r.json()
      assert.equal(j.error.model, upModel, "统一分类错误体要带模型 id")
      assert.match(j.error.message, new RegExp(`模型 ${upModel}`))
    }
  }
})

test("loader: 本地冷却 429 文案与头写明模型名；无模型 body 时不乱编", async () => {
  const gate = createRequestGate({ minIntervalMs: 0, jitterMs: 0, maxWaitMs: 0, rateCooldownMs: 60_000 })
  const loader = makeLoader({}, {
    gate,
    fetch: async () => resp(429, { message: "slow down" }, { "retry-after": "60" }),
  })
  const l = await loader(async () => ({ type: "oauth", apiKey: "K-cool-model" }))
  const first = await l.fetch("https://api.trustoken.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4.1-flash-1214" }),
  })
  // 第一次走上游（引擎重试一次后返回改写后的 429）
  assert.equal(first.status, 429)
  assert.equal(first.headers.get("x-magpie-error-model"), "deepseek-flash")

  const second = await l.fetch("https://api.trustoken.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4.1-flash-1214" }),
  })
  assert.equal(second.status, 429)
  assert.equal(second.headers.get("x-trustoken-error-kind"), "local_cooldown")
  assert.equal(second.headers.get("x-magpie-error-model"), "deepseek-flash")
  const j2 = await second.json()
  assert.equal(j2.error.model, "deepseek-flash")
  assert.match(j2.error.message, /本地冷却中：.*（模型 deepseek-flash）/)

  const third = await l.fetch("https://api.trustoken.cn/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(third.status, 429)
  assert.equal(third.headers.get("x-magpie-error-model"), null, "没带模型时不写模型头")
  const j3 = await third.json()
  assert.equal(j3.error.model, undefined)
  assert.ok(!j3.error.message.includes("（模型"), "没带模型时文案不写模型")
})
