// tests/context-tag.test.mjs —— 上下文/标签/真实 output/账号过滤/旧快照与 config 刷新（2026-12-18）

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  TAG_MAX_CHARS,
  normalizeContext,
  contextTagFor,
  mergeContextTag,
  catalogRateOf,
} from "../src/catalog.mjs"
import { staticModels, ctx } from "../src/context.mjs"
import {
  buildModels,
  contextOf,
  outputOf,
  normalizeModelTable,
  isUsable,
  tokenAccessOf,
  groupAllowedModels,
  filterModelsByAccess,
  loadAccountAccess,
} from "../src/models.mjs"
import { fetchPricing } from "../src/api.mjs"
import { makeModels } from "../src/hooks/models.mjs"
import { makeConfig } from "../src/hooks/config.mjs"

const alnumOf = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "")

async function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "trustoken-context-tag-"))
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

test("catalog: 上下文归一与 K tag 纯函数（1M 统一、<1M 保留并合并原 tag 到 16 字）", () => {
  assert.equal(normalizeContext(1_048_576), 1_000_000)
  assert.equal(normalizeContext(1_050_000), 1_000_000)
  assert.equal(normalizeContext(1_000_000), 1_000_000)
  assert.equal(normalizeContext(259_000), 259_000)
  assert.equal(normalizeContext(400_000), 400_000)
  assert.equal(normalizeContext(0), 0)
  assert.equal(normalizeContext("bad"), 0)
  assert.equal(normalizeContext(-1), 0)

  assert.equal(contextTagFor(259_000), "259K")
  assert.equal(contextTagFor(400_000), "400K")
  assert.equal(contextTagFor(116_000), "116K")
  assert.equal(contextTagFor(40_000), "40K")
  assert.equal(contextTagFor(256_000), "256K")
  assert.equal(contextTagFor(1_000_000), "")
  assert.equal(contextTagFor(1_048_576), "")
  assert.equal(contextTagFor(0), "")

  assert.equal(mergeContextTag(256_000, ""), "256K")
  assert.equal(mergeContextTag(256_000, "fast"), "256K · fast")
  assert.equal(mergeContextTag(256_000, "256K"), "256K", "已有同一 K tag 不重复")
  assert.equal(mergeContextTag(259_000, "256K · fa"), "259K · fa", "<1M 也先剥离旧 K 片段")
  assert.equal(mergeContextTag(259_000, "259K · 256K · fa"), "259K · fa", "多个旧 K 片段都剥离，不重复")
  assert.equal(mergeContextTag(259_000, "fa · 256K"), "259K · fa", "旧 K 在尾部也剥离")
  assert.equal(mergeContextTag(1_000_000, "fast"), "fast", ">=1M 不写 K tag，保留原 tag")
  assert.equal(mergeContextTag(1_000_000, "256K"), "", ">=1M 移除旧上下文 K tag")
  assert.equal(mergeContextTag(1_000_000, "256K · fast"), "fast", ">=1M 移除旧上下文 K tag 保留原 tag")
  assert.equal(mergeContextTag(1_000_000, ""), "")
  assert.equal(mergeContextTag(256_000, "abcdefghijklmnop"), "256K·abcdefghij…", "放不下时优先紧凑形式并截断")
  const merged = mergeContextTag(256_000, "超长标签一二三四五六七八九十")
  assert.ok(merged.length <= TAG_MAX_CHARS, `合并后 tag 必须 <= ${TAG_MAX_CHARS} 字：${merged}`)
  assert.ok([...merged].length <= TAG_MAX_CHARS)
  assert.ok(merged.startsWith("256K·"), "超长原 tag 优先紧凑形式")
  assert.ok(merged.endsWith("…"), "截断尾部带省略号")
  const emojiTag = mergeContextTag(256_000, "😀".repeat(20))
  assert.ok(emojiTag.length <= TAG_MAX_CHARS, `代理对截断后 UTF-16 长度超限：${emojiTag.length}`)
  assert.ok([...emojiTag].length <= TAG_MAX_CHARS)
  assert.equal(emojiTag.isWellFormed(), true, "16 字截断不能切开代理对")
  assert.ok(emojiTag.startsWith("256K·"))
})

test("catalog: 静态 12 个模型上下文与 tag（满 1M 统一 1M；<1M 保留真实值并带 K tag）", () => {
  const statics = staticModels()
  assert.equal(Object.keys(statics).length, 12)
  for (const [id, m] of Object.entries(statics)) {
    assert.equal("output" in m.limit, false, `${id} 静态表不应写猜测 output`)
    if (m.limit.context >= 1_000_000) {
      assert.equal(m.limit.context, 1_000_000, `${id} 满 1M 必须统一 1_000_000`)
      assert.equal(m.tag, undefined, `${id} >=1M 不写上下文 tag`)
    } else {
      assert.equal(m.tag, `${Math.round(m.limit.context / 1000)}K`, `${id} <1M 要写 K tag`)
    }
    assert.ok(alnumOf(m.name).includes(alnumOf(id)), `显示名必须含 id 字母数字：${id} -> ${m.name}`)
  }
  for (const id of ["Doubao-Seed-2.1-Pro", "Doubao-Seed-2.1-Turbo", "xiaomi/mimo-v2.5-pro"]) {
    assert.equal(statics[id].limit.context, 256_000)
    assert.equal(statics[id].tag, "256K")
  }
  assert.equal(statics["kimi-k3.1-pro"].limit.context, 1_000_000)
  assert.equal(statics["kimi-k3.1-pro"].tag, undefined)
  assert.equal(statics["hy4-flash"].name, "Hunyuan HY4 Flash")
  assert.equal(statics["xiaomi/mimo-v2.5-pro"].name, "Xiaomi MiMo v2.5 Pro")
})

test("models: live 上下文兼容 features.limit / features.limits，>=1M 归一，<1M 出 K tag", () => {
  assert.equal(contextOf({ id: "x", features: { limit: { context: 1_048_576 } } }), 1_000_000)
  assert.equal(contextOf({ id: "x", features: { limits: { context: 1_048_576 } } }), 1_000_000)
  assert.equal(contextOf({ id: "x", features: { limits: { context: 259_000 } } }), 259_000)
  assert.equal(contextOf({ id: "x", features: { limit: { context: 100_000_000_000 } } }), 0, "未知模型占位值不猜")
  assert.equal(
    contextOf({ id: "x", features: { limit: { context: 100_000_000_000 }, limits: { context: 259_000 } } }),
    259_000,
    "第一个候选是占位值时要继续尝试后面的字段",
  )
  assert.equal(contextOf({ id: "x", features: { limit: { context: 0 } }, context_length: 400_000 }), 400_000)
  assert.equal(contextOf({ id: "x", features: { limits: { context: 100_000_000_000 } }, max_input_tokens: 116_000 }), 116_000)
  assert.equal(contextOf({ id: "x", features: { limit: { context: -1 } }, context_length: 40_000 }), 40_000)

  const out = buildModels([
    { id: "new-259k", name: "New 259K", features: { limit: { context: 259_000 } } },
    { id: "new-400k", name: "New 400K", tag: "fast", features: { limits: { context: 400_000 } } },
    { id: "new-116k", name: "New 116K", features: { limit: { context: 116_000 } } },
    { id: "new-40k", name: "New 40K", features: { limit: { context: 40_000 } } },
    { id: "new-1m", name: "New 1M", tag: "pro", features: { limit: { context: 1_048_576 } } },
    { id: "kimi-k3.1-pro", features: { limit: { context: 1_048_576 } } },
  ])
  assert.equal(out["new-259k"].limit.context, 259_000)
  assert.equal(out["new-259k"].tag, "259K")
  assert.equal(out["new-400k"].tag, "400K · fast")
  assert.equal(out["new-116k"].tag, "116K")
  assert.equal(out["new-40k"].tag, "40K")
  assert.equal(out["new-1m"].limit.context, 1_000_000)
  assert.equal(out["new-1m"].tag, "pro", ">=1M 保留原 tag")
  assert.equal(out["kimi-k3.1-pro"].limit.context, 1_000_000)
  assert.equal(out["kimi-k3.1-pro"].tag, undefined)
  for (const [id, m] of Object.entries(out)) {
    if (!id.startsWith("new-")) continue
    assert.equal("rate" in m, false, "未知动态模型不写猜的默认倍率")
    assert.ok(alnumOf(m.name).includes(alnumOf(m.id)), `动态模型显示名要含 id 字母数字：${m.name}`)
  }
  assert.equal(out["kimi-k3.1-pro"].rate, 0.75, "目录里实测过的模型保留倍率")
  assert.equal(catalogRateOf("kimi-k3.1-pro"), 0.75)
  assert.equal(catalogRateOf("no-such-model"), 0)
})

test("models: limit.output 只取上游真实字段，依次尝试候选字段（跳过占位值），不猜", () => {
  assert.equal(outputOf({ id: "x" }), 0)
  assert.equal(outputOf({ id: "x", max_tokens: 8192 }), 8192)
  assert.equal(outputOf({ id: "x", max_output_tokens: 16384 }), 16384)
  assert.equal(outputOf({ id: "x", features: { limit: { output: 32768 } } }), 32768)
  assert.equal(outputOf({ id: "x", features: { limits: { output: 65536 } } }), 65536)
  assert.equal(outputOf({ id: "x", max_tokens: 100_000_000_000 }), 0, "占位值不当真实 output")
  assert.equal(
    outputOf({ id: "x", features: { limit: { output: 100_000_000_000 }, limits: { output: 65_536 } } }),
    65_536,
    "第一个候选是占位值时要继续尝试后面的字段",
  )
  assert.equal(
    outputOf({ id: "x", features: { limit: { output: 100_000_000_000 } }, max_output_tokens: 32_768 }),
    32_768,
  )
  assert.equal(outputOf({ id: "x", max_tokens: 100_000_000_000, max_output_tokens: 8192 }), 8192)
  assert.equal(outputOf({ id: "x", features: { limit: { output: -5 } }, max_tokens: 4096 }), 4096)
  const out = buildModels([
    {
      id: "with-out",
      name: "With Out",
      max_tokens: 8192,
      features: { limit: { context: 400_000 }, limits: { output: 12_288 } },
    },
    { id: "no-out", name: "No Out", features: { limit: { context: 259_000 } } },
  ])
  assert.equal(out["with-out"].limit.output, 12_288)
  assert.equal("output" in out["no-out"].limit, false)
  assert.equal(out["no-out"].tag, "259K")
})

test("models: isUsable 过滤显式不可用字段 / 状态 / presentation.visible", () => {
  assert.equal(isUsable({ id: "m1", available: false }), false)
  assert.equal(isUsable({ id: "m2", enabled: false }), false)
  assert.equal(isUsable({ id: "m3", visible: false }), false)
  assert.equal(isUsable({ id: "m4", presentation: { visible: false } }), false)
  assert.equal(isUsable({ id: "m5", status: "disabled" }), false)
  assert.equal(isUsable({ id: "m6", status: "deprecated" }), false)
  assert.equal(isUsable({ id: "m7", tags: ["unavailable"] }), false)
  assert.equal(isUsable({ id: "m8", status: "active", presentation: { visible: true } }), true)
  const out = buildModels([
    { id: "a", available: false },
    { id: "b", enabled: false },
    { id: "c", visible: false },
    { id: "d", presentation: { visible: false } },
    { id: "e", status: "disabled" },
    { id: "ok", features: { limit: { context: 1_000_000 } } },
  ])
  assert.deepEqual(Object.keys(out), ["ok"])
})

test("models: normalizeModelTable 过滤旧快照不可用项并刷新 context/tag/name/rate", () => {
  const out = normalizeModelTable({
    "deepseek-flash": {
      id: "deepseek-flash",
      name: "DeepSeek V4.1 Flash",
      limit: { context: 1_000_000, output: 384_000 },
      rate: 0.7498,
    },
    "kimi-k3.1-pro": {
      id: "kimi-k3.1-pro",
      name: "Kimi K3.1 Pro",
      limit: { context: 1_048_576, output: 384_000 },
      tag: "256K",
    },
    "Doubao-Seed-2.1-Pro": {
      id: "Doubao-Seed-2.1-Pro",
      name: "Doubao Seed 2.1 Pro",
      limit: { context: 256_000, output: 256_000 },
    },
    hy3: { id: "hy3", name: "HY3" },
    "kimi/kimi-k3": { id: "kimi/kimi-k3", name: "Kimi K3" },
    deprecated: { id: "deprecated", status: "deprecated" },
    "unknown-model": {
      id: "unknown-model",
      name: "Unknown",
      limit: { context: 259_000 },
      rate: 0.75,
    },
    "hy4-flash": { id: "hy4-flash", name: "Hunyuan 4 Flash", limit: { context: 1_048_576 } },
  })
  assert.deepEqual(Object.keys(out).sort(), [
    "Doubao-Seed-2.1-Pro",
    "deepseek-v4.1-flash-1214",
    "hy4-flash",
    "kimi-k3.1-pro",
    "unknown-model",
  ])
  const ds = out["deepseek-v4.1-flash-1214"]
  assert.equal(ds.name, "DeepSeek V4.1 Flash 1214")
  assert.equal(ds.apiId, "deepseek-flash")
  assert.equal(ds.limit.context, 1_000_000)
  assert.equal(ds.limit.output, 384_000, "真实/无法可靠区分的 output 不误删")
  const kimi = out["kimi-k3.1-pro"]
  assert.equal(kimi.limit.context, 1_000_000)
  assert.equal(kimi.tag, undefined, ">=1M 的旧 K tag 要移除")
  assert.equal(kimi.limit.output, 384_000)
  const doubao = out["Doubao-Seed-2.1-Pro"]
  assert.equal(doubao.limit.context, 256_000)
  assert.equal(doubao.tag, "256K")
  assert.equal(doubao.limit.output, 256_000)
  const unknown = out["unknown-model"]
  assert.equal(unknown.limit.context, 259_000)
  assert.equal(unknown.tag, "259K")
  assert.equal("rate" in unknown, false, "旧快照里未知模型猜的倍率要丢掉")
  assert.equal(out["hy4-flash"].name, "Hunyuan HY4 Flash")

  // 只有调用方显式声明来源是旧默认时，才清理恰好等于 min(384000, context) 的旧猜测
  const legacy = normalizeModelTable(
    {
      "deepseek-flash": { id: "deepseek-flash", limit: { context: 1_000_000, output: 384_000 } },
      "real-output": { id: "real-output", limit: { context: 259_000, output: 32_768 } },
      "weird-output": { id: "weird-output", limit: { context: 1_000_000, output: 100_000_000_000 } },
    },
    { legacyOutput: true },
  )
  assert.equal("output" in legacy["deepseek-v4.1-flash-1214"].limit, false, "显式旧默认来源可清理旧猜测")
  assert.equal(legacy["real-output"].limit.output, 32_768, "非旧默认公式的真实 output 仍保留")
  assert.equal("output" in legacy["weird-output"].limit, false, "占位 output 也不写")

  // 默认模式保留真实 output（包括 384000 等可被误判为旧猜测的值）
  const real = normalizeModelTable({
    "deepseek-flash": { id: "deepseek-flash", limit: { context: 1_000_000, output: 384_000 } },
    "real-output": { id: "real-output", limit: { context: 259_000, output: 384_000 } },
  })
  assert.equal(real["deepseek-v4.1-flash-1214"].limit.output, 384_000)
  assert.equal(real["real-output"].limit.output, 384_000)
})

test("models: 账号过滤——token model_limits / group+pricing enable_groups，空结果回退原目录", () => {
  const tokens = [
    { key: "abc123", model_limits_enabled: true, model_limits: "deepseek-flash, qwen3.8-flash", group: "" },
  ]
  const tokenInfo = tokenAccessOf(tokens, "sk-abc123")
  assert.ok(tokenInfo.modelLimits.has("deepseek-v4.1-flash-1214"))
  assert.ok(tokenInfo.modelLimits.has("qwen3.8-flash"))
  assert.equal(tokenAccessOf([{ key: "abc", model_limits_enabled: false, model_limits: "x" }], "abc").modelLimits, null)
  assert.equal(tokenAccessOf([{ key: "other", model_limits_enabled: true, model_limits: "x" }], "abc"), null)

  const pricing = [
    { model_name: "deepseek-flash", enable_groups: ["default", "vip"] },
    { model_name: "qwen3.8-flash", enable_groups: ["default"] },
    { model_name: "glm-5.3-flash", enable_groups: ["vip"] },
  ]
  const allowedDefault = groupAllowedModels(pricing, "default")
  assert.ok(allowedDefault.has("deepseek-v4.1-flash-1214"))
  assert.ok(allowedDefault.has("qwen3.8-flash"))
  assert.ok(!allowedDefault.has("glm-5.3-flash"))
  assert.equal(groupAllowedModels(pricing, "unknown-group").size, 0, "有分组但无匹配返回空集合")
  assert.equal(groupAllowedModels([{ model_name: "x" }], "default"), null, "没有 enable_groups 不据此过滤")
  assert.ok(
    tokenAccessOf(
      [{ Key: "abc", Model_Limits_Enabled: "TRUE", Model_Limits: "deepseek-flash" }],
      "abc",
    ).modelLimits.has("deepseek-v4.1-flash-1214"),
    "字段名大小写 / 下划线不敏感，布尔字符串大小写不敏感",
  )
  assert.ok(
    groupAllowedModels([{ ModelName: "deepseek-flash", EnableGroups: ["DEFAULT"] }], "default").has(
      "deepseek-v4.1-flash-1214",
    ),
    "enable_groups / model_name 大小写不敏感",
  )
  const nestedPricing = {
    data: { "deepseek-flash": { enable_groups: ["default"] }, "glm-5.3-flash": { enable_groups: ["vip"] } },
  }
  const nestedAllowed = groupAllowedModels(nestedPricing, "default")
  assert.ok(nestedAllowed.has("deepseek-v4.1-flash-1214"), "对象型 data 按键补回 model_name")
  assert.ok(!nestedAllowed.has("glm-5.3-flash"))

  const built = buildModels([
    { id: "deepseek-flash", features: { limit: { context: 1_000_000 } } },
    { id: "qwen3.8-flash", features: { limit: { context: 1_000_000 } } },
    { id: "glm-5.3-flash", features: { limit: { context: 1_000_000 } } },
  ])
  const filtered = filterModelsByAccess(built, { modelLimits: tokenInfo.modelLimits, allowedModels: allowedDefault })
  assert.deepEqual(Object.keys(filtered).sort(), ["deepseek-v4.1-flash-1214", "qwen3.8-flash"])
  assert.deepEqual(filterModelsByAccess(built, { allowedModels: new Set() }), {}, "空过滤集合表示全不允许，由调用方回退")
})

test("models: loadAccountAccess 读取账号权限线索，纯 API Key 登录返回 null", async () => {
  const tokens = [{ key: "KEY-X", model_limits_enabled: true, model_limits: "deepseek-flash" }]
  const pricing = [{ model_name: "deepseek-flash", enable_groups: ["default"] }]
  const access = await loadAccountAccess({
    auth: { type: "oauth", apiKey: "KEY-X", accountToken: "ACC", uid: "1" },
    apiKey: "KEY-X",
    fetchSelf: async () => ({ group: "default" }),
    fetchTokenList: async () => tokens,
    fetchPricing: async () => pricing,
  })
  assert.ok(access.modelLimits.has("deepseek-v4.1-flash-1214"))
  assert.ok(access.allowedModels.has("deepseek-v4.1-flash-1214"))
  const none = await loadAccountAccess({
    auth: { type: "api", key: "KEY-X" },
    apiKey: "KEY-X",
    fetchSelf: async () => {
      throw new Error("should not be called")
    },
  })
  assert.equal(none, null)
})

test("models hook: 按账号权限过滤；过滤为空回退原目录；静态兜底不写快照/缓存", async () =>
  withHome(async () => {
    const live = [
      { id: "deepseek-flash", features: { limit: { context: 1_000_000 } } },
      { id: "qwen3.8-flash", features: { limit: { context: 1_000_000 } } },
      { id: "glm-5.3-flash", features: { limit: { context: 1_000_000 } } },
    ]
    let fetchCount = 0
    const hook = makeModels({}, {
      fetchV1Models: async () => {
        fetchCount += 1
        return live
      },
      fetchSelf: async () => ({ group: "default" }),
      fetchTokenList: async () => [
        { key: "KEY-ACC-1", model_limits_enabled: true, model_limits: "deepseek-flash,glm-5.3-flash" },
      ],
      fetchPricing: async () => [
        { model_name: "deepseek-flash", enable_groups: ["default"] },
        { model_name: "qwen3.8-flash", enable_groups: ["default"] },
        { model_name: "glm-5.3-flash", enable_groups: ["vip"] },
      ],
      writeSnapshot: () => true,
    })
    const auth = { type: "oauth", apiKey: "KEY-ACC-1", accountToken: "ACC-TOKEN", uid: "1" }
    const out = await hook("trustoken", { auth })
    assert.deepEqual(Object.keys(out), ["deepseek-v4.1-flash-1214"], "token model_limits 与分组权限取交集")
    assert.equal(fetchCount, 1)

    const hookEmpty = makeModels({}, {
      fetchV1Models: async () => live,
      fetchSelf: async () => ({ group: "nobody" }),
      fetchTokenList: async () => [],
      fetchPricing: async () => [
        { model_name: "deepseek-flash", enable_groups: ["default"] },
        { model_name: "qwen3.8-flash", enable_groups: ["default"] },
      ],
      writeSnapshot: () => true,
    })
    const outEmpty = await hookEmpty("trustoken", {
      auth: { type: "oauth", apiKey: "KEY-ACC-2", accountToken: "ACC-TOKEN-2" },
    })
    assert.deepEqual(Object.keys(outEmpty).sort(), ["deepseek-v4.1-flash-1214", "glm-5.3-flash", "qwen3.8-flash"])

    const hookFail = makeModels({}, {
      fetchV1Models: async () => live,
      fetchSelf: async () => {
        throw new Error("down")
      },
      fetchTokenList: async () => {
        throw new Error("down")
      },
      fetchPricing: async () => {
        throw new Error("down")
      },
      writeSnapshot: () => true,
    })
    const outFail = await hookFail("trustoken", {
      auth: { type: "oauth", apiKey: "KEY-ACC-3", accountToken: "ACC-TOKEN-3" },
    })
    assert.equal(Object.keys(outFail).length, 3)

    let badFetchCount = 0
    let snapWrites = 0
    const hookBad = makeModels({}, {
      ttlMs: 60_000,
      fetchV1Models: async () => {
        badFetchCount += 1
        return [{ id: "text-embedding-3" }]
      },
      writeSnapshot: () => {
        snapWrites += 1
        return true
      },
    })
    const badAuth = { type: "oauth", apiKey: "KEY-BAD-LIVE" }
    const bad1 = await hookBad("trustoken", { auth: badAuth })
    const bad2 = await hookBad("trustoken", { auth: badAuth })
    assert.equal(Object.keys(bad1).length, 12)
    assert.equal(Object.keys(bad2).length, 12)
    assert.equal(snapWrites, 0, "静态兜底不能冒充账号成功快照写入")
    assert.equal(badFetchCount, 2, "静态兜底不写缓存，下次重新拉")
  }))

test("config hook: 刷新已有 provider 的 context/output/tag，保留用户其他字段与真实 output", async () => {
  const baseModels = staticModels()
  const cfg = {
    provider: {
      trustoken: {
        name: "自定义名字",
        api: "https://api.trustoken.cn/v1",
        models: {
          "kimi-k3.1-pro": {
            id: "kimi-k3.1-pro",
            name: "Kimi K3.1 Pro",
            limit: { context: 1_048_576, output: 384_000 },
            tag: "256K",
            custom: "keep-me",
          },
          "Doubao-Seed-2.1-Pro": {
            id: "Doubao-Seed-2.1-Pro",
            name: "Doubao Seed 2.1 Pro",
            limit: { context: 256_000, output: 32_768, input: 240_000 },
            options: { keep: true },
            capabilities: { reasoning: false, toolcall: false, temperature: false, input: { text: true, image: true } },
            variants: { stale: { reasoningEffort: "stale" } },
          },
          "deepseek-flash": {
            id: "deepseek-flash",
            name: "DeepSeek V4.1 Flash",
            limit: { context: 1_000_000, output: 384_000 },
          },
        },
      },
    },
  }
  const hook = makeConfig(ctx)
  await hook(cfg)
  const p = cfg.provider.trustoken
  assert.equal(p.name, "自定义名字", "provider 其他字段保留")
  assert.equal(Object.keys(p.models).length, 12)
  assert.equal(p.models["kimi-k3.1-pro"].limit.context, 1_000_000)
  assert.equal(p.models["kimi-k3.1-pro"].limit.output, 384_000, "无法可靠识别的 output 保守保留")
  assert.equal(p.models["kimi-k3.1-pro"].tag, undefined, ">=1M 旧 K tag 要移除")
  assert.equal(p.models["kimi-k3.1-pro"].custom, "keep-me", "用户字段保留")
  const doubao = p.models["Doubao-Seed-2.1-Pro"]
  assert.equal(doubao.limit.context, 256_000)
  assert.equal(doubao.limit.output, 32_768, "真实 prev.limit.output 要保留")
  assert.equal(doubao.limit.input, 240_000, "prev.limit.input 保留")
  assert.equal(doubao.tag, "256K")
  assert.deepEqual(doubao.options, { keep: true })
  assert.deepEqual(doubao.capabilities, baseModels["Doubao-Seed-2.1-Pro"].capabilities, "旧 prev.capabilities 不能覆盖新 base")
  assert.deepEqual(doubao.variants, baseModels["Doubao-Seed-2.1-Pro"].variants, "旧 prev.variants 不能覆盖新 base")
  assert.equal(p.models["deepseek-v4.1-flash-1214"].name, "DeepSeek V4.1 Flash 1214")
  assert.equal(p.models["deepseek-v4.1-flash-1214"].apiId, "deepseek-flash")
  assert.equal(p.models["deepseek-v4.1-flash-1214"].limit.output, 384_000)
  assert.equal(p.models["deepseek-flash"], undefined)
})

test("api: fetchPricing 对象型 data 缺 model_name/id 时按键找回模型名，供分组过滤", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        success: true,
        data: {
          "deepseek-flash": { model_ratio: 0.5, enable_groups: ["default"] },
          "qwen3.8-flash": { id: "qwen3.8-flash", enable_groups: ["default"] },
          "glm-5.3-flash": { model_name: "glm-5.3-flash", enable_groups: ["vip"] },
          "no-groups": { model_ratio: 1 },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  try {
    const rows = await fetchPricing("ACC-TOKEN", "1")
    assert.equal(rows.length, 4)
    const deepseek = rows.find((row) => row.model_name === "deepseek-flash")
    assert.ok(deepseek, "缺 model_name/id 的对象条目要用键补回 model_name")
    assert.equal(deepseek.model_ratio, 0.5, "原字段保留")
    const qwen = rows.find((row) => row.model_name === undefined && row.id === "qwen3.8-flash")
    assert.ok(qwen, "已有 id 的条目不覆盖")
    const allowed = groupAllowedModels(rows, "default")
    assert.ok(allowed.has("deepseek-v4.1-flash-1214"))
    assert.ok(allowed.has("qwen3.8-flash"))
    assert.ok(!allowed.has("glm-5.3-flash"))
  } finally {
    globalThis.fetch = realFetch
  }
})

test("models hook: /v1/models 失败退回旧快照时也按账号权限过滤并去掉不可用项", async () =>
  withHome(async () => {
    const snap = {
      at: "2026-12-17T00:00:00.000Z",
      models: {
        "deepseek-flash": { id: "deepseek-flash", name: "DeepSeek V4.1 Flash", limit: { context: 1_000_000, output: 384_000 } },
        "qwen3.8-flash": { id: "qwen3.8-flash", name: "Qwen 3.8 Flash", limit: { context: 1_000_000 } },
        "glm-5.3": { id: "glm-5.3", name: "GLM 5.3", limit: { context: 1_000_000 } },
        hy3: { id: "hy3", name: "HY3" },
      },
    }
    const hook = makeModels({}, {
      fetchV1Models: async () => {
        throw new Error("network down")
      },
      readSnapshot: () => snap,
      writeSnapshot: () => true,
      fetchSelf: async () => ({ group: "default" }),
      fetchTokenList: async () => [
        { key: "KEY-SNAP", model_limits_enabled: true, model_limits: "deepseek-flash,qwen3.8-flash" },
      ],
      fetchPricing: async () => [
        { model_name: "deepseek-flash", enable_groups: ["default"] },
        { model_name: "qwen3.8-flash", enable_groups: ["default"] },
        { model_name: "glm-5.3-flash", enable_groups: ["default"] },
      ],
    })
    const out = await hook("trustoken", {
      auth: { type: "oauth", apiKey: "KEY-SNAP", accountToken: "ACC-SNAP" },
    })
    assert.deepEqual(Object.keys(out).sort(), ["deepseek-v4.1-flash-1214", "qwen3.8-flash"])
    assert.equal(out["hy3"], undefined)
  }))
