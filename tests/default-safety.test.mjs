// tests/default-safety.test.mjs —— 自动任务默认安全 / 开关 / 串行抖动 / 消耗告知 / harvest 单飞（2026-12-17）
//
// 全部离线，不发真实请求。

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { makeCheckin, checkinJitterMs, serializeCheckin } from "../src/hooks/checkin.mjs"
import { CHECKIN_JITTER_MIN_MS, CHECKIN_JITTER_MAX_MS } from "../src/hooks/checkin.mjs"
import { TrustokenAuthPlugin } from "../index.mjs"
import { setOptionReader } from "../src/flags.mjs"
import { harvestCookie, harvestAllowed, _resetHarvestState } from "../src/jsl.mjs"

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")

const auth = { type: "oauth", accountToken: "T", apiKey: "K", uid: "u-safe-1" }

test("default-safety: package.json autoCheckin=false，插件选项默认值（安全开关关，邀请码固定开）", async () => {
  const pkg = JSON.parse(read("package.json"))
  assert.equal(pkg.magpie.autoCheckin, false)

  const plugin = await TrustokenAuthPlugin()
  const defaults = {
    "auto-checkin": false,
    "auto-daily-tasks": false,
    "invite-roll": false,
    "harvest-cookie": false,
    "invite-first": true,
    "mark-relogin": false,
  }
  for (const [key, expected] of Object.entries(defaults)) {
    const opt = plugin.auth.options.find((o) => o.key === key)
    assert.ok(opt, `缺少插件选项 ${key}`)
    assert.equal(opt.default, expected, `${key} 默认值应为 ${expected}`)
    assert.ok(typeof opt.label === "string" && opt.label.length > 0)
    assert.ok(typeof opt.description === "string" && opt.description.length > 0)
  }
  const daily = plugin.auth.options.find((o) => o.key === "auto-daily-tasks")
  assert.match(daily.description, /灵石/, "选项说明要写明消耗")
})

test("default-safety: auto-checkin 关 → outcome:inactive 且零请求（不看 auth 也不发请求）", async (context) => {
  let calls = 0
  context.mock.method(globalThis, "fetch", async () => {
    calls += 1
    return Response.json({ success: true })
  })
  const hook = makeCheckin({ PROVIDER: "trustoken" }, { option: () => false })
  const res = await hook(async () => auth)
  assert.equal(res.outcome, "inactive")
  assert.match(res.message, /auto-checkin/)
  assert.equal(calls, 0, "关闭状态不得发任何请求")
})

test("default-safety: 真实 flags reader 注册后，未显式打开的选项也按关处理", async (context) => {
  // 模拟真实宿主：index 工厂把 reader 注册为 provider 的 option 读取函数（未设置 = false）
  await TrustokenAuthPlugin({ magpie: { option: () => false } })
  let calls = 0
  context.mock.method(globalThis, "fetch", async () => {
    calls += 1
    return Response.json({ success: true, data: {} })
  })
  const res = await makeCheckin({ PROVIDER: "trustoken" })(async () => auth)
  assert.equal(res.outcome, "inactive")
  assert.equal(calls, 0)
  // 还原 reader 为关闭，避免影响同文件后续测试（后续显式传 deps.option）
  setOptionReader("trustoken", () => false)
})

function mockAccountFetch(context, makeTasks) {
  const calls = { paths: [], chat: 0 }
  context.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(String(url)).pathname
    calls.paths.push(path)
    if (path.endsWith("/user/checkin/status")) return Response.json({ success: true, data: { checked_in_today: true } })
    if (path.endsWith("/user/daily_tasks/status")) return Response.json({ success: true, data: { tasks: makeTasks() } })
    if (path.endsWith("/user/daily_tasks/claim")) {
      const body = JSON.parse(init.body || "{}")
      return Response.json({ success: true, data: { reward: body.task_type === "daily_ai_1" ? 250000 : 750000 } })
    }
    if (path.endsWith("/chat/completions")) {
      calls.chat += 1
      return new Response('data: {"choices":[]}\n\ndata: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    if (path.endsWith("/user/self")) return Response.json({ success: true, data: { aff_code: "CODE-X" } })
    throw new Error(`Unexpected request: ${path}`)
  })
  return calls
}

test("default-safety: auto-daily-tasks 关 → 只领可领奖励，不补任务、不发付费请求", async (context) => {
  const calls = mockAccountFetch(context, () => [
    { task_type: "daily_ai_1", title: "daily_ai_1", status: "claimable", progress: 1, target: 1 },
    { task_type: "daily_ai_5", title: "daily_ai_5", status: "locked", progress: 0, target: 5 },
  ])
  const hook = makeCheckin(
    { PROVIDER: "trustoken" },
    { option: (k) => k === "auto-checkin", jitterMs: 0, sleep: async () => {} },
  )
  const res = await hook(async () => auth)
  assert.equal(res.outcome, "claimed")
  assert.equal(calls.chat, 0, "补任务关闭时不能发 chat/completions")
  assert.match(res.message, /自动补任务未开启/)
  assert.match(res.message, /daily_ai_1 领取/)
  assert.ok(!calls.paths.some((p) => p.endsWith("/user/self")), "invite-roll 默认关不能请求 /self")
})

test("default-safety: auto-daily-tasks 开 → 补任务 message 写明预计消耗（token + 灵石）", async (context) => {
  let completed = false
  const tasks = () =>
    completed
      ? [{ task_type: "daily_ai_1", title: "daily_ai_1", status: "claimable", progress: 1, target: 1 }]
      : [{ task_type: "daily_ai_1", title: "daily_ai_1", status: "locked", progress: 0, target: 1 }]
  const calls = mockAccountFetch(context, tasks)
  const realFetch = globalThis.fetch
  context.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(String(url)).pathname
    if (path.endsWith("/chat/completions")) {
      completed = true
      calls.chat += 1
      return new Response('data: {"choices":[]}\n\ndata: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    return realFetch(url, init)
  })
  const hook = makeCheckin(
    { PROVIDER: "trustoken" },
    {
      option: (k) => k === "auto-checkin" || k === "auto-daily-tasks",
      jitterMs: 0,
      sleep: async () => {},
    },
  )
  const res = await hook(async () => auth)
  assert.equal(res.outcome, "claimed")
  assert.equal(calls.chat, 1)
  assert.match(res.message, /补任务预计消耗/)
  assert.match(res.message, /输入/)
  assert.match(res.message, /输出 token/)
  assert.match(res.message, /灵石/)
  assert.match(res.message, /补发 1 个 AI 任务/)
})

test("default-safety: 签到抖动在 800–2200ms 之间；串行队列不并发", async () => {
  assert.equal(checkinJitterMs(() => 0), CHECKIN_JITTER_MIN_MS)
  assert.equal(checkinJitterMs(() => 0.999999), CHECKIN_JITTER_MAX_MS)
  assert.equal(CHECKIN_JITTER_MIN_MS, 800)
  assert.equal(CHECKIN_JITTER_MAX_MS, 2200)
  const mid = checkinJitterMs(() => 0.5)
  assert.ok(mid >= 800 && mid <= 2200)

  const order = []
  let releaseFirst
  const firstGate = new Promise((r) => (releaseFirst = r))
  const p1 = serializeCheckin(async () => {
    order.push("a-start")
    await firstGate
    order.push("a-end")
    return 1
  })
  const p2 = serializeCheckin(async () => {
    order.push("b-start")
    return 2
  })
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(order, ["a-start"], "第二个签到必须等第一个结束")
  releaseFirst()
  assert.deepEqual(await Promise.all([p1, p2]), [1, 2])
  assert.deepEqual(order, ["a-start", "a-end", "b-start"])
})

test("default-safety: harvestCookie single-flight（并发只起一个浏览器）+ 开关关闭不起浏览器", async () => {
  _resetHarvestState()
  let launches = 0
  const fakeLaunch = async () => {
    launches += 1
    return {
      getCookies: async () => [{ name: "__jsl_clearance_s", value: "COOKIEVALUE", domain: ".trustoken.cn" }],
      close: async () => {},
    }
  }
  setOptionReader("trustoken", () => true)
  assert.equal(harvestAllowed(), true)
  const opts = { launcher: fakeLaunch, waitMs: 200, pollMs: 1, minWaitMs: 0, stableNeeded: 1 }
  const [a, b] = await Promise.all([harvestCookie(opts), harvestCookie(opts)])
  assert.equal(launches, 1, "same-time harvest 只能起一个浏览器")
  assert.match(a, /__jsl_clearance_s=COOKIEVALUE/)
  assert.equal(b, a)

  // 开关关：直接空串、不起浏览器
  _resetHarvestState()
  setOptionReader("trustoken", () => false)
  const launchesBefore = launches
  assert.equal(await harvestCookie(opts), "")
  assert.equal(launches, launchesBefore)
  assert.equal(harvestAllowed(), false)
  // 还原为 legacy（无 reader 语义无法撤销，保留关闭；本文件后续无依赖 harvest 的测试）
})
