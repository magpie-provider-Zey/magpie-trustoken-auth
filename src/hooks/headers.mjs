// ⑧ "chat.headers"(input, output) —— 每个请求加头
//
// 两件事：
//   ① 把出站 UA 钉成 AiPy Pro 客户端 UA（`aipy-pro/<版本>`）。上游 api.trustoken.cn
//      前面的反爬对**任何 UA 里带 `magpie` 字样的请求**回 HTTP 521 + 一段
//      `document.cookie=('_')+('_')+('j')+('s')+…` 的 JS 挑战页（2026-12-15 实测：
//      同一个令牌、同一个 body，UA 换成 `aipy-pro/2.1.1` 就是 200；换成 `node`、
//      `Go-http-client/2.0`、空 UA 也都是 200）。
//   ② 加一个会话 id，便于上游排障。
//
// 为什么必须写在这里：magpie 宿主叠请求头的顺序是
//   sdkHeaders → loader 返回的 headers → 调用方（gateway）带来的 headers → chat.headers 钩子，
//   调用方的头排在 loader 之后，所以 loader 里给的 UA 会被盖成 `magpie/…`，
//   表现就是「模型指纹测试、普通对话全是 521」，而 `magpie provider test` 却正常。
//   chat.headers 是最后写入的一层，只有这里钉得住。
//
// 不改 authorization（loader 已经给了 apiKey），也不改 body。

import { AIPY_UA } from "../ua.mjs"

export function makeHeaders(c) {
  return async (input, output) => {
    const providerID = input?.model?.providerID ?? input?.provider?.info?.id
    if (providerID !== c.PROVIDER) return
    output.headers["user-agent"] = AIPY_UA
    if (!input?.sessionID) return
    output.headers["x-trustoken-session"] = String(input.sessionID).slice(0, 128)
  }
}