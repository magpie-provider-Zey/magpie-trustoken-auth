// ④ auth.loader(getAuth) —— 请求接管
//
// 返回 baseURL + apiKey，magpie 的 SDK 会自动加 Authorization: Bearer。
// 两种登录态都支持：
//   oauth（手机号 / 粘贴 token） → auth.apiKey 是平台令牌
//   api（直接粘 API Key）        → auth.key
//
// 另外带一个 `fetch`（magpie 的插件契约：loader 的 fetch 一旦给了，
// 聊天请求就走它，见 internal/plugin/host.js 的 `const f = typeof o.fetch === "function" ? o.fetch : fetch`）。
// 它的职责：
//   ① 400/422 按语义翻译成 magpie 认的状态码（src/status.mjs）；
//   ② 401/402/403/404/429/5xx 统一分类 + 中文提示；401 有登录失效证据才带
//      `X-Magpie-Sign-In: expired`（绝不把模型级错误误判成停号）；
//   ③ 成功响应按 marvis echo-model 规则重写 model 回显、reasoning 双写、
//      SSE 逐行处理 + 缺 [DONE] 补齐 + 空闲超时（src/pipeline/）；
//   ④ 请求闸门：按账号冷却 / 并发上限 / 最小间隔+抖动；未输出前对 5xx/408/429 重试一次。
//
// ⚠ 请求只做一件事：把请求体里的公开模型 id（deepseek-v4.1-flash-1214）及旧别名
//   映射回上游真实 id（deepseek-flash）；Authorization、其它头、其它 body 字段、signal
//   原样转交。未命中映射时把收到的 `input`/`init` 原对象转交（不重序列化）。
//   非 2xx 的错误响应才读 body；2xx 的 SSE 干流只包流式转换，不整体缓冲。
//   成功响应的回显判定前，requestedModel 先按目录归一为公开 id：magpie 传给 loader 的
//   body.model 是 api.id（如 deepseek-flash），不归一会让「回显 == 请求」直接放行 raw。

import { BASE } from "../context.mjs"
import { publicModelIdOf, upstreamModelOfRequest } from "../catalog.mjs"
import { rewriteRefusal, rewriteHttpError } from "../status.mjs"
import { AIPY_UA } from "../ua.mjs"
import { rewriteServedModelResponse } from "../pipeline/echo-model.mjs"
import { accountKeyOf, sharedRequestGate } from "../infra/request-gate.mjs"

/** SSE 空闲超时默认值：120 秒没有新字节才断（长回答本身不受限） */
export const DEFAULT_SSE_IDLE_MS = 120_000

/** 请求体可能是 string / Buffer / Uint8Array / ArrayBuffer（只读，不消费流） */
function bodyTextOf(body) {
  if (typeof body === "string") return body
  if (!body) return ""
  if (typeof Buffer !== "undefined" && Buffer.isBuffer?.(body)) return body.toString("utf8")
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  if (ArrayBuffer.isView(body)) {
    return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
  }
  return ""
}

function bodyLike(original, text) {
  if (typeof original === "string") return text
  if (typeof Buffer !== "undefined" && Buffer.isBuffer?.(original)) return Buffer.from(text, "utf8")
  if (original instanceof ArrayBuffer) return new TextEncoder().encode(text).buffer
  if (ArrayBuffer.isView(original)) return new TextEncoder().encode(text)
  return text
}

/** 从请求体里取 model / stream（只读；解析失败就当作未知） */
export function requestHints(init) {
  const text = bodyTextOf(init?.body)
  if (!text) return { model: "", wantsStream: false }
  try {
    const json = JSON.parse(text)
    return {
      model: typeof json?.model === "string" ? json.model : "",
      wantsStream: json?.stream === true,
    }
  } catch {
    return { model: "", wantsStream: false }
  }
}

/**
 * 把请求体里的公开模型 id / 旧别名映射回上游真实 id。
 * 只有 model 确实需要改时才返回新 init（浅拷贝 + 新 body）；否则原样返回同一个 init。
 */
export function requestInitForUpstream(init) {
  if (!init || typeof init !== "object") return init
  const body = init.body
  if (body === undefined || body === null) return init
  const text = bodyTextOf(body)
  if (!text) return init
  let json
  try {
    json = JSON.parse(text)
  } catch {
    return init
  }
  if (!json || typeof json !== "object" || Array.isArray(json) || typeof json.model !== "string") return init
  const upstreamModel = upstreamModelOfRequest(json.model)
  if (!upstreamModel) return init
  json.model = upstreamModel
  return { ...init, body: bodyLike(body, JSON.stringify(json)) }
}

function replayableBody(init) {
  const body = init?.body
  if (body === undefined || body === null) return true
  if (typeof body === "string") return true
  if (body instanceof Uint8Array || body instanceof ArrayBuffer) return true
  if (typeof Buffer !== "undefined" && Buffer.isBuffer?.(body)) return true
  return false
}

function retryableStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599)
}

function localCooldownResponse(retryAfterMs) {
  const sec = Math.max(1, Math.ceil(Number(retryAfterMs || 1000) / 1000))
  return new Response(
    JSON.stringify({
      error: {
        type: "trustoken_error",
        code: "trustoken_local_cooldown",
        message: `本地冷却中：该账号刚被上游限流 / 拒绝，冷却剩余约 ${sec} 秒，本次没有发往上游`,
      },
    }),
    {
      status: 429,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "retry-after": String(sec),
        "x-trustoken-error-kind": "local_cooldown",
      },
    },
  )
}

export function makeLoader(c, deps = {}) {
  const doFetch = deps.fetch ?? ((input, init) => fetch(input, init))
  const gate = deps.gate ?? sharedRequestGate
  const sseIdleMs = deps.sseIdleMs ?? DEFAULT_SSE_IDLE_MS

  return async (getAuth) => {
    const auth = await getAuth()
    if (!auth) return {}
    const apiKey = auth.type === "api" ? auth.key : auth.apiKey || auth.access
    if (!apiKey) return {}
    const accountKey = accountKeyOf(apiKey)
    return {
      baseURL: BASE,
      apiKey,
      headers: {
        // 官方 AiPy Pro 客户端 UA（唯一常量在 src/ua.mjs）。这一条以前写着
        // `magpie-trustoken-auth/0.1.0`，会被 magpie 原样发给上游 —— 上游网关按
        // `<product>/<version>` 认第三方客户端，命中就 403 TM.00000001。
        "user-agent": AIPY_UA,
      },
      async fetch(input, init) {
        const hints = requestHints(init)
        // 请求侧标签（公开 id / 别名 / magpie 传来的 apiId）→ 目录公开 id，供回显判定使用
        const echoRequestModel = publicModelIdOf(hints.model)
        const upstreamInit = requestInitForUpstream(init)
        let res
        let attempt = 0
        for (;;) {
          const slot = await gate.acquire(accountKey)
          if (slot.blocked) return localCooldownResponse(slot.retryAfterMs)
          try {
            res = await doFetch(input, upstreamInit)
            try {
              gate.noteResponse?.(accountKey, res?.status, res?.headers)
            } catch {}
          } finally {
            slot.release()
          }
          if (
            retryableStatus(Number(res?.status)) &&
            attempt === 0 &&
            !init?.signal?.aborted &&
            replayableBody(upstreamInit)
          ) {
            attempt += 1
            try {
              await res?.body?.cancel?.()
            } catch {}
            continue
          }
          break
        }

        // ① 400/422 语义翻译（只读 400/422 的 body）
        let out = await rewriteRefusal(res)
        // ② 401/402/403/404/429/408/5xx 统一分类 + 中文（只读错误响应）
        out = await rewriteHttpError(out)
        // ③ 成功响应：model 回显 / reasoning 双写 / SSE 规范
        if (res && Number(res.status) >= 200 && Number(res.status) < 300) {
          out = await rewriteServedModelResponse(res, echoRequestModel || hints.model, {
            wantsStream: hints.wantsStream,
            sse: { idleMs: sseIdleMs },
          })
        }
        return out
      },
    }
  }
}
