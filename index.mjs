// 爱派 AiPy · magpie 供应商插件
//
// 一个站点、一个供应商、九个钩子。index 只做装配，实现全在 src/。
//
//   src/hooks/config.mjs    ① config(cfg)
//   src/hooks/methods.mjs   ② auth.methods[]
//   src/hooks/refresh.mjs   ③ auth.refresh
//   src/hooks/loader.mjs    ④ auth.loader
//   src/hooks/usage.mjs     ⑤ auth.usage
//   src/hooks/checkin.mjs   ⑥ auth.checkin
//   src/hooks/models.mjs    ⑦ provider.models
//   src/hooks/headers.mjs   ⑧ chat.headers

import { ctx, REFRESH_LEAD_MS } from "./src/context.mjs"
import { setInviteOptionReader, INVITE_FIRST_OPTION } from "./src/invite.mjs"
import {
  setOptionReader,
  MARK_RELOGIN_OPTION,
  AUTO_CHECKIN_OPTION,
  AUTO_DAILY_TASKS_OPTION,
  INVITE_ROLL_OPTION,
  HARVEST_COOKIE_OPTION,
} from "./src/flags.mjs"
import { makeConfig } from "./src/hooks/config.mjs"
import { makeMethods } from "./src/hooks/methods.mjs"
import { makeRefresh } from "./src/hooks/refresh.mjs"
import { makeLoader } from "./src/hooks/loader.mjs"
import { makeUsage } from "./src/hooks/usage.mjs"
import { makeCheckin } from "./src/hooks/checkin.mjs"
import { makeModels } from "./src/hooks/models.mjs"
import { makeHeaders } from "./src/hooks/headers.mjs"

function buildPlugin(c) {
  // magpie 会把插件工厂当 `(input) => plugin` 调用；input 里带着宿主能力。
  // input 可能是 undefined（老 magpie / 测试直接调工厂），一律可选链。
  return async (input) => {
    // 把「怎么读这个供应商的开关」交给 invite.mjs —— 邀请码模式靠它。
    // ⚠ 必须传**读取函数**而不是读一次存下来：magpie 的 option 拨一下立刻生效，
    //   每次读才是当前值（providers.go 的 setProviderOptions 不重启 host）。
    // 邀请码开关默认开：未设置（undefined）时按 true 处理，显式 false 才走滚动码
    setInviteOptionReader(c.PROVIDER, (key) => input?.magpie?.option?.(c.PROVIDER, key) !== false)
    // 同一个读取函数也给 flags.mjs（mark-relogin 用），两处各存各的 key
    setOptionReader(c.PROVIDER, (key) => input?.magpie?.option?.(c.PROVIDER, key) === true)

    return {
      config: makeConfig(c),

      auth: {
        provider: c.PROVIDER,
        icon: c.ICON,
        maxConcurrency: 4,
        refreshLead: REFRESH_LEAD_MS,

        // 供应商编辑器里的「插件选项」：magpie 的 PluginOptions 只支持 bool。
        // 默认安全：自动签到 / 自动补每日任务 / 邀请码滚动 / 遇 521 拉起浏览器取 cookie 全部默认关；
        // 显式打开才发对应请求（见 src/flags.mjs 与 README）。
        options: [
          {
            key: AUTO_CHECKIN_OPTION,
            label: "自动签到与领取每日任务奖励",
            description:
              "开：每天北京 08:00–22:00 自动签到、领取可领的每日任务奖励（约 5–6 个只读/业务请求）；遇到上游人机验证时会在后台无头浏览器里自动完成验证并重试（不弹窗）。关（默认）：checkin 直接返回 inactive，不发任何请求；可在卡片上手动触发也不需要（关闭时同样不发请求）。",
            default: false,
          },
          {
            key: AUTO_DAILY_TASKS_OPTION,
            label: "自动补每日 AI 任务（消耗灵石）",
            description:
              "开：每日任务有缺口时，用最低价 qwen3.8-flash 按完整任务形态补发付费请求（每个任务约 1.8 万输入 + 最多 8,192 输出 token ≈ 5–6 灵石，最多 5 个）。需要同时开「自动签到」。关（默认）：只领取已可领取的奖励，不补任务、不发付费请求。",
            default: false,
          },
          {
            key: INVITE_ROLL_OPTION,
            label: "签到时滚动邀请码",
            description:
              "开：每天签到 / 登录时读取当前账号的邀请码并写成本地下次注册用的滚动码。关（默认）：不请求 /api/user/self 滚动，注册仍可用作者码或「邀请码固定不滚动」开关指定的码。",
            default: false,
          },
          {
            key: HARVEST_COOKIE_OPTION,
            label: "遇 521 JS 挑战时拉起浏览器取 cookie",
            description:
              "开：签到接口遇到 521 JS 反爬时，自动拉起无头 Chromium 跑挑战取 cookie（single-flight，同一时间只起一个浏览器）。关（默认）：不自动起浏览器，遇 521 如实报错并提示开启本项或换网络出口。",
            default: false,
          },
          {
            key: INVITE_FIRST_OPTION,
            label: "邀请码固定不滚动",
            description:
              "开（默认）：新号注册固定使用维护者邀请码（有 fixed/custom 指定码用指定码），不跟随滚动码。关：跟随最近登录 / 签到账号的滚动码。",
            default: true,
          },
          {
            key: MARK_RELOGIN_OPTION,
            label: "登录失效时标记为需重新登录",
            description:
              "开：登录令牌失效的账号会被 magpie 标记成「登录已失效，点此重新登录」，并且在重新登录前**不再往它发请求**（官方「登录状态」的口径）。关（默认）：卡片上照样标注「登录已失效 · 网关计费口径」，但这个号的模型调用继续用 —— AiPy 的登录令牌失效时，网关令牌（apiKey）依然是好的。",
            default: false,
          },
        ],

        // getter：每次 magpie 问 providers 都按「本机有没有账号」重新算登录入口
        // （host.js:1881 的 methods(auth) 每次 RPC 都会读 auth.methods）。
        // 即便某个 magpie 版本把列表缓存住了，下载入口的 authorize() 里还有行为层兜底。
        get methods() {
          return makeMethods(c)
        },
        refresh: makeRefresh(c),
        loader: makeLoader(c),
        usage: makeUsage(c),
        checkin: makeCheckin(c),
      },

      provider: {
        id: c.PROVIDER,
        models: makeModels(c),
      },

      "chat.headers": makeHeaders(c),
    }
  }
}

export const TrustokenAuthPlugin = buildPlugin(ctx)

// 供测试引用（⚠ 入口不要导出其它「像插件的对象」，否则会被 magpie 当插件加载）
export const _internal = { buildPlugin, ctx }
