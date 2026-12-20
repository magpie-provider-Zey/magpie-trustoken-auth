# NOTICE

## 来源

本插件 `magpie-trustoken-auth` 的干净上游基线为 npm 包 `magpie-trustoken-auth@0.4.11`
（上游仓库 `MYCF711/magpie-trustoken-auth`，MIT License，版权归上游作者所有）。
`LICENSE` 保留上游 MIT 正文不变，本文件单列本机修改与第三方归属。
本仓库是 GitHub 组织 `magpie-provider-Zey` 下的独立分支（见 `PROVENANCE.md`），不再自动跟随上游。

## 本机修改（2026-12-15 / 2026-12-17，本地补丁集）

本机版本在上游 0.4.11 基础上做了一系列本地修复与打磨（完整清单见
`E:\Claude\.code\magpie-runtime\plugin-patches\magpie-trustoken-auth\README.md` 与
`CHANGELOG.md` 顶部），包括：

- 出站 User-Agent 固定为 AiPy 客户端形态（绕过上游对 `magpie` UA 的 521 挑战页）；
- 签到路径的 521 JS 反爬 cookie 处理（`src/jsl.mjs`，cookie 只在内存，不落盘）；
- 模型目录单源（`src/catalog.mjs`）、TTL/single-flight/last-good 缓存；
- 公开模型 id 与显示名对齐：`deepseek-flash` → `deepseek-v4.1-flash-1214`（显示名 `DeepSeek V4.1 Flash 1214`，上游真实 id 保留在 `apiId` / `api.id`，旧 id 与历史别名继续兼容）；
- 响应 model 回显修正与 SSE 规范（`src/pipeline/sse.mjs`、`src/pipeline/echo-model.mjs`；2026-12-18 起所有 2xx JSON / SSE 响应的 `model` 统一改写为请求的公开模型 id）；
- 上下文 1M 归一 / <1M K tag、上游真实 output、账号可用性过滤、旧快照与 config 刷新（`src/catalog.mjs`、`src/models.mjs`、`src/hooks/models.mjs`、`src/hooks/config.mjs`）；
- 错误分类与脱敏（`src/status.mjs`、`src/infra/redact.mjs`）；
- 默认安全的自动任务开关、请求闸门与续期单飞锁（`src/flags.mjs`、`src/infra/`）；
- 签到 / 领奖遇人机验证（腾讯 TCaptcha）时后台无头浏览器自动完成并重试（`src/risk.mjs`）；
- 自检脚本 `scripts/doctor.mjs` 与经 3426 shim 的低频烟测 `scripts/probe-live.mjs`。

这些修改同样按 MIT License 提供，不改变上游版权归属。

## 第三方组件

- 运行时仅使用 Node.js 内置模块（`node:fs`、`node:crypto`、`node:http`、`node:child_process` 等），
  不随包分发任何第三方 npm 依赖。
- 插件脚手架与若干结构约定参考作者自己的开源项目
  `magpie-plugin-scaffold` / `magpie-magicrew-auth`（MIT）。
- 浏览器登录使用用户本机的 Chromium 内核浏览器与 CDP，不打包 Chromium 二进制。
- 评测与工程结构参考本地 `marvis-plugin` 与 `magpie-bohr` 的实现经验（未复制其代码或凭据）。
