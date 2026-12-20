// tests/local-patches.test.mjs —— 2026-12-15 / 12-17 本地补丁的离线回归
//
// 覆盖：chat.headers 钉 UA、jsl 挑战/人机验证判据、browser-login 的 import 绑定、
// 签到链路如实报 outcome:"captcha"、UA 共享常量。全部离线，不发真实请求。
//
//   node --test

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { makeHeaders } from "../src/hooks/headers.mjs"
import { makeLoader } from "../src/hooks/loader.mjs"
import { headersFor, captchaError, isCaptchaError } from "../src/api.mjs"
import { looksChallenged, looksCaptcha } from "../src/jsl.mjs"
import { makeCheckin } from "../src/hooks/checkin.mjs"
import { AIPY_UA, AIPY_TASK_UA } from "../src/ua.mjs"
import * as browserLogin from "../src/browser-login.mjs"

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")

/** 固定「现在」= 北京时间 12 点，签到窗口内；同时覆盖 Date.now() 与 new Date() */
function fixNow(context, iso = "2026-12-17T04:00:00Z") {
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

test("patch: chat.headers 把出站 UA 钉成 AIPY_UA（只对 trustoken）", async () => {
  const hook = makeHeaders({ PROVIDER: "trustoken" })
  const output = { headers: {} }
  await hook({ model: { providerID: "trustoken" }, sessionID: "sess-1" }, output)
  assert.equal(output.headers["user-agent"], AIPY_UA)
  assert.match(AIPY_UA, /aipy-pro\//)
  assert.equal(output.headers["x-trustoken-session"], "sess-1")

  const other = { headers: {} }
  await hook({ model: { providerID: "someone-else" }, sessionID: "sess-2" }, other)
  assert.deepEqual(other.headers, {})
})

test("patch: api / loader 与 chat.headers 用同一个 UA 常量", async () => {
  assert.equal(headersFor({ token: "t" })["user-agent"], AIPY_UA)
  const loader = makeLoader({ PROVIDER: "trustoken" })
  const l = await loader(async () => ({ type: "oauth", apiKey: "k" }))
  assert.equal(l.headers["user-agent"], AIPY_UA)
  assert.equal(AIPY_TASK_UA, "OpenAI/Python 2.38.0")
})

test("patch: looksChallenged 认 521 的两种挑战页，不把 JSON 当挑战", () => {
  assert.equal(looksChallenged(521, "<script>document.cookie=('_')+('_')+('j')+('s')+('l')</script>"), true)
  assert.equal(looksChallenged(521, "<script>var _0xabc=['x'];</script>"), true)
  assert.equal(looksChallenged(521, '{"success":false}'), false)
  assert.equal(looksChallenged(200, "<script>document.cookie=x</script>"), false)
})

test("patch: looksCaptcha 认滑块 / captcha，不误伤短信验证码", () => {
  assert.equal(looksCaptcha("请拖动滑块完成验证"), true)
  assert.equal(looksCaptcha("<div class=\"geetest_panel\">验证</div>"), true)
  assert.equal(looksCaptcha("请完成人机验证后继续"), true)
  assert.equal(looksCaptcha("verify slider to continue"), true)
  assert.equal(looksCaptcha("Please verify you are human"), true)
  assert.equal(looksCaptcha("短信验证码错误或已过期"), false)
  assert.equal(looksCaptcha("verification code"), false)
  assert.equal(looksCaptcha(""), false)
  assert.equal(isCaptchaError(captchaError()), true)
  assert.equal(isCaptchaError(new Error("网络超时")), false)
})

test("patch: browser-login 先 import 再 export，aipyUserAgent 在模块作用域可用", () => {
  assert.equal(typeof browserLogin.aipyUserAgent, "function")
  assert.match(browserLogin.aipyUserAgent(), /aipy-pro\//)
  assert.equal(browserLogin.AIPY_APP_VERSION, "2.1.1")
  const src = read("src/browser-login.mjs")
  assert.ok(src.includes('import { AIPY_APP_VERSION, aipyUserAgent } from "./ua.mjs"'), "必须有 import 绑定")
  assert.ok(!src.includes('export { AIPY_APP_VERSION, aipyUserAgent } from "./ua.mjs"'), "不许退回纯 re-export")
  assert.ok(src.includes("--headless=new"), "headless 参数仍在")
})

test("patch: waitForLogin 能识别页面人机验证并提示手动完成", () => {
  const src = read("src/browser-login.mjs")
  assert.ok(src.includes("looksCaptcha("), "waitForLogin 必须调用 looksCaptcha")
  assert.ok(src.includes("人机验证（滑块 / captcha），请在新打开的窗口里手动完成验证"), "超时文案要让人知道去手动完成")
  assert.ok(!/solveSlider|dragSlider/.test(src), "不许代解滑块")
})

test("checkin: 响应 JSON success:false 带滑块文案 → outcome:captcha（自动完成未成功）", async (context) => {
  context.mock.method(globalThis, "fetch", async () =>
    Response.json({ success: false, message: "请完成滑块验证" }),
  )
  const result = await makeCheckin({})(async () => ({ type: "oauth", accountToken: "test", uid: "u-cap-1" }))
  assert.equal(result.outcome, "captcha")
  assert.match(result.message, /人机验证/)
  assert.match(result.message, /自动完成/)
})

test("checkin: 200 HTML 人机验证页 → outcome:captcha", async (context) => {
  context.mock.method(globalThis, "fetch", async () =>
    new Response("<html><body>请完成人机验证后继续</body></html>", { status: 200 }),
  )
  const result = await makeCheckin({})(async () => ({ type: "oauth", accountToken: "test", uid: "u-cap-2" }))
  assert.equal(result.outcome, "captcha")
  assert.match(result.message, /自动完成/)
})

test("checkin: doCheckin 返回 success:false + 拖动滑块（自动完成拿不到票据）→ outcome:captcha", async (context) => {
  fixNow(context)
  let verifyCalls = 0
  context.mock.method(globalThis, "fetch", async (url) => {
    const path = new URL(url).pathname
    if (path.endsWith("/checkin/status")) return Response.json({ success: true, data: { checked_in_today: false } })
    if (path.endsWith("/user/checkin")) return Response.json({ success: false, message: "请拖动滑块完成验证" })
    if (path.endsWith("/daily_tasks/status")) return Response.json({ success: true, data: { tasks: [] } })
    if (path.endsWith("/self")) return Response.json({ success: true, data: {} })
    throw new Error(`Unexpected request: ${path}`)
  })
  const result = await makeCheckin(
    {},
    {
      jitterMs: 0,
      verify: async () => {
        verifyCalls += 1
        return null
      },
    },
  )(async () => ({ type: "oauth", accountToken: "test", uid: "u-cap-3" }))
  assert.equal(result.outcome, "captcha")
  assert.equal(verifyCalls, 1, "遇到滑块文案应尝试一次自动验证")
  assert.match(result.message, /请拖动滑块完成验证/)
  assert.match(result.message, /自动完成未成功/)
})

test("checkin: 普通成功 / 普通失败路径不回归", async (context) => {
  fixNow(context)
  context.mock.method(globalThis, "fetch", async (url) => {
    const path = new URL(url).pathname
    if (path.endsWith("/checkin/status")) return Response.json({ success: true, data: { checked_in_today: true } })
    if (path.endsWith("/daily_tasks/status")) return Response.json({ success: true, data: { tasks: [] } })
    if (path.endsWith("/self")) return Response.json({ success: true, data: {} })
    throw new Error(`Unexpected request: ${path}`)
  })
  const done = await makeCheckin({})(async () => ({ type: "oauth", accountToken: "test", uid: "u-done-1" }))
  assert.equal(done.outcome, "done")
  assert.match(done.message, /今天已签到/)

  context.mock.method(globalThis, "fetch", async () => Response.json({ success: false, message: "系统繁忙" }))
  const failed = await makeCheckin({})(async () => ({ type: "oauth", accountToken: "test", uid: "u-fail-1" }))
  assert.equal(failed.outcome, "failed")
  assert.match(failed.message, /系统繁忙/)
})
