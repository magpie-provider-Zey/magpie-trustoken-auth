// src/jsl.mjs —— 过 www.trustoken.cn 的 JS 反爬（只为了签到那几条路径）
//
// 背景（2026-12-15 实测）：
//   /api/user/self、/api/token/、/api/status 这些路径直接 200；
//   但 /api/user/checkin/status、/api/user/daily_tasks/status（以及对应的 POST）
//   被上一层「加速乐」式的 JS 反爬挡着，回 **HTTP 521 + 一段 document.cookie 脚本**：
//     <script>document.cookie=('_')+('_')+('j')+('s')+('l')+…</script>
//   换 UA、加 referer、加 accept-language 都不解决 —— 它要的是浏览器跑完脚本后拿到的
//   `__jsl_clearance_s` cookie（以及配套的 `__jsluid_s`）。
//
// 做法：不自己算它的 cookie，也不抄它的算法（那是绕访问控制）。这里用一个**真的
// Chromium**（与弹窗登录同一个启动器，默认无头）打开那条路径，让浏览器自己把挑战跑完，
// 再把 trustoken 的 cookie 取回来，用同一套 UA 重发请求。cookie 只放**内存**、不放磁盘：
//   * 它绑定出口 IP + UA，跨进程复用没有意义；
//   * 它是凭据类数据，插件的缓存目录（src/store.mjs 规矩 ③）不该存。
// 失效就再取一次，取不到就把原响应原样抛给调用方，由它照旧报错。

import { AIPY_UA } from "./ua.mjs"
import { PROVIDER } from "./context.mjs"
import { harvestCookieOn } from "./flags.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 挑战页的判据：状态 521，且正文不是 JSON（一段 <script>，两种变体：明文 document.cookie 或混淆过的 _0x… 数组） */
export function looksChallenged(status, text) {
  if (status !== 521) return false
  const head = String(text ?? "").trimStart().slice(0, 200)
  if (/__jsl_clearance|document\.cookie/.test(head)) return true
  return head.startsWith("<")
}

/**
 * 人机验证（滑块 / captcha）的判据：响应正文或登录页文本里出现这些标记就算。
 * 只做识别：签到/领奖命中后由 api.mjs + src/risk.mjs 在后台自动完成验证并重试一次；
 * 自动完成没成功时由调用方如实报 outcome:"captcha"。登录窗口仍由用户本人完成。
 * 注意别把「短信验证码」误判进来：这里不匹配单独的「验证码」。
 */
const CAPTCHA_RE =
  /captcha|滑块|滑动验证|拖动滑块|人机验证|人机校验|安全验证|geetest|turnstile|hcaptcha|recaptcha|challenge-platform|__cf_chl|verify[-_ ]?(?:slider|captcha)|slider[-_ ]?verify|安全校验|\bverify\b(?!cation)/i

export function looksCaptcha(text) {
  if (!text) return false
  return CAPTCHA_RE.test(String(text).slice(0, 4000))
}

/** 内存里的一份 cookie（整站共享：它按 IP + UA 发，不按账号） */
const jar = { header: "", at: 0 }
/** 有效期取保守值：上游可能几十分钟就轮换，过期就再跑一次浏览器 */
const TTL_MS = 30 * 60_000

export function cookieHeader() {
  if (!jar.header || Date.now() - jar.at > TTL_MS) return ""
  return jar.header
}

export function forgetCookie() {
  jar.header = ""
  jar.at = 0
}

function headerOf(cookies) {
  const mine = (cookies ?? []).filter((c) => {
    const domain = String(c?.domain ?? "")
    return !domain || /trustoken\.cn$/.test(domain.replace(/^\./, "")) || domain.includes("trustoken")
  })
  return mine.map((c) => `${c.name}=${c.value}`).join("; ")
}

/** 上一次取 cookie 失败的时刻：失败后 10 分钟内不再拉起浏览器，避免每条请求都弹一个进程 */
let lastFailAt = 0
/** 正在进行的 harvest（single-flight）：并发调用共用同一个 Promise，同一时间只起一个浏览器 */
let inflightHarvest = null

/** 当前是否允许拉起浏览器取 cookie（插件选项 harvest-cookie，默认关；无 reader 的旧环境按 legacy on） */
export function harvestAllowed() {
  return harvestCookieOn(PROVIDER) === true
}

/**
 * 用真浏览器把挑战跑一遍，取回 cookie 字符串（single-flight）。
 * 失败不抛（返回空串）：签到是尽力而为的钩子，不该因为弹不出浏览器就整条炸掉。
 * 开关 harvest-cookie 关闭时直接返回空串，不起浏览器。
 */
export async function harvestCookie({
  headless = true,
  waitMs = 25_000,
  launcher = null,
  pollMs = 500,
  minWaitMs = 4000,
  stableNeeded = 4,
} = {}) {
  if (!harvestAllowed()) return ""
  if (inflightHarvest) return inflightHarvest
  inflightHarvest = doHarvestCookie({ headless, waitMs, launcher, pollMs, minWaitMs, stableNeeded }).finally(() => {
    inflightHarvest = null
  })
  return inflightHarvest
}

/** 供测试观测：是否有一次 harvest 正在飞 */
export function harvestInFlight() {
  return inflightHarvest !== null
}

async function doHarvestCookie({ headless, waitMs, launcher, pollMs, minWaitMs, stableNeeded }) {
  if (Date.now() - lastFailAt < 10 * 60_000) return ""
  let launch
  try {
    launch = typeof launcher === "function" ? launcher : (await import("./browser-login.mjs")).launchLoginWindow
  } catch {
    lastFailAt = Date.now()
    return ""
  }
  // 直接打开受保护的那条路径：挑战脚本会在同一页里跑完并重载成 JSON
  const url = "https://www.trustoken.cn/api/user/checkin/status"
  let win
  try {
    win = await launch(url, { headless, timeoutMs: 25_000 })
  } catch {
    lastFailAt = Date.now()
    return ""
  }
  try {
    // 挑战分两段（实测 2026-12-15）：0.5s 落下第一段 cookie，2.0s 左右被第二段覆盖成最终值。
    // 第一段的 cookie 拿去请求仍然回 521 —— 所以要等它「定型」：至少 4 秒，且连续 2 秒不变。
    const start = Date.now()
    const deadline = start + waitMs
    let lastValue = ""
    let stable = 0
    while (Date.now() < deadline) {
      let cookies = []
      try {
        cookies = await win.getCookies()
      } catch {}
      const header = headerOf(cookies)
      const value = (header.match(/__jsl_clearance_s?=([^;]*)/) ?? [])[1] ?? ""
      if (value && value === lastValue) stable += 1
      else stable = 0
      lastValue = value
      if (value && Date.now() - start >= minWaitMs && stable >= stableNeeded) {
        jar.header = header
        jar.at = Date.now()
        return header
      }
      await sleep(pollMs)
    }
    lastFailAt = Date.now()
    return ""
  } finally {
    await win.close().catch(() => {})
  }
}

/** 供测试重置模块级状态（不动 cookie jar，只清失败冷却与 in-flight） */
export function _resetHarvestState() {
  lastFailAt = 0
  inflightHarvest = null
}

/** 供诊断：这次请求要不要带 cookie（UA 必须在调用方已经设好） */
export function uaForHarvest() {
  return AIPY_UA
}