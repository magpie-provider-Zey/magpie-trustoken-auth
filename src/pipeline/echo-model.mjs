// src/pipeline/echo-model.mjs —— 成功响应的 model 回显修正 + reasoning 双写 + SSE 规范
//
// 规则（2026-12-18 起统一改写）：
//   · requestedModel 先经 publicModelIdOf 归一为目录公开 id：magpie 传给 loader 的
//     body.model 是 api.id（如 deepseek-flash），响应 model 与 usage.jsonl 的 served
//     都必须回到公开 id（deepseek-v4.1-flash-1214），不泄漏上游 raw id；
//   · 所有 2xx JSON / SSE 响应里的 model（只要是字符串）一律改写成请求的公开模型 id：
//     槽位名、别名、apiId、显示名、未知值、上游真实换模型都归一，保证 usage/served 一致；
//   · 响应里没有 model 字段（或 model 不是字符串）时不凭空补；requestedModel 为空时不改；
//   · 每个 message/delta 里 reasoning_content 与 reasoning 双写（缺哪个补哪个）。
//   · SSE 统一走 transformSseStream：逐行跨 chunk、保留 LF/CRLF/空行、缺 [DONE] 补齐、
//     见到 [DONE] 停止读上游、可带空闲超时。

import { publicModelIdOf } from "../catalog.mjs"
import { transformSseStream } from "./sse.mjs"

/**
 * 决定 response.model 该不该重写、重写成什么。
 * 返回请求的公开模型 id；value 与公开 id 已相同（无需改写）或输入无效时返回 null。
 */
export function servedEchoModelFor(value, requestedModel) {
  if (typeof value !== "string") return null
  if (typeof requestedModel !== "string" || !requestedModel.trim()) return null

  const requested = publicModelIdOf(requestedModel) || requestedModel.trim()
  if (!requested || value === requested) return null
  return requested
}

function syncReasoningOne(obj) {
  if (!obj || typeof obj !== "object") return false
  let changed = false
  const rc = obj.reasoning_content
  const r = obj.reasoning
  if (typeof rc === "string" && rc.length > 0 && typeof r !== "string") {
    obj.reasoning = rc
    changed = true
  }
  if (typeof r === "string" && r.length > 0 && typeof rc !== "string") {
    obj.reasoning_content = r
    changed = true
  }
  return changed
}

/** reasoning_content ↔ reasoning 双写（delta / message / 顶层 message） */
export function syncReasoningPayload(json) {
  let changed = false
  if (!json || typeof json !== "object") return false
  if (syncReasoningOne(json.message)) changed = true
  if (Array.isArray(json.choices)) {
    for (const choice of json.choices) {
      if (!choice || typeof choice !== "object") continue
      if (syncReasoningOne(choice.delta)) changed = true
      if (syncReasoningOne(choice.message)) changed = true
      if (choice.delta && typeof choice.delta === "object") {
        // 有些上游把 reasoning 放在 delta 之外一层
        if (syncReasoningOne(choice)) changed = true
      }
    }
  }
  return changed
}

/** 就地修正一个 JSON 负载；返回是否变化 */
export function patchResponsePayload(json, requestedModel) {
  if (!json || typeof json !== "object") return false
  let changed = false
  if (requestedModel && typeof json.model === "string") {
    const next = servedEchoModelFor(json.model, requestedModel)
    if (next !== null && next !== json.model) {
      json.model = next
      changed = true
    }
  }
  if (syncReasoningPayload(json)) changed = true
  return changed
}

function needsParse(text) {
  return /"(?:model|reasoning|reasoning_content)"\s*:/.test(text)
}

export function rewriteResponseJsonText(text, requestedModel) {
  const src = String(text ?? "")
  if (!src || !needsParse(src)) return src
  let json
  try {
    json = JSON.parse(src)
  } catch {
    return src
  }
  if (!json || typeof json !== "object") return src
  return patchResponsePayload(json, requestedModel) ? JSON.stringify(json) : src
}

/** SSE 的 data: 行：model 回显 + reasoning 双写；非 JSON 行原样返回 */
export function rewriteSseDataLine(line, requestedModel) {
  if (typeof line !== "string" || !line.startsWith("data:")) return line
  const match = /^(data:[ \t]?)(.*)$/.exec(line)
  if (!match) return line
  const prefix = match[1]
  const payload = match[2]
  if (!payload || payload.trim() === "[DONE]" || !needsParse(payload)) return line
  let json
  try {
    json = JSON.parse(payload)
  } catch {
    return line
  }
  if (!json || typeof json !== "object") return line
  return patchResponsePayload(json, requestedModel) ? prefix + JSON.stringify(json) : line
}

export function rewriteSseStream(body, requestedModel, opts = {}) {
  return transformSseStream(body, (line) => rewriteSseDataLine(line, requestedModel), {
    ensureDone: true,
    ...opts,
  })
}

/**
 * 处理成功的响应：按 content-type 判断 JSON / SSE 并包一层。
 * 不是 JSON / SSE 的 2xx（图片、二进制…）原对象返回，不读 body。
 */
export async function rewriteServedModelResponse(res, requestedModel, { wantsStream = false, sse = {} } = {}) {
  if (!res || !res.body) return res
  if (!(res.status >= 200 && res.status < 300)) return res
  const contentType = res.headers?.get?.("content-type") ?? ""
  const looksSse =
    /event-stream/i.test(contentType) ||
    (wantsStream && !/json/i.test(contentType) && (!contentType || /text\/plain/i.test(contentType)))
  const looksJson = !looksSse && /json/i.test(contentType)
  if (!looksSse && !looksJson) return res

  if (looksSse) {
    const headers = new Headers(res.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    return new Response(rewriteSseStream(res.body, requestedModel, sse), {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }

  let text
  try {
    text = await res.clone().text()
  } catch {
    return res
  }
  const next = rewriteResponseJsonText(text, requestedModel)
  if (next === text) return res
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(next, { status: res.status, statusText: res.statusText, headers })
}
