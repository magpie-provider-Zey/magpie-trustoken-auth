// ⑤ auth.usage(getAuth) —— 额度 → 卡片
//
// /api/user/self 的 quota 单位是 quota：500,000 quota = 1 元；100 灵石 = 1 元。
// 所以 灵石 = quota / 5000。
//
// 钱包型窗口只给 balance，不给 used —— 给了会被当成占比（quota.mjs 会 throw）。
//
// ## 登录令牌失效时怎么还显示余额（2026-11-28 主人截图「暂时无法获取额度：
//    无权进行此操作，access token 无效」）
//
// 三条事实，缺一条这个降级就不成立：
//   ① 登录 access_token 会失效，而且**没有 refresh_token 可续**（上游 401
//      unsupported_grant_type / invalid_grant，见 src/hooks/refresh.mjs）；
//   ② 同一个账号的网关 apiKey 是永久的 —— 实测 5 个号里 3 个登录令牌已死，
//      `GET /v1/models` 却全部 200；
//   ③ OpenAI 兼容的计费端点认这把 apiKey，且换算回来与 /api/user/self 逐位相同
//      （推导与实测见 src/api.mjs 的 fetchBillingBalance）。
//
// 所以：/api/user/self 读不到时，改用网关计费读余额，并在 display 里如实写明
// 「网关计费口径」和「登录令牌已失效，签到需重新登录」——
// 既不假装一切正常，也不把整个账号（其实还能跑模型）报成不可用。

import { fetchSelf, fetchBillingBalance, fetchGiftRecords, isAccountLoginDead } from "../api.mjs"
import { markReloginOn } from "../flags.mjs"
import { QUOTA_PER_STONE } from "../context.mjs"
import { usage as buildUsage, usageWindow } from "../quota.mjs"
import { redactText } from "../infra/redact.mjs"

/** 登录令牌已死时的定性文案：说清「什么坏了 / 什么没坏 / 要做什么」 */
export const LOGIN_DEAD_HINT =
  "登录令牌已失效（模型调用不受影响）；签到与账号接口需要重新登录这个账号"

/**
 * 失败原因 → 卡片上的 error 文案。
 *
 * ⚠ 不要自己加「暂时无法获取额度：」—— 那是 **magpie 自己**给 usage.error 加的前缀
 *   （旧实现在卡片上看到的就是「暂时无法获取额度：无权进行此操作，access token 无效」）。
 *   自己再加一层会变成「暂时无法获取额度：暂时无法获取额度：…」。
 *
 * 认得出「登录令牌作废」就换成直说：那句话不是暂时的，重试一辈子也不会好。
 */
export function usageErrorText(e) {
  if (isAccountLoginDead(e)) return LOGIN_DEAD_HINT
  return redactText(String(e?.message ?? e)).slice(0, 300)
}

/** 钱包窗口：余额 + 累计消耗 + 来源说明（宿主钱包卡片不渲染 display，同步写 balanceText） */
function walletWindow({ stones, used, sourceNote = "" }) {
  const text = `${stones.toFixed(2)} 灵石（累计消耗 ${used.toFixed(2)}）${sourceNote}`
  return usageWindow({
    name: "灵石",
    balance: stones,
    unit: "灵石",
    display: text,
    balanceText: text,
  })
}

const GIFT_PAGE_SIZE = 100
const GIFT_MAX_PAGES = 5

function fmtStones(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return "0"
  const rounded = Math.round(n * 100) / 100
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2)
}

function beijingDay(ms) {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
}

function parseGiftExpiry(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return null
  return n < 1e12 ? n * 1000 : n
}

async function readAllGiftRecords(readGifts, token, uid) {
  const first = await readGifts(token, uid, { page: 1, pageSize: GIFT_PAGE_SIZE, status: "valid" })
  const items = Array.isArray(first?.items) ? [...first.items] : []
  const total = Number(first?.total)
  const pageCount = Math.min(GIFT_MAX_PAGES, Math.max(1, Math.ceil((Number.isFinite(total) ? total : items.length) / GIFT_PAGE_SIZE)))
  if (pageCount > 1) {
    const rest = await Promise.all(
      Array.from({ length: pageCount - 1 }, (_, index) =>
        readGifts(token, uid, { page: index + 2, pageSize: GIFT_PAGE_SIZE, status: "valid" }),
      ),
    )
    for (const page of rest) if (Array.isArray(page?.items)) items.push(...page.items)
  }
  return { items }
}

/**
 * 把 /api/user/gift/records 的有效记录按到期时刻合并成灵石包。
 *
 * ⚠ 单位：gift 接口的 amount / remaining 是 **quota**，不是灵石（2026-12-21 实测：
 *   total_gift 6,071,829 对上 self.quota 6,071,829，正好是 1214.37 灵石 × 5000）。
 *   这里统一换成灵石，不把 quota 当灵石显示。
 * expires_at=0 视为永久有效。
 */
function giftDataOf(items, nowMs) {
  const groups = new Map()
  let permanent = 0
  let permanentCount = 0
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== "object") continue
    const status = String(item.status ?? "active").toLowerCase()
    if (status && status !== "active" && status !== "valid") continue
    const amount = Number(item.amount) / QUOTA_PER_STONE
    const remaining = Number(item.remaining ?? item.amount) / QUOTA_PER_STONE
    if (!Number.isFinite(remaining) || remaining <= 0) continue
    const expires = parseGiftExpiry(item.expires_at ?? item.expiresAt)
    if (!expires) {
      permanent += remaining
      permanentCount += 1
      continue
    }
    if (expires <= nowMs) continue
    const group = groups.get(expires) || { expires, remaining: 0, granted: 0, count: 0 }
    group.remaining += remaining
    group.granted += Number.isFinite(amount) && amount > 0 ? amount : remaining
    group.count += 1
    groups.set(expires, group)
  }
  const expiring = [...groups.values()].sort((a, b) => a.expires - b.expires)
  return { expiring, permanent, permanentCount }
}

function stoneWindows({ stones, used, giftData, nowMs }) {
  const total = Math.max(0, Number(stones) || 0)
  const usedNum = Math.max(0, Number(used) || 0)
  const usedPercent = total <= 0 ? 100 : Math.min(100, Math.max(0, (usedNum / (usedNum + total)) * 100))
  const usedRounded = Math.round(usedPercent * 100) / 100
  const expiring = giftData?.expiring ?? []
  const permanent = giftData?.permanent ?? 0
  const permanentCount = giftData?.permanentCount ?? 0
  const giftRemaining = expiring.reduce((sum, lot) => sum + lot.remaining, 0) + permanent

  if (expiring.length > 0) {
    const first = expiring[0]
    const day = beijingDay(first.expires)
    const display =
      expiring.length > 1
        ? `约剩 ${fmtStones(total)} 灵石；最早到期 ${day}（约 ${fmtStones(first.remaining)}）`
        : `约剩 ${fmtStones(total)} 灵石；最早到期 ${day}`
    const parts = [`剩余 ${expiring.length + permanentCount} 个灵石包`]
    if (giftRemaining > 0.005) parts.push(`合计 ${fmtStones(giftRemaining)} 灵石`)
    parts.push(`累计消耗 ${fmtStones(usedNum)} 灵石`)
    const outside = total - giftRemaining
    if (outside > 0.005) parts.push(`另有 ${fmtStones(outside)} 灵石余额`)
    const soonLimit = nowMs + 7 * 24 * 3600_000
    const soon = expiring.filter((lot) => lot.expires <= soonLimit)
    if (soon.length > 0) {
      const soonTotal = soon.reduce((sum, lot) => sum + lot.remaining, 0)
      parts.push(`7 天内到期 ${fmtStones(soonTotal)}（${beijingDay(soon[0].expires)}）`)
    }
    parts.push(`最近到期 ${day}`)
    if (permanent > 0) parts.push(`永久有效 ${fmtStones(permanent)} 灵石`)
    return [
      usageWindow({
        name: "限时灵石（按到期）",
        used: usedRounded,
        unit: "灵石",
        display,
        runsOutAt: new Date(first.expires).toISOString(),
        runsOut: first.remaining,
      }),
      usageWindow({
        name: "灵石明细",
        used: 0,
        aside: true,
        unit: "灵石",
        display: parts.join(" · "),
      }),
    ]
  }

  const windows = [
    usageWindow({
      name: "灵石",
      used: usedRounded,
      unit: "灵石",
      display: `${fmtStones(total)} 灵石（累计消耗 ${fmtStones(usedNum)}）`,
      balanceText: `${fmtStones(total)} 灵石（累计消耗 ${fmtStones(usedNum)}）`,
    }),
  ]
  if (giftData && (permanent > 0 || permanentCount > 0)) {
    const parts = [`剩余 ${permanentCount} 个永久灵石包`]
    if (giftRemaining > 0.005) parts.push(`合计 ${fmtStones(giftRemaining)} 灵石`)
    parts.push(`累计消耗 ${fmtStones(usedNum)} 灵石`, `永久有效 ${fmtStones(permanent)} 灵石`)
    windows.push(
      usageWindow({
        name: "灵石明细",
        used: 0,
        aside: true,
        unit: "灵石",
        display: parts.join(" · "),
      }),
    )
  }
  return windows
}

export function makeUsage(c, deps = {}) {
  // 依赖可注入：离线测试不该打真上游
  const readSelf = deps.fetchSelf ?? ((token, uid) => fetchSelf(token, uid))
  const readBilling = deps.fetchBilling ?? ((apiKey) => fetchBillingBalance(apiKey))
  const readGifts = deps.fetchGifts ?? ((token, uid, options) => fetchGiftRecords(token, uid, options))
  const nowOf =
    typeof deps.now === "function"
      ? deps.now
      : () => (Number.isFinite(deps.now) ? deps.now : Date.now())

  // 开关读不到就当关：默认绝不改账号状态
  const optionOf = deps.option ?? ((key) => markReloginOn(c.PROVIDER))

  return async (getAuth) => {
    const auth = await getAuth()
    if (!auth) return { error: "未登录", windows: [] }
    if (auth.type === "api") {
      return {
        error: "API Key 登录看不到灵石余额；用手机号验证码登录可显示签到与余额",
        windows: [],
      }
    }

    const token = auth.accountToken || auth.refresh
    const apiKey = auth.apiKey || (auth.type === "oauth" ? auth.access : "")
    /** 第一段（账号接口）的失败原因：决定第二段之后卡片上写什么 */
    let loginError = token ? null : new Error("没有账号 token，请重新登录")

    // 连账号令牌和网关令牌都没有：这句不是「暂时」，直说
    if (!token && !apiKey) return { error: "没有账号 token，请重新登录", windows: [] }

    // ── ① 首选：账号接口（权威口径，带 used_quota 与赠送灵石包） ──────
    if (token) {
      try {
        const self = await readSelf(token, auth.uid)
        const stones = Number(self?.quota || 0) / QUOTA_PER_STONE
        const used = Number(self?.used_quota || 0) / QUOTA_PER_STONE
        const plan = stones > 0 ? "灵石制" : "已耗尽"
        const nowMs = Number(nowOf())
        let giftData = null
        try {
          const records = await readAllGiftRecords(readGifts, token, auth.uid)
          giftData = giftDataOf(records.items, nowMs)
        } catch {
          // 赠送明细是增强信息：接口失败时仍用 self 的余额与累计消耗画普通窗口，
          // 不让附加读取把整张额度卡片变成错误。
        }
        return buildUsage({
          plan,
          windows: stoneWindows({ stones, used, giftData, nowMs }),
        })
      } catch (e) {
        loginError = e
      }
    }

    // ── ② 降级：网关计费（apiKey 永久，模型调用也靠它） ──────────────
    if (apiKey) {
      try {
        const b = await readBilling(apiKey)
        const dead = isAccountLoginDead(loginError)
        // 卡片上必须一眼看得出「这个号不能签到」：plan 是账号行里**唯一**会被渲染的
        // 卖家字段（实测钱包型窗口的 display 不渲染 —— 界面只拼「剩余 X 灵石」）。
        // 只改文案、不动账号状态 —— 这个号的模型调用（永久 apiKey）还是好的，不能因为
        // 登录令牌死了就把整条通道停掉（那是 mark-relogin 开关才做的选择）。
        const plan = `${b.stones > 0 ? "灵石制" : "已耗尽"}${dead ? " · 无法签到" : ""}`
        return buildUsage({
          plan,
          windows: [
            walletWindow({
              stones: b.stones,
              used: b.used,
              sourceNote: dead ? " · 网关计费口径（登录已失效，签到不可用）" : " · 网关计费口径",
            }),
          ],
          // 开关开 = 换成官方的「登录已失效，点此重新登录」按钮。
          // 代价写在 flags.mjs / index.mjs 的说明里：标记后 magpie 在重新登录前不再用这个号。
          ...(dead && optionOf("mark-relogin") === true ? { signIn: "expired" } : {}),
        })
      } catch (e) {
        // 计费也读不到：保留「哪一段更值得说」的那个原因 —— 登录令牌死了才是根因
        if (!isAccountLoginDead(loginError)) loginError = e
      }
    }

    return { error: usageErrorText(loginError), windows: [] }
  }
}
