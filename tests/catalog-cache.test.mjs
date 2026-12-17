// tests/catalog-cache.test.mjs —— 模型目录单源、能力对齐、缓存 TTL / single-flight / last-good（2026-12-17）

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  CATALOG,
  MODELS,
  RATES,
  MODEL_ALIASES,
  UNAVAILABLE_MODEL_IDS,
  capabilitiesFor,
  canonicalModelId,
  publicModelIdOf,
  apiIdOf,
  upstreamModelOfRequest,
} from "../src/catalog.mjs"
import { staticModels } from "../src/context.mjs"
import { rateOf } from "../src/rates.mjs"
import { mergeModels, isUsable } from "../src/models.mjs"
import { makeModels } from "../src/hooks/models.mjs"

const DS_PUBLIC = "deepseek-v4.1-flash-1214"
const DS_UPSTREAM = "deepseek-flash"

async function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "trustoken-catalog-"))
  const oldProfile = process.env.USERPROFILE
  const oldHome = process.env.HOME
  process.env.USERPROFILE = home
  process.env.HOME = home
  try {
    return await fn(home)
  } finally {
    if (oldProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = oldProfile
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {}
  }
}

test("catalog: MODELS / RATES 同源，12 个静态 id，无重复", () => {
  const ids = MODELS.map((m) => m[0])
  assert.equal(ids.length, 12)
  assert.equal(new Set(ids).size, 12)
  assert.equal(ids.length, CATALOG.filter((e) => e.listed !== false).length)
  assert.ok(ids.includes(DS_PUBLIC), "公开模型表必须列新 id")
  assert.ok(!ids.includes(DS_UPSTREAM), "旧公开 id 不能列在模型表里")
  for (const e of CATALOG) {
    assert.deepEqual(RATES[e.id], e.rate)
    assert.deepEqual(rateOf(e.id), e.rate)
  }
  assert.equal(RATES[DS_UPSTREAM], undefined, "旧 id 不占 RATES 表键")
  assert.equal(RATES[DS_PUBLIC].input, 0.7498)
  assert.equal(rateOf(DS_UPSTREAM).input, 0.7498, "旧 id 查询按别名归一")
  assert.equal(rateOf("qwen3.8-flash").input, 0.7471)
  assert.deepEqual(rateOf("no-such-model"), { input: 0.75, output: 3.0 })
  assert.equal(UNAVAILABLE_MODEL_IDS.includes("hy3"), true)
  assert.equal(UNAVAILABLE_MODEL_IDS.includes("kimi/kimi-k3"), true)
  assert.equal(MODEL_ALIASES[DS_UPSTREAM], DS_PUBLIC)
  assert.equal(MODEL_ALIASES["deepseek-v4.1-flash"], DS_PUBLIC)
  assert.equal(MODEL_ALIASES["deepseek-v4.1-flash-1017"], DS_PUBLIC)
  assert.equal(canonicalModelId(DS_UPSTREAM), DS_PUBLIC)
  assert.equal(canonicalModelId("kimi-k3"), "kimi-k3.1-pro")
})

test("catalog: 公开 id / 显示名 / 上游 apiId 映射与显示名规则", () => {
  const e = CATALOG.find((x) => x.id === DS_PUBLIC)
  assert.ok(e)
  assert.equal(e.name, "DeepSeek V4.1 Flash 1214")
  assert.equal(e.apiId, DS_UPSTREAM)
  assert.equal(e.context, 1_000_000)
  assert.equal(e.vision, false)
  assert.deepEqual(e.rate, { input: 0.7498, output: 2.9984 })
  assert.deepEqual(e.capabilities.efforts, ["low", "medium", "high"])
  const alnum = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "")
  for (const x of CATALOG.filter((y) => y.listed !== false)) {
    assert.ok(alnum(x.name).includes(alnum(x.id)), `显示名必须包含模型 id 的字母数字串：${x.id} -> ${x.name}`)
  }
  const listedNames = CATALOG.filter((x) => x.listed !== false).map((x) => x.name.toLowerCase())
  assert.equal(new Set(listedNames).size, listedNames.length, "同供应商显示名不能重复")
  assert.equal(CATALOG.find((x) => x.id === "hy4-flash").name, "Hunyuan HY4 Flash")
  assert.equal(CATALOG.find((x) => x.id === "xiaomi/mimo-v2.5-pro").name, "Xiaomi MiMo v2.5 Pro")
  assert.equal(CATALOG.find((x) => x.id === "kimi-k3.1-pro").context, 1_000_000)
  assert.equal(apiIdOf(DS_PUBLIC), DS_UPSTREAM)
  assert.equal(apiIdOf(DS_UPSTREAM), DS_UPSTREAM)
  assert.equal(apiIdOf("deepseek-v4.1-flash"), DS_UPSTREAM)
  assert.equal(upstreamModelOfRequest(DS_PUBLIC), DS_UPSTREAM)
  assert.equal(upstreamModelOfRequest(DS_UPSTREAM), null, "已是上游 id 不需要改")
  assert.equal(upstreamModelOfRequest("deepseek-v4.1-flash"), DS_UPSTREAM)
  assert.equal(upstreamModelOfRequest("unknown-model"), null)
})

test("catalog: publicModelIdOf 把 apiId / 别名 / 前缀 / 显示名归一为公开 id，未知原样", () => {
  assert.equal(publicModelIdOf(DS_UPSTREAM), DS_PUBLIC)
  assert.equal(publicModelIdOf(DS_PUBLIC), DS_PUBLIC)
  assert.equal(publicModelIdOf("deepseek-v4.1-flash"), DS_PUBLIC)
  assert.equal(publicModelIdOf("deepseek-v4.1-flash-1017"), DS_PUBLIC)
  assert.equal(publicModelIdOf("trustoken/deepseek-flash"), DS_PUBLIC)
  assert.equal(publicModelIdOf("DeepSeek-Flash"), DS_PUBLIC)
  assert.equal(publicModelIdOf("DeepSeek V4.1 Flash 1214"), DS_PUBLIC)
  assert.equal(publicModelIdOf("kimi-k3"), "kimi-k3.1-pro")
  assert.equal(publicModelIdOf("qwen3.8-max"), "qwen3.8-max")
  assert.equal(publicModelIdOf("Doubao-Seed-2.1-Pro"), "Doubao-Seed-2.1-Pro")
  assert.equal(publicModelIdOf("some-unknown-model"), "some-unknown-model")
  assert.equal(publicModelIdOf(""), "")
  assert.equal(publicModelIdOf(null), "")
})

test("catalog: modelEntry 能力对齐（reasoning / toolcall / efforts / variants / 显式 input.image）", () => {
  const statics = staticModels()
  assert.equal(Object.keys(statics).length, 12)
  for (const [id, m] of Object.entries(statics)) {
    assert.equal(typeof m.capabilities.reasoning, "boolean", id)
    assert.equal(typeof m.capabilities.toolcall, "boolean", id)
    assert.deepEqual(m.capabilities.efforts, ["low", "medium", "high"], id)
    assert.deepEqual(Object.keys(m.variants).sort(), ["high", "low", "medium"], id)
    assert.equal(m.variants.high.reasoningEffort, "high")
    assert.equal(typeof m.capabilities.input.image, "boolean", id)
    assert.equal(typeof m.capabilities.input.audio, "boolean", id)
    assert.equal(typeof m.capabilities.input.video, "boolean", id)
    assert.equal(typeof m.capabilities.input.pdf, "boolean", id)
  }
  assert.equal(statics["qwen3.8-flash"].capabilities.input.image, true)
  assert.equal(statics[DS_UPSTREAM], undefined, "静态表不能再用旧 id")
  const ds = statics[DS_PUBLIC]
  assert.ok(ds, "静态表必须有公开新 id")
  assert.equal(ds.name, "DeepSeek V4.1 Flash 1214")
  assert.equal(ds.apiId, DS_UPSTREAM)
  assert.equal(ds.api.id, DS_UPSTREAM)
  assert.equal(ds.api.url, "https://api.trustoken.cn/v1")
  assert.equal(ds.rate, 0.7498)
  assert.equal(ds.limit.context, 1_000_000)
  assert.equal("output" in ds.limit, false, "静态表没有上游真实 output，不能猜")
  assert.equal(ds.capabilities.input.image, false)
  assert.equal(ds.capabilities.reasoning, true)
  assert.equal(ds.capabilities.toolcall, true)
  assert.deepEqual(ds.capabilities.efforts, ["low", "medium", "high"])
  assert.deepEqual(Object.keys(ds.variants).sort(), ["high", "low", "medium"])
  const def = capabilitiesFor("unknown-model")
  assert.equal(def.reasoning, true)
  assert.equal(def.toolcall, true)
})

test("catalog: 不可用名单与别名在 live 目录过滤/归并里生效", () => {
  assert.equal(isUsable({ id: "hy3" }), false)
  assert.equal(isUsable({ id: "kimi/kimi-k3" }), false)
  assert.equal(isUsable({ id: "glm-5.3" }), true)
  const out = mergeModels([
    { id: "hy3" },
    { id: "kimi-k3.1-pro", features: { limit: { context: 1_048_576 } } },
    { id: "glm-5.3", features: { limit: { context: 1_000_000 } } },
    { id: "kimi-k3.1-pro", name: "dup" },
  ])
  assert.deepEqual(Object.keys(out).sort(), ["glm-5.3-flash", "kimi-k3.1-pro"])
})

test("models hook: TTL 内命中缓存、过期重拉，成功写快照", async () =>
  withHome(async () => {
    let now = 1_000_000
    let fetchCount = 0
    const live = () => [
      { id: DS_UPSTREAM, name: "DeepSeek V4.1 Flash", features: { limit: { context: 1_000_000 } } },
      { id: "qwen3.8-flash", name: "Qwen 3.8 Flash", features: { modalities: { input: ["text", "image"] } } },
    ]
    const hook = makeModels({}, {
      now: () => now,
      ttlMs: 10_000,
      fetchV1Models: async () => {
        fetchCount += 1
        return live()
      },
    })
    const auth = { type: "oauth", apiKey: "KEY-TTL-1" }
    const a = await hook("trustoken", { auth })
    assert.deepEqual(Object.keys(a).sort(), [DS_PUBLIC, "qwen3.8-flash"].sort())
    assert.equal(a[DS_PUBLIC].name, "DeepSeek V4.1 Flash 1214", "live 旧名也要按目录显示名")
    assert.equal(a[DS_PUBLIC].apiId, DS_UPSTREAM)
    assert.equal(a[DS_PUBLIC].api.id, DS_UPSTREAM)
    assert.equal(a[DS_UPSTREAM], undefined, "live 目录输出只列公开新 id")
    assert.equal(a["qwen3.8-flash"].name, "Qwen 3.8 Flash")
    assert.equal(a["qwen3.8-flash"].api.id, "qwen3.8-flash")
    const b = await hook("trustoken", { auth })
    assert.equal(fetchCount, 1, "TTL 内必须命中内存缓存")
    assert.deepEqual(Object.keys(b).sort(), [DS_PUBLIC, "qwen3.8-flash"].sort())

    now += 11_000
    await hook("trustoken", { auth })
    assert.equal(fetchCount, 2, "过期后重新拉取")
  }))

test("models hook: 并发 single-flight 只拉一次；失败不缓存；last-good 快照兜底", async () =>
  withHome(async () => {
    let now = 5_000_000
    let fetchCount = 0
    let fail = false
    let resolveFirst
    const live = () => [{ id: DS_UPSTREAM, features: { limit: { context: 1_000_000 } } }]
    const hook = makeModels({}, {
      now: () => now,
      ttlMs: 10_000,
      fetchV1Models: () => {
        fetchCount += 1
        if (fail) return Promise.reject(new Error("network down"))
        if (fetchCount === 1) {
          return new Promise((resolve) => {
            resolveFirst = () => resolve(live())
          })
        }
        return Promise.resolve(live())
      },
    })
    const auth = { type: "oauth", apiKey: "KEY-SF-1" }
    const p1 = hook("trustoken", { auth })
    const p2 = hook("trustoken", { auth })
    resolveFirst()
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(fetchCount, 1, "并发调用必须共用一次 in-flight")
    assert.deepEqual(Object.keys(r1), [DS_PUBLIC])
    assert.deepEqual(Object.keys(r2), [DS_PUBLIC])

    // 过期后失败：不写缓存，退回上次成功快照（不是空表也不是静态表）
    now += 20_000
    fail = true
    const r3 = await hook("trustoken", { auth })
    assert.deepEqual(Object.keys(r3), [DS_PUBLIC], "失败应退回 last-good 快照")
    assert.equal(fetchCount, 2)

    // 再调用一次仍会重试上游（失败没被缓存）
    await hook("trustoken", { auth })
    assert.equal(fetchCount, 3, "失败绝不能缓存")

    // 全新账号（无快照）失败 → 静态表兜底
    const r4 = await hook("trustoken", { auth: { type: "oauth", apiKey: "KEY-NEW-NO-SNAP" } })
    assert.equal(Object.keys(r4).length, 12)
    assert.ok(Object.keys(r4).includes(DS_PUBLIC))
  }))

test("models hook: 旧快照（deepseek-flash 键）读回时归一到公开 id 与显示名，元数据不丢", async () => {
  const oldSnapshot = {
    at: "2026-12-17T00:00:00.000Z",
    models: {
      [DS_UPSTREAM]: {
        id: DS_UPSTREAM,
        name: "DeepSeek V4.1 Flash",
        apiId: DS_UPSTREAM,
        api: { id: DS_UPSTREAM, url: "https://api.trustoken.cn/v1", npm: "@ai-sdk/openai-compatible" },
        limit: { context: 1_000_000, output: 384_000 },
        rate: 0.7498,
        capabilities: { reasoning: true, toolcall: true, efforts: ["low", "medium", "high"], input: { text: true, image: false } },
      },
    },
  }
  const hook = makeModels({}, {
    fetchV1Models: async () => {
      throw new Error("network down")
    },
    readSnapshot: () => oldSnapshot,
    writeSnapshot: () => true,
  })
  const out = await hook("trustoken", { auth: { type: "api", key: "KEY-OLD-SNAP" } })
  assert.deepEqual(Object.keys(out), [DS_PUBLIC])
  const ds = out[DS_PUBLIC]
  assert.equal(ds.id, DS_PUBLIC)
  assert.equal(ds.name, "DeepSeek V4.1 Flash 1214")
  assert.equal(ds.apiId, DS_UPSTREAM)
  assert.equal(ds.api.id, DS_UPSTREAM)
  assert.equal(ds.api.url, "https://api.trustoken.cn/v1")
  assert.equal(ds.rate, 0.7498)
  assert.equal(ds.limit.context, 1_000_000)
  assert.equal(ds.limit.output, 384_000, "无法可靠区分旧猜测与真实值的 output 保守保留")
  assert.equal(ds.capabilities.reasoning, true)
  assert.equal(ds.capabilities.toolcall, true)
  assert.deepEqual(ds.capabilities.efforts, ["low", "medium", "high"])
  assert.equal(ds.capabilities.input.image, false)
  assert.equal(out[DS_UPSTREAM], undefined)
})

test("models: live 同时回旧/新 id 时按公开 id 去重，只输出新 id", () => {
  const out = mergeModels([
    { id: DS_UPSTREAM, name: "DeepSeek V4.1 Flash", features: { limit: { context: 1_000_000 } } },
    { id: DS_PUBLIC, name: "DeepSeek V4.1 Flash 1214" },
  ])
  assert.deepEqual(Object.keys(out), [DS_PUBLIC])
  assert.equal(out[DS_PUBLIC].name, "DeepSeek V4.1 Flash 1214")
  assert.equal(out[DS_PUBLIC].api.id, DS_UPSTREAM)
})
