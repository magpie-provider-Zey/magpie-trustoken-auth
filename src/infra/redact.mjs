// src/infra/redact.mjs —— 把可能出现在错误文案 / 诊断输出里的凭据抹掉
//
// 错误信息会被 magpie 写到卡片、日志、routing jsonl 里。上游原文偶尔会把
// Authorization / cookie / token 片段回显出来；插件这一层必须先把它们抹掉再往外递。
// 只做文本替换，不改语义；拿不准的宁可多抹一点。

const PATTERNS = [
  // Authorization: Bearer xxx / 裸 Bearer xxx
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]"],
  // Cookie / Set-Cookie 里的常见会话键
  [
    /\b((?:__jsl_clearance_s?|__jsluid_s?|session|connect\.sid|token|access_token|refresh_token)\s*=\s*)[^;\s"']+/gi,
    "$1[REDACTED]",
  ],
  // JSON / key=value 形态的敏感字段
  [
    /("?(?:access[_-]?token|refresh[_-]?token|account[_-]?token|api[_-]?key|apiKey|apikey|secret|password|passwd|cookie|authorization|session|token)"?\s*[:=]\s*"?)[^"\s,;}&]+/gi,
    "$1[REDACTED]",
  ],
  // 常见密钥前缀（trustoken 的网关 key 形态 Uayl… / OpenAI 形态 sk-…）
  [/\b(?:sk|Uayl)[-_A-Za-z0-9]{12,}\b/g, "[REDACTED]"],
  // JWT
  [/\beyJhbGciOiJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]"],
]

/** 抹掉文本里的凭据；null / undefined 原样返回空串 */
export function redactText(value) {
  let text = typeof value === "string" ? value : String(value ?? "")
  for (const [pattern, replacement] of PATTERNS) text = text.replace(pattern, replacement)
  return text
}

/** 抹掉 headers 对象里的敏感值（保留键名，便于排障） */
export function redactHeaders(headers = {}) {
  const entries =
    headers && typeof headers.forEach === "function" && !Array.isArray(headers)
      ? (() => {
          const list = []
          headers.forEach((value, key) => list.push([key, value]))
          return list
        })()
      : Array.isArray(headers)
        ? headers
        : Object.entries(headers ?? {})
  const out = {}
  for (const [key, value] of entries) {
    const name = String(key)
    out[name] = /authorization|token|api[_-]?key|apikey|cookie|secret|session|signature/i.test(name)
      ? "[REDACTED]"
      : redactText(value)
  }
  return out
}

/** 错误对象 → 脱敏后的短文本（给 message / error 字段用） */
export function redactError(e, max = 300) {
  return redactText(String(e?.message ?? e ?? "")).slice(0, max)
}
