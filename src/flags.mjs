// src/flags.mjs —— 供应商编辑器里的布尔开关
//
// magpie 的 PluginOptions 是 `map[provider]map[key]bool`，**只支持布尔**。
// 开关本身不是插件画的：它是 `auth.options`（index.mjs 声明），插件通过
// `input.magpie.option(provider, key)` 读 —— 每次读都是当前值，拨一下立刻生效。
//
// 所以这里只存「怎么读」：index.mjs 在工厂里 `setOptionReader(PROVIDER, reader)`，
// 别的模块拿 key 来问。读不到（没注册 / 老 magpie 没这个 API / 抛错）一律当**关** ——
// 也就是「保持默认行为」，绝不让读开关失败把人家的账号状态改掉。

const readers = new Map()

/**
 * 「登录令牌失效时，把这个账号标记成需要重新登录」。
 *
 * ⚠ 这个开关有真实代价（官方文档「登录状态」写得很清楚：**标记之后 magpie 在账号恢复前
 *   不再往它发请求**）。而 AiPy 的账号令牌失效时，模型调用（走永久 apiKey）其实还是好的 ——
 *   所以默认**关**：卡片上用 plan 标注「登录已失效」，但不夺走这个号的模型调用。
 *   开 = 换那个「点此重新登录」按钮，代价是这个号在重新登录前不接请求。
 */
export const MARK_RELOGIN_OPTION = "mark-relogin"

/** 自动签到总开关（默认关；关 = auth.checkin 直接返回 inactive，不发任何请求） */
export const AUTO_CHECKIN_OPTION = "auto-checkin"
/** 自动补每日 AI 任务（默认关；补任务会按完整任务形态发付费请求，有灵石消耗） */
export const AUTO_DAILY_TASKS_OPTION = "auto-daily-tasks"
/** 登录 / 签到时滚动邀请码（默认关；开会多发 /api/user/self） */
export const INVITE_ROLL_OPTION = "invite-roll"
/** 签到遇 521 JS 反爬时允许拉起无头浏览器取 cookie（默认关） */
export const HARVEST_COOKIE_OPTION = "harvest-cookie"

/** 把「怎么读这个供应商的开关」交给 flags.mjs */
export function setOptionReader(siteId, read) {
  if (typeof read === "function") readers.set(siteId, read)
}

/** 有没有注册过 reader（用于区分「老 magpie / 单测直接调钩子」与「开关明确关闭」） */
export function hasOptionReader(siteId) {
  return readers.has(siteId)
}

/** 某个开关现在是开的吗（读不到 = 关） */
export function optionOn(siteId, key) {
  const read = readers.get(siteId)
  if (!read) return false
  try {
    return read(key) === true
  } catch {
    return false
  }
}

/**
 * 自动任务开关：没有注册 reader（老 magpie / 离线单测直接调钩子）时按 legacyOn 处理；
 * 注册了 reader（真实宿主）时严格按 option === true，默认关。
 */
export function optionOnOrLegacy(siteId, key, legacyOn = true) {
  if (!readers.has(siteId)) return legacyOn
  return optionOn(siteId, key)
}

/** 「登录失效时标记为需重新登录」开着吗 */
export function markReloginOn(siteId) {
  return optionOn(siteId, MARK_RELOGIN_OPTION)
}

export function autoCheckinOn(siteId) {
  return optionOnOrLegacy(siteId, AUTO_CHECKIN_OPTION, true)
}

export function autoDailyTasksOn(siteId) {
  return optionOnOrLegacy(siteId, AUTO_DAILY_TASKS_OPTION, true)
}

export function inviteRollOn(siteId) {
  return optionOnOrLegacy(siteId, INVITE_ROLL_OPTION, true)
}

export function harvestCookieOn(siteId) {
  return optionOnOrLegacy(siteId, HARVEST_COOKIE_OPTION, true)
}
