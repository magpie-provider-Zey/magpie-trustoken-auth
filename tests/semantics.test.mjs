// tests/semantics.test.mjs —— 锁住这个插件里「形状对、语义错」的那几处
//
// 跑法：node --test

import test from "node:test"
import assert from "node:assert/strict"

import { buildModels, mergeModels, isUsable, visionOf, contextOf } from "../src/models.mjs"
import { rateOf, CHEAPEST_MODEL, quotaToStones } from "../src/rates.mjs"
import { ApiError, read, asModelError } from "../src/api.mjs"
import { withUsage, singleShotToSSE, normalizeUsage } from "../src/chat.mjs"
import { usage, usageWindow, QuotaShapeError } from "../src/quota.mjs"
import { makeLoader } from "../src/hooks/loader.mjs"
import { createRequestGate } from "../src/infra/request-gate.mjs"
import { classifyRefusal, rewriteRefusal } from "../src/status.mjs"
import { TrustokenAuthPlugin } from "../index.mjs"

const DS_PUBLIC = "deepseek-v4.1-flash-1214"
const DS_UPSTREAM = "deepseek-flash"
const noWaitGate = () => createRequestGate({ minIntervalMs: 0, jitterMs: 0, maxWaitMs: 0 })

// ── 倍率 ──────────────────────────────────────────────────────────────

test("rate: qwen3.8-flash 是最低消费模型（实测值）", () => {
  assert.equal(CHEAPEST_MODEL, "qwen3.8-flash")
  assert.equal(rateOf("qwen3.8-flash").input, 0.7471)
  assert.equal(rateOf("qwen3.8-flash").output, 2.2538)
})

test("rate: 未知模型回退到 0.75 / 3.0", () => {
  assert.deepEqual(rateOf("no-such-model"), { input: 0.75, output: 3.0 })
})

test("rate: quota → 灵石 = /5000", () => {
  assert.equal(quotaToStones(500_000), 100)
  assert.equal(quotaToStones(250_000), 50)
})

// ── 模型目录 ──────────────────────────────────────────────────────────

test("models: 过滤 embedding / 生图 / VIP / 显式不可用字段", () => {
  assert.equal(isUsable({ id: "text-embedding-3" }), false)
  assert.equal(isUsable({ id: "qwen-image-plus" }), false)
  assert.equal(isUsable({ id: "gpt-x", tags: [{ value: "vip" }] }), false)
  assert.equal(isUsable({ id: "m-off", available: false }), false)
  assert.equal(isUsable({ id: "m-hide", presentation: { visible: false } }), false)
  assert.equal(isUsable({ id: "m-dep", status: "deprecated" }), false)
  assert.equal(isUsable({ id: DS_PUBLIC }), true)
  assert.equal(isUsable({ id: DS_UPSTREAM }), true, "旧 id 仍作别名可用")
  assert.equal(isUsable({}), false)
})

test("models: 图片能力只认 modalities.input 的 image", () => {
  assert.equal(visionOf({ id: "qwen3.8-flash", features: { modalities: { input: ["text", "image"] } } }), true)
  assert.equal(visionOf({ id: DS_PUBLIC, features: { modalities: { input: ["text"] } } }), false)
  assert.equal(visionOf({ id: DS_PUBLIC }), false)
  assert.equal(visionOf({ id: DS_UPSTREAM }), false, "上游旧 id 查静态表也归一")
  assert.equal(visionOf({ id: "kimi-k3.1-pro" }), false, "静态兜底不猜图片能力，live 声明了才 true")
  assert.equal(visionOf({ id: "kimi-k3.1-pro", features: { modalities: { input: ["text", "image"] } } }), true)
})

test("models: 1000 亿的占位 context 被截到静态值；1,048,576 归一到 1M", () => {
  assert.equal(contextOf({ id: DS_PUBLIC, features: { limit: { context: 100_000_000_000 } } }), 1_000_000)
  assert.equal(contextOf({ id: DS_UPSTREAM, features: { limit: { context: 100_000_000_000 } } }), 1_000_000)
  assert.equal(contextOf({ id: "Doubao-Seed-2.1-Turbo", features: { limit: { context: 0 } } }), 256_000)
  assert.equal(contextOf({ id: "kimi-k3.1-pro", features: { limit: { context: 1_048_576 } } }), 1_000_000)
  assert.equal(contextOf({ id: "kimi-k3.1-pro", features: { limits: { context: 1_048_576 } } }), 1_000_000)
  assert.equal(contextOf({ id: "unknown", features: { limit: { context: 100_000_000_000 } } }), 0)
})

test("models: mergeModels 动态目录非空时以 live 为准，剔除静态里已下架的项", () => {
  const out = mergeModels([
    { id: DS_UPSTREAM, name: "DeepSeek V4.1 Flash", features: { limit: { context: 1_000_000 } } },
    { id: "hy4-flash", features: { limit: { context: 1_000_000 }, modalities: { input: ["text"] } } },
    { id: "text-embedding-3" },
  ])
  assert.deepEqual(Object.keys(out).sort(), [DS_PUBLIC, "hy4-flash"].sort())
  assert.equal(out[DS_PUBLIC].name, "DeepSeek V4.1 Flash 1214")
  assert.equal(out[DS_PUBLIC].api.id, DS_UPSTREAM)
  assert.equal(out[DS_PUBLIC].apiId, DS_UPSTREAM)
  assert.equal(out[DS_PUBLIC].capabilities.input.image, false)
  assert.equal(out[DS_UPSTREAM], undefined, "不能把上游旧 id 直接列出来")
  for (const stale of ["hy3", "hy4-preview", "kimi/kimi-k3"]) assert.equal(out[stale], undefined, `${stale} 已下架，不许再出现`)
})

test("models: mergeModels live 为空 / 全是不可用条目时退回 12 个静态模型", () => {
  for (const live of [[], [{ id: "text-embedding-3" }]]) {
    const out = mergeModels(live)
    assert.equal(Object.keys(out).length, 12)
    assert.ok(out[DS_PUBLIC], "静态兜底要用公开新 id")
    assert.equal(out[DS_UPSTREAM], undefined)
    assert.equal(out["kimi-k3.1-pro"].name, "Kimi K3.1 Pro")
    assert.equal(out["kimi-k3.1-pro"].limit.context, 1_000_000)
    assert.equal(out["kimi-k3.1-pro"].tag, undefined)
    assert.equal(out["hy4-flash"].name, "Hunyuan HY4 Flash")
    assert.equal(out["Doubao-Seed-2.1-Pro"].tag, "256K")
    assert.equal("output" in out["Doubao-Seed-2.1-Pro"].limit, false)
    assert.equal(out["qwen3.8-flash"].capabilities.input.image, true)
    for (const stale of ["hy3", "hy4-preview", "kimi/kimi-k3"]) assert.equal(out[stale], undefined)
  }
})

test("models: 静态表每个模型都显式声明 input.image 布尔值", () => {
  for (const [id, m] of Object.entries(mergeModels([]))) {
    assert.equal(typeof m.capabilities.input.image, "boolean", `${id} 缺 input.image`)
  }
})

test("models: buildModels 跳过不可用条目", () => {
  const out = buildModels([{ id: "text-embedding-3" }, { id: DS_UPSTREAM }])
  assert.deepEqual(Object.keys(out), [DS_PUBLIC])
  assert.equal(out[DS_PUBLIC].name, "DeepSeek V4.1 Flash 1214")
  assert.equal(out[DS_PUBLIC].api.id, DS_UPSTREAM)
})

// ── 错误语义 ──────────────────────────────────────────────────────────

test("api: 200 + success:false 也会抛", async () => {
  const res = new Response(JSON.stringify({ success: false, message: "未到签到时间" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
  await assert.rejects(() => read(res, "https://example/api"), ApiError)
})

test("api: 模型级 400 被翻译成 404（不打死账号）", () => {
  const e = asModelError(new ApiError("model not found", { status: 400 }), "deepseek-flash")
  assert.equal(e.status, 404)
  assert.equal(e.modelId, "deepseek-flash")
})

test("api: 401 不被改写 —— 那确实是登录失效", () => {
  assert.equal(asModelError(new ApiError("unauthorized", { status: 401 })).status, 401)
})

test("api: read 把非 JSON 也变成异常", async () => {
  const res = new Response("<html>502</html>", { status: 200 })
  await assert.rejects(() => read(res), /不是 JSON/)
})

// ── 流式三坑（chat.mjs 沿用脚手架实现） ─────────────────────────────

test("chat: withUsage 给流式请求补 include_usage", () => {
  assert.deepEqual(withUsage({ stream: true, model: "m" }).stream_options, { include_usage: true })
  assert.equal(withUsage({ stream: false, model: "m" }).stream_options, undefined)
})

test("chat: singleShotToSSE 以 [DONE] 收尾", async () => {
  const res = singleShotToSSE({ model: "m", text: "你好", usage: { prompt: 3, completion: 4, total: 7 } })
  const text = await res.text()
  assert.ok(text.trim().endsWith("data: [DONE]"))
})

test("chat: normalizeUsage 兼容两套字段名", () => {
  assert.deepEqual(normalizeUsage({ prompt_tokens: 1, completion_tokens: 2 }), { prompt: 1, completion: 2, total: 3 })
  assert.deepEqual(normalizeUsage({ input_tokens: 5, output_tokens: 6 }), { prompt: 5, completion: 6, total: 11 })
  assert.equal(normalizeUsage(null), null)
})

// ── 额度窗口 ──────────────────────────────────────────────────────────

test("quota: 钱包型窗口可以只给 balance", () => {
  const w = usageWindow({ name: "灵石", balance: 1234, unit: "灵石" })
  assert.equal(w.balance, 1234)
  assert.equal(w.used, undefined)
})

test("quota: 钱包型再给 used 会抛", () => {
  assert.throws(() => usageWindow({ name: "灵石", balance: 1, used: 10 }), QuotaShapeError)
})

test("quota: 数量型漏 used 会抛", () => {
  assert.throws(() => usageWindow({ name: "额度", limit: 100 }), QuotaShapeError)
})

test("quota: usage() 逐个过一遍窗口", () => {
  const u = usage({ plan: "灵石制", windows: [{ name: "灵石", balance: 100, unit: "灵石" }] })
  assert.equal(u.windows.length, 1)
  assert.equal(u.windows[0].balance, 100)
})

// ── loader ────────────────────────────────────────────────────────────

test("loader: oauth 用 apiKey，api 类型用 key", async () => {
  const l = makeLoader({ PROVIDER: "trustoken" })
  assert.equal((await l(async () => ({ type: "oauth", apiKey: "Uayl-test" }))).apiKey, "Uayl-test")
  assert.equal((await l(async () => ({ type: "api", key: "Uayl-key" }))).apiKey, "Uayl-key")
  assert.deepEqual(await l(async () => null), {})
})

test("loader: 请求体新/旧 id 映射回上游 deepseek-flash，头与其它字段原样", async () => {
  let seen = null
  const loader = makeLoader({ PROVIDER: "trustoken" }, {
    gate: noWaitGate(),
    fetch: async (input, init) => {
      seen = { input, init }
      return new Response(JSON.stringify({ model: DS_UPSTREAM, choices: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
  })
  const l = await loader(async () => ({ type: "api", key: "Uayl-test" }))
  const init = {
    method: "POST",
    headers: { authorization: "Bearer Uayl-test", "x-keep": "1" },
    body: JSON.stringify({ model: DS_PUBLIC, messages: [], stream: false }),
  }
  const res = await l.fetch("https://api.trustoken.cn/v1/chat/completions", init)
  assert.notEqual(seen.init, init, "改了 model 才生成新 init")
  assert.equal(seen.init.headers, init.headers, "headers 原样引用")
  assert.equal(seen.init.headers.authorization, "Bearer Uayl-test")
  assert.equal(seen.init.method, "POST")
  assert.equal(JSON.parse(seen.init.body).model, DS_UPSTREAM)
  assert.equal(JSON.parse(seen.init.body).stream, false)
  assert.equal(JSON.parse(init.body).model, DS_PUBLIC, "不修改调用方原 body")
  assert.equal((await res.json()).model, DS_PUBLIC, "上游回显旧 id 改回请求的公开 id")
})

test("loader: 旧 id deepseek-flash 请求体原样转交（同一个 init，不重序列化）", async () => {
  let seen = null
  const loader = makeLoader({}, {
    gate: noWaitGate(),
    fetch: async (input, init) => {
      seen = init
      return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  const l = await loader(async () => ({ type: "api", key: "K" }))
  const init = { method: "POST", headers: { authorization: "Bearer K" }, body: '{"model":"deepseek-flash"}' }
  await l.fetch("https://api.trustoken.cn/v1/chat/completions", init)
  assert.equal(seen, init)
  assert.equal(seen.body, '{"model":"deepseek-flash"}')
})

test("loader: 字节请求体也映射 model，且保持字节类型", async () => {
  let seen = null
  const loader = makeLoader({}, {
    gate: noWaitGate(),
    fetch: async (input, init) => {
      seen = init
      return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  const l = await loader(async () => ({ type: "api", key: "K" }))
  const bytes = new TextEncoder().encode(JSON.stringify({ model: DS_PUBLIC, messages: [] }))
  const init = { method: "POST", headers: { authorization: "Bearer K" }, body: bytes }
  await l.fetch("https://api.trustoken.cn/v1/chat/completions", init)
  assert.ok(seen.body instanceof Uint8Array, "保持字节类型")
  assert.equal(JSON.parse(new TextDecoder().decode(seen.body)).model, DS_UPSTREAM)
  assert.equal(JSON.parse(new TextDecoder().decode(bytes)).model, DS_PUBLIC, "原字节不变")
})

// ── 上游 400 的翻译（详见 src/status.mjs 顶部与 tests/error-classify.mjs） ──

test("status: 渠道坏了（bad response status code）→ 502，钱 → 402，模型 → 404", () => {
  const channel = '{"error":{"code":"bad_response_status_code","message":"bad response status code 400 (request id: 1). 出错了！"}}'
  assert.equal(classifyRefusal(400, channel), 502)
  assert.equal(classifyRefusal(400, "您的灵石余额不足，请充值"), 402)
  assert.equal(classifyRefusal(400, "模型 deepseek-flash 不存在或未开通"), 404)
  assert.equal(classifyRefusal(422, "每分钟最多请求 60 次"), 429)
})

test("status: 请求格式错误 / 上下文过长 / 非 400·422 一律不动", () => {
  assert.equal(classifyRefusal(400, '{"error":{"code":"invalid_text_request","message":"field messages is required"}}'), 0)
  assert.equal(classifyRefusal(400, "This model's maximum context length is 262144 tokens"), 0)
  for (const s of [200, 401, 403, 404, 408, 429, 500, 503]) {
    assert.equal(classifyRefusal(s, "bad response status code 400"), 0, `${s} 不该被改写`)
  }
})

test("status: 不改写的响应原对象返回，且不读它的 body", async () => {
  let pulls = 0
  const body = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
      c.close()
    },
    pull() {
      pulls++
    },
  })
  const res = new Response(body, { status: 200 })
  assert.equal(await rewriteRefusal(res), res)
  assert.equal(pulls, 0)
  await res.body.cancel()
})

test("status: 改写的响应保住原文，摘掉 content-length", async () => {
  const text = '{"error":{"code":"bad_response_status_code","message":"bad response status code 400"}}'
  const res = await rewriteRefusal(
    new Response(text, { status: 400, headers: { "content-length": String(text.length) } }),
  )
  assert.equal(res.status, 502)
  assert.equal(await res.text(), text)
  assert.equal(res.headers.get("content-length"), null)
  assert.equal(res.headers.get("x-trustoken-vendor-status"), "400")
})

test("plugin: 装配出来的 loader 带 fetch（不带的话 400 又没人翻译了）", async () => {
  const plugin = await TrustokenAuthPlugin()
  assert.equal(typeof plugin.auth.loader, "function")
  const opts = await plugin.auth.loader(async () => ({ type: "api", key: "Uayl-test" }))
  assert.equal(typeof opts.fetch, "function")
  assert.equal(opts.baseURL, "https://api.trustoken.cn/v1")
  assert.equal(opts.apiKey, "Uayl-test")
})


