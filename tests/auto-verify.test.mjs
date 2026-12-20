// tests/auto-verify.test.mjs —— 签到 / 领奖遇人机验证时自动取票据并重试（离线，不起浏览器）
//
//   node --test

import test from "node:test"
import assert from "node:assert/strict"

import { makeCheckin } from "../src/hooks/checkin.mjs"
import {
  verificationConfigFromStatus,
  verificationActionForPath,
  verifyRequest,
  _resetRiskState,
} from "../src/risk.mjs"

const auth = { type: "oauth", accountToken: "T", apiKey: "K", uid: "u-verify-1" }

function fixNow(context, iso = "2026-12-21T04:00:00Z") {
  const Real = Date
  const fixed = Real.parse(iso)
  class FixedDate extends Real {
    constructor(...args) {
      super(...(args.length ? args : [fixed]))
    }
    static now() {
      return fixed
    }
  }
  context.mock.method(globalThis, "Date", FixedDate)
}

function headerOf(init) {
  const entries = Object.entries(init?.headers || {})
  const hit = entries.find(([k]) => k.toLowerCase() === "x-risk-tcaptcha")
  return hit ? hit[1] : ""
}

test("risk: verification 配置解析与路径 → action 映射", () => {
  const cfg = verificationConfigFromStatus({
    success: true,
    data: { verification: { enabled: true, provider: "tencent", captcha_app_id: 191019766 } },
  })
  assert.deepEqual(cfg, { enabled: true, provider: "tencent", captchaAppId: "191019766" })
  assert.deepEqual(verificationConfigFromStatus({ data: {} }), { enabled: false, provider: "tencent", captchaAppId: "" })
  assert.equal(verificationActionForPath("/api/user/checkin"), "checkin")
  assert.equal(verificationActionForPath("/api/user/daily_tasks/claim?x=1"), "daily_task_claim")
  assert.equal(verificationActionForPath("/api/user/self"), null)
})

test("risk: verifyRequest 走 tencent 求解器并把 ticket|randstr 包成请求头", async () => {
  _resetRiskState()
  const calls = []
  const res = await verifyRequest({
    path: "/api/user/checkin",
    deps: {
      fetchImpl: async (url) => {
        calls.push(String(url))
        return Response.json({
          success: true,
          data: { verification: { enabled: true, provider: "tencent", captcha_app_id: "191019766" } },
        })
      },
      solver: async ({ appId }) => {
        assert.equal(appId, "191019766")
        return { ticket: "TICKET", randstr: "RAND" }
      },
    },
  })
  assert.deepEqual(res, { name: "X-Risk-Tcaptcha", value: "TICKET|RAND" })
  assert.ok(calls.some((u) => u.endsWith("/api/status")))

  _resetRiskState()
  const off = await verifyRequest({
    deps: {
      fetchImpl: async () => Response.json({ success: true, data: { verification: { enabled: false } } }),
      solver: async () => {
        throw new Error("不应调用求解器")
      },
    },
  })
  assert.equal(off, null)
})

test("risk: verifyRequest 遇不支持的 provider 明确报错", async () => {
  _resetRiskState()
  await assert.rejects(
    () =>
      verifyRequest({
        path: "/api/user/checkin",
        deps: {
          fetchImpl: async () =>
            Response.json({ success: true, data: { verification: { enabled: true, provider: "pow" } } }),
          solver: async () => ({ ticket: "x", randstr: "y" }),
        },
      }),
    /pow/,
  )
})

test("checkin: 签到返回 verification_required → 自动验证后带 X-Risk-Tcaptcha 重试成功", async (context) => {
  fixNow(context)
  const posts = []
  context.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(url).pathname
    if (path.endsWith("/checkin/status")) return Response.json({ success: true, data: { checked_in_today: false } })
    if (path.endsWith("/user/checkin")) {
      const hdr = headerOf(init)
      posts.push(hdr)
      if (!hdr) return Response.json({ success: false, code: "verification_required", message: "请先完成人机验证" })
      return Response.json({ success: true, data: { total_reward: 500000 } })
    }
    if (path.endsWith("/daily_tasks/status")) return Response.json({ success: true, data: { tasks: [] } })
    throw new Error(`Unexpected request: ${path}`)
  })
  let verifyCalls = 0
  const res = await makeCheckin(
    {},
    {
      jitterMs: 0,
      verify: async ({ path }) => {
        verifyCalls += 1
        assert.equal(path, "/api/user/checkin")
        return { name: "X-Risk-Tcaptcha", value: "T|R" }
      },
    },
  )(async () => auth)
  assert.equal(verifyCalls, 1)
  assert.deepEqual(posts, ["", "T|R"], "第一次不带票据，第二次带自动取到的票据")
  assert.equal(res.outcome, "claimed")
  assert.match(res.message, /签到 \+100 灵石/)
})

test("checkin: 领每日任务奖励返回 verification_required → 自动验证后重试成功", async (context) => {
  fixNow(context)
  let claimCalls = 0
  context.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(url).pathname
    if (path.endsWith("/checkin/status")) return Response.json({ success: true, data: { checked_in_today: true } })
    if (path.endsWith("/daily_tasks/status")) {
      return Response.json({
        success: true,
        data: { tasks: [{ task_type: "daily_ai_1", title: "每日完成 1 次 AI 任务", status: "claimable", progress: 1, target: 1 }] },
      })
    }
    if (path.endsWith("/user/daily_tasks/claim")) {
      claimCalls += 1
      const hdr = headerOf(init)
      if (!hdr) return Response.json({ success: false, code: "verification_required", message: "请先完成人机验证" })
      return Response.json({ success: true, data: { reward: 250000 } })
    }
    throw new Error(`Unexpected request: ${path}`)
  })
  let verifyCalls = 0
  const res = await makeCheckin(
    {},
    {
      jitterMs: 0,
      verify: async ({ path }) => {
        verifyCalls += 1
        assert.equal(path, "/api/user/daily_tasks/claim")
        return { name: "X-Risk-Tcaptcha", value: "T2|R2" }
      },
    },
  )(async () => auth)
  assert.equal(verifyCalls, 1)
  assert.equal(claimCalls, 2, "领取重试一次")
  assert.equal(res.outcome, "claimed")
  assert.match(res.message, /每日完成 1 次 AI 任务 领取 \+50 灵石/)
})

test("checkin: 自动验证失败 → outcome:captcha 且写明自动完成失败原因", async (context) => {
  fixNow(context)
  context.mock.method(globalThis, "fetch", async (url) => {
    const path = new URL(url).pathname
    if (path.endsWith("/checkin/status")) return Response.json({ success: true, data: { checked_in_today: false } })
    if (path.endsWith("/user/checkin")) {
      return Response.json({ success: false, code: "verification_required", message: "请先完成人机验证" })
    }
    throw new Error(`Unexpected request: ${path}`)
  })
  const res = await makeCheckin(
    {},
    {
      jitterMs: 0,
      verify: async () => {
        throw new Error("浏览器自动完成人机验证未成功")
      },
    },
  )(async () => auth)
  assert.equal(res.outcome, "captcha")
  assert.match(res.message, /自动完成未成功/)
  assert.match(res.message, /浏览器自动完成人机验证未成功/)
})
