// tests/engineering.test.mjs —— 文档 / 脚本 / 版本工程项（2026-12-17）

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync, existsSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { MODELS } from "../src/catalog.mjs"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (rel) => readFileSync(join(ROOT, rel), "utf8")

test("engineering: README 模型表与 MODELS 一致、无 13 模型旧文、入口/主路径/命令/限制齐备", () => {
  const readme = read("README.md")
  const section = readme.slice(readme.indexOf("## 模型"), readme.indexOf("## 签到"))
  for (const [id] of MODELS) {
    assert.ok(section.includes("`" + id + "`"), `README 模型表缺 ${id}`)
  }
  assert.ok(section.includes("`deepseek-v4.1-flash-1214`"), "README 要写公开新 id")
  const tableRows = section.split("\n").filter((line) => line.startsWith("|"))
  assert.ok(!tableRows.some((row) => row.includes("`deepseek-flash`")), "README 模型表不应再列旧公开 id")
  for (const stale of ["hy3", "hy4-preview", "kimi/kimi-k3"]) {
    assert.ok(!tableRows.some((row) => row.includes("`" + stale + "`")), `README 模型表仍含已下架 ${stale}`)
  }
  assert.ok(!/13 个模型/.test(readme), "README 不能再写 13 个模型")
  assert.ok(!readme.includes("1_048_576"), "README 不能再把 kimi 上下文写成 1_048_576")
  assert.ok(readme.includes("256K") && readme.includes("标签"), "README 模型表要体现 <1M 的 K tag")
  assert.ok(readme.includes("统一改写"), "README 要写清响应 model 统一改写口径")
  assert.ok(readme.includes("本机登录（读取 AiPy 会话）") && readme.includes("手机号注册 / 登录（弹窗）"), "入口恒定两条")
  assert.ok(readme.includes("纯 API 完整任务形态"), "每日任务主路径应为纯 API 完整任务形态")
  assert.ok(readme.includes("auto-checkin") && readme.includes("auto-daily-tasks") && readme.includes("harvest-cookie"), "选项表要写清默认关")
  assert.ok(readme.includes("scripts/doctor.mjs") && readme.includes("scripts/probe-live.mjs"), "命令要写出 doctor/probe-live")
  assert.ok(readme.includes("已知限制") || readme.includes("已知限制 /"), "要有已知限制章节")
  assert.ok(!readme.includes("C:\\Users\\"), "README 不写死本机用户路径")
})

test("engineering: CHANGELOG 顶部记本轮、长度足够、含验证与未验证；NOTICE.md 存在", () => {
  const chg = read("CHANGELOG.md")
  const first = (chg.split(/^## /m)[1] ?? "").trim()
  assert.ok(first.includes("2026-12-21"), "顶部一节应记本轮 2026-12-21 修复")
  assert.match(first, /限时灵石|赠送灵石/, "顶部一节要记本轮赠送灵石按到期")
  assert.match(chg, /人机验证/, "CHANGELOG 要保留签到 / 领奖人机验证记录")
  assert.ok(first.includes("0.4.11"), "保留当前版本号段，供 check.mjs 识别")
  assert.ok(first.length >= 240, `顶部一节过短：${first.length}`)
  assert.match(first, /未验证/)
  assert.ok(chg.includes("2026-12-17"), "CHANGELOG 应保留 2026-12-17 轮次")
  assert.match(chg, /回显|echo/)
  assert.match(chg, /deepseek-v4\.1-flash-1214/, "要记公开 id 映射")
  assert.match(chg, /256K|K tag|上下文/)
  assert.match(chg, /脱敏/)
  assert.match(chg, /doctor|probe-live/)

  assert.equal(existsSync(join(ROOT, "NOTICE.md")), true)
  const notice = read("NOTICE.md")
  assert.match(notice, /MIT/)
  assert.match(notice, /0\.4\.11/)
  assert.match(notice, /2026-12-17|本机修改/)
  assert.match(notice, /deepseek-v4\.1-flash-1214/)

  const internals = read("docs/internals.md")
  assert.ok(!internals.includes("13 个模型"), "docs/internals 不能再写 13 个模型")
  assert.ok(internals.includes("features.limits.context") && internals.includes("features.limit.context"), "docs 要写清 limit/limits 两种字段兼容")
})

test("engineering: package.json scripts 有 doctor / probe:live，doctor --json 离线安全输出", () => {
  const pkg = JSON.parse(read("package.json"))
  assert.ok(pkg.scripts.doctor)
  assert.ok(pkg.scripts["probe:live"])
  assert.equal(pkg.magpie.autoCheckin, false)

  const r = spawnSync(process.execPath, ["scripts/doctor.mjs", "--json"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60_000,
  })
  assert.equal(r.status, 0, `doctor exit=${r.status} stderr=${r.stderr}`)
  const out = JSON.parse(r.stdout)
  assert.equal(out.ok, true)
  assert.equal(out.models.ids.length, 12)
  assert.ok(out.models.ids.includes("deepseek-v4.1-flash-1214"))
  assert.ok(!out.models.ids.includes("deepseek-flash"))
  assert.ok(out.models.aliases.includes("deepseek-flash"))
  assert.equal(out.package.autoCheckin, false)
  for (const banned of ["Bearer ", "eyJhbGci", "Uayl", "access_token", "session="]) {
    assert.ok(!r.stdout.includes(banned), `doctor 输出不应包含敏感片段 ${banned}`)
  }
  assert.ok(!r.stdout.includes("C:\\Users\\"), "doctor 不应输出本机用户路径")
})

test("engineering: probe-live 默认经 3426 shim（dry-run 不发请求）", () => {
  const src = read("scripts/probe-live.mjs")
  assert.match(src, /127\.0\.0\.1:3426/)
  assert.ok(!src.includes("127.0.0.1:3425"), "不能直连 3425")
  assert.ok(!src.includes("api.trustoken.cn/v1/chat"), "不能直连上游")

  const r = spawnSync(process.execPath, ["scripts/probe-live.mjs", "--dry-run"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 30_000,
  })
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.equal(out.dryRun, true)
  assert.equal(out.url, "http://127.0.0.1:3426/v1/chat/completions")
  assert.equal(out.requested, "trustoken/qwen3.8-flash")
})
