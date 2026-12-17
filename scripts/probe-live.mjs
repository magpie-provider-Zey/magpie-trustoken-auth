#!/usr/bin/env node
// scripts/probe-live.mjs —— 人工触发的低频烟测（经本机 3426 shim，不直连 3425 / 上游）
//
// 用法：
//   node scripts/probe-live.mjs [model] [stream]
//   node scripts/probe-live.mjs --dry-run          # 只打印将请求什么，不发请求
//
// 默认向 http://127.0.0.1:3426/v1/chat/completions 发一次极小的 max_tokens=1 请求。
// 不读任何凭据、不输出 token；错误文案先脱敏再截断。退出码 0=HTTP 200，1=其他。

import { redactText } from "../src/infra/redact.mjs"

const DEFAULT_URL = "http://127.0.0.1:3426/v1/chat/completions"
const args = process.argv.slice(2).filter((a) => a !== "--dry-run")
const dryRun = process.argv.includes("--dry-run")
const stream = args.includes("stream") || args.includes("--stream")
const model = args.find((a) => !a.startsWith("-") && a !== "stream") || "trustoken/qwen3.8-flash"
const url = process.env.TRUSTOKEN_PROBE_URL || DEFAULT_URL

const out = {
  requested: model,
  url,
  stream,
  dryRun,
  status: 0,
  bodyModel: null,
  modelHeaders: {},
  finish: null,
  content: null,
  error: null,
}

if (dryRun) {
  console.log(JSON.stringify(out))
  process.exit(0)
}

try {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 1,
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
      messages: [{ role: "user", content: "hi" }],
    }),
    signal: AbortSignal.timeout(90_000),
  })
  out.status = res.status
  for (const [k, v] of res.headers.entries()) {
    if (/model|fingerprint|served|x-trustoken/i.test(k)) out.modelHeaders[k] = String(v).slice(0, 160)
  }
  const text = await res.text()
  if (stream) {
    const first = text.split(/\r?\n/).find((line) => line.startsWith("data:") && !line.includes("[DONE]"))
    try {
      const payload = JSON.parse((first ?? "").replace(/^data:\s*/, ""))
      out.bodyModel = payload.model ?? null
      out.finish = payload.choices?.[0]?.finish_reason ?? null
      out.content = String(payload.choices?.[0]?.delta?.content ?? "").slice(0, 120)
    } catch {
      out.content = redactText(text).slice(0, 120)
    }
  } else {
    try {
      const json = JSON.parse(text)
      out.bodyModel = json.model ?? null
      out.finish = json.choices?.[0]?.finish_reason ?? null
      out.content = String(json.choices?.[0]?.message?.content ?? json.error?.message ?? "").slice(0, 120)
    } catch {
      out.content = redactText(text).slice(0, 120)
    }
  }
} catch (err) {
  out.error = `${err?.name ?? ""} ${redactText(String(err?.message ?? err)).slice(0, 160)}`.trim()
}
console.log(JSON.stringify(out))
process.exit(out.status === 200 ? 0 : 1)
