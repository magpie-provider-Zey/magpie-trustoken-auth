// tests/resilience.test.mjs —— 请求闸门、Retry-After、refresh 单飞、写入失败可见（2026-12-17）

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  createRequestGate,
  parseRetryAfter,
  accountKeyOf,
  DEFAULT_MAX_COOLDOWN_MS,
  DEFAULT_MAX_WAIT_MS,
} from "../src/infra/request-gate.mjs"
import { createRefreshLock } from "../src/infra/refresh-lock.mjs"
import { makeRefresh, RENEW_MS } from "../src/hooks/refresh.mjs"
import { makeCheckin } from "../src/hooks/checkin.mjs"
import { ApiError } from "../src/api.mjs"

test("resilience: parseRetryAfter 解析秒 / HTTP-date / 非法值", () => {
  const now = Date.parse("2026-12-17T10:00:00Z")
  assert.equal(parseRetryAfter("12", now), 12_000)
  assert.equal(parseRetryAfter("0", now), 0)
  assert.equal(parseRetryAfter("Thu, 17 Dec 2026 10:00:30 GMT", now), 30_000)
  assert.equal(parseRetryAfter("Thu, 17 Dec 2026 09:59:00 GMT", now), 0)
  assert.equal(parseRetryAfter("nonsense", now), 0)
  assert.equal(parseRetryAfter(undefined, now), 0)
})

test("resilience: 闸门冷却按账号隔离，429 Retry-After 封顶 30 分钟，>10s 不空等", async () => {
  let now = 100_000
  const slept = []
  const gate = createRequestGate({
    minIntervalMs: 0,
    jitterMs: 0,
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms)
      now += ms
    },
  })
  const hdrs = (v) => new Headers({ "retry-after": String(v) })
  const applied = gate.noteResponse("acct-a", 429, hdrs("60"))
  assert.equal(applied, 60_000)
  assert.equal(gate.remaining("acct-a"), 60_000)
  assert.equal(gate.remaining("acct-b"), 0, "冷却必须按账号隔离")

  const capped = gate.noteResponse("acct-c", 429, hdrs("7200"))
  assert.equal(capped, DEFAULT_MAX_COOLDOWN_MS)
  assert.equal(gate.remaining("acct-c"), DEFAULT_MAX_COOLDOWN_MS)

  const blocked = await gate.acquire("acct-a")
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.retryAfterMs, 60_000)
  assert.equal(slept.length, 0, ">10s 冷却不空等")

  // 另一个账号不受影响
  now += 1
  const ok = await gate.acquire("acct-b")
  assert.equal(ok.blocked, false)
  ok.release()

  // 小冷却（<=10s）等待后放行
  const gate2 = createRequestGate({
    minIntervalMs: 0,
    jitterMs: 0,
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms)
      now += ms
    },
  })
  gate2.noteResponse("acct-d", 429, hdrs("3"))
  const slot = await gate2.acquire("acct-d")
  assert.equal(slot.blocked, false)
  slot.release()
  assert.deepEqual(slept, [3000])
  assert.ok(DEFAULT_MAX_WAIT_MS === 10_000)
})

test("resilience: 闸门并发上限与最小间隔", async () => {
  const gate = createRequestGate({ minIntervalMs: 0, jitterMs: 0, maxConcurrent: 1 })
  const s1 = await gate.acquire("a")
  assert.equal(s1.blocked, false)
  let acquired2 = false
  const p2 = gate.acquire("a").then((s) => {
    acquired2 = true
    return s
  })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(acquired2, false, "并发 1 时第二个必须排队")
  s1.release()
  const s2 = await p2
  assert.equal(acquired2, true)
  s2.release()

  const g2 = createRequestGate({ minIntervalMs: 15, jitterMs: 0, maxConcurrent: 4 })
  const t0 = Date.now()
  const a = await g2.acquire("x")
  a.release()
  const b = await g2.acquire("x")
  b.release()
  assert.ok(Date.now() - t0 >= 10, "两次起始间隔应 >= minInterval")
})

test("resilience: refresh 单飞锁：并发只探一次、成功短时回放、失败不缓存", async () => {
  let probes = 0
  let release
  const probe = () =>
    new Promise((resolve) => {
      probes += 1
      release = resolve
    })
  const refresh = makeRefresh({}, { probe, replayMs: 60_000 })
  const auth = { type: "oauth", apiKey: "KEY-RF-1", access: "KEY-RF-1", expires: 1 }
  const p1 = refresh(auth)
  const p2 = refresh(auth)
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(probes, 1, "同账号并发 refresh 只能探一次")
  release([{ id: "deepseek-flash" }])
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.expires, r2.expires)
  assert.ok(r1.expires > Date.now() + RENEW_MS - 5000)
  // 成功短时回放
  await refresh(auth)
  assert.equal(probes, 1, "成功结果在回放窗口内不再探测")

  // 失败不缓存：下一次必须重新探
  let failCount = 0
  const failing = makeRefresh({}, {
    replayMs: 60_000,
    probe: async () => {
      failCount += 1
      if (failCount === 1) throw new ApiError("bad gateway", { status: 502 })
      return []
    },
  })
  await assert.rejects(() => failing(auth), (e) => e.status === 502 && e.signIn === undefined)
  const ok = await failing(auth)
  assert.ok(ok.expires > Date.now())
  assert.equal(failCount, 2, "失败不能被缓存")
})

test("resilience: refreshLead 与钩子判据统一为 24 小时", async () => {
  let probes = 0
  const refresh = makeRefresh({}, {
    probe: async () => {
      probes += 1
      return []
    },
  })
  const base = { type: "oauth", apiKey: "K-LEAD", access: "K-LEAD" }
  assert.equal(await refresh({ ...base, expires: Date.now() + 30 * 3600_000 }), undefined)
  assert.equal(probes, 0, "超过 24h 窗口不探")
  const out = await refresh({ ...base, expires: Date.now() + 12 * 3600_000 })
  assert.ok(out?.expires > Date.now())
  assert.equal(probes, 1, "24h 提前量内（以前 60s 判据会空转）应探测")
})

test("resilience: 锁模块自身校验 key 不能为空 / 不能当 provider id", async () => {
  const lock = createRefreshLock({ replayMs: 10 })
  assert.throws(() => lock.run("", () => 1), TypeError)
  assert.throws(() => lock.run("   ", () => 1), TypeError)
  const v1 = await lock.run("k1", async () => "v1")
  assert.equal(v1, "v1")
  assert.equal(await lock.run("k1", async () => "v2"), "v1", "replay 窗口内回放")
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(await lock.run("k1", async () => "v2"), "v2")
  assert.match(accountKeyOf("secret-token"), /^[0-9a-f]{16}$/)
})

test("resilience: 签到状态写入失败在 message 里可见（状态未落盘）", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "trustoken-broken-home-"))
  const broken = join(tmp, "not-a-dir")
  writeFileSync(broken, "x")
  const oldProfile = process.env.USERPROFILE
  const oldHome = process.env.HOME
  process.env.USERPROFILE = broken
  process.env.HOME = broken
  const realFetch = globalThis.fetch
  try {
    globalThis.fetch = async (url) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith("/user/checkin/status")) return Response.json({ success: true, data: { checked_in_today: true } })
      if (path.endsWith("/user/daily_tasks/status")) {
        return Response.json({
          success: true,
          data: { tasks: [{ task_type: "daily_ai_1", title: "daily_ai_1", status: "locked", progress: 0, target: 1 }] },
        })
      }
      if (path.endsWith("/chat/completions")) {
        return new Response('data: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      if (path.endsWith("/user/daily_tasks/claim")) return Response.json({ success: true, data: { reward: 1 } })
      throw new Error(`Unexpected ${path}`)
    }
    const hook = makeCheckin(
      { PROVIDER: "trustoken" },
      {
        option: (k) => k === "auto-checkin" || k === "auto-daily-tasks",
        jitterMs: 0,
        sleep: async () => {},
        settleMaxWaitMs: 0,
      },
    )
    // 服务端进度一格没动 → shouldStall 写 stalled 标记 → 写入失败必须可见
    const res = await hook(async () => ({ type: "oauth", accountToken: "T", apiKey: "K", uid: "u-broken-home" }))
    assert.match(res.message, /补任务预计消耗/)
    assert.match(res.message, /状态未落盘/, `message 应提示写入失败：${res.message}`)
  } finally {
    globalThis.fetch = realFetch
    if (oldProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = oldProfile
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    try {
      rmSync(tmp, { recursive: true, force: true })
    } catch {}
  }
})
