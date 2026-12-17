// 模型消费倍率 —— 全部来自 2026-10-29 的实测，不是猜的
//
// 测量方法：同一个模型发两次请求，解二元一次方程
//   请求 A：约 900 token 输入，1 token 输出
//   请求 B：约 20 token 输入，150 token 输出
//   used_quota 的差值 = prompt_tokens × a + completion_tokens × b
// 两次差值联立，得到 a（输入 quota/token）与 b（输出 quota/token）。
// 所有 prompt 都带随机串，避免命中缓存导致输入价被低估。
//
// 单位换算：/api/status 的 quota_per_unit = 500000，即 500,000 quota = 1 元；
// 100 灵石 = 1 元。
//
// 2026-12-17：倍率表改由 src/catalog.mjs 派生（MODELS 与 RATES 单源，不再两处维护）；
// 键与公开模型 id 一致，旧 id / 别名查询经 canonicalModelId 归一。

import { RATES as CATALOG_RATES, canonicalModelId } from "./catalog.mjs"

/** 实测表：quota / token。input 是输入价，output 是输出价（由 catalog 生成，键为公开模型 id） */
export const RATES = CATALOG_RATES

/** 实测最低消费模型：输入 0.7471、输出 2.2538 quota/token（比同档 3.0 的输出便宜 25%） */
export const CHEAPEST_MODEL = "qwen3.8-flash"

export function rateOf(modelId) {
  const key = canonicalModelId(modelId)
  return RATES[key] ?? { input: 0.75, output: 3.0 }
}

/** quota → 人民币 */
export function quotaToCny(q) {
  return Number(q || 0) / 500_000
}

/** quota → 灵石 */
export function quotaToStones(q) {
  return Number(q || 0) / 5_000
}

/** 每 1M token 的人民币价格（输入 / 输出） */
export function cnyPerMillion(modelId) {
  const r = rateOf(modelId)
  return { input: r.input * 2, output: r.output * 2 }
}
