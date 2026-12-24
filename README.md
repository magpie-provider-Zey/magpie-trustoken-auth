<div align="center">

<img src="assets/icon.png" width="112" alt="爱派 AiPy">

# 爱派 AiPy for magpie

### 一个 key 接入 DeepSeek / Qwen / GLM / 豆包 / Kimi / 混元 / MiMo 多模型，外加每天 100 灵石签到和 50+150 灵石每日任务。

[![version](https://img.shields.io/badge/version-0.4.11-111111)](CHANGELOG.md)
[![models](https://img.shields.io/badge/models-catalog-6ea8fe)](#模型目录)
[![checkin](https://img.shields.io/badge/checkin-100%20%E7%81%B5%E7%9F%B3-2f81f7)](#签到与每日任务)
[![license](https://img.shields.io/badge/license-MIT-111111)](LICENSE)

<sub>私人仓库 · 仅限受邀成员使用 · 基于 <code>MYCF711/magpie-trustoken-auth</code> 0.4.11 · 维护 <a href="https://github.com/Zey0829">Zey0829</a></sub>

</div>

---

> 非官方插件，与 Trustoken / AiPy / 爱派没有隶属或合作关系。
> 私人仓库，请勿外传或公开分发。

Trustoken（trustoken.cn）是 AiPy 的官方 token 分发商，`api.trustoken.cn/v1` 是 OpenAI 兼容网关。这个插件把它的账号体系接进 [magpie](https://usemagpie.ai)：登录、模型目录、灵石余额、可选的签到与每日任务。

```text
模型目录        Auto、DeepSeek V4.1 Flash 1214 / V4 Pro、Qwen 3.8 Flash / Max、GLM 5.3 Flash / 5.2、Doubao 2.1、Kimi K3.1 Pro、Hunyuan HY4 Flash、Xiaomi MiMo 2.5
100 灵石/天      签到（08:00–22:00 北京时间；连续签到有阶梯加赠）—— 默认关（插件选项 auto-checkin）
50 + 150 灵石    每日完成 1 次 / 5 次 AI 任务 —— 自动补任务默认关（auto-daily-tasks）
0.7471           qwen3.8-flash 的输入倍率（quota/token），全表最低
```

## 通道

- 网关：`https://api.trustoken.cn/v1`，OpenAI 兼容。
- 出站 User-Agent 固定为 AiPy 客户端形态（本地补丁），避开上游对 magpie UA 的 521 挑战页。
- 模型目录：登录后按账号实时拉 `/v1/models`（TTL 10 分钟内存缓存、并发 single-flight、失败不缓存、退回先前成功快照，再退回 12 个静态模型）。能拿到账号权限线索（`/api/token` 的 `model_limits`、`/api/user/self` 的 `group` + `/api/pricing` 的 `enable_groups`）就按账号过滤；拿不到时只信 `/v1/models` 与显式不可用字段（`available:false` / `enabled:false` / `visible:false` / `presentation.visible:false` / `status:disabled|deprecated` / VIP 标签 / 下架名单）。过滤结果为空回退原目录，静态 12 个兜底不冒充账号成功目录写入缓存或快照。模型元数据的唯一事实源在 `src/catalog.mjs`（静态表、倍率、别名、不可用名单、能力）。上下文 >=1M 统一写 `1,000,000`（前端显示 1M），<1M 保留真实值并在模型 tag 写 K 值（如 `256K`）；合并前先剥离旧 K 片段，再合并成 `256K · 原tag`（放不下时优先紧凑 `256K·原tag` 并在 16 字内按代理对安全截断）；`limit.output` 只取上游真实字段（`max_tokens` / `max_output_tokens` / `features.limit(s).output`），取不到就不写、不猜（旧快照/旧配置里无法与真实值可靠区分的 output 保守保留）。
- 响应回显与 SSE：成功响应（JSON / SSE）里的 `model` 统一改写为请求的公开模型 id（magpie 传来的 `api.id`、公开 id、别名、未知值、上游换模型都归一，例如请求 `deepseek-flash` 或公开 id 时响应都写 `deepseek-v4.1-flash-1214`），不泄漏上游 raw id，`usage`/served 一致；响应里没有 `model` 字段时不凭空补；`reasoning_content` ↔ `reasoning` 双写；SSE 逐行保留 LF/CRLF/空行、缺 `[DONE]` 补齐、见 `[DONE]` 停读、120 秒空闲超时。
- 错误处理：400/422 按语义翻译成 502（渠道坏）/ 402（钱）/ 404（模型）/ 429（限流）；上下文过长与格式错误原样放行。401 仅在正文确有登录失效证据时带 `X-Magpie-Sign-In: expired`（模型级 401/403 不停号）。402 额度、403 风控 / 内容过滤 / 权限、404 模型不可用、429 保留 `Retry-After` 并附中文说明、5xx 上游异常。错误响应带出实际发往上游的模型 id：响应头 `x-magpie-error-model`、错误体 `error.model`、文案「模型 <id>：…」（本地冷却 429 也写明模型名）。错误文案统一经 `src/infra/redact.mjs` 脱敏（Bearer / cookie / access_token / api_key / sk- / JWT）。
- 请求韧性：按账号冷却（402/403/429）；429 取 `Retry-After`（封顶 30 分钟，剩余超过 10 秒不原地等待，直接返回 429）；全局最小间隔 + 抖动；并发上限 4；输出前对 5xx/408/429 重试一次；refresh 单飞锁（成功短时回放、失败不缓存），`refreshLead` 与钩子判据统一为 24 小时。
- 模型错误 404 只搁置该模型，不误伤整个账号。

## 模型目录

**DeepSeek / Qwen / GLM / 豆包 / Kimi / 混元 / MiMo** —— 登录后跟随平台目录上下架；下表是未登录或拉取失败时的 12 个静态兜底（与 `src/catalog.mjs` 一致）。

| 发行商 | 模型 id | 上下文 | 标签 | 图片 | 倍率（输入/输出 quota per token） |
|---|---|---|---|---|---|
| 平台 | `auto`（Auto 动态优选） | 1M | — | ✗ | 0.7502 / 2.9983 |
| DeepSeek | `deepseek-v4.1-flash-1214`（DeepSeek V4.1 Flash 1214） | 1M | — | ✗ | 0.7498 / 2.9984 |
| DeepSeek | `deepseek-v4-pro` | 1M | — | ✗ | ≈0.75 / ≈3.0 |
| Qwen | `qwen3.8-flash` | 1M | — | ✓ | **0.7471 / 2.2538** |
| Qwen | `qwen3.8-max` | 1M | — | ✗ | ≈0.75 / ≈3.0 |
| 智谱 | `glm-5.3-flash` | 1M | — | ✗ | ≈0.75 / ≈3.0 |
| 智谱 | `glm-5.2` | 1M | — | ✗ | ≈0.75 / ≈3.0 |
| 豆包 | `Doubao-Seed-2.1-Turbo` | 256K | 256K | ✗ | 2.2498 / 11.5001 |
| 豆包 | `Doubao-Seed-2.1-Pro` | 256K | 256K | ✗ | ≈2.25 / ≈11.5 |
| Kimi | `kimi-k3.1-pro` | 1M | — | ✗ | ≈0.75 / ≈3.0 |
| 混元 | `hy4-flash`（Hunyuan HY4 Flash） | 1M | — | ✗ | ≈0.75 / ≈3.0 |
| 小米 | `xiaomi/mimo-v2.5-pro`（Xiaomi MiMo v2.5 Pro） | 256K | 256K | ✗ | ≈0.75 / ≈3.0 |

- 倍率是对 `https://api.trustoken.cn/v1` 的测量值（解二元一次方程，prompt 带随机串避免缓存）；`≈` 表示与已测量模型同档（`/api/pricing` 的 `model_ratio` 同为 37.5）但没有单独测量值的条目。完整测量方法见 [docs/internals.md](./docs/internals.md)。
- 上下文 / 标签口径：真实上下文 >= 1,000,000 的模型 `limit.context` 统一写 `1,000,000`（magpie 前端只给 >=1M 画徽章，`1,048,576` 会被画成 `1.0M`）；不满 1M 的保留真实 `limit.context`，并用模型 tag 显示 K 值（`Math.round(context/1000)+"K"`）；已有 tag 会先剥离旧 K 片段，再合并成 `256K · 原tag`，放不下 16 字时优先紧凑 `256K·原tag`，仍超长则保留 K 并截断原 tag（不切开代理对）。`limit.output` 只在拿到上游真实值时才写，静态兜底不写猜测值；旧快照/旧配置里与真实值无法可靠区分的旧 output 保守保留，避免误删真实 `384000` 等值；动态目录里未知模型不写猜测的默认倍率。
- 换算：500,000 quota = 1 元；`qwen3.8-flash` 的输入约 ¥1.49 / 1M token、输出约 ¥4.51 / 1M token。
- 已下架、不列入模型表的历史 id：`hy3`、`hy4-preview`、`kimi/kimi-k3`（见 `src/catalog.mjs` 的 `UNAVAILABLE_MODEL_IDS`）。
- **公开 id 与上游真实 id**：`deepseek-v4.1-flash-1214` 是插件对外公开的模型 id（显示名 `DeepSeek V4.1 Flash 1214`，所有显示名都包含 id 的字母数字串，避免 magpie 前端把 raw id 小字外露）；上游 `/v1/models` 与转发请求仍用真实 id `deepseek-flash`（保留在 `apiId` / `api.id` 映射里，loader 自动把公开 id 改回上游 id）。magpie 传给 loader 的 `body.model` 可能是 `api.id`（`deepseek-flash`），回显判定前会经 `publicModelIdOf` 归一为公开 id；所有 2xx JSON / SSE 响应的 `model` 统一改写为请求的公开模型 id（含上游换模型），响应 `model` 与 `usage.jsonl` 的 served 一致、不露出原始标签。旧 id `deepseek-flash` 与 `deepseek-v4.1-flash` / `deepseek-v4.1-flash-1017` 仍作为请求别名兼容，但不列入模型表。
- **账号可用性过滤**：登录态（有账号 `accountToken`）时 best-effort 读取 `/api/token` 的 `model_limits`/`group`、`/api/user/self` 的 `group` 与 `/api/pricing` 的 `enable_groups`（`/api/pricing` 的 `data` 兼容数组与以模型名为键的对象，对象条目缺模型名时按键补回），按权限过滤 live 目录；拿不到这些字段（如纯 API Key 登录、接口失败）时不额外过滤，只信 `/v1/models` 与显式不可用字段；过滤结果为空回退原目录，不会返回空模型表。这些上游字段按 best-effort 解析：`/api/token` 列表项的 `key` 需与所用的 apiKey 明文一致（若被掩码则 token 级限制不生效）、`model_limits_enabled` / `model_limits` 的字段名与形状、`/api/user/self` 的 `group`（字符串或对象）、`/api/pricing` 的 `data` 形状与 `enable_groups` 是否为数组；任一字段缺失、类型不符或接口失败时该路过滤不生效。
- **最低消费模型是 `qwen3.8-flash`**：输入与 `deepseek-v4.1-flash-1214` 同价，输出便宜 25%，插件补每日任务时固定用它。
- 图片能力按声明写死：静态兜底里只有 `qwen3.8-flash` 标记为可收图，其余 `image: false`（动态目录里 `modalities.input` 含 image 时才为 true），绝不把图片发给没声明的模型。

## 登录与续期

登录入口恒定两条（0.3.12 起），无论本机有没有账号都固定显示，避免 magpie 按旧位置索引错配按钮：

1. **本机登录（读取 AiPy 会话）** —— 点一下就把本机 AiPy Pro 客户端里已登录的号导入 magpie；客户端停在一个已在 magpie 里的号上时会明确报错。
2. **手机号注册 / 登录（弹窗）** —— 插件起一个带 **AiPy 客户端 UA** 的受控浏览器窗口，打开官方 OAuth 授权页（同一标签页会把前端开关 `sessionStorage.layout` 置成 `false`，新号才走注册接口）；你在窗口里完成手机号 / 微信注册（滑块、短信都在网页里，插件不代解），插件回收 session cookie、在 node 里补签 OAuth code、换 `access_token` 并导入 magpie。打不开受控浏览器时回退为系统浏览器 + 剪贴板网址，并说明这种方式通常不会自动导入。

- 登录令牌失效时，余额读取降级到网关计费端点，并在卡片 `plan` 上标注「无法签到」；上游没有 refresh_token 端点，但网关 apiKey 永久有效。默认不把账号标成失效，除非打开 `mark-relogin`。
- 如果浏览器登录后地址栏出现 `aipy-pro://oauth?code=...`，把整段粘回 magpie 的输入框也能换 token。

## 额度

- 灵石余额 = `/api/user/self` 的 `quota ÷ 5000`。
- 账号接口正常时额外读 `/api/user/gift/records?status=valid`，把赠送灵石按到期时刻合并成「限时灵石（按到期）」+「灵石明细」：`amount` / `remaining` 是 quota（÷5000 才是灵石），`expires_at=0` 表示永久有效；`runsOutAt` / `runsOut` 指向最早到期的那一批。`used` 用 `used_quota ÷ (quota + used_quota)` 的累计消耗占比，钱包窗不再被宿主记成永远 100% 剩余。
- 赠送接口失败时退回普通「灵石」窗口，仍用 `self` 的余额与累计消耗，不把附加读取失败当成额度错误。
- 登录令牌失效时余额仍走网关计费口径（钱包 `balance` + `balanceText`），并在 `plan` 上标注「无法签到」。
- 换算：500,000 quota = 1 元；100 灵石 = 1 元。

## 签到与每日任务

- **默认关闭**：`package.json` 的 `magpie.autoCheckin` 为 `false`，插件选项 `auto-checkin` 默认关；关闭时 `auth.checkin` 直接返回 `outcome: "inactive"`，不发任何请求。
- **签到**：打开 `auto-checkin` 后，每天北京时间 08:00–22:00 执行 `POST /api/user/checkin`，基准 100 灵石，连续签到按阶梯加赠；请求串行排队，每次主动请求前加 800–2200ms 随机抖动。
- **每日任务**：`daily_ai_1`（完成 1 次 AI 任务，50 灵石）、`daily_ai_5`（完成 5 次，150 灵石）。
- **怎么补任务**（需同时打开 `auto-checkin` + `auto-daily-tasks`）：主路径是**纯 API 完整任务形态**（OpenAI/Python SDK 头组 + `aipy-task-id/depth` + `x-aipy-task-id/type` + 完整任务 prompt + `stream`/`include_usage`），模型固定最低价 `qwen3.8-flash`，任务间默认间隔 35 秒。没有 apiKey 或纯 API 全失败时，回退到本机 AiPy 客户端 `POST /api/aipy/createTask`（需客户端登录的是同一个号）。message 会写明预计消耗（每个任务约 1.8 万输入 + 最多 8,192 输出 token ≈ 5–6 灵石）。关闭时只领取 `claimable` 奖励，不补任务、不发付费请求。
- **人机验证自动完成**：上游对签到 / 领取每日任务奖励会返回 `verification_required`（腾讯 TCaptcha）。插件读取 `/api/status` 的 `verification` 配置，在后台无头 Chromium 里打开官方验证码并自动完成滑块拼图（点选题会直接换下一题直到出现滑块题），拿到 `ticket|randstr` 后放进 `X-Risk-Tcaptcha` 请求头把原请求重试一次。票据一次性，每个需要验证的请求各取一张；自动完成失败时如实返回 `outcome: "captcha"`，由 magpie 下一轮重试。后台浏览器与登录弹窗共用同一个启动器（本机 Chrome / Edge / Brave / Chromium 等）。
- **JS 反爬**：`/api/user/checkin/*`、`/api/user/daily_tasks/*` 前面有 521 JS 挑战；插件选项 `harvest-cookie`（默认关）打开时才允许 signin 遇 521 自动拉起无头 Chromium 取 `__jsl_clearance_s` cookie（只放内存、不落盘、single-flight）。
- **实名限制**：上游提示「请先绑定手机号」等实名要求时，插件不代绑，会在 message 里原样报告，绑定后下一轮自动继续。
- **独立脚本**：`node scripts/aipy-daily.mjs`（加 `--dry-run` 只看进度），适合 Windows 任务计划每天 08:05 跑一次（手动触发，不经过插件选项）。

### 插件选项

| key | 默认 | 作用 |
|---|---|---|
| `auto-checkin` | 关 | 打开才执行签到 + 领取可领奖励（遇人机验证自动在后台完成并重试）；关 = `inactive`、零请求 |
| `auto-daily-tasks` | 关 | 打开才补每日 AI 任务（付费请求，message 写预计消耗）；需同时开 `auto-checkin` |
| `harvest-cookie` | 关 | 打开才允许签到遇 521 JS 挑战时拉起无头浏览器取 cookie（single-flight） |
| `mark-relogin` | 关 | 开 = 登录令牌失效时返回 `signIn: "expired"`，让 magpie 标记需重新登录（会停用该号直到重登） |

## 安装与测试

```bash
magpie plugin add github:magpie-provider-Zey/magpie-trustoken-auth
```

仓库是私有的，本机 git 需要具备对应 GitHub 授权，例如先执行 `gh auth login`。装完在供应商列表里会多一行 **爱派 AiPy**，点登录后有两条入口：**本机登录（读取 AiPy 会话）** 或 **手机号注册 / 登录（弹窗）**。

```bash
node scripts/doctor.mjs              # 离线自检（只读、不发请求、不输出 token）
node scripts/doctor.mjs --json
node scripts/probe-live.mjs          # 经本机 3426 shim 的低频烟测（默认 trustoken/qwen3.8-flash，非流式 max_tokens=1）
node scripts/probe-live.mjs trustoken/deepseek-v4.1-flash-1214 stream
node scripts/probe-live.mjs --dry-run
node --test tests/*.test.mjs
node tests/error-classify.mjs
node scripts/check.mjs
node scripts/check-ua.mjs .
```

## 目录结构

```text
index.mjs               入口：钩子装配与本地补丁接入
src/catalog.mjs         模型目录单源、静态表、倍率、别名、不可用名单
src/chat.mjs            聊天转发
src/status.mjs          错误分类与响应改写
src/aipy-local.mjs      本机 AiPy 会话读取
src/aipy-remote.mjs     远端任务
src/aipy-task-template.mjs  每日任务完整形态模板
src/browser-login.mjs   受控浏览器登录
src/oauth.mjs           OAuth 授权页流程
src/jsl.mjs             521 JS 挑战 cookie（仅内存）
src/risk.mjs            人机验证自动完成（腾讯 TCaptcha 滑块拼图，后台无头浏览器）
src/pipeline/           回显修正（echo-model.mjs）与 SSE 规范（sse.mjs）
src/infra/              脱敏、续期单飞锁、请求闸门
src/hooks/              config / headers / loader / methods / models / refresh / usage / checkin
src/flags.mjs           默认安全的自动任务开关
tests/                  离线测试（含 error-classify.mjs）
scripts/                doctor / probe-live / check / check-ua / aipy-daily 等
docs/internals.md       协议与测量方法
```

## 已知限制

- 点「手机号注册 / 登录（弹窗）」没反应：插件起 Chrome/Edge 窗口打开官方授权页，窗口没起来时看报错（没装 Chromium 内核浏览器或调试端口被占）。一个 Chromium 内核浏览器都没有时，插件会把网址复制到剪贴板并用系统浏览器打开（`opened: false`），但这条路拿不到 cookie、不会自动导入。
- 签到返回 `inactive` 或 521：先看 `auto-checkin` 是否打开；遇 521 还需要 `harvest-cookie`（默认关）或换网络出口。
- 每日任务进度不动：确认同时打开了 `auto-checkin` + `auto-daily-tasks`；`qwen3.8-flash` 之外不要换模型（计数按完整任务形态）。静态图片仅 `qwen3.8-flash` 支持。
- 登录令牌失效但模型还能用：插件降级用网关计费显示余额并标注「无法签到」，默认不把账号标成失效（除非打开 `mark-relogin`）。
- 上游能力边界：静态目录对 `hy4-flash` / `kimi-k3.1-pro` 的上下文按 1M 统一口径，vision 取保守默认 `false`；模型能力里的 `efforts` / `variants` 只按 magpie 契约声明，不代表上游逐项支持；账号级过滤依赖 `/api/token` 的 `model_limits` / `group`（含列表 `key` 是否为明文）、`/api/user/self` 的 `group` 与 `/api/pricing` 的 `enable_groups` 字段，字段缺失、被掩码或类型不符时该路过滤不生效；自动任务默认关闭，打开后发出的任务为付费请求，实际计费与结算以账户账单为准。

## 许可与来源

MIT，见 [LICENSE](LICENSE)。来源与本地修改见 [NOTICE.md](NOTICE.md) 与 [PROVENANCE.md](PROVENANCE.md)，变更记录见 [CHANGELOG.md](CHANGELOG.md)。

参考源：`magpie-plugin-scaffold` 与 `magpie-magicrew-auth`（骨架与结构）、trustoken.cn 网页前端（端点与字段）、Trustoken 活动中心与 `/api/status`（灵石换算）。
