// tests/echo-sse.test.mjs —— 响应 model 回显修正、reasoning 双写、SSE 规范（2026-12-17）
//
// 离线：不访问上游，只用构造的 Response / ReadableStream。

import test from "node:test"
import assert from "node:assert/strict"

import {
  servedEchoModelFor,
  rewriteResponseJsonText,
  rewriteSseDataLine,
  rewriteServedModelResponse,
} from "../src/pipeline/echo-model.mjs"
import { transformSseStream } from "../src/pipeline/sse.mjs"
import { makeLoader } from "../src/hooks/loader.mjs"
import { createRequestGate } from "../src/infra/request-gate.mjs"

const enc = new TextEncoder()
const DS_PUBLIC = "deepseek-v4.1-flash-1214"
const DS_UPSTREAM = "deepseek-flash"

function streamOf(chunks) {
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(typeof ch === "string" ? enc.encode(ch) : ch)
      c.close()
    },
  })
}

const noWaitGate = () => createRequestGate({ minIntervalMs: 0, jitterMs: 0, maxWaitMs: 0 })

test("echo: 2xx 响应的 model 统一改写为请求的公开模型 id（槽位/别名/未知/换模型都归一）", () => {
  assert.equal(servedEchoModelFor("auto", DS_PUBLIC), DS_PUBLIC)
  assert.equal(servedEchoModelFor("default", "qwen3.8-max"), "qwen3.8-max")
  assert.equal(servedEchoModelFor("trustoken/deepseek-flash", DS_PUBLIC), DS_PUBLIC, "前缀 + 上游旧 id 等价")
  assert.equal(servedEchoModelFor("DeepSeek-Flash", DS_PUBLIC), DS_PUBLIC, "大小写不同也算等价")
  assert.equal(servedEchoModelFor(DS_UPSTREAM, DS_PUBLIC), DS_PUBLIC, "上游真实 id 改回请求的公开 id")
  assert.equal(servedEchoModelFor("deepseek-v4.1-flash", DS_PUBLIC), DS_PUBLIC, "历史别名也算等价")
  assert.equal(servedEchoModelFor("DeepSeek V4.1 Flash 1214", DS_PUBLIC), DS_PUBLIC, "显示名也算等价")
  assert.equal(servedEchoModelFor(DS_PUBLIC, DS_PUBLIC), null, "已是公开 id 不必改写")
  assert.equal(servedEchoModelFor("auto", DS_UPSTREAM), DS_PUBLIC, "apiId 请求归一为公开 id")
  assert.equal(servedEchoModelFor(DS_UPSTREAM, DS_UPSTREAM), DS_PUBLIC, "gateway 传 apiId 且上游回显同值也归一为公开 id")
  assert.equal(servedEchoModelFor(DS_PUBLIC, DS_UPSTREAM), null, "回显已是公开 id 不再改")
  assert.equal(servedEchoModelFor("trustoken/deepseek-flash", DS_UPSTREAM), DS_PUBLIC, "apiId 请求 + 带前缀回显")
  assert.equal(servedEchoModelFor("deepseek-v4.1-flash", DS_UPSTREAM), DS_PUBLIC, "apiId 请求 + 历史别名回显")
  assert.equal(servedEchoModelFor("DeepSeek V4.1 Flash 1214", DS_UPSTREAM), DS_PUBLIC, "apiId 请求 + 显示名回显")
  assert.equal(servedEchoModelFor("other-real-model", DS_PUBLIC), DS_PUBLIC, "未知 model 也统一改写为请求的公开 id")
  assert.equal(servedEchoModelFor("other-real-model", DS_UPSTREAM), DS_PUBLIC, "未知 model 也统一改写为请求的公开 id")
  assert.equal(servedEchoModelFor("qwen3.8-flash", DS_UPSTREAM), DS_PUBLIC, "上游换模型也统一回写请求的公开 id")
  assert.equal(servedEchoModelFor("deepseek-v4-pro", DS_UPSTREAM), DS_PUBLIC, "同系列不同模型也统一回写")
  assert.equal(servedEchoModelFor("kimi-k3", "kimi-k3.1-pro"), "kimi-k3.1-pro", "已知别名归到请求模型")
  assert.equal(servedEchoModelFor("kimi-k3", "kimi-k3"), "kimi-k3.1-pro", "别名请求也归到公开 id")
  assert.equal(servedEchoModelFor("raw-custom", "custom-model"), "custom-model", "未知请求 id 原样作为公开 id")
  assert.equal(servedEchoModelFor(null, DS_PUBLIC), null)
  assert.equal(servedEchoModelFor(123, DS_PUBLIC), null)
  assert.equal(servedEchoModelFor("", DS_PUBLIC), DS_PUBLIC, "空字符串 model 也统一改写")
  assert.equal(servedEchoModelFor("x", ""), null)
})

test("echo: JSON 负载重写 model 并双写 reasoning_content ↔ reasoning", () => {
  const requested = DS_PUBLIC
  const src = JSON.stringify({
    id: "x",
    model: DS_UPSTREAM,
    choices: [
      { delta: { reasoning_content: "thinking...", content: "" } },
      { message: { reasoning: "answer-thought", content: "hi" } },
    ],
  })
  const out = JSON.parse(rewriteResponseJsonText(src, requested))
  assert.equal(out.model, requested)
  assert.equal(out.choices[0].delta.reasoning, "thinking...")
  assert.equal(out.choices[0].delta.reasoning_content, "thinking...")
  assert.equal(out.choices[1].message.reasoning_content, "answer-thought")
  assert.equal(out.choices[1].message.reasoning, "answer-thought")
})

test("echo: JSON 未知 model 统一改写；响应里没有 model 时不凭空补", () => {
  const src = JSON.stringify({ model: "some-swapped-model", choices: [] })
  assert.equal(JSON.parse(rewriteResponseJsonText(src, DS_PUBLIC)).model, DS_PUBLIC)
  assert.equal(JSON.parse(rewriteResponseJsonText(src, DS_UPSTREAM)).model, DS_PUBLIC)
  const noModel = JSON.stringify({ choices: [{ message: { content: "ok" } }] })
  assert.equal(rewriteResponseJsonText(noModel, DS_PUBLIC), noModel)
})

test("echo: JSON 请求为 apiId deepseek-flash 时回显统一为公开 id（含上游换模型）", () => {
  const src = JSON.stringify({ model: DS_UPSTREAM, choices: [] })
  assert.equal(JSON.parse(rewriteResponseJsonText(src, DS_UPSTREAM)).model, DS_PUBLIC)
  assert.equal(JSON.parse(rewriteResponseJsonText(src, "deepseek-v4.1-flash")).model, DS_PUBLIC)
  const swapped = JSON.stringify({ model: "qwen3.8-flash", choices: [] })
  assert.equal(JSON.parse(rewriteResponseJsonText(swapped, DS_UPSTREAM)).model, DS_PUBLIC)
})

test("echo: SSE data 行重写 model + reasoning 双写，非 data 行与坏 JSON 原样", () => {
  const line = `data: ${JSON.stringify({ model: "default", choices: [{ delta: { reasoning_content: "r" } }] })}`
  const out = JSON.parse(rewriteSseDataLine(line, "qwen3.8-flash").slice(6))
  assert.equal(out.model, "qwen3.8-flash")
  assert.equal(out.choices[0].delta.reasoning, "r")
  assert.equal(rewriteSseDataLine("event: ping", "qwen3.8-flash"), "event: ping")
  const bad = "data: {not json"
  assert.equal(rewriteSseDataLine(bad, "qwen3.8-flash"), bad)
  assert.equal(rewriteSseDataLine("data: [DONE]", "qwen3.8-flash"), "data: [DONE]")
})

test("sse: 半行跨 chunk 拼接 + 保留 CRLF / 空行", async () => {
  const chunks = ["data: {\"mo", "del\":\"auto\"}\r\n", "\r\n", "data: [DONE]\r\n"]
  const out = await new Response(
    transformSseStream(streamOf(chunks), (l) => l.replace('"auto"', '"m"')),
  ).text()
  assert.equal(out, 'data: {"model":"m"}\r\n\r\ndata: [DONE]\r\n')
})

test("sse: 缺 [DONE] 自动补齐，且只补一次", async () => {
  const out = await new Response(
    transformSseStream(streamOf(["data: {\"a\":1}\n"]), (l) => l, { ensureDone: true }),
  ).text()
  assert.equal(out, 'data: {"a":1}\ndata: [DONE]\n\n')

  const withDone = await new Response(
    transformSseStream(streamOf(["data: {\"a\":1}\n", "data: [DONE]\n"]), (l) => l, { ensureDone: true }),
  ).text()
  assert.equal(withDone.match(/\[DONE\]/g).length, 1)
})

test("sse: 见到 [DONE] 停止读取上游（后续数据不输出、不再拉）", async () => {
  let pulls = 0
  const body = new ReadableStream({
    pull(c) {
      pulls += 1
      if (pulls === 1) c.enqueue(enc.encode("data: {\"a\":1}\ndata: [DONE]\n"))
      else if (pulls === 2) c.enqueue(enc.encode("data: {\"after\":true}\n"))
      else c.enqueue(enc.encode("data: {\"after2\":true}\n"))
    },
  })
  const out = await new Response(
    transformSseStream(body, (l) => l, { ensureDone: true, idleMs: 1000 }),
  ).text()
  assert.ok(out.includes("[DONE]"))
  assert.ok(!out.includes("after"), "DONE 之后的数据不能再吐")
  assert.ok(pulls <= 2, `不应继续拉后续 chunk（pulls=${pulls}）`)
})

test("sse: 推理字段在 SSE 流中也双写", async () => {
  const src = `data: ${JSON.stringify({ model: DS_UPSTREAM, choices: [{ delta: { reasoning: "x" } }] })}\n`
  const out = await new Response(
    transformSseStream(streamOf([src]), (l) => rewriteSseDataLine(l, DS_PUBLIC), { ensureDone: true }),
  ).text()
  const first = JSON.parse(out.split("\n")[0].slice(6))
  assert.equal(first.model, DS_PUBLIC)
  assert.equal(first.choices[0].delta.reasoning_content, "x")
})

test("sse: 空闲超时报错（sse_idle_timeout）", async () => {
  const body = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode("data: {\"a\":1}\n"))
    },
  })
  const res = new Response(transformSseStream(body, (l) => l, { idleMs: 30 }))
  await assert.rejects(async () => {
    const reader = res.body.getReader()
    for (;;) {
      const { done } = await reader.read()
      if (done) break
    }
  }, /SSE 空闲超时|sse_idle_timeout/)
})

test("echo: 非 SSE/JSON 的成功响应原对象返回，不读 body", async () => {
  let pulls = 0
  const body = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array([1, 2, 3]))
      c.close()
    },
    pull() {
      pulls += 1
    },
  })
  const res = new Response(body, { status: 200, headers: { "content-type": "image/png" } })
  const out = await rewriteServedModelResponse(res, DS_PUBLIC, {})
  assert.equal(out, res)
  assert.equal(pulls, 0)
  await out.body.cancel()
})

test("loader: 成功 JSON 回显统一改写 + 请求 model 映射 + usage/served 一致", async () => {
  let seenInit = null
  const gate = noWaitGate()
  const loader = makeLoader({}, {
    gate,
    fetch: async (input, init) => {
      seenInit = init
      return new Response(
        JSON.stringify({
          model: DS_UPSTREAM,
          usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
          choices: [{ message: { content: "ok", reasoning_content: "t" } }],
        }),
        { status: 200, headers: { "content-type": "application/json", "content-length": "999" } },
      )
    },
  })
  const l = await loader(async () => ({ type: "oauth", apiKey: "K" }))
  const init = { method: "POST", body: JSON.stringify({ model: DS_PUBLIC, messages: [] }), headers: { authorization: "Bearer K" } }
  const res = await l.fetch("https://api.trustoken.cn/v1/chat/completions", init)
  assert.notEqual(seenInit, init, "公开 id 映射成上游 id 时生成新 init")
  assert.equal(seenInit.headers, init.headers, "请求头原样")
  assert.equal(seenInit.headers.authorization, "Bearer K")
  assert.equal(JSON.parse(seenInit.body).model, DS_UPSTREAM)
  assert.equal(JSON.parse(init.body).model, DS_PUBLIC, "原请求 body 不被修改")
  const text = await res.text()
  const json = JSON.parse(text)
  assert.equal(json.model, DS_PUBLIC, "响应 model 与请求的公开 id / served 一致")
  assert.equal(json.choices[0].message.reasoning, "t")
  assert.equal(JSON.stringify(json).includes(`"${DS_UPSTREAM}"`), false, "不泄漏上游 raw id")
  assert.equal(res.headers.get("content-length"), null)

  const loader2 = makeLoader({}, {
    gate,
    fetch: async () =>
      new Response(
        JSON.stringify({ model: "another-upstream-label", choices: [], usage: { prompt_tokens: 1, completion_tokens: 2 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  })
  const l2 = await loader2(async () => ({ type: "oauth", apiKey: "K2" }))
  const res2 = await l2.fetch("https://api.trustoken.cn/v1/chat/completions", init)
  const json2 = await res2.json()
  assert.equal(json2.model, DS_PUBLIC, "未知 model 也统一改写为请求的公开 id")
  assert.deepEqual(json2.usage, { prompt_tokens: 1, completion_tokens: 2 }, "usage 不被破坏")
})

test("loader: 旧 id deepseek-flash 请求体原样转交，回显归一为公开 id", async () => {
  let seenInit = null
  const gate = noWaitGate()
  const loader = makeLoader({}, {
    gate,
    fetch: async (input, init) => {
      seenInit = init
      return new Response(
        JSON.stringify({ model: DS_UPSTREAM, choices: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    },
  })
  const l = await loader(async () => ({ type: "oauth", apiKey: "K" }))
  const init = { method: "POST", body: JSON.stringify({ model: DS_UPSTREAM, messages: [] }), headers: { authorization: "Bearer K" } }
  const res = await l.fetch("https://api.trustoken.cn/v1/chat/completions", init)
  assert.equal(seenInit, init, "已是上游 id 不重写 body")
  assert.equal(JSON.parse(seenInit.body).model, DS_UPSTREAM)
  assert.equal((await res.json()).model, DS_PUBLIC, "gateway 传 apiId / 上游同值回显也要归一为公开 id")
})

test("loader: gateway 传 api.id deepseek-flash 时非流式回显统一为公开 id（含换模型）", async () => {
  const gate = noWaitGate()
  const make = (payload) =>
    makeLoader({}, {
      gate,
      fetch: async () =>
        new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } }),
    })
  const init = { method: "POST", body: JSON.stringify({ model: DS_UPSTREAM, messages: [] }), headers: { authorization: "Bearer K" } }

  const l1 = await make({ model: DS_UPSTREAM, choices: [{ message: { content: "ok" } }] })(async () => ({ type: "oauth", apiKey: "K" }))
  const r1 = await l1.fetch("https://api.trustoken.cn/v1/chat/completions", init)
  assert.equal((await r1.json()).model, DS_PUBLIC, "非流式回显归一为公开 id")

  const l2 = await make({ model: "auto", choices: [] })(async () => ({ type: "oauth", apiKey: "K" }))
  const r2 = await l2.fetch("https://api.trustoken.cn/v1/chat/completions", init)
  assert.equal((await r2.json()).model, DS_PUBLIC, "槽位回声也归到公开 id")

  const l3 = await make({ model: "qwen3.8-flash", choices: [] })(async () => ({ type: "oauth", apiKey: "K" }))
  const r3 = await l3.fetch("https://api.trustoken.cn/v1/chat/completions", init)
  assert.equal((await r3.json()).model, DS_PUBLIC, "上游换模型也统一改写为请求公开 id")
})

test("loader: 成功 SSE 流逐行转换、补 [DONE]、model 回显", async () => {
  const gate = noWaitGate()
  const loader = makeLoader({}, {
    gate,
    sseIdleMs: 2000,
    fetch: async () =>
      new Response(
        'data: {"model":"auto","choices":[{"delta":{"reasoning_content":"r"}}]}\n\ndata: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
  })
  const l = await loader(async () => ({ type: "oauth", apiKey: "KS" }))
  const res = await l.fetch("https://api.trustoken.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "qwen3.8-flash", stream: true }),
  })
  const text = await res.text()
  assert.equal(res.headers.get("content-type"), "text/event-stream")
  const lines = text.split("\n").filter((x) => x.startsWith("data:"))
  const first = JSON.parse(lines[0].slice(6))
  assert.equal(first.model, "qwen3.8-flash")
  assert.equal(first.choices[0].delta.reasoning, "r")
  assert.equal(lines[lines.length - 1].trim(), "data: [DONE]")
})

test("loader: 新 id 请求经 SSE 流回显上游 deepseek-flash 时改回公开 id", async () => {
  let seenBody = null
  const gate = noWaitGate()
  const loader = makeLoader({}, {
    gate,
    sseIdleMs: 2000,
    fetch: async (input, init) => {
      seenBody = init.body
      return new Response(
        `data: ${JSON.stringify({ model: DS_UPSTREAM, choices: [{ delta: { content: "hi" } }] })}\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  const l = await loader(async () => ({ type: "oauth", apiKey: "KS2" }))
  const res = await l.fetch("https://api.trustoken.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: DS_PUBLIC, stream: true }),
  })
  assert.equal(JSON.parse(seenBody).model, DS_UPSTREAM, "发给上游的是真实 id")
  const text = await res.text()
  const lines = text.split("\n").filter((x) => x.startsWith("data:"))
  const first = JSON.parse(lines[0].slice(6))
  assert.equal(first.model, DS_PUBLIC, "流式回显改回请求的公开 id")
  assert.equal(lines[lines.length - 1].trim(), "data: [DONE]")
})

test("loader: gateway 传 api.id deepseek-flash 时 SSE 回显统一为公开 id（含换模型）", async () => {
  let seenBody = null
  const gate = noWaitGate()
  const loader = makeLoader({}, {
    gate,
    sseIdleMs: 2000,
    fetch: async (input, init) => {
      seenBody = init.body
      return new Response(
        `data: ${JSON.stringify({ model: DS_UPSTREAM, choices: [{ delta: { content: "hi" } }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [{ delta: { content: "!" } }] })}\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  const l = await loader(async () => ({ type: "oauth", apiKey: "KS3" }))
  const res = await l.fetch("https://api.trustoken.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: DS_UPSTREAM, stream: true }),
  })
  assert.equal(JSON.parse(seenBody).model, DS_UPSTREAM, "apiId 请求原样转交")
  const text = await res.text()
  const lines = text.split("\n").filter((x) => x.startsWith("data:"))
  const first = JSON.parse(lines[0].slice(6))
  assert.equal(first.model, DS_PUBLIC, "流式回显归一为公开 id")
  assert.equal(lines[lines.length - 1].trim(), "data: [DONE]")

  const swapped = makeLoader({}, {
    gate,
    sseIdleMs: 2000,
    fetch: async () =>
      new Response(
        `data: ${JSON.stringify({ model: "qwen3.8-flash", choices: [{ delta: { content: "x" } }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
  })
  const ls = await swapped(async () => ({ type: "oauth", apiKey: "KS4" }))
  const rs = await ls.fetch("https://api.trustoken.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: DS_UPSTREAM, stream: true }),
  })
  const st = await rs.text()
  const sfirst = JSON.parse(st.split("\n").find((x) => x.startsWith("data:")).slice(6))
  assert.equal(sfirst.model, DS_PUBLIC, "流式换模型也统一改写为请求公开 id")
  assert.equal(st.includes('"qwen3.8-flash"'), false, "流式响应不泄漏上游 model 标签")
})

test("loader: 任意公开模型（含动态未知 id）的 JSON/SSE 响应 model 都回显为请求 id", async () => {
  const gate = noWaitGate()
  const req = { method: "POST", body: JSON.stringify({ model: "dynamic-model-x", messages: [] }), headers: { authorization: "Bearer K" } }
  const jsonLoader = makeLoader({}, {
    gate,
    fetch: async () =>
      new Response(JSON.stringify({ model: "upstream-raw-y", choices: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  })
  const jl = await jsonLoader(async () => ({ type: "oauth", apiKey: "K" }))
  const jr = await jl.fetch("https://api.trustoken.cn/v1/chat/completions", req)
  assert.equal((await jr.json()).model, "dynamic-model-x")

  const sseLoader = makeLoader({}, {
    gate,
    sseIdleMs: 2000,
    fetch: async () =>
      new Response(`data: ${JSON.stringify({ model: "upstream-raw-y", choices: [] })}\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
  })
  const sl = await sseLoader(async () => ({ type: "oauth", apiKey: "K" }))
  const sr = await sl.fetch("https://api.trustoken.cn/v1/chat/completions", {
    ...req,
    body: JSON.stringify({ model: "dynamic-model-x", messages: [], stream: true }),
  })
  const sText = await sr.text()
  const first = JSON.parse(sText.split("\n").find((x) => x.startsWith("data:")).slice(6))
  assert.equal(first.model, "dynamic-model-x")
  assert.equal(sText.includes("upstream-raw-y"), false)
})
