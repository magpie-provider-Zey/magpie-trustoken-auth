// src/status.mjs —— 把上游的错误状态码翻译成 magpie 能听懂的状态码
//
// 为什么要有这一层（本机实测证据，2026-10-30）
//
// ① 上游确实回 400，而且这一轮就此结束（DSH 会话被打断）：
//    `~/.config/magpie/routing/2026-10-30.jsonl`：
//      {"id":"trustoken@138****8000","model":"deepseek-flash","effort":"max",
//       "done":true,"status":400,"ms":783,"fail":"other",
//       "error":"Trustoken（AiPy）: bad response status code 400 (request id:
//                20261030013142252178529samnEl6F). 出错了！若无法解决，可加入官方群寻求帮助（
//                https://www.aipyaipy.com/about.html ）或者新建全新任务重试。"}
//    DSH 侧看到的是 turn 直接以错误收尾：
//      D:\DeepSeek Harness\home\sessions\--D-~4E3B~5DE5~4F5C~533A--→
//      ffe0fdab-4099-49f9-8b1b-37e299f6486d\session.v4.jsonl.zstd：
//      {"type":"turn/end","data":{"turn":1,"reason":{"kind":"error","error":{
//        "message":"400: {\"code\":\"bad_response_status_code\",\"message\":\"Trustoken（AiPy）:
//        bad response status code 400 …\",\"code\":\"INVALID_REQUEST\"}}}}}
//    当天该账号这一路 **589 次 200、4 次 400**，4 次全在 01:31–01:41（高并发时段）。
//
// ② 插件这条路原本没有任何改写机会：`src/hooks/loader.mjs` 只给
//    `baseURL + apiKey + headers`，上游的 400 原样直传 magpie ⇒ 只能在 loader 里补一个 fetch。
//
// ③ magpie 为什么不换号（源码：本机 checkout `projects/magpie`，`v0.1.1775`；
//    本机装入版 `0.1.2145`）：
//      internal/gateway/fallback.go  retryable(status, body)：
//        case 401, 402, 403, 404, 408, 429, status >= 500 → true
//        case 400, 422 → 只有命中 quotaWords / unservedWords / refusedWords /
//                        shapeWords / unsaidWords / regionWords / wrongEndpoint 才算可重试
//      internal/gateway/gateway.go   只有 `!last && hw.failed()`（fail 即 retryable）才换下一个候选；
//                                    `holdWriter.failed()`（fallback.go）就是 `retryable(hw.code(), …)`
//      「bad response status code 400」一个词都不命中 ⇒ 既不换号也不 rest，直接把 400 抛给客户端。
//
// 所以这里只做**翻译**，不改语义：
//
//   钱不够（灵石 / 积分 / 点数 / 余额 / 额度 / 欠费 / 充值 / insufficient balance …）
//     → 402 Payment Required
//       magpie：retryable 无条件 true，`failure()` 落 failCredit ⇒ 把这个号按「没钱」休息 30 分钟，
//       去问同 provider 的下一个账号或组里的下一个成员。钱确实没了，换号才有意义。
//
//   上游渠道自己坏了（new-api 的 `bad response status code` / 无可用渠道 / 上游错误）
//     → 502 Bad Gateway
//       magpie：retryable 无条件 true（status >= 500），`failure()` 落 failOther
//       ⇒ 换号重试，而这个号只进 1 分钟起步的 backoff，**不会**被冤枉成欠费或限流。
//       这一档正是主人这次遇到的 400（`bad response status code`）。
//
//   模型这一路不服务（模型不存在 / 未开通 / 无权使用）
//     → 404。**绝不写 401** —— 401 会被 magpie 当登录失效，整个账号被停（本仓库 AGENTS 坑 6）。
//
//   限流（400/422 里明说 per-minute / too many requests 的）
//     → 429。magpie：retryable true，`failure()` 落 failRate ⇒ 按限流休息、退到队尾，而不是休息 30 分钟。
//
//   其它 400/422 → 原样放行。真正的请求格式错误（`invalid_text_request`、schema 不合法、
//   上下文过长）换号也没用，让 magpie 到处换号只会浪费别的账号。
//
// ⚠ 三条不能碰的（都实测过）：
//   · 只读 400/422 的响应体。其它状态码一律不读 —— 200 是 SSE 干流，读一下就废了。
//   · 429 / 408 / 401 / 403 / 404 / 5xx 不动：它们本来就按各自语义可重试。
//   · 上下文过长（`context_length_exceeded` / 提示词太长 / 上下文超长）不动：
//     magpie 要把它当作「这个请求太长」告诉 agent 去压缩上下文；当成渠道错误去换号只会
//     在别的账号上同样失败，还把「该压缩」的信号弄丢。

/** 一行判据：这条文案是不是「账户没钱了」（而不是请求本身有问题） */
const MONEY =
  /(?:灵石|积分|点数|余额|额度|配额|钱包)[^。．!！\n]{0,10}(?:不足|用尽|耗尽|不够|已用完|为零|为 ?0)|(?:不足|用尽|耗尽|不够)[^。．!！\n]{0,6}(?:灵石|积分|点数|余额|额度)|欠费|请充值|需要充值|充值通道|充值后|insufficient\s+(?:credit|credits|balance|funds?|points?|quota)|(?:credit|credits|balance|funds?|points?|quota)\s+(?:is\s+|are\s+)?(?:insufficient|exhausted|empty|zero|too\s+low)|out\s+of\s+(?:credits?|funds?|points?|balance|quota)|no\s+(?:credits?|balance|quota)(?:\s+(?:left|remaining))?|insufficient_quota|exceeded\s+your\s+current\s+quota/i

/**
 * 上游渠道自己坏了 —— new-api 读到渠道回非 200 时用它自己的话回一条，
 * 真正的错在渠道那边，换一个账号（另一个渠道）大概率就好了。
 */
const CHANNEL_DOWN =
  /bad[_ ]response[_ ]status[_ ]code|bad\s+response\s+status\s+code|no\s+available\s+channels?|无可用渠道|所有渠道|上游(?:服务)?(?:错误|异常|不可用|失败|超时)|网关(?:错误|异常)|upstream\s+(?:error|failure|unavailable|timeout)/i

/** 模型这一路不服务（不是登录失效） */
const MODEL_UNSERVED =
  /(?:模型|该模型|此模型)[^。．!！\n]{0,60}(?:不存在|不支持|不可用|无权|未开通|未授权|已下线|已停用)|(?:no such|unknown|invalid|unsupported)\s+model|model[^。\n]{0,80}(?:not\s+(?:supported|accessible|available|found|enabled|allowed|permitted|exist)|does\s?n[o']?t\s+exist)|model_not_found|not\s+(?:authorized|permitted)\s+to\s+(?:use|access)\s+(?:this\s+)?model/i

/** 限流：只有自己说了「每分钟/每秒」或英文 rate limit / too many requests 才认 */
const RATE_LIMIT = /每分钟|每秒|一分钟内|频率限制|请求(?:数|频率)限制|rate.?limit|too many requests|per\s+(?:second|sec|minute|min)\b|\b[rt]p[ms]\b|throttl/i

/** 上下文过长 —— 换号一样失败，必须留给 magpie 当「该压缩上下文」处理 */
const TOO_LONG =
  /max_tokens|max_output_tokens|max_completion_tokens|context[_ ](?:length|window|limit)|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|maximum\s+context|too\s+many\s+(?:input\s+|prompt\s+)?tokens|token\s+limit\s+exceeded|reduce\s+the\s+length\s+of\s+the\s+messages|上下文(?:长度)?(?:超|过长)|超(?:过|出)(?:了)?(?:模型)?(?:的)?(?:最大)?上下文/i

/** 这条错误文案是不是「账户没钱了」（而不是请求本身有问题） */
export function isMoneyRefusal(text) {
  return MONEY.test(String(text ?? ""))
}

/** 这条错误文案是不是「上游渠道自己坏了」 */
export function isChannelDown(text) {
  return CHANNEL_DOWN.test(String(text ?? ""))
}

/** 这条错误文案是不是「模型这一路不服务」 */
export function isModelUnserved(text) {
  return MODEL_UNSERVED.test(String(text ?? ""))
}

/**
 * 上游状态码 + 响应体 → 该改成哪个状态码（0 = 原样放行）。
 *
 * 纯函数，测试直接钉它；`rewriteRefusal` 拿它做实际的 Response 改写。
 *
 * @param {number} status 上游状态码
 * @param {string} text   响应体原文（**只在 400/422 时才有**）
 * @returns {0|402|404|429|502}
 */
export function classifyRefusal(status, text) {
  if (status !== 400 && status !== 422) return 0
  const t = String(text ?? "")
  if (!t) return 0
  // 顺序即优先级：上下文过长先出局（它可能同时提到 max_tokens / 额度），
  // 然后是钱（渠道错误里若混着厂商的「余额不足」，那是真没钱），再是渠道、模型、限流。
  if (TOO_LONG.test(t)) return 0
  if (MONEY.test(t)) return 402
  if (CHANNEL_DOWN.test(t)) return 502
  if (MODEL_UNSERVED.test(t)) return 404
  if (RATE_LIMIT.test(t)) return 429
  return 0
}

import { redactText } from "./infra/redact.mjs"

/** 给 magpie 的登录失效信号头（401 且确有登录失效证据时才加；绝不让模型级错误停号） */
export const SIGN_IN_HEADER = "X-Magpie-Sign-In"

/** 错误响应头：本次请求实际发往上游的模型 id（429/404/400 等一眼看出是哪个模型出的错） */
export const ERROR_MODEL_HEADER = "x-magpie-error-model"

/** 模型 id 做脱敏 + 去空白 + 截断（模型 id 来自请求体，进错误文案/响应头前统一清洗） */
export function sanitizeModelId(model) {
  return redactText(String(model ?? "").replace(/\s+/g, " ").trim()).slice(0, 120)
}

/** 登录失效证据：明确提到 token / 登录态 / 重新登录，不把泛泛的 unauthorized / model 403 当失效 */
const SIGN_IN_EVIDENCE =
  /access\s*token\s*(?:无效|失效|过期|不存在|错误)|(?:无效|失效|过期)的?\s*(?:access\s*)?token|invalid\s+(?:access\s+)?(?:token|api[\s_-]?key)|(?:access\s+)?token\s*(?:is\s+)?(?:invalid|expired|revoked)|令牌\s*(?:无效|失效|过期|不存在|错误)|(?:api[\s_-]?key|密钥)\s*(?:无效|失效|错误)|未登录|请(?:先|重新)登录|重新登录|登录(?:态|令牌)?\s*(?:已)?(?:失效|过期)|login\s+(?:required|expired)|无权进行此操作/i

/** 401 等响应正文里有没有足够的「登录失效」证据（没有就不标 X-Magpie-Sign-In） */
export function isSignInExpiredEvidence(text) {
  return SIGN_IN_EVIDENCE.test(String(text ?? ""))
}

const RISK_CONTROL =
  /风控|风险|risk|abuse|封禁|封号|限制访问|访问受限|blocked|challenge|521|校验失败|verify|频繁|too\s+many/i
const CONTENT_FILTER =
  /内容(?:过滤|审查|违规|安全)|敏感(?:词|内容)|违规|非法请求|不合规|content[_ ]?(?:filter|policy)|moderation|safety|content\s+management/i
const PERMISSION_DENIED =
  /无权|无权限|未授权|禁止访问|未开通|无访问权限|permission|forbidden|not\s+(?:allowed|permitted|authorized)|access\s+denied/i
const MODEL_MISSING =
  /(?:模型|该模型|此模型)[^。．!！\n]{0,60}(?:不存在|不支持|不可用|无权|未开通|已下线|已停用)|(?:no such|unknown|invalid|unsupported)\s+model|model[_ ]not[_ ]found|does\s?n[o']?t\s+exist/i

function hintSuffix(text, max = 300) {
  const clean = redactText(String(text ?? "").replace(/\s+/g, " ").trim())
  return clean ? `；上游原文：${clean.slice(0, max)}` : ""
}

/**
 * 非 2xx 响应的统一分类（不依赖 400/422 翻译）：
 *   401 登录失效（有证据才标 Sign-In 头）/ 402 额度 / 403 风控·内容过滤·权限 /
 *   404 模型不可用 / 429 限流（保留 Retry-After）/ 5xx 上游异常。
 * 返回 { kind, message, markSignIn }；未知返回 kind:"passthrough"。
 */
function classifyHttpErrorCore(status, text, headers) {
  const code = Number(status)
  const t = String(text ?? "")
  if (code === 401) {
    if (isSignInExpiredEvidence(t)) {
      return {
        kind: "sign_in_expired",
        markSignIn: true,
        message: `上游登录态失效（401）：请重新登录该账号后再试${hintSuffix(t)}`,
      }
    }
    return {
      kind: "unauthorized",
      markSignIn: false,
      message: `上游拒绝了请求（401，未发现登录失效证据：可能是该模型或令牌无权限，未标记账号失效）${hintSuffix(t)}`,
    }
  }
  if (code === 402 || (code === 400 && isMoneyRefusal(t)) || (code === 422 && isMoneyRefusal(t))) {
    return {
      kind: "quota",
      markSignIn: false,
      message: `账号额度不足（402）：请充值、领取签到奖励或切换其他账号${hintSuffix(t)}`,
    }
  }
  if (code === 403) {
    if (isSignInExpiredEvidence(t) && !RISK_CONTROL.test(t)) {
      return {
        kind: "sign_in_expired",
        markSignIn: true,
        message: `上游登录态失效（403）：请重新登录该账号后再试${hintSuffix(t)}`,
      }
    }
    if (RISK_CONTROL.test(t)) {
      return {
        kind: "risk_control",
        markSignIn: false,
        message: `上游风控拦截（403，不是登录失效）：停几分钟、降低并发或换网络出口后再试，别连续重试${hintSuffix(t)}`,
      }
    }
    if (CONTENT_FILTER.test(t)) {
      return {
        kind: "content_filter",
        markSignIn: false,
        message: `上游内容过滤拦截（403）：请调整提示词内容后重试（不是登录或密钥问题）${hintSuffix(t)}`,
      }
    }
    if (PERMISSION_DENIED.test(t)) {
      return {
        kind: "permission",
        markSignIn: false,
        message: `上游权限不足（403）：该账号或令牌没有此模型权限，请换模型或换账号${hintSuffix(t)}`,
      }
    }
    return {
      kind: "forbidden",
      markSignIn: false,
      message: `上游拒绝访问（403）：不是登录失效；请稍后重试或换账号${hintSuffix(t)}`,
    }
  }
  if (code === 404) {
    return {
      kind: "model_unavailable",
      markSignIn: false,
      message:
        MODEL_MISSING.test(t) || /model/i.test(t)
          ? `模型不可用（404）：当前模型不存在、已下架或该账号未开通，请更换模型${hintSuffix(t)}`
          : `上游资源不存在（404）：请检查模型名或端点${hintSuffix(t)}`,
    }
  }
  if (code === 429) {
    return {
      kind: "rate_limit",
      markSignIn: false,
      message: `上游限流（429）：请稍后重试；已保留上游 Retry-After 头${hintSuffix(t)}`,
    }
  }
  if (code >= 500 || code === 408) {
    return {
      kind: "upstream",
      markSignIn: false,
      message: `上游服务异常（HTTP ${code}）：稍后重试或换账号${hintSuffix(t)}`,
    }
  }
  return { kind: "passthrough", markSignIn: false, message: "" }
}

/**
 * 非 2xx 响应的统一分类（不依赖 400/422 翻译）：
 *   401 登录失效（有证据才标 Sign-In 头）/ 402 额度 / 403 风控·内容过滤·权限 /
 *   404 模型不可用 / 429 限流（保留 Retry-After）/ 5xx 上游异常。
 * 传入 modelId 时，文案开头写明「模型 <上游 id>」，方便一眼看出是哪个模型出的错。
 * 返回 { kind, message, markSignIn }；未知返回 kind:"passthrough"。
 */
export function classifyHttpError(status, text, headers, modelId = "") {
  const res = classifyHttpErrorCore(status, text, headers)
  const model = sanitizeModelId(modelId)
  if (model && res.message) res.message = `模型 ${model}：${res.message}`
  return res
}

/** 在 JSON 错误体里补 error.model（已有就不覆盖）；不是 JSON / 没有 error 对象时原样返回 */
function withErrorModelInBody(text, model) {
  if (!model) return text
  let json
  try {
    json = JSON.parse(text)
  } catch {
    return text
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) return text
  if (!json.error || typeof json.error !== "object" || Array.isArray(json.error)) return text
  if (json.error.model !== undefined) return text
  json.error = { ...json.error, model }
  return JSON.stringify(json)
}

/**
 * 对 loader 拿到的非 2xx 响应套统一错误分类与中文提示。
 * 只处理 401/402/403/404/429/408/5xx（400/422 的语义翻译仍由 rewriteRefusal 负责）。
 * 未分类的状态原对象返回；不碰 2xx。
 * 传入 modelId（实际发往上游的模型 id）时：响应头带 x-magpie-error-model，错误体带 error.model，文案带「模型 <id>」。
 */
export async function rewriteHttpError(res, modelId = "") {
  if (!res || !res.status) return res
  const code = Number(res.status)
  if (code >= 200 && code < 300) return res
  if (!(code === 401 || code === 402 || code === 403 || code === 404 || code === 408 || code === 429 || code >= 500)) {
    return res
  }
  let text
  try {
    text = await res.clone().text()
  } catch {
    return res
  }
  const model = sanitizeModelId(modelId)
  const c = classifyHttpError(code, text, res.headers, model)
  if (c.kind === "passthrough") return res
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  if (c.markSignIn) headers.set(SIGN_IN_HEADER, "expired")
  if (model) headers.set(ERROR_MODEL_HEADER, model)
  headers.set("x-trustoken-error-kind", c.kind)
  headers.set("content-type", "application/json; charset=utf-8")
  const body = JSON.stringify({
    error: {
      type: "trustoken_error",
      code: `trustoken_${c.kind}`,
      message: c.message,
      ...(model ? { model } : {}),
    },
  })
  return new Response(body, {
    status: code,
    statusText: res.statusText || "",
    headers,
  })
}

const REASON = {
  402: "Payment Required",
  404: "Not Found",
  429: "Too Many Requests",
  502: "Bad Gateway",
}

/**
 * 拦截上游响应：只把 400/422 里的「钱 / 渠道 / 模型 / 限流」翻译成 magpie 认的状态码，
 * 其余响应（含所有 2xx 流式响应）**原对象**返回 —— 绝不读干流。
 *
 * 传入 modelId 时，改写后的响应带 x-magpie-error-model；原文是 JSON 且已有 error 对象时补 error.model。
 *
 * 用法就是 loader 的 `fetch` 包装；也可以直接拿去测。
 *
 * @param {Response} res
 * @param {string} [modelId] 实际发往上游的模型 id
 * @returns {Promise<Response>}
 */
export async function rewriteRefusal(res, modelId = "") {
  const status = res?.status
  if (status !== 400 && status !== 422) return res
  let text
  try {
    // 只读 400/422 的错误响应体（很小）。clone 之后再读，原 Response 便仍可用，
    // 不改写时就把它原样交回去 —— 与 magicrew 的 rewriteCreditRefusal 同一手法。
    text = await res.clone().text()
  } catch {
    return res
  }
  const model = sanitizeModelId(modelId)
  const mapped = classifyRefusal(status, text)
  if (!mapped) {
    // 原样放行的 400/422：不传模型 id 时返回同一个对象；传了就只补模型 id（头 + JSON error.model），语义不变
    if (!model) return res
    const headers = new Headers(res.headers)
    headers.set(ERROR_MODEL_HEADER, model)
    const nextText = withErrorModelInBody(text, model)
    if (nextText !== text) {
      headers.delete("content-length")
      headers.delete("content-encoding")
    }
    return new Response(nextText === text ? res.body : nextText, {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
  }
  const headers = new Headers(res.headers)
  // body 已由 undici 解压，原 content-encoding / content-length 不再成立
  headers.delete("content-length")
  headers.delete("content-encoding")
  // 排障用：上游原本是几，为什么会走到这一步（magpie 会把响应头透给客户端）
  headers.set("x-trustoken-vendor-status", String(status))
  if (model) headers.set(ERROR_MODEL_HEADER, model)
  return new Response(withErrorModelInBody(text, model), {
    status: mapped,
    statusText: REASON[mapped] ?? "",
    headers,
  })
}
