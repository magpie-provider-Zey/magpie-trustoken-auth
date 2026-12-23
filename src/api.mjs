// src/api.mjs —— Trustoken 的两层 API
//
//   模型网关   https://api.trustoken.cn/v1      OpenAI 兼容，Bearer <api_key>
//   账号 API   https://www.trustoken.cn/api     new-api，Bearer <access_token> + New-Api-User
//
// 三个约定（与脚手架一致）：
//   ① 统一出口 read()：非 2xx、success:false、坏 JSON 都在这里变成异常
//   ② 模型级错误用 404，不要 401 —— 401 会被 magpie 当成登录失效，整个账号被停
//   ③ 每个请求都带超时

import { BASE, WEB, QUOTA_PER_CNY, QUOTA_PER_STONE } from "./context.mjs"
import { apiIdOf } from "./catalog.mjs"
import { AIPY_UA as UA } from "./ua.mjs"
import { cookieHeader, harvestCookie, harvestAllowed, looksChallenged, looksCaptcha } from "./jsl.mjs"
import { redactText } from "./infra/redact.mjs"

export class ApiError extends Error {
  constructor(message, { status = 0, code = "", url = "", captcha = false } = {}) {
    super(redactText(typeof message === "string" ? message : String(message ?? "")))
    this.name = "ApiError"
    this.status = status
    this.code = code
    this.url = url
    if (captcha) this.captcha = true
  }
}

/** 人机验证错误：不是登录失效、不是模型错误；自动完成没成功时如实报告，由宿主下一轮重试 */
export function captchaError(message = "上游要求人机验证（滑块 / captcha）：自动完成未成功，稍后会自动重试", { status = 0, url = "" } = {}) {
  return new ApiError(message, { status, code: "captcha", url, captcha: true })
}

export function isCaptchaError(e) {
  return e?.captcha === true || e?.code === "captcha" || looksCaptcha(e?.message)
}

export const TIMEOUT = { short: 10_000, long: 120_000 }

// 与 AiPy Pro 客户端同款 UA（2026-11-04 实测：签到 / 任务状态接口对 UA 不敏感，
// 三种 UA 返回一致；统一成客户端 UA 是为了将来风控收紧时仍有正确身份，别退回裸露的库名）
// 值只在 src/ua.mjs 里定义一份，loader / browser-login / oauth 取的是同一个常量。

export function headersFor(auth = {}) {
  const h = {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": UA,
  }
  if (auth.token) h.authorization = `Bearer ${auth.token}`
  return h
}

function webHeaders(token, uid) {
  const h = headersFor({ token })
  if (uid !== undefined && uid !== null && String(uid) !== "") h["new-api-user"] = String(uid)
  return h
}

/** 把一段响应正文按 new-api 的规矩变成结果或异常（read / webCall 共用） */
function parseBody(res, text, url = "") {
  let body
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    if (looksCaptcha(text)) {
      throw captchaError(`上游要求人机验证（滑块 / captcha）：自动完成未成功（HTTP ${res.status}）`, { status: res.status, url })
    }
    throw new ApiError(`返回的不是 JSON：${redactText(String(text ?? "")).slice(0, 200)}`, { status: res.status, url })
  }
  if (!res.ok) {
    if (looksCaptcha(body?.message || body?.error?.message)) {
      throw captchaError(redactText(String(body?.message || body?.error?.message)), { status: res.status, url })
    }
    throw new ApiError(body?.message || body?.error?.message || `HTTP ${res.status}`, {
      status: res.status,
      code: String(body?.code ?? body?.error?.code ?? ""),
      url,
    })
  }
  if (body && body.success === false) {
    if (looksCaptcha(body.message)) {
      throw captchaError(redactText(String(body.message)), { status: res.status, url })
    }
    throw new ApiError(body.message || "接口返回 success:false", {
      status: res.status,
      code: String(body?.code ?? ""),
      url,
    })
  }
  return body
}

export async function read(res, url = "") {
  return parseBody(res, await res.text(), url)
}

async function request(url, { method = "GET", headers, body, timeout = TIMEOUT.short } = {}) {
  const res = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  })
  return read(res, url)
}

// ── 账号 API（www.trustoken.cn/api） ──────────────────────────────────

/**
 * 账号 API 的唯一出口。
 *
 * 为什么不能直接用 request()：`/api/user/checkin/*`、`/api/user/daily_tasks/*` 前面有一层
 * JS 反爬（见 src/jsl.mjs）。命中时它回 521 + 一段 document.cookie 脚本 —— 先带记忆里的
 * cookie 发一次；还是挑战页，就用真浏览器跑一遍取 cookie，再重发一次。第二次仍然挑战就
 * 把响应原样交回去，由原来那套解析逻辑报错（不在这里吞掉）。
 */
async function webCall(path, { method = "GET", token, uid, body, headers: extraHeaders = null } = {}) {
  const url = `${WEB}${path}`
  const send = async (cookie) => {
    const headers = { ...webHeaders(token, uid), ...(extraHeaders || {}) }
    if (cookie) headers.cookie = cookie
    const res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT.short),
    })
    const text = await res.text()
    return { res, text }
  }

  let got = await send(cookieHeader())
  if (looksChallenged(got.res.status, got.text)) {
    if (!harvestAllowed()) {
      const u = new URL(url)
      throw new ApiError(
        `上游 JS 反爬拦截（HTTP ${got.res.status} ${u.pathname}）：自动拉起浏览器取 cookie 已关闭（插件选项 harvest-cookie），请在供应商编辑器开启后重试，或换网络出口`,
        { status: got.res.status, code: "js_challenge", url },
      )
    }
    const fresh = await harvestCookie()
    if (fresh) got = await send(fresh)
  }
  return { ...got, url }
}

async function webGet(path, token, uid) {
  const { res, text, url } = await webCall(path, { token, uid })
  return parseBody(res, text, url)
}

/** 上游风险层要求人机验证：HTTP 200 + success:false + code=verification_required（或带滑块文案） */
function needsVerification(json) {
  if (!json || json.success !== false) return false
  return json.code === "verification_required" || looksCaptcha(json.message)
}

async function parseSoftPost(res, text, url) {
  let json
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    if (looksCaptcha(text)) {
      throw captchaError(`上游要求人机验证（滑块 / captcha）：自动完成未成功（HTTP ${res.status}）`, { status: res.status, url })
    }
    throw new ApiError(`返回的不是 JSON：${redactText(String(text ?? "")).slice(0, 200)}`, { status: res.status, url })
  }
  if (!res.ok) {
    if (looksCaptcha(json?.message)) {
      throw captchaError(redactText(String(json.message)), { status: res.status, url })
    }
    throw new ApiError(json?.message || `HTTP ${res.status}`, {
      status: res.status,
      code: String(json?.code ?? ""),
      url,
    })
  }
  return json
}

/**
 * POST 但**不因 success:false 抛异常** —— 签到/领奖的「今天已签」「未到时间」
 * 都是 HTTP 200 + success:false，属于正常业务结果，由调用方解释。
 *
 * 传入 opts.verify 时：遇到「上游要求人机验证」先让 verify 自动拿验证票据
 * （src/risk.mjs），带返回的请求头把原请求重试一次；重试结果照常返回给调用方。
 */
async function webPostSoft(path, token, uid, body, opts = {}) {
  const verify = typeof opts.verify === "function" ? opts.verify : null
  let got = await webCall(path, { method: "POST", token, uid, body, headers: opts.headers })
  let json = await parseSoftPost(got.res, got.text, got.url)
  if (verify && needsVerification(json)) {
    let auth = null
    try {
      auth = await verify({ path, message: json?.message })
    } catch (e) {
      if (isCaptchaError(e)) throw e
      throw captchaError(`自动完成人机验证失败：${redactText(String(e?.message ?? e))}`, { url: got.url })
    }
    if (auth?.name && auth?.value) {
      got = await webCall(path, {
        method: "POST",
        token,
        uid,
        body,
        headers: { ...(opts.headers || {}), [auth.name]: auth.value },
      })
      json = await parseSoftPost(got.res, got.text, got.url)
    }
  }
  return json
}

export async function sendSmsCode(mobile) {
  const body = await webPostSoft("/api/sms/code", "", null, { mobile })
  if (body.success === false) {
    throw new ApiError(body.message || "短信发送失败：可能触发了风控，或号码格式不对", {
      url: `${WEB}/api/sms/code`,
    })
  }
  return body
}

export async function loginMobile(phone_number, code, aff = "") {
  const body = await webPostSoft("/api/user/login/mobile", "", null, { phone_number, code, aff })
  if (body.success === false) {
    throw new ApiError(body.message || "登录失败：验证码错误或已过期", {
      url: `${WEB}/api/user/login/mobile`,
    })
  }
  return body
}

export async function registerMobile(phone_number, code, aff_code = "") {
  const body = await webPostSoft("/api/user/register/mobile", "", null, {
    phone_number,
    code,
    aff_code,
  })
  if (body.success === false) {
    throw new ApiError(body.message || "注册失败：验证码错误或邀请码无效", {
      url: `${WEB}/api/user/register/mobile`,
    })
  }
  return body
}

export async function fetchSelf(token, uid) {
  const body = await webGet("/api/user/self", token, uid)
  return body.data
}

/** 赠送灵石汇总（可选字段 active_gift / expiring_soon / expired_gift），接口形状变化时返回空对象 */
export async function fetchGiftSummary(token, uid) {
  const body = await webGet("/api/user/gift/summary", token, uid)
  const data = body?.data?.data ?? body?.data
  return data && typeof data === "object" && !Array.isArray(data) ? data : {}
}

/** 赠送灵石明细（status: all | valid | consumed | expired），返回 items 与 total */
export async function fetchGiftRecords(token, uid, { page = 1, pageSize = 100, status = "valid" } = {}) {
  const query = new URLSearchParams({
    page: String(page),
    page_size: String(pageSize),
    status: String(status),
  })
  const body = await webGet(`/api/user/gift/records?${query}`, token, uid)
  const nested = body?.data?.data
  const data = nested && typeof nested === "object" ? nested : body?.data
  const items = Array.isArray(data?.items)
    ? data.items
    : Array.isArray(body?.data?.items)
      ? body.data.items
      : []
  const total = Number(data?.total ?? body?.data?.total)
  return { items, total: Number.isFinite(total) && total >= 0 ? total : items.length }
}

export async function fetchTokenList(token, uid) {
  const body = await webGet("/api/token/?p=0&size=100", token, uid)
  return Array.isArray(body.data) ? body.data : (body.data?.items ?? [])
}

const PRICING_NAME_FIELDS = ["model_name", "modelName", "model", "id", "name"]

const normNameKey = (key) => String(key ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")

function hasPricingName(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false
  const normalized = new Map()
  for (const [key, value] of Object.entries(row)) normalized.set(normNameKey(key), value)
  return PRICING_NAME_FIELDS.some((field) => {
    const value = normalized.get(normNameKey(field))
    return value !== undefined && value !== null && String(value).trim() !== ""
  })
}

/** 对象型 data 的条目缺 model_name/id 时，用对象键（上游按模型名作键）补回模型名 */
function pricingRowOf(key, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  if (hasPricingName(value)) return value
  return key !== undefined && key !== null && String(key).trim() !== "" ? { ...value, model_name: String(key) } : value
}

/**
 * /api/pricing：公开的模型价格/分组可用性表（new-api）。
 * 返回 data 数组；部分版本 data 是以模型名为键的对象映射，统一转成数组并补回 model_name。
 * 失败由调用方当「拿不到」。
 */
export async function fetchPricing(token = "", uid) {
  const body = await webGet("/api/pricing", token, uid)
  const data = body?.data
  if (Array.isArray(data)) return data
  if (data && typeof data === "object") {
    return Object.entries(data).map(([key, value]) => pricingRowOf(key, value))
  }
  return []
}

export async function createApiToken(token, uid, name) {
  const { res, text, url } = await webCall("/api/token/", {
    method: "POST",
    token,
    uid,
    body: {
      name,
      remain_quota: 0,
      expired_time: -1,
      unlimited_quota: true,
      model_limits_enabled: false,
      model_limits: "",
      allow_ips: "",
      group: "",
    },
  })
  const body = parseBody(res, text, url)
  return body.data ?? body
}

export async function checkinStatus(token, uid) {
  const body = await webGet("/api/user/checkin/status", token, uid)
  return body.data
}

/** 签到：success:false + message 是「未到窗口」等正常结果，不抛；opts.verify 见 webPostSoft */
export async function doCheckin(token, uid, opts = {}) {
  return webPostSoft("/api/user/checkin", token, uid, undefined, opts)
}

export async function dailyTaskStatus(token, uid) {
  const body = await webGet("/api/user/daily_tasks/status", token, uid)
  return body.data?.tasks ?? []
}

export async function claimDailyTask(token, uid, task_type, opts = {}) {
  return webPostSoft("/api/user/daily_tasks/claim", token, uid, { task_type }, opts)
}

/** 拿一个可用的 API key：优先 status===1 的，没有就创建一把 */
export async function ensureApiKey(token, uid, name = "magpie") {
  const tokens = await fetchTokenList(token, uid)
  const live = tokens.find((t) => Number(t?.status) === 1 && t?.key)
  if (live) return live.key
  const created = await createApiToken(token, uid, `${name}-${Date.now().toString(36)}`)
  const key = created?.key ?? created?.data?.key
  if (!key) throw new ApiError("令牌列表为空，创建新令牌也没有返回 key", { url: `${WEB}/api/token/` })
  return key
}

// ── 模型网关（api.trustoken.cn/v1） ──────────────────────────────────

export async function fetchV1Models(apiKey) {
  const body = await request(`${BASE}/models`, { headers: headersFor({ token: apiKey }) })
  return Array.isArray(body?.data) ? body.data : []
}

/**
 * 用**永久网关令牌**（auth.apiKey）读账户钱包 —— 账号登录令牌失效时唯一还能拿到余额的路。
 *
 * 为什么这条路存在：登录 access_token 30 天到期，且上游**没有** refresh_token 端点
 * （见 src/hooks/refresh.mjs 的实测记录）。令牌一旦被上游作废，`/api/user/self` 就只剩
 * `{"success":false,"message":"无权进行此操作，access token 无效"}`；但模型网关那把
 * apiKey 是永久的，OpenAI 兼容的计费端点照样认它 —— 于是「余额」不必跟着登录态一起失效。
 *
 * 两个端点的口径（2026-11-28 逐值对拍，两个 `/api/user/self` 还活着的账号）：
 *
 *   GET /v1/dashboard/billing/subscription → hard_limit_usd = (剩余 + 已用) quota ÷ 500000
 *   GET /v1/dashboard/billing/usage        → total_usage    = 已用 quota ÷ 5000（即已用灵石）
 *
 *   ⇒ 剩余灵石 = hard_limit_usd × 100 − total_usage
 *
 *   94   → 9400   − 7347.3022 = 2052.70（self.quota 10,263,489 ⇒ 2052.70，逐位相同）
 *   96.5 → 9650   − 7878.809  = 1771.19（self.quota  8,855,955 ⇒ 1771.19，逐位相同）
 *
 * ⚠ 两个端点的除数**不同**（subscription 是 500000/USD，usage 是 5000/USD），
 *   不能把两个数字直接相减 —— 必须先各自换算成 quota 再算余额。
 * ⚠ 只读，不写；余额取整误差来自上游自己的浮点，不做二次修约。
 */
export async function fetchBillingBalance(apiKey) {
  if (!apiKey) throw new ApiError("没有可用的网关令牌，读不到计费信息", { url: `${BASE}/dashboard/billing/subscription` })
  const headers = headersFor({ token: apiKey })
  const [sub, use] = await Promise.all([
    request(`${BASE}/dashboard/billing/subscription`, { headers }),
    request(`${BASE}/dashboard/billing/usage`, { headers }),
  ])
  const grantedQuota = Number(sub?.hard_limit_usd) * QUOTA_PER_CNY
  const usedQuota = Number(use?.total_usage) * QUOTA_PER_STONE
  if (!Number.isFinite(grantedQuota) || !Number.isFinite(usedQuota)) {
    throw new ApiError("网关计费接口没有返回 hard_limit_usd / total_usage，无法换算灵石", {
      url: `${BASE}/dashboard/billing/subscription`,
    })
  }
  return {
    stones: (grantedQuota - usedQuota) / QUOTA_PER_STONE,
    used: usedQuota / QUOTA_PER_STONE,
  }
}

/** 一次最小的 chat 调用（给每日任务用）；公开模型 id 也映射成上游真实 id */
export async function chatOnce(apiKey, { model, content, max_tokens = 16, headers = {} }) {
  const body = await request(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { ...headersFor({ token: apiKey }), ...headers },
    body: {
      model: apiIdOf(model),
      messages: [{ role: "user", content }],
      max_tokens,
      stream: false,
    },
    timeout: TIMEOUT.long,
  })
  return body
}

// ── 错误语义 ─────────────────────────────────────────────────────────

export function asModelError(e, modelId = "") {
  if (!(e instanceof ApiError)) return e
  const looksLikeModel = /model|模型|not found|不存在|no access|未开通/i.test(String(e.message))
  if (looksLikeModel || e.status === 400 || e.status === 422) {
    return Object.assign(new ApiError(e.message, { status: 404, code: e.code, url: e.url }), {
      modelId,
    })
  }
  return e
}

export function asSignInExpired(message = "登录已失效") {
  return Object.assign(new Error(message), { signIn: "expired" })
}

export function isAuthFailure(e) {
  return e instanceof ApiError && (e.status === 401 || e.status === 403)
}

/** new-api 账号接口在「登录令牌被作废」时的原话（2026-11-28 实测多个号同一句） */
const LOGIN_DEAD =
  /access\s*token\s*(?:无效|失效|过期|不存在|错误)|(?:无效|失效|过期)的?\s*(?:access\s*)?token|invalid\s+(?:access\s+)?token|token\s*(?:is\s+)?(?:invalid|expired|revoked)|未登录|请(?:先|重新)登录|重新登录|unauthorized|无权进行此操作/i

/**
 * 这条错误是不是「账号登录令牌已经不能用了」（不是额度、不是网络）。
 *
 * 为什么要单独判：`/api/user/self` 对作废令牌回的是 **HTTP 200 + success:false**，
 * 文案 `无权进行此操作，access token 无效`。旧实现把它当普通失败原样显示成
 * 「暂时无法获取额度：…」—— 「暂时」会让人一直等，而真相是：**必须重新登录**，
 * 且模型调用（走永久 apiKey）其实一直是好的。
 */
export function isAccountLoginDead(e) {
  if (!(e instanceof ApiError)) return false
  if (e.status === 401) return true
  return LOGIN_DEAD.test(String(e.message ?? ""))
}
