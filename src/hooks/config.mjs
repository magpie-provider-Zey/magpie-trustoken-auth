// ① config(cfg) —— 声明 provider 与静态模型表
//
// 未登录时 magpie 也会渲染供应商卡片；models 不能为空。
// 已有 provider 配置不再用 ??= 跳过：刷新已有 models 的 limit.context / tag / 显示名 / 倍率 /
// 能力与 variants（base 为准，旧 prev 不覆盖），保留真实 prev.limit.output 与用户其他字段。
// 旧配置里与真实值无法可靠区分的 output 保守保留，不按数值猜测删除。

import { staticModels } from "../context.mjs"
import { mergeContextTag } from "../catalog.mjs"
import { normalizeModelTable } from "../models.mjs"

export function makeConfig(c) {
  return async (cfg) => {
    if (!cfg) return
    cfg.provider ??= {}
    const was = cfg.provider[c.PROVIDER] ?? {}
    const statics = staticModels()
    const existing = normalizeModelTable(was.models) ?? {}
    const models = { ...statics }
    for (const [id, prev] of Object.entries(existing)) {
      const base = statics[id]
      if (!base) {
        models[id] = prev
        continue
      }
      // base 的能力 / variants / 显示名 / api 映射为准，旧 prev 不覆盖新 base；
      // prev 里的用户自定义字段（如 custom / options）保留。
      const merged = { ...prev, ...base, id, name: base.name }
      merged.api = { ...(prev.api && typeof prev.api === "object" ? prev.api : {}), ...base.api }
      if (base.apiId) merged.apiId = base.apiId
      else delete merged.apiId
      // limit：base 的 context 为准；保留真实 prev.limit（含 output / input）
      const prevLimit = prev.limit && typeof prev.limit === "object" ? prev.limit : {}
      const baseLimit = base.limit && typeof base.limit === "object" ? base.limit : {}
      const limit = { ...prevLimit, ...baseLimit }
      if (Object.keys(limit).length) merged.limit = limit
      else delete merged.limit
      if (base.capabilities && typeof base.capabilities === "object") {
        merged.capabilities = { ...base.capabilities }
      }
      if (base.variants && typeof base.variants === "object") merged.variants = { ...base.variants }
      else delete merged.variants
      const mergedTag = mergeContextTag(merged.limit?.context ?? 0, prev.tag || "")
      if (mergedTag) merged.tag = mergedTag
      else delete merged.tag
      if (typeof base.rate === "number") merged.rate = base.rate
      else delete merged.rate
      models[id] = merged
    }
    cfg.provider[c.PROVIDER] = {
      name: c.PROVIDER_NAME,
      npm: c.SDK,
      api: c.BASE,
      ...was,
      models,
    }
  }
}
