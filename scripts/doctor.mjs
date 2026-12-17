#!/usr/bin/env node
// scripts/doctor.mjs —— 离线只读自检（不发网络请求、不读/不输出任何令牌）
//
// 用法：
//   node scripts/doctor.mjs
//   node scripts/doctor.mjs --json
//
// 检查项：Node 版本 / package 元数据 / 模型目录单源与静态兜底 / 入口导出形状 /
// 缓存目录可写性（只探测不写业务数据）/ 账号存在性（只给布尔，不输出身份）。
// 退出码：0 健康；1 有阻塞问题。

import { readFileSync, existsSync, accessSync, constants, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
const issues = []
const notes = []

const nodeMajor = Number(String(process.versions.node).split(".")[0])
if (!(nodeMajor >= 22)) issues.push(`Node ${process.versions.node} 低于要求（engines: ${pkg.engines?.node ?? "^22.19.0 || >=24.0.0"}）`)

let mod = null
try {
  mod = await import(new URL("../index.mjs", import.meta.url).href)
} catch (e) {
  issues.push(`入口无法 import：${String(e?.message ?? e).slice(0, 200)}`)
}

let catalog = null
if (mod?.TrustokenAuthPlugin) {
  try {
    const plugin = await mod.TrustokenAuthPlugin()
    const keys = ["config", "auth", "provider", "chat.headers"]
    const have = keys.filter((k) => k in plugin)
    if (have.length < keys.length) issues.push(`插件钩子不齐：缺 ${keys.filter((k) => !(k in plugin)).join(", ")}`)
    const opts = plugin.auth?.options ?? []
    if (!opts.some((o) => o.key === "auto-checkin" && o.default === false)) {
      issues.push("缺少默认关闭的 auto-checkin 选项")
    }
  } catch (e) {
    issues.push(`插件装配失败：${String(e?.message ?? e).slice(0, 200)}`)
  }
}
try {
  catalog = await import(new URL("../src/catalog.mjs", import.meta.url).href)
  const { staticModels } = await import(new URL("../src/context.mjs", import.meta.url).href)
  const statics = staticModels()
  const ids = Object.keys(statics).sort()
  const catalogIds = catalog.CATALOG.filter((e) => e.listed !== false).map((e) => e.id).sort()
  if (ids.length !== catalogIds.length || ids.some((id, i) => id !== catalogIds[i])) {
    issues.push("静态模型表与 catalog 不一致")
  }
  for (const [id, m] of Object.entries(statics)) {
    if (!m?.capabilities?.input || typeof m.capabilities.input.image !== "boolean") {
      issues.push(`模型 ${id} 缺少显式 input.image`)
    }
    if (!m?.variants || typeof m.variants !== "object") issues.push(`模型 ${id} 缺少 variants`)
  }
  if (ids.length !== 12) notes.push(`静态模型数 = ${ids.length}（2026-12-17 口径为 12）`)
  catalog = {
    ids,
    unavailable: catalog.UNAVAILABLE_MODEL_IDS,
    aliases: Object.keys(catalog.MODEL_ALIASES),
  }
} catch (e) {
  issues.push(`模型目录加载失败：${String(e?.message ?? e).slice(0, 200)}`)
}

let accounts = { checked: false }
try {
  const { hasAccounts } = await import(new URL("../src/accounts.mjs", import.meta.url).href)
  accounts = { checked: true, hasTrustokenAccount: !!hasAccounts("trustoken") }
} catch (e) {
  accounts = { checked: false, error: String(e?.message ?? e).slice(0, 160) }
}

let cache = { dir: "~/.cache/magpie", writable: false }
const cacheAbs = join(homedir(), ".cache", "magpie")
try {
  if (!existsSync(cacheAbs)) mkdirSync(cacheAbs, { recursive: true })
  accessSync(cacheAbs, constants.W_OK)
  cache.writable = true
} catch (e) {
  cache.error = String(e?.message ?? e).slice(0, 160)
  notes.push("缓存目录不可写：签到状态 / 模型快照不会落盘")
}

const result = {
  ok: issues.length === 0,
  package: { name: pkg.name, version: pkg.version, autoCheckin: pkg.magpie?.autoCheckin === true },
  runtime: { node: process.versions.node, platform: process.platform, arch: process.arch },
  models: catalog,
  accounts,
  cache: { dir: cache.dir, writable: cache.writable, ...(cache.error ? { error: cache.error } : {}) },
  issues,
  notes,
}

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(result, null, 2))
} else {
  console.log(`magpie-trustoken-auth ${pkg.version} · doctor`)
  console.log(`  Node ${result.runtime.node} (${result.runtime.platform}/${result.runtime.arch})`)
  console.log(`  autoCheckin 默认：${result.package.autoCheckin ? "开" : "关"}`)
  if (catalog) console.log(`  模型 ${catalog.ids.length} 个：${catalog.ids.join(", ")}`)
  console.log(`  本机有 trustoken 账号：${accounts.hasTrustokenAccount ? "是" : "否"}（不输出身份）`)
  console.log(`  缓存目录可写：${cache.writable ? "是" : "否"}`)
  for (const n of notes) console.log(`  · ${n}`)
  for (const i of issues) console.log(`  ✗ ${i}`)
  console.log(issues.length ? "FAIL" : "OK（离线只读，未发任何请求）")
}
process.exit(result.ok ? 0 : 1)
