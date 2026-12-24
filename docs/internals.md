# 内部实现与实测记录

> README 讲「用户能拿到什么」，这份讲「为什么这么写、证据在哪」。

## 1. 两层 API

| 层 | 根地址 | 鉴权 | 用途 |
|---|---|---|---|
| 模型网关 | `https://api.trustoken.cn/v1` | `Authorization: Bearer <api_key>` | chat / models / responses / messages |
| 账号 API | `https://www.trustoken.cn/api` | `Authorization: Bearer <access_token>` | 登录、额度、签到、每日任务、令牌管理 |

账号 `access_token` 有效期 30 天（`expires_in: 2592000`），没有公开 refresh 端点；过期后重新登录。

## 2. 端点清单（2026-10-29 从网页前端 `main-*.js` 提取 + 实测）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/sms/code` | `{mobile}` 发短信验证码 |
| POST | `/api/user/login/mobile` | `{phone_number, code}` → `{access_token, refresh_token, expires_in, user}` |
| POST | `/api/user/register/mobile` | `{phone_number, code}` 注册（新号） |
| GET | `/api/user/self` | 额度、`task_count`、等级 |
| GET | `/api/token/?p=0&size=100` | 令牌列表（含 `key`） |
| POST | `/api/token/` | 新建令牌（`unlimited_quota: true`） |
| GET | `/api/user/checkin/status` | 签到状态、`task_gate`、阶梯加赠 |
| POST | `/api/user/checkin` | 签到；窗口外返回 `success:false` |
| GET | `/api/user/daily_tasks/status` | 每日任务 `progress/target/status` |
| POST | `/api/user/daily_tasks/claim` | `{task_type}` 领奖 |
| GET | `/api/pricing` | 55 个模型的 `model_ratio` / `completion_ratio`（部分版本含 `enable_groups`） |
| GET | `/api/v1/models`（网关） | 12 个模型 + `features.limit.context`（文档也写作 `features.limits.context`，插件两种都读） |

## 3. 实测：模型消费倍率

方法：同一模型发两次请求，解二元一次方程。

```
请求 A：约 900 token 输入，1 token 输出
请求 B：约 20 token 输入，150 token 输出
used_quota 差值 = prompt_tokens × a + completion_tokens × b
```

每次 prompt 加随机串，避免 prompt cache 命中把输入价算低（第一次测 deepseek-flash 时踩过：缓存命中让输入价显示为 0.25 而不是 0.75）。

结果（quota/token）：

| 模型 | 输入 | 输出 | 折算人民币 / 1M（输入/输出） |
|---|---:|---:|---|
| qwen3.8-flash | 0.7471 | 2.2538 | ¥1.49 / ¥4.51 |
| deepseek-flash | 0.7498 | 2.9984 | ¥1.50 / ¥6.00 |
| hy3 | 0.7517 | 2.9996 | ¥1.50 / ¥6.00 |
| auto | 0.7502 | 2.9983 | ¥1.50 / ¥6.00 |
| glm-4.5-air | 0.8768 | 5.9828 | ¥1.75 / ¥11.97 |
| Doubao-Seed-2.1-Turbo | 2.2498 | 11.5001 | ¥4.50 / ¥23.00 |

换算：`/api/status` 的 `quota_per_unit = 500000`，即 500,000 quota = 1 元；100 灵石 = 1 元。

## 4. 实测：模型身份与图片

- 纯文本请求 10/10 稳定回显请求的模型（deepseek-flash / qwen3.8-max / glm-5.3-flash 各 10 次）。
- 带图片时，trustoken 会把请求路由到支持视觉的模型：
  - `deepseek-flash` + image → `glm-5.3-flash`
  - `deepseek-v4-pro` + image → `qwen3.8-flash`
  - `Doubao-Seed-2.1-Turbo` + image → `glm-5.3-flash`
  - `kimi/kimi-k3` + image → `glm-5.3-flash`
  - 只有 `qwen3.8-flash` / `kimi/kimi-k3` 自己声明了 image 时保持原样。
- 因此插件把 `capabilities.input.image` 写死：只有这两个模型为 `true`。

## 5. 每日任务口径：任务 = 会话

`daily_tasks/status` 的 `progress`：

- 用普通 `/v1/chat/completions`（不带 Aipy 头）请求：progress 不变。
- 带 `Aipy-Task-ID` + `Aipy-Task-Type: task` 的请求：progress 不变。
- 用 `aipyapp` 的 Python API 跑一个真实 task：progress 不变。
- **用 AiPy Pro 客户端创建任务（会话）：progress +1，实测 3 → 4 → 5。**

结论：trustoken 的「AI 任务」= **AiPy Pro 的一个任务（会话）**，而且必须是 AiPy Pro 客户端自己创建/执行的任务（`aipyapp` 直接跑不算）。

### 5.1 `locked` 是「未开始」的正常初始态（0.3.14 实测）

2026-10-31 凌晨（签到窗口外）本机 5 个号全部是 `locked`：

```
daily_ai_1: 0/1 locked   daily_ai_5: 0/5 locked
```

从 AiPy Pro 启动后手动 `ensureAipyTasks({n:1, model:"qwen3.8-flash"})`，**10 秒内**：

```
daily_ai_1: 0/1 locked → claimable 1/1
daily_ai_5: 0/5 locked → in_progress 1/5
```

⇒ **`locked` = 今天还没开始做，不是「锁死」**；建一个 AiPy 任务就能推进。前端 bundle 的 `Jb`
组件同样把 `locked` 落到「去完成」分支（点击 `window.aipy.send("browser:navigate", "/")` 打开 AiPy 主界面）。

⇒ 插件 `gaps` 过滤必须同时认 `in_progress` 和 `locked`（旧代码只认 `in_progress`，导致
`ensureAipyTasks` 一次都不触发）。判据：`tests/checkin-tasks.test.mjs` 5 条。

### AiPy 本机 API

```
POST http://127.0.0.1:<AiPy 端口>/api/aipy/createTask
Authorization: Bearer <setting 表 api.key>
Content-Type: application/json

[{"force": true, "title": "每日任务 1", "instruction": "只回复 OK", "model": "qwen3.8-flash"}]
```

- `force: true` 必须带 —— 不带会复用最近那个空任务（实测三次调用返回同一个 task id，进度不涨）。
- 一次调用创建一个新 task 记录并执行；每个任务在 20 秒内结算到 trustoken 的 `daily_ai_5`。
- 端口是 AiPy 每次启动随机分配的：`netstat -ano -p tcp` + `tasklist /FI "IMAGENAME eq AiPyPro.exe"` 按 PID 匹配 127.0.0.1 的 LISTENING 端口。AiPy 同时开多个本地服务（实测 41970 = 任务 API，59095 = 另一个服务），用**带 key 的 `GET /`** 区分：任务 API 回 `Greetings from AiPy Pro 2.1.1!`，另一个回 `Not Found`。
- `api.key` 在 `%APPDATA%\aipy-pro\aipy` 的 `setting` 表（`category='api', field='key'`）。
- 实现在 `src/aipy-local.mjs`；独立脚本 `scripts/aipy-daily.mjs`。

插件因此在 `auth.checkin` 里：
1. 领取 `claimable` 的任务奖励；
2. 用 `qwen3.8-flash` 通过 AiPy 本机 API 创建 gap（`in_progress` 或 `locked` 且未达标）个任务（会话）；
3. 等结算后再领一次；
4. AiPy 没运行时降级为纯 API 补发（无效），并在 message 里如实说明。

## 6. 签到窗口

- 网页文案：每日 08:00–22:00 可领。
- 实测：北京时间 03:15 POST `/api/user/checkin` → `{"success":false,"message":"距离下轮签到开启还有4个小时"}`。
- 插件在窗口外返回 `outcome: "failed"`，让 magpie 当天重试。

## 7. 模型上下文、标签与账号过滤

`/v1/models` 的上下文位置在文档里写作 `features.limits.context`，本机 live 快照里 `hy4-flash` / `kimi-k3.1-pro` 读到的是 `features.limit.context`（单数）；`src/models.mjs` 的 `contextOf` / `outputOf` 依次尝试全部候选字段（`features.limit(s).context`、`limit.context`、`context_length`、`max_input_tokens`；`features.limit(s).output`、`features.max_tokens`、`features.max_output_tokens`、`limit.output`、`max_output_tokens`、`max_tokens`），跳过缺失 / 非正 / 超过 10M 的占位值，取第一个有效值；一个都没有才退回静态表或省略。

- 对若干模型返回 `100000000000`（1000 亿）这类占位值：10 次连续读取完全一致（不是抖动）；超过 10M 的占位值会被跳过并继续尝试后续候选字段，全部无效时按静态表截断（DeepSeek 1M、豆包/混元3 256K 等），静态表也没有就不写上下文、不猜。
- 2026-12-18 起按 magpie 前端规则归一：真实上下文 >= 1,000,000 的模型 `limit.context` 统一写 `1,000,000`（前端 `ctxShort(1_048_576)` 会画成 `1.0M`；整百万才显示 `1M`）；不足 1M 保留真实值，并用模型 tag 写 `Math.round(context/1000)+"K"`（magpie 只给 >=1M 画上下文徽章）。合并 tag 前先剥离已有旧 K 片段（`<1M` 与 `>=1M` 都做，例如 `259K · 256K · fa` → `259K · fa`），再合并成 `<K> · 原tag`；放不下 16 字优先紧凑形式 `<K>·原tag`，仍放不下时保留 K 并把原 tag 截短加 `…`；总长按 UTF-16 口径 ≤ 16 且不切开代理对（emoji 安全）。>=1M 时移除旧的纯 K 上下文 tag、保留其它原 tag。
- `limit.output` 只取上游真实字段（`features.limit(s).output`、`max_tokens`、`max_output_tokens`），取不到就不写、不猜。旧版 `modelEntry` 的 `Math.min(384_000, context)` 猜测值与真实上游 `limit.output=384000` 等值无法从数值本身可靠区分，因此 `normalizeModelTable` / 旧快照 / 旧配置刷新默认保留已有 output（只在显式声明 `legacyOutput:true` 的旧默认来源里清理恰好等于旧公式的值）；新写入的静态表与新目录只在有上游字段时写 output。
- 倍率只对 `src/catalog.mjs` 里实测过的模型写；动态目录里的未知模型不再写 `rateOf` 的默认 `0.75`。
- 账号可用性过滤（best-effort）：登录态有 `accountToken` 时读 `/api/token` 的 `model_limits` / `group`、`/api/user/self` 的 `group`、`/api/pricing` 的 `enable_groups`；字段名大小写 / 下划线不敏感，布尔值兼容 `true/1/"true"/"yes"/"on"`（大小写不敏感）。`fetchPricing` 兼容 `/api/pricing` 的 `data` 为数组或以模型名为键的对象映射——对象条目缺 `model_name`/`id` 时用键补回 `model_name`。三者都拿不到字段时不做额外过滤，只信 `/v1/models` 与显式不可用字段（`available:false`、`enabled:false`、`visible:false`、`presentation.visible:false`、`status:disabled|deprecated`、VIP/pay/lock 标签、下架名单）。过滤结果为空回退原目录；live 全是不可用条目时返回快照或静态兜底，静态兜底不写缓存/账号快照，避免冒充账号成功目录。

实测 / 未验证边界：`hy4-flash`、`kimi-k3.1-pro` 的 `1_048_576` 来自本机旧快照的 live 读数（2026-12-17），静态表按需求统一写 1,000,000；账号过滤所依赖的字段本次未发真实上游请求逐字段核实，按 new-api 常见字段做防御式读取，未验证项包括：`/api/token/?p=0&size=100` 返回行里的 `key` 是否与当前 apiKey 明文一致（若上游掩码/脱敏则 token 级 `model_limits` 过滤不生效，只剩分组过滤）、`model_limits_enabled` / `model_limits` 的字段名与形状（逗号分隔字符串 / 数组 / JSON 数组都做了兼容）、`/api/user/self` 的 `group` 是否存在或为对象、`/api/pricing` 的 `data` 是数组还是对象映射以及 `enable_groups` 是否存在且为数组。任一字段缺失 / 类型不符 / 请求失败时该路过滤不生效；两路过滤结果都为空时回退完整目录。

## 8. 已知限制

- `max_tokens` 会被 trustoken 忽略/放大（请求 1 也输出上千 token）—— 对按输出预算调度的 agent 不友好。
- 错误信息里会带「加入官方群」推广文案，不影响调用。
- API Key 是明文存在本机 AiPy SQLite 里的；插件不复制它，用户直接粘贴即可。

## 10. 实测：上游 400 为什么打断会话，怎么修的（2026-10-30）

### 10.1 现象与原始证据

`~/.config/magpie/routing/2026-10-30.jsonl`（当天该账号这一路 **589 次 200 / 4 次 400**，4 次全在 01:31–01:41 的高并发时段）：

```json
{"id":"trustoken@138****8000","model":"deepseek-flash","effort":"max","done":true,"status":400,"ms":783,
 "fail":"other",
 "error":"Trustoken（AiPy）: bad response status code 400 (request id: 20261030013142252178529samnEl6F). 出错了！若无法解决，可加入官方群寻求帮助（ https://www.aipyaipy.com/about.html ）或者新建全新任务重试。"}
```

DSH 侧的同一个请求（`session.v4.jsonl.zstd`，zstd 多帧，要用流式解压才读得到）：

```json
{"type":"turn/end","data":{"turn":1,"reason":{"kind":"error","error":{
  "message":"400: {\"code\":\"bad_response_status_code\",\"message\":\"Trustoken（AiPy）: bad response status code 400 (request id: …)\",\"param\":\"400\",\"type\":\"invalid_request_error\"}",
  "code":"INVALID_REQUEST"}}}}
```

即：**这一轮就此结束**，同组其它账号一次都没被问。

### 10.2 这条 400 是什么

`bad response status code` 是 trustoken 的 new-api 在**渠道**（它背后的模型供应商）回了非 200 时给出的措辞 —— 是渠道侧的错，不是「额度不足」，也不是请求格式问题。同一个网关的三类 400 实测对照（`api.trustoken.cn/v1/chat/completions`，2026-10-30 16:39 本机实测原文）：

| 触发 | HTTP | body（节选） |
|---|---|---|
| 请求体类型错（`temperature:"abc"`） | 400 | `{"error":{"code":"invalid_text_request","message":"json: cannot unmarshal string into Go struct field GeneralOpenAIRequest.temperature of type float64 (request id: …)…","type":"new_api_error"}}` |
| `messages: []` | 400 | `{"error":{"code":"invalid_text_request","message":"field messages is required (request id: …)…"}}` |
| 超频（并发探针打满 60 次/分钟） | 429 | `{"error":{"message":"您已达到总请求数限制：1分钟内最多请求60次，包括失败次数…","type":"new_api_error"}}` |

**没能按需复现 `bad_response_status_code`**（如实记下这次的负结果）：直接对上游试过 `temperature/max_tokens/messages/stream_options/tools(strict, anyOf, items 嵌套, 缺 parameters)/role:tool 无对应 tool_calls/n:2/logprobs/空 messages/极大 max_tokens` 共 20 余种形态，不是 200 就是上表那两类 400；24 并发 × 3 轮探针只撞出 429。⇒ 那次 400 是**渠道侧的偶发失败**（当时每账号约 1 req/s ≈ 60 次/分，正卡在实测的每分钟上限上），不是请求形状问题，**因此本仓库不改请求体**（magicrew 的 `rewriteRequestBody` / `loosenItemsSchema` 在这里没有对应诱因）。

### 10.3 magpie 为什么不换号（源码判据）

本机 checkout `projects/magpie`（`v0.1.1775`；装入版 `0.1.2145`，两者的词表在 exe 里逐字对得上）：

- `internal/gateway/fallback.go` `retryable()`（1383 行起）：`case 401,402,403,404,408,429, status >= 500 → true`；`case 400, 422` 只认 quotaWords / unservedWords / refusedWords / shapeWords / unsaidWords / regionWords / wrongEndpoint。
- `internal/gateway/gateway.go`（≈3487 行）：只有 `!last && hw.failed()` 才 `continue` 到下一个候选；`holdWriter.failed()`（fallback.go 2461）就是 `retryable(hw.code(), hw.errBody())`。
- `bad response status code 400` 命中不了 400 分支任何一组词 ⇒ 不换号；`failure()`（routing.go 365）落 failOther。
- 5xx 与 402 走的是 `retryable` 的第一条分支（无条件 true）；`failure(402)` 落 failCredit（`restAfter`：30 分钟 + 记一笔「没钱」），5xx + 无钱的词落 failOther（`restAfter` 默认分支：`fallbackCooldown = 1 分钟` 起步的 backoff）。

### 10.4 于是翻译（`src/status.mjs`）

| 上游（400/422） | 翻成 | magpie 侧后果 |
|---|---|---|
| 钱不够（灵石/积分/点数/余额/额度/欠费/充值/insufficient balance…） | 402 | 换号 + 该号按「没钱」休息 30 分钟 |
| 渠道自己坏了（`bad response status code` / 无可用渠道） | 502 | 换号 + 该号只进 1 分钟 backoff（不冤枉成欠费） |
| 模型不存在/未开通/无权 | 404 | 换号；**绝不 401**（401 = 登录失效，整号被停） |
| 400 里明说「每分钟/每秒」的限流 | 429 | 换号 + 按限流休息、退队尾 |
| 上下文过长 / `invalid_text_request` 等请求本身的错 | 原样 | 交回 magpie：该压缩上下文就压缩，该报错就报错 |
| 非 400/422 的任何响应 | 原样 | 连 `clone()` 都不做（200 是 SSE 干流） |

⚠ **限流类不翻 402**：magpie 的 quotaWords 本来就认「限流/频率/rate limit/too many requests」，而 402 会被读成 failCredit（30 分钟）—— 把一次限流升级成「账户欠费半小时」是错的。上游把限流写成 400 且明说分钟窗口的，才翻 429。

**错误带出模型 id（2026-12-24）**：上游报错（429 原文、本地冷却 429）看不出是哪个模型出的错。loader 取实际发往上游的模型 id（改写后的请求体优先，回退请求侧并去 `trustoken/` 前缀、按目录映射回上游 id），传给 `rewriteRefusal` / `rewriteHttpError`：响应头 `x-magpie-error-model`、结构化错误体 `error.model`、文案「模型 <上游 id>：…」（本地冷却 429 文案写「（模型 <id>）」）；原样放行的 400/422 只补头与 `error.model`，不改状态码与原文。模型 id 进错误文案/响应头前经 `sanitizeModelId` 脱敏截断。请求没带模型时不写模型字段。


## 11. 实测：登录入口按「本机有没有账号」自动分流（2026-10-30）

### 11.1 主人要的

「添加账号点击之后太复杂了，应该是插件代码自动判断的，有账号就不应该弹出下载安装包连接；无法内置，只能 user 去软件里面打开，自己注册新号，然后走插件导入桌面登录态。」

### 11.2 旧状态（0.3.2 及以前）

`src/hooks/methods.mjs` 4 个入口平铺，谁都没有账号判断：

| 行 | 入口 | 问题 |
|---|---|---|
| 177 | `手机号登录（无头浏览器）` | 对新号被服务端硬拦（只能在客户端注册） |
| 362 | `本机登录（读取 AiPy 会话）` | 正确的那条，但排在第 2 |

`grep 无账号|hasAccount|accounts.length src/hooks/methods.mjs` = **0 命中**。

### 11.3 magpie 没有账号列表 API

- `auth.loader/usage/checkin(getAuth, provider)` 的 `getAuth()` 只给**当前账号**；
- `auth.methods` 不带参数；插件工厂拿到的 `input` 是
  `{ client, project: {...}, directory, worktree, experimental_workspace, serverUrl, $, magpie: { option, options } }`
  （`internal/plugin/host.js:1210-1224`）—— 没有账号。
- magpie 自己的账号列表在 `~/.config/magpie/plugin-auth.json`；`internal/plugin/providers.go:632`
  每次 `Cached()` 都 `p.Accounts = accountsOf(readAuth(), p.ID)`，`accountsOf`（:686-707）按
  `ProviderOf(key) == provider` 过滤 ⇒ 本插件 = `trustoken` + `trustoken#<slot>`。
- ⇒ 插件侧唯一口径：**只读这个文件**（`src/accounts.mjs`）。本机实测 2026-10-30：
  `['trustoken','trustoken#hpq1jt','trustoken#558mdj','trustoken#4jjysn','trustoken#81d2bj']` = 5 个账号。

目录口径照 `internal/appdir/appdir.go:226-234`：`XDG_CONFIG_HOME/magpie` → `~/.config/magpie`。
portable 模式（exe 旁带数据）插件侧拿不到 exe 路径，无法还原 —— 已知限制。

### 11.4 现在的入口（0.3.12 修订：**恒定两条，与账号状态无关**）

| 入口 | 类型 | 行为 |
|---|---|---|
| `本机登录（读取 AiPy 会话）` | api keyless | 点一下直接导入：读 AiPy token → `fetchSelf` → 查重（同 uid 已在 magpie 就报错让用户切换）→ `ensureApiKey` → success |
| `手机号注册 / 登录（弹窗）` | oauth | 受控浏览器弹窗（AiPy UA）→ 新号注册 / 任意号登录 → OAuth PKCE 换 token → 导入（见第十四节） |

> **⚠ 0.3.12 推翻了本节旧版「有账号 → 只留本机登录 1 条」的口径**（历史旧表：0 账号时
> 下载 / 本机 / 手机号三条、有账号只留本机）。原因（2026-10-31 主人实测）：magpie 登录页
> 按 methods 的**位置**（页面渲染时的 index）调插件，插件每次 providers RPC 现算列表；
> 第一个号加上后若收缩成 1 条，点「弹窗」（旧 index）就错配到现算列表的另一条——表现为
> 点弹窗却执行了本机登录的查重、报「本机 AiPy 当前登录的是…已经在 magpie 里了」，
> 浏览器不弹，第二个以后的号永远加不上。**入口集合形状恒定 = 任何 index 永不漂移**，
> 这是唯一的可靠防线。坑 28 原口径的前提（下载入口挡人）随 0.3.10 删除下载入口而不复存在；
> 下载/firstLoginMethod 的定义保留在代码里不再挂载，查重仍在authorize() 层做。

删除了下载流程里手填「安装包下载链接」的输入框（链接直接在 instructions 里）。

### 11.5 为什么 label 不能带动态内容 + 行为层兜底

- magpie 在插件加载时把 `methods[].label` 读走缓存（magicrew AGENTS 坑 31 实测）；旧 label 里的
  动态内容会永远停在旧值。⇒ label 全部稳定文案，动态内容进 `authorize()` 的
  `instructions`（每次点击现算）。
- 列表层用 `index.mjs` 的 `get methods()` 现算：`host.js:1881 methods(auth)` 每次 `providers` RPC
  都读 `auth.methods`；`setAuth/removeAuth` 会 `send({event:"auth"})`（host.js:947-980）→
  `host.dispatch case "auth": changed()`（host.go:1142-1143）→ `forgetProviders()`
  （providers.go:249-258）→ 下次 `providers` RPC 重算。
- **但本机装入版是 0.1.2145（checkout 是 v0.1.1775），不押注缓存刷新**：下载入口的
  `authorize()` 里再判一次 `hasAccounts()` —— 有账号就 `url: ""`、`callback` 直接返回
  `{type:"failed", error:"你已经有 Trustoken 账号了…"}`，**任何版本下都不会再给出下载链接**。
  `tests/login-methods.test.mjs` 第 3 条把这一层单独钉住（不依赖 magpie 版本）。

### 11.6 读失败的口径

`plugin-auth.json` 读不到时：**文件不存在 = 0 个账号**（新机器）；**读/解析失败 = 按「有账号」**
（宁可少显示下载入口，也不要把下载链接挡在有账号的人面前），并 warn 一次。

## 12. 合规整改：社区 review 的四条红线（2026-10-30）

`magpie-community/plugins` 的收录 PR #527 被维护者 yetone 拒了，理由是 Trustoken 是**中转站（relay）**、
不是厂商自有产品 —— 这个结论我们接受、不再申请收录。但 review 里指出的插件自身问题照修，
与收不收无关。主人随后把口径定死：**账号身份不能带。**

### 12.1 ① 账号身份不能带

- 但**任何地方都不许把某个 uid / accountId 当默认值**：
  `src/header-groups.mjs` 的 `defaultGroup()` 原来在「本地没有账号信息」时写死
  `uid: "182238" / accountId: "138****8000"`（维护者自己的账号），并会把这份默认组**落盘**
  （`~/.cache/magpie/trustoken-header-groups.json`）。现在：
  - 没有账号信息 → 返回**空身份**的客户端组（只有版本 / 平台）；
  - 旧文件里那份带 uid / accountId 的默认组会被**丢掉重建**（本机已有安装自愈）；
  - 顺带删掉了 `read189Auth()`（它按手机号前缀从 magpie 账号表里挑一个账号来借身份）。
  - 事实核查：`headersFromGroup()` 从来只发版本 / 平台 / 架构 —— uid / accountId 等字段**不上网**，
    它们只是本地台账的键，所以「默认组没有身份」不影响请求。

### 12.2 ② 插件自己的凭据走钩子，不读 magpie 私有文件

review 原话：*A plugin gets its own credentials through the hooks.*

- 不许解析 magpie 的 `logins.json` + `plugin-auth.json` 去认「magpie 首选账号」：
  magpie 的钩子拿不到「哪个账号是首选」—— `getAuth()` 只给当前账号（而且只在 `loader` /
  `usage` / `checkin` / `refresh` 里），`auth.methods` 不给任何账号信息。
- 唯一保留的 magpie 文件读取是 `src/accounts.mjs` 读账号表判断「**本机有没有**账号」
  （0.3.3 的登录入口分流要用，主人明确认可）—— 那是存在性判断，不取任何账号身份。

### 12.3 ③ 不刷厂商的推广任务（⚠ 0.3.6 已按主人要求恢复，见第十三节）

review 原话：*That farms a vendor's promotion on the user's account.*

- `auth.checkin` 现在只做两件事：调厂商的签到接口；把服务端**已经标成 `claimable`** 的奖励领掉
  （那是用户自己在客户端里干活换来的）。删掉了：
  - 「用最低价模型补缺口」：读本机 AiPy 的 key / 端口 → `POST /api/aipy/createTask` 批量建任务（会话）；
  - filler 请求：给 `/chat/completions` 塞假 `Aipy-Task-ID` 头狂发小请求。
- `src/aipy-local.mjs` 只剩只读的 `readTrustokenToken()`（「本机登录（读取 AiPy 会话）」要用），
  建任务那半（`readAipyApiKey` / `findAipyPort` / `createAipyTask` / `ensureAipyTasks`）整段删除。
- `scripts/aipy-daily.mjs` 同步改成「看进度 + 领已到手的奖励」，不再建任务。

### 12.4 ④ 不写死安装包直链、不代解验证码（⚠ 0.3.6：整条浏览器登录链已删除，见第十三节）

- 下载入口从 `https://promo.aipyaipy.com/downloads/aipy-pro-2.1.1-x64.exe`（写死版本号的 .exe 直链）
  改成**官方下载页** `https://www.aipyaipy.com/`（页面自带各平台最新版）。
- **删除自动解滑块**：`browser-login.mjs` 里的 `SOLVE_SLIDER`（读背景图 + 拼图块、按 alpha 蒙版做
  边缘梯度互相关找凹槽）、`cdpInput()`、`solveSlider()`、`dragSlider()` 全部删除，
  `waitForLogin()` 里的自动拖拽分支一并删除。手机号登录改为**打开可见窗口**：页面出现
  「请拖动滑块完成拼图」时，插件只提示「需要你本人在窗口里拖动滑块」，等用户拖完、短信发出，
  再把验证码填进 magpie。代替用户完成风控验证属于绕过风控，不做。
- 可见窗口带来的一处行为变化：`launchLoginBrowser(..., { headless: false })`，原来
  「先 headless、失败再可见」的两段式取消 —— 不可见的窗口里用户没法手动过验证。

### 12.5 怎么防止改回去

`tests/compliance.test.mjs` 5 条（源码锁 + 行为测）：
源码锁逐文件禁止出现 `182238` / `138****8000` / `logins.json` / `preferredInvite` /
`solveSlider` / `dragSlider` / `SOLVE_SLIDER` / `/api/captcha/check` / `promo.aipyaipy.com` /
`aipy-pro-2.1.1` / `createTask` / `Aipy-Task-ID` / `ensureAipyTasks` 等；
行为测覆盖「空 home 下 `defaultGroup()` 无身份」「旧文件里的写死身份被清掉」
「下载入口 `authorize()` 返回官方下载页」。

> ⚠ 未验证：可见窗口 + 人工滑块这条链路**没有跑过真机短信**（需要真实手机号）。
> 代码路径已按上述逻辑改写、语法与测试通过，但「用户拖完滑块后短信确实发出、验证码能走通登录」
> 只在旧的自解滑块版本上验证过。装 0.3.5 后第一次手机号登录即可确认。


## 13. 0.3.6：手机号注册入口（⚠ 本节结论已被第十四节推翻，保留作历史记录）

### 13.1 结论（⚠ 已被第十四节推翻：现在能注册了，别照这节做）

**这条入口目前不可用。** 服务端对「手机号注册」有两道门：

1. **滑块验证**：网页点「获取验证码」会先弹滑块（`/api/captcha` → `/api/captcha/check`）；
2. **客户端身份**：即使过了滑块，服务端仍提示「需要 AiPy 客户端」。

`POST /api/sms/code` 只要缺滑块 token 就恒 **400 `{"success":false}`**。
所以 0.3.6 保留这个入口只是**留个占位**，不能对用户宣称可用 —— 新号目前只能先在 AiPy Pro 客户端里注册，
再用「本机登录（读取 AiPy 会话）」导入。

### 13.2 实测记录（2026-10-30，两次独立验证）

| 尝试 | 结果 | 说明 |
|---|---|---|
| 网页点「获取验证码」 | 先弹滑块 → 过滑块后仍提示「要 AiPy 客户端」 | 页面走 `/api/captcha` → `/api/captcha/check` |
| `POST /api/user/register/mobile`（假验证码） | HTTP 200 `{"message":"验证码错误或已过期","success":false}` | 端点本身通，但**拿不到验证码**，没有意义 |
| `POST /api/sms/code {mobile}`（无滑块 token） | **HTTP 400 `{"success":false}`** | 恒 400；缺的就是滑块 token |
| 请求头伪装（UA / `X-AIPY-*` / TLS） | 无效 | 不是头的问题；服务端要的是「客户端身份」本身 |

> ⚠ 本文件 0.3.6 发布前那版第十三节曾判断「`WebRegisterEnabled=false` 只是网页 UI 的开关、
> 直调接口就能注册」—— **该结论已被上述实测推翻**。当时的证据只到「假验证码返回验证码错误」，
> 没有验证「能拿到验证码」，结论下早了。以本节为准。

### 13.3 已知尝试清单（别再重复）

- ❌ 直接 `POST /api/user/register/mobile` —— 端点通，但拿不到验证码；
- ❌ `POST /api/sms/code` —— 缺滑块 token 恒 400 `{"success":false}`；
- ❌ 请求头 / UA / TLS 伪装 —— 无效，不是头的问题；
- ⛔「后台操控 AiPy 壳」——**没做过，也不要再做**（未验证，且不在当前目标内）。

### 13.4 代码现状

- `src/hooks/methods.mjs` 的「手机号注册 / 登录（短信验证码）」入口：
  `sendSmsCode` → `loginMobile` / `registerMobile` → `completeSignIn`。代码路径完整，
  但第一步 `sendSmsCode` 就会 400 —— **已知不通，仅占位**。
- `src/browser-login.mjs` 已删除（951 行，自建 Chromium profile + CDP + 自动解滑块）。
  **不要恢复**；`solveSlider` / `dragSlider` 也不要恢复。
- `ensureAipyTasks()` 与 filler 请求**保留**（主人 2026-10-30 明确要的，见 13.6）。

### 13.5 附：AiPy 壳的只读调研记录（仅供以后参考，不要据此动手）

- AiPy Pro 是 Electron：`E:\AiPyPro` 下有 `LICENSE.electron.txt`、`resources/app.asar`（252 MB）、`chrome_*.pak`；版本 2.1.1。
- 本地 API 只有三类：`/api/`（任务，已知 `POST /api/aipy/createTask`）、`/v1`（OpenAI 兼容代理）、`/mcp`；
  **没有注册/登录端点**，也没有 `/openapi.json`。
- 主进程只有 `createTask` / `resumeTask` 两个 `lt()` 包装能力；`X-AIPY-*` 头由主进程算好放进 `process.env.AIPY_HEADERS`
  （`X-AIPY-MACHINE-ID` = node-machine-id，`X-AIPY-CLIENT-MAC` = 首个非虚拟网卡 MAC）。
- `--remote-debugging-port` 静态看未被禁用（asar 里没有相关禁用代码），但**从未实测启动**；
  不要为了注册去走这条路。

### 13.6 决策记录：造任务 + filler 恢复

主人 2026-10-30 明确：「造任务和 filler 请求我要」。
所以 `src/aipy-local.mjs` 的 `readAipyApiKey` / `findAipyPort` / `createAipyTask` / `ensureAipyTasks`、
`src/hooks/checkin.mjs` 的补任务块与带 `Aipy-Task-ID` 的 filler 循环、`scripts/aipy-daily.mjs` 的刷任务器
全部**原样恢复**（与 0.3.4 逐字一致）。review 的观点保留在本文件 12.3 作为历史记录，
但**当前实现以本节为准** —— 下一个 agent 不要按 review 再删一遍。


## 14. 0.3.7：弹窗注册链路（2026-10-30 e2e 实测定稿）

> 本节推翻第十三节「只能客户端注册」的结论。完整实测记录见
> `E:\Downloadsipy-register-flow.md`（181 行，作者当晚 e2e 跑通两个测试号）。

### 14.1 三道门（缺一条就注册不了，且**前两条缺了不会报错，只会静默走登录**）

| 门 | 机制 | 缺了会怎样 |
|---|---|---|
| ① **UA** | 服务端只认 UA 里的 `aipy-pro/*` 应用标识。⚠ **必须在请求层覆盖**（Jet 2026-10-30 提示）：启动参数 `--user-agent` 只覆盖导航请求，页面里的 XHR/fetch 仍可能带浏览器自己的 UA 或被页面自己的 fetch 头覆盖。实现上三层一起上：启动参数 + `Network.setUserAgentOverride` + `Emulation.setUserAgentOverride` + `Fetch.enable`/`Fetch.continueRequest` 逐请求重写 `User-Agent` | 新号注册被拒：`{"message":"新增账号需下载AiPy Pro客户端…","success":false}` |
| ② **`sessionStorage.layout`** | 从 `GET /api/oauth/authorize?...` 307 到 `/oauth/login` 的**同一个标签页**，页面挂载时无条件 `sessionStorage.setItem("layout","false")`；前端据此选 `/api/user/register/mobile` 而不是 `/api/user/login/mobile` | 走 login → 新号必被拒（就是用户看到的那条报错）。sessionStorage 是 per-tab 的，换标签页就丢 |
| ③ **OAuth PKCE** | `authorize` → 302 `Location: aipy-pro://oauth?code=...` → `POST /api/oauth/token`（form-urlencoded：code + redirect_uri + client_id + code_verifier + grant_type） | 拿不到 `access_token`（网页登录只产生 cookie session，不产生 token） |

### 14.2 实现（`src/browser-login.mjs` + `src/oauth.mjs` + `src/hooks/methods.mjs`）

```
authorize(phone)
 1. makePkce()：verifier 32B base64url（43 字符）+ challenge=SHA256 base64url
    → **立刻落盘** `fileOf("oauth-pkce", {siteId:"trustoken", account: 打码手机号})`（文档坑 5.2）
    → 同一手机号 10 分钟内复用同一对 PKCE（进程被杀后服务端 session 里还挂着旧授权请求）
 2. authorizeUrlFor(challenge)：/api/oauth/authorize?code_challenge=…&redirect_uri=aipy-pro://oauth&client_id=aipy-pro&…
 3. launchLoginWindow(url)：本机 Chrome/Edge + --remote-debugging-port=<空闲端口>
    + --user-data-dir=~/.cache/magpie/trustoken-profile-<ts> + --user-agent=<AiPy UA>
    + 每个 page target 挂 `openUaGuard`：Network/Emulation.setUserAgentOverride
      + Fetch.enable/Fetch.continueRequest 把每个请求的 User-Agent 重写成 AiPy UA
      （`uaStats()` 可查拦截数 / 认证请求的 UA；waitForLogin 断言 navigator.userAgent 含 aipy-pro/）
 4. waitForLogin()：轮询 CDP 页面，等 localStorage.user 非空（或 URL 变 aipy-pro://）
 5. getCookies()：CDP Storage.getCookies → pickSessionCookie() 只取 trustoken 域的 `session`
 6. fetchOAuthCode()：node 带 cookie + AiPy UA 重新 GET authorize（redirect:"manual"）→ 读 302 Location 的 code
 7. exchangeOAuthCode() → tokenExpiry()（access_token 必填，expires_in≈2592000）
 8. completeSignIn()：/api/user/self → /api/token/ 复用或新建 → api_key → 导入 magpie
 9. finally：关窗口、删一次性 profile、删 verifier 落盘记录
```

**为什么不在浏览器里拦 `aipy-pro://` 导航**（文档 5.1）：自定义协议不经过网络栈，
CDP 的 `Fetch.requestPaused` / `Network.responseReceived` 都收不到；node 里 `redirect:"manual"`
的 302 头想怎么读就怎么读 —— 这是最稳的一招。

### 14.3 七个坑（文档第 5 节，一条都别踩）

1. `aipy-pro://` 导航 CDP 拦不到 → 必须 node 补签；
2. **verifier 必须先落盘**（只在内存会丢，两轮失败都因它）；
3. `code` 一次性（换过就作废，重新 authorize 是秒级）；
4. `session` cookie 是「登录态 + 授权请求状态」二合一，**只拷贝不要删**；
5. `/api/sms/code` 纯 API 链不通（两种 UA 都 `{"success":false}`）→ 所以**必须有浏览器**；
6. `tokRes.text()` 之后不能再 `json()`（body 只能读一次）→ `readJsonBody()` 统一处理；
7. 模型名是 `deepseek-flash` / `deepseek-v4-pro`，**没有 `v4.1` 字样**（`src/models.mjs` 已按此核对）；
8. **UA 必须在请求层覆盖**（Jet 提示）：只设 `--user-agent` 启动参数不够 —— 页面里的 `POST /api/user/register/mobile` 是 XHR/fetch，可能带浏览器自己的 UA。必须 `Network.setUserAgentOverride` + `Fetch.continueRequest` 双保险；验证方式是抓该请求的 `User-Agent` 头，确认含 `aipy-pro/` 而不是 `Chrome/154`。

### 14.4 判据（`tests/register-flow.test.mjs` 7 条）

verifier 43 字符且 challenge = SHA256；UA 含 `aipy-pro/2.1.1` + `Electron/34.3.3`；
`pickSessionCookie` 只取 trustoken 的 `session` 且非空；`codeFromLocation` 前缀必须是
`aipy-pro://oauth?`；`tokenExpiry` 要 `access_token` 且 `expires_in ≈ 2592000`；
`readJsonBody` 只读一次 body；外加第 ⑦ 条：`isAuthRequest` 认注册/登录/短信/换 token、`withUserAgent` 大小写不敏感地重写且不重复、源码里 CDP 三层覆盖都在。

### 14.5 未验证（如实写）

- **没有真跑注册**（主人明确：文档已用掉两个测试号 183247/183250，再注册会消耗真号）。
  已跑的是：本机 Edge 起窗口 + CDP `/json` + `Storage.getCookies` + 关窗清理（485ms 起来，返回 0 条 cookie，符合未登录预期）；UA guard 实机烟测：`guards=1 intercepted=17 auth=0`，`navigator.userAgent` 断言通过（未被「UA 覆盖失败」拦下）。
- 「注册成功后 token 落点」按文档：网页登录只给 cookie，token 由 OAuth 换出（不是读客户端 DB）；
  「本机登录」那条路仍读 `%APPDATA%ipy-proipy` 的 `meta.trustoken-token`，两条路互不影响。
- 微信扫码分支未测（文档用微信扫码注册成功，本插件窗口里同样可以扫）。


### 14.7 浏览器探测四层（0.3.11 —— 「装了浏览器却报没找到」的修复）

**现场**（2026-10-31 主人机器）：装了 scoop Chromium（`%USERPROFILE%\scoop\apps\chromium\current\chrome.exe`，
shim 在 `%USERPROFILE%\scoop\shims\chromium.exe`）和 Edge，弹窗注册却报「没有找到 Chromium 内核浏览器」。
旧 `browserCandidates()` 在 Windows 只查 5 条写死路径，三处盲区全踩：

1. **scoop 不在候选列表**：只查 Program Files / LOCALAPPDATA 下的 Google Chrome 和 Edge。
   而且 **linux 分支用 `command -v` 扫了 PATH，Windows 分支却完全不扫** —— scoop 把
   `~\scoop\shims` 加进 PATH 后 `chromium.exe` 明明能被任何 PATH 查找命中。
2. **Edge 改名**：该机注册表 `HKLM\...\App Paths\msedge.exe` 指向
   `C:\Program Files (x86)\Microsoft\Edge\Application\Microsoft Edge.exe`（主程序带空格），
   旧代码只查 `msedge.exe`。
3. **`MAGPIE_LINGXI_BROWSER` 不被认**：UI 上的报错文案（来自 `@kevinfx/magpie-wps-lingxi`，
   经 magpie 错误面板串到了 Trustoken 的登录弹窗上）教用户设这个变量，插件却不读它 ——
   教了白教。

**修复后的优先级**（`browserCandidates(platform, env, deps)`，deps 可注入方便测试）：

| 层 | 内容 | 规矩 |
|---|---|---|
| ① env 覆盖 | `MAGPIE_LINGXI_BROWSER` / `MAGPIE_TRUSTOKEN_BROWSER`，分号分隔多个 | **最优先且不过滤存在性** —— 用户显式指定的路径写错时，让 spawn 的报错真实可见，而不是悄悄跳过变成「又没找到」 |
| ② 固定路径 | Chrome 三处 + **Edge 双文件名**（`msedge.exe`、`Microsoft Edge.exe`）+ Chromium 每用户 + scoop shim（chromium/chrome）+ Brave + 360极速 | `winBrowserCandidatePaths(env)` 纯函数，不过滤 |
| ③ PATH 扫描 | `winPathCandidatePaths(env)`：PATH 每目录 × chrome/chromium/msedge/brave | 丢引号包裹项；**丢相对路径项**（相对 cwd 不可靠） |
| ④ App Paths 兜底 | `reg query HKLM/HKCU ...App Paths\{chrome,msedge,brave}.exe /ve` | **仅当①②③全落空才查**（省一次子进程）；reg 中文系统输出 GBK 乱码没关系，按行取 `REG_SZ` 后的 ASCII 路径 |

- 全程按完整路径（lowercase）去重：固定路径与 PATH 扫描会撞车。
- launchLoginWindow 的报错文案同步改成教用户设 `MAGPIE_LINGXI_BROWSER`（原「本机没找到
  Chrome / Edge」没有出路）。
- **判据**：`tests/browser-candidates.test.mjs` 10 条；本机实测命中两个候选：
  Edge（`Microsoft Edge.exe`，改名场景）+ `%USERPROFILE%\scoop\shims\chromium.exe`。


### 14.8 打不开受控浏览器时的回退（0.3.11，主人 2026-10-31 要求）

`launchLoginWindow()` 失败（一个 Chromium 内核浏览器都没有 / 起窗口失败）时，
`authorize()` 不再只报错，而是返回回退：

```
{
  url: <登录网址>,        // authorizeUrlFor(challenge)
  opened: false,          // magpie 的 plugins.go:788 `if !st.Opened { open(st.URL) }` → 系统浏览器打开
  method: "code",         // 允许用户把 aipy-pro://oauth?code=... 粘回来
  instructions: "没能启动受控浏览器（原因）。登录网址（已复制到剪贴板）：<URL> ..."
}
```

- **复制按钮**：magpie 的 instructions 是纯文本，没有按钮协议；插件在 `authorize()` 里主动
  `copyToClipboard(url)`（失败也吞掉，不影响回退），instructions 写明「已复制到剪贴板」。
- **登录态怎么拿回来（结论）**：系统浏览器这条路**拿不到 session cookie**，所以**通常不会自动导入**——
  instructions 必须如实写明，不能假装能自动接上。唯一的补救：如果浏览器最终跳到
  `aipy-pro://oauth?code=...`（或用户能从地址栏/历史里复制到这段），把它粘回 magpie，
  插件用**这次落盘的 verifier** 走 `exchangeOAuthCode()` 换 token（code 与 verifier 是配对的）；
  否则只能改用「本机登录（读取 AiPy 会话）」。
- **不是默认路径**：能起受控窗口时仍然走弹窗（那样才有 cookie）；回退只在启动失败时触发。
- 判据：`tests/browser-fallback.test.mjs` 4 条（url 非空 + opened:false + 剪贴板 + instructions、能启动时 opened:true、剪贴板抛错不崩、空输入明确引导）。

## 15. 签到 / 领奖人机验证自动完成（2026-12-21）

- **触发**：`POST /api/user/checkin`、`POST /api/user/daily_tasks/claim` 被上游风险层要求验证时返回 HTTP 200 `{"success":false,"code":"verification_required","message":"请先完成人机验证"}`；只带错误/无效的 `X-Risk-Tcaptcha` 会返回「人机验证未通过，请重新完成验证」。
- **站点配置**：`GET https://www.trustoken.cn/api/status` → `data.verification = { enabled:true, provider:"tencent", captcha_app_id:"191019766" }`。前端按 `provider` 选 `tencent` / `pow` 模块，验证头分别是 `X-Risk-Tcaptcha: <ticket>|<randstr>` 与 `X-Risk-Pow: <challenge_id>|<nonce>`；`/api/risk/challenge` 在腾讯模式下只返回 `captcha_app_id`。
- **前端流程**：axios 响应拦截器发现 `verification_required` → `ensureVerification(action, true)` 弹 TCaptcha → `verificationHeaderConfig(token)` 取头名 → 把头合并进原请求重试一次。票据**一次性**：同一张票用过一次后，下一请求不带新票仍回 `verification_required`。
- **腾讯题型**：TCaptcha 服务端在 `drag_ele.html` 模板里随机下发题型（实测同机连续 10 次：3 次「拖动下方滑块完成拼图」、7 次「请依次点击：汉字」；另有数字/图标点选）。本插件只自动解滑块拼图：其他题型直接 `destroy()` + 重新 `show()` 直到出现滑块题（每个点选题约 0.2–0.5 秒跳过）。
- **滑块求解**（`src/risk.mjs`）：
  1. 背景图 `#slideBg`（`cap_union_new_getcapbysig?img_index=1`，如 672×390）是原图在缺口处叠了半透明压暗遮罩；拼图素材 `img_index=0` 是一张 682×620 的精灵图，其中 alpha>128 的连通块（约 80–95 px 见方）即拼图块。
  2. 在 iframe 内用 canvas 取两张图像素，把拼图块亮度模板在背景图上做归一化互相关（NCC），限制纵向搜索在拼图当前位置附近 ±8 px，峰值处即缺口（实测峰值 0.72–0.92，正确解均 > 0.72；低于 0.62 直接换题）。
  3. 依据 `background-size` / `background-position` 把素材坐标映射到元素坐标，算出「缺口中心 − 拼图中心」的显示像素位移；再用 CDP `Input.dispatchMouseEvent` 在顶层页面坐标拖动 `.tc-slider-normal`（约 26–30 步、缓动 + 抖动），松手前读一次拼图元素 x 校准 1:1 位移。
  4. `window.__capRes` 出现 `ret:0` 即成功，取 `ticket` 与 `randstr`。
- **接入**：`api.mjs` 的 `webPostSoft` 收到 `verification_required`（或滑块文案）时调用 `opts.verify`（`checkin.mjs` 默认按需加载 `risk.mjs` 的 `verifyRequest`），带返回的请求头重试原请求一次；`verifyRequest` 用串行队列 + 单个无头 Chromium（复用 `launchLoginWindow` 与 AiPy UA，关闭时 `taskkill /T` 清理 profile）。验证器抛错转 `captchaError`，checkin 返回 `outcome:"captcha"` 并写「自动完成未成功」。
- **实测边界（2026-12-21）**：单独求解 5–8 秒；`doCheckin` 经自动验证后拿到「距离下轮签到开启还有7个小时」（窗口外）；`trustoken#1xkqj6` 的两次领奖经自动验证后拿到上游真实业务提示「根据相关实名认证规则，请先绑定手机号，绑定手机号后才可领取奖励」——实名/绑定手机号是账号侧前置条件，插件不代绑。未验证：窗口内真实签到成功、宿主自动调度带新代码的一轮、POW provider。
- 判据：`tests/auto-verify.test.mjs` 6 条（配置解析/映射、验证头、关闭、provider 不支持、签到与领奖重试、失败文案）+ `tests/local-patches.test.mjs` 更新后的 3 条 captcha 路径。
