## 0.4.11-local.20261224-error-model — 2026-12-24（错误响应带出模型 id）

上游报错时看不出是哪个模型出的错（429 原文不含模型名、本地冷却 429 也不带模型 id）。本轮让 429/404/400 等错误响应带出**实际发往上游的模型 id**：

- **`src/status.mjs`**：新增 `ERROR_MODEL_HEADER = "x-magpie-error-model"` 与 `sanitizeModelId`（去空白 + 脱敏 + 截断 120 字）。`classifyHttpError(status, text, headers, modelId)` 传入模型 id 时文案开头写「模型 <上游 id>：…」；不传时文案不变。`rewriteHttpError(res, modelId)` 改写后的错误响应头带 `x-magpie-error-model`、错误体带 `error.model`、`error.message` 带模型 id。`rewriteRefusal(res, modelId)` 对 400/422 语义翻译后的响应（→502/402/404/429）同样带头，原文是 JSON 且已有 `error` 对象时补 `error.model`（已有不覆盖）；原样放行的 400/422 在不传模型 id 时仍返回**同一个 Response 对象**（测试锁），传了模型 id 时只补头与 `error.model`，语义、状态码、原文不动。
- **`src/hooks/loader.mjs`**：`upstreamModelFor(hints, upstreamInit)` 取实际发往上游的模型 id（改写后的请求体优先，回退请求侧 hints 并去 `trustoken/` 等前缀、按目录映射回上游 id），传给 `rewriteRefusal` / `rewriteHttpError`；剩下的非 2xx（如原样放行的 400）由 `withErrorModelHeader` 只补 `x-magpie-error-model` 响应头、body 不动。本地冷却 429 `localCooldownResponse(retryAfterMs, model)` 文案写「（模型 <上游 id>）」并带 `error.model` 与 `x-magpie-error-model`；请求没有模型时不写模型。
- **测试**：`tests/error-policy.test.mjs` 新增 3 条（`classifyHttpError`/`rewriteHttpError` 文案、头、体带模型 id 与脱敏；loader 对上游 429/404/400→502/400 原样放行都带实际发往上游的 id 且公开 id 映射成 `deepseek-flash`；本地冷却 429 文案/头带模型名、无模型时不写）。`tests/engineering.test.mjs` 顶部一节断言改到本轮。`node --test` 203/203、`node tests/error-classify.mjs` 26/26、`node scripts/check.mjs`、`node scripts/doctor.mjs` 见本轮验证。
- **文档**：README 错误处理一条补「错误响应头带 `x-magpie-error-model`、错误体带 `error.model`、文案写明模型 id」；docs/internals.md 10.4 同步。`npm test` 会一起跑 `error-classify`。

未验证：未逐个实发真实上游错误响应复现 429/404/400 的模型 id 文案（上游对未知模型名回 200 回落，未拿到真实 404）；未在 magpie GUI 目检响应头；未重切 `plugin-patches` 补丁集。

## 0.4.11-local.20261221-gift-window — 2026-12-21（赠送灵石按到期 + 额度走势）

按 Zey 截图把 AiPy 的额度卡片改成参考 Bohrium 的「限时灵石（按到期）」结构，并修掉「剩余额度走势是一条直线 / Invalid Date」：

- **新增 `src/api.mjs`**：`fetchGiftSummary` / `fetchGiftRecords` 读 `/api/user/gift/summary` 与 `/api/user/gift/records`（`page` / `page_size` / `status=valid`），兼容 `data.data` 与 `data.items` 两种嵌套；记录里的 `amount` / `remaining` 单位是 **quota**（实测 `total_gift=6,071,829` 对应 `self.quota=6,071,829`，即 1214.37 灵石），不是灵石。
- **`src/hooks/usage.mjs`**：账号接口正常时并发读 `self` 与有效赠送记录，按 `expires_at` 合并成灵石包；有多批到期时窗口名 `限时灵石（按到期）`、`display` 给余额与累计消耗、`balanceText` 给「约剩 X 灵石；最早到期 YYYY-MM-DD（约 N）」，另加 `aside` 的 `灵石明细`（包数、合计、累计消耗、7 天内到期、最近到期、永久有效）。`used` 改为 `used_quota/(quota+used_quota)` 的累计占比，普通窗口有真实 share，宿主不再把它记成 100% 钱包直线；`expires_at=0` 归为永久有效，无到期包时退回普通「灵石」窗口。
- **降级**：赠送接口失败（521 / 网络 / 形状变化）只跳过明细，仍用 `self` 口径返回普通「灵石」窗口；登录令牌作废仍走网关计费钱包 `balance` + `balanceText`。
- **测试与文档**：`tests/quota-fallback.test.mjs` 新增赠送按到期合并、quota→灵石换算、永久包、分页、接口失败回退用例；`tests/engineering.test.mjs` 的 CHANGELOG 顶部检查同步本轮。`node --test` 200 条全过；`check.mjs` / `doctor.mjs` / `check-ua.mjs` 见本轮验证记录。

实测（真实上游 `magpie quota refresh trustoken`，2026-12-21）：账号 `186****8246` 显示 `限时灵石（按到期）`，`used:87.08`、`runsOut:1214.3658`、`runsOutAt:2027-11-17`、明细 `剩余 1 个灵石包 · 合计 1214.37 灵石 · 累计消耗 8185.63 灵石 · 最近到期 2027-11-17`；另一账号 `1113.53 灵石（累计消耗 1086.47）`，明细为永久灵石包。证明 quota→灵石换算与到期窗口已在安装副本生效。

未验证：未在 GUI 目检新窗口的进度条、`balanceText` 与 `灵石明细` 排版；未重放干净 0.4.11 副本的补丁集（本轮提交前会补）；未验证赠送接口在 521 JS 挑战下的 cookie 自动获取路径（降级路径已覆盖）。

## 0.4.11-local.20261221-captcha — 2026-12-21（签到 / 领奖遇人机验证自动完成）

上游对 `/api/user/checkin` 和 `/api/user/daily_tasks/claim` 增加了风险层验证：HTTP 200 `{ success:false, code:"verification_required", message:"请先完成人机验证" }`，前端弹腾讯 TCaptcha，完成后把 `ticket|randstr` 放进 `X-Risk-Tcaptcha` 请求头重试原请求。旧实现命中后只报 `outcome:"captcha"` 并提示手动完成，导致自动签到 / 领奖卡住。本轮按 Zey 要求改为自动完成验证：

- **新增 `src/risk.mjs`**：读取 `/api/status` 的 `verification` 配置（`provider:"tencent"`、`captcha_app_id`），在后台无头 Chromium（复用 `browser-login.mjs` 的启动器与 AiPy UA）里注入官方 TCaptcha SDK；题型由腾讯服务端决定，点选汉字 / 图标题直接关掉重开直到出现滑块拼图题；滑块拼图在画布里提取素材的拼图块 alpha 轮廓，用归一化互相关在背景图里找被半透明遮罩压暗的缺口，再按 iframe 与元素坐标换算拖拽距离，用 CDP 发带抖动的鼠标轨迹拖动滑块；拿到 `ret:0` 的 `ticket|randstr` 后返回请求头 `X-Risk-Tcaptcha`。验证队列串行（同一时间只起一个浏览器），失败不落盘、不在错误/日志里输出票据。
- **`src/api.mjs`**：`webCall` 支持额外请求头；`webPostSoft` 新增可选 `opts.verify`：遇到 `verification_required` 或滑块文案时调用验证器，带返回请求头把原请求重试一次；验证器抛错时转成 `captcha` 错误并在文案里写明「自动完成人机验证失败」；人机验证错误文案不再写「插件不会代解」。
- **`src/hooks/checkin.mjs`**：`doCheckin` / `claimDailyTask`（含 `settleDailyTasks` 轮询领奖）都传入验证器（默认按需加载 `risk.mjs`，单测可注入假验证器）；自动完成未成功时如实返回 `outcome:"captcha"`，由 magpie 下一轮（约 30 分钟）重试。`index.mjs` 的 `auto-checkin` 选项说明补充「遇人机验证后台自动完成并重试」。
- **测试与文档**：新增 `tests/auto-verify.test.mjs`（配置解析、路径→action、验证器成功/关闭/不支持 provider、签到自动验证重试、领奖自动验证重试、验证失败文案）；更新 `tests/local-patches.test.mjs` 三条旧「手动完成」断言。README / NOTICE / docs/internals.md 同步机制与限制。

实测（真实上游，2026-12-21）：`verifyRequest` 单独求解平均 5–8 秒（首个滑块题偶尔需重开）；`doCheckin` 带自动验证后返回上游真实业务结果「距离下轮签到开启还有7个小时」；`trustoken#1xkqj6` 账号的每日任务领取经自动验证后返回真实业务提示「根据相关实名认证规则，请先绑定手机号，绑定手机号后才可领取奖励」——该号在被要求绑定手机号前无法领奖，插件无法代绑，只在 message 里原样报告。离线测试 196 条全过，`check.mjs` 29/0、`doctor.mjs` 通过、`check-ua.mjs` 0 失败。

未验证：08:00–22:00 窗口内的真实签到成功路径（当时处于窗口外，验证后只拿到「窗口未开启」）；magpie 宿主自动调度实际带新代码的一轮（需同步安装副本并重载插件后等下一轮）；点选汉字 / 图标题型不做自动识别，仅重开换题。

## 0.4.11-local.20261221-wallet-text — 2026-12-21（钱包窗口文字改走 balanceText）

`auth.usage` 的钱包窗口只给 `balance`，宿主钱包卡片渲染 `balanceText` 而忽略 `display`，导致「累计消耗」和网关计费口径说明在卡片上看不到。`walletWindow()` 现在同时写入 `balanceText`（与 `display` 同文案），并补正常/降级路径断言；`node --test` 196/196、`check.mjs` exit 0。

## 0.4.11-local.20261218-context-tag — 2026-12-18（上下文 1M/K tag、真实 output、账号过滤、回显统一改写）

承接 2026-12-17 的公开 id 与回显修复（请求侧 json / SSE 回显至 `deepseek-v4.1-flash-1214`），本轮按 magpie 前端规则与账号可用性要求补齐模型目录和回显：

- **上下文与 tag**：`src/catalog.mjs` 新增 `normalizeContext` / `contextTagFor` / `mergeContextTag` / `clipModelTag`；真实上下文 >= 1,000,000 的模型 `limit.context` 统一写 `1,000,000`（前端显示 1M，不再把 1,048,576 画成 1.0M），`kimi-k3.1-pro` 静态值改为 1,000,000；< 1M 保留真实值并写模型 tag（`256K` / `259K` / `400K` / `116K` / `40K`）。合并 tag 前先剥离已有旧 K 片段（`<1M` 与 `>=1M` 都做，避免 `259K · 256K · fa`）；优先 `<K> · 原tag`，放不下 16 字时切紧凑 `<K>·原tag`，仍超长保留 K 并截断原 tag 加 `…`，截断按代理对安全（UTF-16 口径 <= 16）。`hy4-flash` 显示名改为 `Hunyuan HY4 Flash`、`xiaomi/mimo-v2.5-pro` 改为 `Xiaomi MiMo v2.5 Pro`（全部显示名包含 id 字母数字串）。
- **真实 output 与倍率**：`limit.output` 只读上游真实字段（`features.limit(s).output`、`max_tokens`、`max_output_tokens`），取不到就不写；`contextOf` / `outputOf` 依次尝试全部候选字段并跳过超过 10M 的占位值（不因第一个字段是占位值就放弃后续字段），同时兼容 `features.limit.context` 与 `features.limits.context`。旧版 `Math.min(384_000, context)` 猜测值与真实 `limit.output=384000` 无法从数值本身可靠区分：静态表与新目录只在有上游字段时写 output，旧快照/旧配置默认保留已有 output（只有显式声明 `legacyOutput:true` 的旧默认来源才清理旧公式值）。动态未知模型不再写猜的默认倍率。
- **账号可用性过滤**：`src/models.mjs` 增补 `available:false` / `enabled:false` / `visible:false` / `presentation.visible:false` / `status:disabled|deprecated` 等不可用判定；`makeModels` best-effort 读取 `/api/token` 的 `model_limits`、`/api/user/self` 的 `group` 与 `/api/pricing` 的 `enable_groups` 过滤 live 目录，字段名大小写/下划线不敏感，`/api/pricing` 对象型 `data` 缺 `model_name`/`id` 时按键补回模型名；字段拿不到时不额外过滤；过滤结果为空回退原目录；live 全不可用时走快照/静态兜底且不写缓存/账号快照（静态 12 不冒充账号成功目录）。
- **旧快照与旧配置刷新**：`normalizeModelTable` 重新过滤不可用/下架 id，并刷新 name/context/output/tag/rate；`src/hooks/config.mjs` 刷新已有 provider 的 models（移除旧上下文 K tag、纠正 1,048,576、补 256K tag、保留真实 prev.limit.output、base 的 capabilities/variants 不被旧 prev 覆盖），保留用户其他字段。
- **回显统一改写**：`src/pipeline/echo-model.mjs` 的 `servedEchoModelFor` 对所有 2xx 响应里的字符串 `model` 统一改写为请求的公开模型 id（槽位、别名、未知值与上游换模型都归一，不再透传）；JSON 与 SSE 两条路径一致，响应里没有 `model`（或不是字符串）时不凭空补，usage/served 一致。
- **测试与文档**：新增 `tests/context-tag.test.mjs`，更新 `tests/catalog-cache.test.mjs`、`tests/semantics.test.mjs`、`tests/echo-sse.test.mjs`、`tests/engineering.test.mjs`；README / NOTICE / docs/internals.md 同步 1M 与 K tag、真实 output、账号过滤、回显统一改写口径；`doctor` / `probe-live` 离线自检保持通过。

未验证：未 reload 运行中的插件宿主 / 网关，未发真实上游或 3426 请求；账号过滤所依赖的 `/api/token` 的 `model_limits`/`group`（含列表 `key` 是否为当前 apiKey 明文）、`/api/user/self` 的 `group`、`/api/pricing` 的 `enable_groups` 以及 `data` 是数组还是对象映射均未联网逐字段核实，缺失/类型不符/失败时该路过滤不生效；回显统一改写只在离线构造的 JSON / SSE Response 上验证，真实上游换模型响应的表现未实测。

## 0.4.11-local.20261217-echo — 2026-12-17（回显 / served 归一公开 id）

本轮修 magpie 传 api.id 时的回显漏改：magpie 传给插件 loader 的 body.model 是 api.id（`deepseek-flash`），不是公开模型 id；loader 的 `requestHints` 取到它后传给 `rewriteServedModelResponse`，`servedEchoModelFor` 在 `value === requestedModel` 时直接放行，于是上游回显 `deepseek-flash` 原样写进响应与 `usage.jsonl` 的 served，UI 显示橙色原始模型标签。

- **请求侧归一**：`src/catalog.mjs` 新增 `publicModelIdOf(id)`，按目录把公开 id / `MODEL_ALIASES` 别名 / 上游 `apiId` / 显示名 / 带 `trustoken/` 前缀的写法（大小写不敏感）归一为目录公开 id（如 `deepseek-flash` → `deepseek-v4.1-flash-1214`）；未知 id 原样返回。
- **loader / echo 边界**：`src/hooks/loader.mjs` 在回显判定前把 `hints.model` 经 `publicModelIdOf` 归一；`src/pipeline/echo-model.mjs` 的 `servedEchoModelFor` / `echoEquivalents` 也先归一再比对，等价回声（槽位名、别名、`apiId`、显示名、大小写、前缀）统一回写公开 id，JSON 与 SSE 两条路径同样生效；真正换模型（如请求 `deepseek-flash` 回 `qwen3.8-flash` / `deepseek-v4-pro`）与未知模型继续透传，不伪装成请求模型。
- **测试与文档**：`tests/echo-sse.test.mjs` 更新 apiId 请求下的等价回声断言，新增非流式与 SSE 流式回显为公开 id、槽位回声、真实换模型透传用例；`tests/catalog-cache.test.mjs` 新增 `publicModelIdOf` 归一用例（`node --test` 176 条 + `error-classify` 26 条全过，共 202）；README / NOTICE / 补丁集 reapply、manifest-snippet、SHA256SUMS 同步。

未验证：未 reload 运行中的插件宿主 / 网关，未发真实上游或 3426 请求；真实上游回显与 magpie 对 served 的读取只在离线构造的 Response / ReadableStream 上验证。

## 0.4.11-local.20261217-uid — 2026-12-17（公开模型 id 对齐显示名 / UI 打磨）

本轮只做模型 id 与 UI 显示名对齐，版本号仍保持 0.4.11（发版由主会话处理）。

- **公开模型 id**：`deepseek-flash` → `deepseek-v4.1-flash-1214`，显示名 `DeepSeek V4.1 Flash 1214`（显示名的字母数字串包含 id 的字母数字串，避免 magpie 前端 rawId 规则把原始 id 小字外露）。`src/catalog.mjs` 的 CATALOG 条目新增 `apiId: "deepseek-flash"`；`modelEntry` 输出顶层 `apiId` 与 `api: { id: "deepseek-flash" }`，上游真实请求 id 保留在映射里；上下文 1M、图片 false、倍率 0.7498 / 2.9984、reasoning/toolcall 与 efforts low/medium/high 等元数据保持原值。
- **目录与缓存**：`MODELS` / `RATES` / 静态兜底 / `mergeModels` live 目录只列公开新 id（live 返回旧 id 时经 `canonicalModelId` 归一、显示名按目录取）；旧快照读取时经 `normalizeModelTable` 归一；`rateOf` 支持旧 id 别名查询，`RATES` 表键同步为新 id。
- **请求与回显**：loader 在转发前把请求体里的公开 id / 别名（字符串或字节 body）映射回上游 `deepseek-flash`，Authorization、其它头与 signal 原样，旧 id `deepseek-flash` 请求不重序列化；回显 / SSE 规则改为按目录 id、显示名、apiId 与别名互认，上游回显 `deepseek-flash` 或带 `trustoken/` 前缀时改回请求的公开 id，未知模型仍透传。
- **测试与文档**：更新 `catalog-cache` / `semantics` / `echo-sse` / `engineering` / `remote-tasks` 断言并新增公开 id 映射、旧快照迁移、请求体映射、SSE 回显等用例（`node --test` 172 条 + `error-classify` 26 条全过，共 198）；README 模型表 / 说明、NOTICE、补丁集 reapply 与 manifest-snippet 同步。

未验证：未 reload 运行中的插件宿主 / 网关，未发真实上游或 3426 请求；上游 `/v1/models` 何时把 `deepseek-flash` 改名、真实回显与旧会话继续用旧 id 的宿主行为均为离线推断。

## 0.4.11-local.20261217 — 2026-12-17（本地打磨第二轮，未发 npm）

本轮按 marvis / bohr 工程质量档补齐 7 个维度；版本号仍保持 0.4.11（发版由主会话处理）。

- **P0 回显与 SSE**：新增 `src/pipeline/sse.mjs`、`src/pipeline/echo-model.mjs`。成功响应（JSON/SSE）只重写已知槽位名（auto/default/trustoken/aipy…）、已知别名或与请求等价的 `model` 回显，未知值透传；`reasoning_content` ↔ `reasoning` 双写；SSE 逐行跨 chunk 保留 LF/CRLF/空行、缺 `[DONE]` 补齐、见 `[DONE]` 停读上游、120 秒空闲超时；loader 接入且不整体缓冲。
- **P0 错误分类**：`src/status.mjs` 新增 `classifyHttpError` / `rewriteHttpError` / `isSignInExpiredEvidence`。401 仅在正文确有登录失效证据时带 `X-Magpie-Sign-In: expired`（模型级 401/403 不误停号）；403 拆风控 / 内容过滤 / 权限并给中文提示；402 额度、404 模型不可用、429 保留 `Retry-After` 并附中文、5xx 上游异常。
- **P0 脱敏**：新增 `src/infra/redact.mjs`（Bearer / cookie / access_token / refresh_token / api_key / sk- / Uayl / JWT）；应用到 ApiError、parseBody/webPostSoft、usage/checkin、oauth、aipy-local、methods 的错误文本与摘要。
- **P0 默认安全**：`package.json` `magpie.autoCheckin=false`；新增插件选项 `auto-checkin` / `auto-daily-tasks` / `harvest-cookie`（全部默认关）。关闭 `auto-checkin` 时 checkin 返回 `inactive` 零请求；`auto-daily-tasks` 关闭只领可领奖励、不补任务；开启补任务时 message 写明输入/输出 token 与预计灵石消耗。签到串行排队 + 800–2200ms 抖动；`harvestCookie` 加 single-flight 与开关。
- **P1 模型目录**：新增 `src/catalog.mjs` 作为 MODELS + RATES + 别名 + 不可用名单 + 能力的唯一事实源（`context.mjs` / `rates.mjs` / `models.mjs` 派生）；`modelEntry` 输出 `capabilities.efforts` 与 `variants`（low/medium/high）；`hooks/models.mjs` 加 10 分钟 TTL（上限 64）、并发 single-flight、失败不缓存、last-good 快照（store.mjs，仅模型元数据）与静态兜底。
- **P1 请求韧性**：新增 `src/infra/request-gate.mjs`（按账号冷却、429 Retry-After 封顶 30 分钟、剩余 >10 秒不空等、最小间隔+抖动、并发上限 4）并接入 loader；未输出前对 5xx/408/429 重试一次；新增 `src/infra/refresh-lock.mjs`，refresh 单飞 + 成功短时回放 + 失败不缓存，`LEAD_MS` 与 `REFRESH_LEAD_MS`（24h）统一；checkin 状态写失败写入 message 可见。
- **P1 工程**：README 同步 12 模型表 / 双入口 / 纯 API 补任务主路径 / 选项表 / 命令 / 已知限制；新增 `NOTICE.md`、`scripts/doctor.mjs`（离线只读安全摘要）、`scripts/probe-live.mjs`（经 3426 shim 的低频烟测）；补丁集覆盖 0.4.11 → 本轮全部本地改动。

验证（离线，Node v24.22.1）：`node --test tests/*.test.mjs` 与 `node tests/error-classify.mjs` 全过（详见补丁集 README 与 impl2 报告），`node scripts/check.mjs` / `check-ua.mjs` 失败 0；补丁重放在干净 0.4.11 副本 `git apply --check` + `reapply.ps1` 通过。

未验证：未 reload 运行中的插件 / 网关，未发真实上游或 3426 请求；上游 `model` 回显真实行为、`harvest-cookie` 默认关后的真实签到、`efforts`/`variants` 上游兼容性、真实计费数字均为离线推断。

## 0.4.11 — 2026-11-28

**fix(usage)：徽标直接写「无法签到」—— 钱包窗口的 `display` 界面根本不渲染**

- 实测：`/v1/magpie/quotas` 里能看到我们写的 `display`，但面板那一行渲染的是 magpie 自己拼的
  「灵石 剩余 32,002.84 灵石」——**钱包型窗口的 `display` 不进 UI**。也就是说 0.4.9/0.4.10 里
  「登录令牌已失效…」那句话写在 `display` 里，等于没写。
- 真正会被渲染的卖家字段只剩 `plan`：改成 `灵石制 · 无法签到`（健康号仍是 `灵石制`）。
- 测试断言同步（16 条）。

## 0.4.10 — 2026-11-28

**fix(usage)：令牌失效的账号在卡片上一眼看得出来；要不要「点此重新登录」按钮由开关决定**

- 0.4.9 把余额救回来了，但上线后主人指出：额度和正常号一模一样地显示，看不出这个号要重新登录。
- 现在登录令牌失效时，`plan` 徽标（账号行里最显眼的那一格）写成 `灵石制 · 登录已失效`，`display` 只留「网关计费口径（签到需重新登录）」，不重复。
- **默认不动账号状态**：官方「登录状态」写明，账号被标记后 magpie 在恢复前**不再往它发请求**；而 AiPy 的模型调用走永久 apiKey，令牌失效时其实一直是好的 —— 默认标记等于白丢一条通道。
- 新增插件选项 `mark-relogin`（供应商编辑器里，默认关）：开 = 登录失效的账号返回 `signIn: "expired"`，换回官方的「登录已失效，点此重新登录」按钮，代价是这个号在重新登录前不接请求；关 = 只标注、继续用。
- 新增 `src/flags.mjs`：布尔开关的唯一读取口，读不到 / 读抛错一律当关（绝不让读开关失败改账号状态）。
- 测试 +4（共 16 条在 `tests/quota-fallback.test.mjs`）：plan 标注、健康账号不挂红牌、开关开才 `signIn`、读开关失败当关。

## 0.4.9 — 2026-11-28

**fix(usage)：登录令牌失效时，余额改走网关计费；「暂时无法获取额度」不再骗人**

- 现场（主人截图）：5 个账号里 3 个卡片写「暂时无法获取额度：无权进行此操作，access token 无效」，另外 2 个正常显示灵石。
- 实测三件事：① 这 3 个号的登录 `access_token` 确实被上游作废（`POST /api/oauth/token` + `grant_type=refresh_token` 回 `invalid_grant`，**没有可续的东西**）；② 同一批号的模型网关 `apiKey` 全部还能用（`GET /v1/models` 5/5 = 200）；③ OpenAI 兼容计费端点认这把 `apiKey`。
- 换算口径（两个 `/api/user/self` 还活着的账号逐值对拍）：`/v1/dashboard/billing/subscription` 的 `hard_limit_usd` 是 `(剩余+已用) quota ÷ 500000`，`/v1/dashboard/billing/usage` 的 `total_usage` 是 `已用 quota ÷ 5000`（即已用灵石）⇒ **剩余灵石 = hard_limit_usd × 100 − total_usage**。实测 94 / 7347.3022 → 2052.70（self.quota 10,263,489）、96.5 / 7878.809 → 1771.19（self.quota 8,855,955），逐位相同。
- 现在的 usage 钩子三段：账号接口（权威、带 `used_quota`）→ 网关计费（`apiKey` 永久）→ 两者都断才报错。计费口径的卡片在 `display` 里写明「网关计费口径（登录令牌已失效，签到需重新登录）」，不假装一切正常。
- 定性也改了：`isAccountLoginDead()` 认得上游那句 `无权进行此操作，access token 无效`（HTTP 200 + `success:false`），文案从「暂时无法获取额度」改成「登录令牌已失效（模型调用不受影响）；签到与账号接口需要重新登录这个账号」——「暂时」会让人一直等，而真相是必须重登。
- 签到同理：登录令牌作废时第一步就失败，现在直接说「请重新登录这个账号后再签到」，不再把上游原话丢给用户。
- 新增 `tests/quota-fallback.test.mjs` 11 条：换算公式（两个真实账号的对拍值）、字段缺失必须抛、登录失效的判定与文案、以及 usage 的三段降级（正常 / 令牌作废 / 网络抖动 / 两条都断 / 无 token / API Key 登录）。

## 0.4.8 — 2026-11-24

- 修复当天已进入 stalled 冷却的账号在每次签到重试时仍等待 2 分钟任务结算，导致实际已签到却被宿主显示为超时失败。冷却分支只检查并领取当前可领的奖励，不再长轮询；首次补任务路径保持不变。
- 新增回归测试，验证冷却分支不等待，且检查时刚变为可领取的任务奖励仍会领取。

## 0.4.7 — 2026-11-20

**fix(refresh)：续期改看网关令牌的真实可用性，不再把 `expires = 1` 读成「登录失效」**

- 事故：5 个号全部显示「已退出登录 / 需要重新登录」，而令牌一直是好的（`/api/user/self` 200、`/v1/models` 200）。
- 机制：magpie 的 `staleAccess()`（宿主 host.js）对「没到期却被上游 401 拒掉」的 OAuth 账号会把 `plugin-auth.json` 里的 `expires` 写成 `1`，等下一个 refresh 续上；旧实现读到 1 直接抛 `signIn: "expired"` → 账号被标 lapsed → 每轮刷新重演，永久卡死。
- 实测确认上游能力：`POST /api/oauth/token` + `grant_type=refresh_token` 回 **401 unsupported_grant_type**（没有 refresh 端点）；`GET /api/token/` 显示模型网关那把 key 是 `expired_time: -1`、`unlimited_quota: true`（**永久令牌**）。
- 所以 refresh 现在做的是：`GET /v1/models` 探一次网关 → 200 就续 30 天（`{ expires }`，宿主按合并写回）；401/403 才抛 `signIn: "expired"`；网络错 / 5xx 抛普通错误（一次抖动不该把号打死）。
- 新增 `tests/refresh.test.mjs` 8 条：锁住「expires=1 + 网关 200 → 续期不抛」「401/403 → 失效」「网络错 → 不标失效」「只回 expires 一个字段」。

## 0.4.6 — 2026-11-05

**插件与供应商两处图标统一为同一张 256×256**

- 0.4.5 里两处虽然都是 AiPy 官方线条章鱼，但尺寸不同：供应商 256、卡片 128。同一张图在两个位置缩放后边缘清晰度不一致。
- 现在 `src/context.mjs` 的 `ICON` 与 `package.json` 的 `magpie.icon` 是**逐字节相同的** 256×256 data URI（38.5 KB），magpie 自己按需缩放。

## 0.4.5 — 2026-11-05

**图标换成 AiPy 官方应用图标（线条章鱼），两处一起换**

- 来源：本机 `E:\AiPyPro\AiPyPro.exe` 的图标资源（256×256 RGBA），即 AiPy 桌面端自己的应用图标——蓝渐变圆角底 + 白色线条章鱼。
- 之前：`package.json` 的 `magpie.icon` 是 Trustoken 官网的 `tt` 像素字标，`src/context.mjs` 的 `ICON`（供应商行用）还是手画的占位 SVG（深灰圆角方块 + 蓝色叶子 + 黑点）。
- 现在两处指向同一张：供应商 256×256（38.5 KB），卡片 128×128（15.1 KB）。
- 不用网页 logo：`aipyaipy.com` 的 `/image/logo.webp` 是 3D 彩色章鱼（1024×870 横版），`/image/aipy-logo.avif` 是带文字的横版线条标；exe 图标才是方形、无文字、36px 下仍可辨的那一张。

## 0.4.4 — 2026-11-05

**图标填充色提亮**

Trustoken 官方 SVG 是 `fill="#000"` + `stroke="white"`；深色主题下只有白描边看得见，主体是黑的。现在把填充提到 `#e5e7eb`，描边保留。
## 0.4.3 — 2026-11-05

**卡片图标换成 Trustoken 官方图；`magpie.summary` 补上（按语言的对象）**

- 图标原来是手绘的 128×128 圆角方块（深灰底板 + 抽象叶子），放进 magpie 的 36×36 圆角格子后
  是「圆角里套圆角」，看着像占位图；现换成 `trustoken.cn` 的官方 SVG（1.5 KB），圆形主体、
  透明背景，内嵌为 data URI。
- `magpie.summary` 新增 `{"zh": …, "en": …}`（140 B / 122 B，上限 300）。`ownSummary`
  读 `map[string]string`，之前没有这个字段，卡片上没有任何一句话。

## 0.4.2 — 2026-11-04

**出站 UA 全部换成官方客户端 UA（同步脚手架 0.3.10 的坑表第 38 条）**

- 上游网关按 `<product>/<version>` 形态识别「第三方客户端」，命中即回
  `403 {"error_code":"TM.00000001","error_msg":"网络繁忙，请稍后重试"}`；而 magpie 给插件宿主
  的 UA 固定是 `magpie/<version>`，插件不显式覆盖就原样透传，同样命中
- 本仓库所有打上游的出站点改为显式带**官方客户端** UA；不再出现 `<包名>/<版本号>`、
  `node`、`Bun/…` 或截断的 Mozilla
- 新增 `scripts/check-ua.mjs`（`npm run check:ua`，0 = 合规）、`AGENTS.md` 坑表第 35 条、
  `CHECKLIST.md` 的 UA 勾选项

## 0.4.1 — 2026-11-04

- **fix(checkin)：补完任务要等结算，等到可领取就领，不再 30 秒判死。** 任务完成是异步结算（实测 12–20 秒常见，慢的更久），旧代码等 30 秒就判「没进展」并把当天封死 —— 晚到账的奖励没人领。新增 `settleDailyTasks()`：按结算节奏轮询（12 秒一次，最多 2 分钟），一看到 `claimable` 立刻领、逐项领，本轮到点没等满也不丢 —— 当天记录「已补过」，下一次签到继续等并连同 ② 一起领。
  - `stalled` 语义修正：只表示「今天不再重复发任务」，**不再跳过领奖**；每次签到仍会等结算并领取。
  - 顺便把 API UA 统一成 AiPy 客户端 UA（实测签到 / 任务状态接口对 UA 不敏感，三种 UA 返回一致；统一只为风控收紧时有正确身份）。
- 测试：`checkin-tasks` 增至 12 条（新增结算慢/超时/不重复领 3 条），全套 80 条通过。

## 0.4.0 — 2026-11-04

- **feat(checkin)：每日任务脱离 AiPy 客户端，纯 API 直接完成并领奖。** 抓包 AiPy Pro 2.1.1 真实任务请求 + 十余组对照实验定位计数口径：服务端只认**完整任务形态**的 `/chat/completions` 请求 —— OpenAI/Python SDK 头组 + `aipy-task-id`/`aipy-task-depth` + **`x-aipy-task-id`（不带版本号）+ `x-aipy-task-type`** + 完整任务 prompt（system 约 3.5 万字符）+ `stream` + `stream_options.include_usage`；简化头、简化 body、只带 `Aipy-Task-ID` 的旧 filler 均不计数。新增 `src/aipy-remote.mjs`（完整形态重放）与 `src/aipy-task-template.mjs`（抓包提取、已脱敏）。
  - 计数节奏：10 秒连发会漏计，35–40 秒间隔稳定每次 +1（`TASK_INTERVAL_MS = 35s`）。
  - 实测：189****8051 从 locked 0/5 补到 5/5，`daily_ai_1`、`daily_ai_5` 奖励均成功领取（0.5 + 1.5 灵石）。
  - 本机 `ensureAipyTasks` 与 `chatOnce` filler **保留**为回退（无 apiKey 或纯 API 全失败时），回退前新增 `readAipyProfile()` 账号比对：AiPy 客户端登录的不是本号就不建（否则任务全记到客户端那个号上 —— 今天 4 个号各空建 5 个的事故根因）。
  - 新增当日 stalled 冷却（`plugin-store-aipy-daily-trustoken__<uid>.json`）：补了任务但服务端一格没动，当天不再自动补，不再每次签到空发 5 个。
- 测试：`tests/remote-tasks.test.mjs` 6 条（请求形态锁）+ `checkin-tasks` 增至 9 条；全套 77 条通过。

## 0.3.23 — 2026-10-31

- fix(CI)：npm job 的「已发布则跳过」守卫加**竞态处理**。0.3.22 的 release 跑红了：`release.mjs` 先发完，npm 登记有延迟，workflow 里 `npm view` 仍 404 → 去 publish 撞上 `E409 Cannot publish over previously staged version "0.3.22"`。
  - 发布前 `npm view` 轮询 12×5s 等登记生效；
  - publish 失败后再复查一次 `npm view`，若版本已出现（并发/延迟竞态）→ 打印 `race: … skipping` 并 `exit 0`，workflow 保持绿；真失败才非 0。

## 0.3.22 — 2026-10-31

- fix(CI)：release workflow 的 **npm job 也按 tag 检出**（`ref: ${{ inputs.tag || github.ref }}`）。此前 `workflow_dispatch` 重跑旧 tag 时，npm job 检出的是默认分支，导致「跳过已发布版本」的守卫看错版本（实测把 main 的 0.3.21 当成新版本发了出去）。
- 0.3.21 已带「npm 版本已存在则跳过」守卫：`release.mjs` 实测打印「npm … 跳过：… 已经发布过」并继续。

## 0.3.21 — 2026-10-31

- **release workflow 的 npm job 加「已发布则跳过」守卫**：先 `npm view <pkg>@<version> version`，存在就 `already published …, skipping` + `exit 0`（workflow 保持绿）；不存在才 `npm publish`。没配 `NPM_TOKEN` 时用 `::warning::` + Step Summary 显著提示（不再静默绿）。
- `scripts/release.mjs` 同步加守卫：本地手工发布时版本已存在 → 打印「跳过：已发布过」并继续第 7 步验证，不再红字失败。

## 0.3.20 — 2026-10-31

- **依赖键与显示名分家**（主人 + Lead 2026-10-31 定稿）：
  - `package.json.name` = **`magpie-trustoken-auth`**（ASCII slug）—— bun 的依赖键必须是 ASCII：实测 `bun update "爱派AiPy"` / `"讯飞Loomy"` 都报 `unrecognised dependency format`（`bun install` 能吃中文键，但 magpie 的 `reinstall()` 走 `bun update <key>`）。
  - `magpie.name` = **`爱派 AiPy`**（显示名；magpie 卡片标题读它）。
  - provider `name` 保持 **`爱派 AiPy`**。
  - 删除 `publish-npm.mjs` / `scripts/publish-npm.mjs` 与 `publish:npm` 脚本：`name` 已是 npm 包名，发布无需换名。

## 0.3.18 — 2026-10-31

- **修复：带空格的显示名把 bun 依赖键弄坏，`magpie plugin update` 直接报 `unrecognised dependency format: 爱派AiPy Trustoken`**。
  根因：git 源安装时 bun 用 `package.json.name` 当依赖键（`~/.config/magpie/plugins/package.json` + `bun.lock`），而 0.3.16/0.3.17 把 `name` 改成了带空格的显示名。
  修复：**`package.json.name` 回到 npm 合法名 `magpie-trustoken-auth`（无空格）**，显示名只由 `magpie.name` 提供（magpie 的插件行读它，#3608）；`PROVIDER_NAME` 仍是 `爱派 AiPy`。删掉 0.3.16 引入的 `publish-npm.mjs`（不再需要换名发布）。
- 本机数据修复：`~/.config/magpie/plugins/package.json` 与 `bun.lock` 的依赖键改回 `magpie-trustoken-auth`，`node_modules/爱派AiPy Trustoken` 目录改名，`bun install --offline` 校验通过。

## 0.3.17 — 2026-10-31

- **显示名更正为 `爱派 AiPy`**（主人 2026-10-31 定稿：中文「爱派」与英文「AiPy」之间要有空格）。0.3.16 的 `爱派AiPy Trustoken` 作废。
  - `package.json.name` / `magpie.name` / `src/context.mjs PROVIDER_NAME` / `registry-entry.json` / README / MAINTENANCE / project.json 同步。
  - npm 包名仍是 `magpie-trustoken-auth`（`publish-npm.mjs` 不变）。

## 0.3.16 — 2026-10-31

- **显示名改成「中文 + 官方英文」**：`package.json.name` 与 `magpie.name`、provider `name` 统一为 **`爱派AiPy Trustoken`**。
  - 官方依据：AiPy 官网 `https://www.aipyaipy.com/` 的 `<title>爱派AiPy - 超级AI办工智能体工厂，AiPy Pro智能桌面助手` → 中文名「爱派AiPy」、英文照抄 `AiPy`；Trustoken 官网 `https://www.trustoken.cn/` 只有 `Trustoken CN` 与「Trustoken - AI大模型Token管理和分发平台」，**没有官方中文名**，英文照抄 `Trustoken`。
  - 不再直接显示 npm 包名（之前卡片标题是 `magpie-token-auth` 那种）。
- npm 包名保持不变（`magpie-trustoken-auth`，已装用户照旧收更新）：新增根目录 `publish-npm.mjs`（`PUBLISH_AS = "magpie-trustoken-auth"`）与 `npm run publish:npm`，发布时临时换名、发布后还原；`scripts/publish-npm.mjs` 是给 `release.yml` 的入口。
- 改了 `src/context.mjs` 的 `PROVIDER_NAME`、`registry-entry.json` 的 `name`、`README` / `MAINTENANCE` / `project.json` 的显示名。

## 0.3.15 — 2026-10-31

- chore(release): 0.3.14 卡在 npm staged 状态（`npm publish` 报 `Cannot publish over previously staged version "0.3.14"`，`npm stage list` 查不到可批准条目），**同代码重发 0.3.15** —— 与 0.3.3 → 0.3.4 的处理方式一致。功能内容与 0.3.14 相同（`locked` 纳入每日任务 gaps）。

## 0.3.14 — 2026-10-31

- **修复：每日任务补任务逻辑从不触发——`locked` 状态被漏掉**。`src/hooks/checkin.mjs` 的 `gaps` 过滤只认 `in_progress`，但服务端把「未开始」的每日任务标成 `locked`（本机 5 个号实测全是 `daily_ai_1: 0/1 locked`、`daily_ai_5: 0/5 locked`）→ `gaps` 永远为空 → `ensureAipyTasks` 一次都不调用。修复：`taskGaps()` 同时认 `in_progress` 和 `locked`，等待循环同步改。
- 实测（2026-10-31 02:47，AiPy Pro 2.1.1，端口 41970）：手动 `ensureAipyTasks({n:1})` 建 1 个任务，10 秒内 `daily_ai_1` 0/1 locked → **claimable 1/1**、`daily_ai_5` 0/5 locked → **in_progress 1/5**。⇒ `locked` = 未开始，不是锁死；建任务确实推进 progress。
- test: 新增 `tests/checkin-tasks.test.mjs` 5 条（locked 算 gap / in_progress 算 gap / claimable·claimed·已达标不算 / 空输入 / 源码锁两处都走 taskGaps）。

## 0.3.13 — 2026-10-31

- fix(test/CI): `tests/compliance.test.mjs` 的 `withHome` 补设 `HOME` —— ubuntu CI 上 `os.homedir()` 读的是 `HOME` 而不是 `USERPROFILE`，导致测试②把「旧版本写死身份」的文件写进临时目录、`defaultGroup()` 却去读真实的 `/home/runner/.cache/magpie`，断言 `expected '' actual '182238'`。这是 0.3.10 起 main 的 `rules` 一直红的原因（本机 Windows 不受影响，所以一直没发现）。
- 说明：0.3.12 的 npm 包与 tag 已发布，但 GitHub Release 因上述 CI 失败没有生成；0.3.13 是修好发布门禁后的正式版本，内容与 0.3.12 相同（仅测试修复）。

## 0.3.12 — 2026-10-31

- **修复：第一个号之后再也加不上号（点弹窗却报「本机 AiPy 当前登录的是…已经在 magpie 里了」，浏览器不弹）** —— 根因是**入口集合收缩导致 magpie 位置索引漂移**：旧口径（坑 28）「有账号 → 只留本机登录 1 条」，而 magpie 的登录页按 methods 的**位置**调插件（页面渲染时的 index）、插件每次 providers RPC 现算列表。第一个号加上后列表收缩成 1 条，用户点「弹窗」按钮（旧 index）就错配到现算列表的另一条——实测执行了本机登录的查重、读到 AiPy 客户端还登录着的第一个号、报「这个号已经在 magpie 里了」，浏览器根本不弹。**修订口径：入口集合恒定两条（本机登录 + 弹窗注册），与账号状态无关** —— 形状恒定 = 任何 index 永不漂移；这也是下载入口删除后坑 28 口径的必然结果（它防的「下载挡人」前提已不存在）。查重仍在本机登录 authorize() 里做，行为不变。
- test: `tests/login-methods.test.mjs` 测试 1 改为锁「0 账号和有账号输出完全一致（形状恒定）」；其余 3 条不动（本机登录 index 0 未变）。

## 0.3.11 — 2026-10-31

- **修复：弹窗注册报「没找到 Chromium 内核浏览器」，但机器上明明装了浏览器** —— 旧的 `browserCandidates()` 在 Windows 只查 5 条写死路径（Program Files / LOCALAPPDATA 下的 Chrome、Edge 的 `msedge.exe`），三处盲区全踩：① scoop 安装的 Chromium（`%USERPROFILE%\scoop\shims\chromium.exe`，且 scoop 会把 shims 加进 PATH，Windows 分支却完全不扫 PATH —— linux 分支用 `command -v` 扫了，Windows 漏了）；② 本机 Edge 主程序叫 `Microsoft Edge.exe` 而不是 `msedge.exe`（注册表 `App Paths\msedge.exe` 证实）；③ 用户照 magpie 生态文案设的 `MAGPIE_LINGXI_BROWSER` 环境变量插件根本不认。现在按优先级：**env 覆盖（`MAGPIE_LINGXI_BROWSER` / `MAGPIE_TRUSTOKEN_BROWSER`，分号分隔、不过滤存在性）→ 固定路径（Edge 双文件名 + scoop shim + Chromium 每用户 + Brave/360极速）→ Windows PATH 扫描 → 注册表 App Paths 兜底**。本机实测命中 Edge（改名）与 scoop Chromium 两个候选。
- test: 新增 `tests/browser-candidates.test.mjs` 10 条（env 覆盖三态、Edge 双名、PATH 扫描含引号/相对路径丢弃、App Paths 兜底触发与跳过、去重、本机 scoop 回归锁）。
- 报错文案与生态统一：找不到浏览器时教用户设 `MAGPIE_LINGXI_BROWSER`（原「本机没找到 Chrome / Edge」对用户没有出路）。
- **fix（回退）：打不开受控浏览器时给用户一条自己走的路**（主人 2026-10-31 要求）：`launchLoginWindow()` 失败（含一个浏览器都没找到）时，`authorize()` 返回 `{ url: <登录网址>, opened: false, method: "code" }` —— magpie 会按 `plugins.go:788` 用系统浏览器打开；同时把网址**复制到剪贴板**，instructions 里写明「网址已复制」。回退**不是默认路径**：能起窗口时仍走弹窗注册（那样才拿得到 session cookie）。
  登录态回收：系统浏览器拿不到 cookie，**通常不会自动导入** —— instructions 如实写明；若浏览器最终跳到 `aipy-pro://oauth?code=...`，用户可把整段粘回来，插件用这次的 verifier 换 token；否则请改用「本机登录（读取 AiPy 会话）」。
- fix(test/CI)：Windows 路径改用 `win32.join`（CI 跑在 ubuntu 上，`path.join` 会拼成正斜杠导致 10 条浏览器探测测试全红）；env 覆盖的路径允许带包裹引号。

## 0.3.10 — 2026-10-30

- **下载入口确认删除**：0 账号时只剩「本机登录」+「手机号注册 / 登录（弹窗）」两条；`firstLoginMethod` 定义保留但不挂载（万一弹窗被上游封了可一行恢复）。

## 0.3.7

- feat: **手机号入口改成弹窗注册链路，新号可以在插件里注册了**（推翻 0.3.6 的「只能客户端注册」结论）。三道门：① 窗口 UA 必须带 `aipy-pro/*`（服务端靠它认客户端，否则新号被拒）；② 必须从 `/api/oauth/authorize` 307 到 `/oauth/login` 的**同一个标签页**（该页把 `sessionStorage.layout` 置 `false`，前端才走 `/api/user/register/mobile`）；③ 登录后走 OAuth PKCE 换 `access_token`。
- feat: 重建 `src/browser-login.mjs`（受控 Chromium + CDP）：`--remote-debugging-port` + 一次性 `--user-data-dir` + `--user-agent=<AiPy UA>`；轮询 `localStorage.user` 判登录完成；`Storage.getCookies` 拷 trustoken 的 `session`；关窗删 profile。
- feat: `src/oauth.mjs` 新增纯函数 `makePkce` / `authorizeUrlFor` / `codeFromLocation` / `fetchOAuthCode`（node 里 `redirect:"manual"` 读 302，因为 `aipy-pro://` 导航 CDP 拦不到）/ `readJsonBody`（body 只读一次）/ `tokenExpiry`。
- fix: **verifier 落盘**（文档坑 5.2）：`src/store.mjs` 的 `fileOf("oauth-pkce", {siteId:"trustoken", account})`，同一手机号 10 分钟内复用同一对 PKCE；成功后才删。
- fix: **UA 覆盖升级到请求层**（Jet 2026-10-30 提示）：启动参数 `--user-agent` 只覆盖导航请求，页面里的 XHR/fetch 可能仍带浏览器 UA。现在每个 page target 都挂 `openUaGuard`：`Network.setUserAgentOverride` + `Emulation.setUserAgentOverride` + `Fetch.enable`/`Fetch.continueRequest` 逐请求重写 `User-Agent`；`waitForLogin` 断言 `navigator.userAgent` 含 `aipy-pro/`，覆盖失败当场报错。实机烟测：`intercepted=17`（Fetch 确实在拦）。
- test: 新增 `tests/register-flow.test.mjs` 7 条（PKCE 长度与 SHA256、AiPy UA、session cookie、302 Location 前缀、`expires_in ≈ 2592000`、body 只读一次、UA 请求层覆盖与头重写）。
- docs: `docs/internals.md` 新增第十四节（三道门 / 实现 / 七个坑 / 判据 / 未验证），第十三节标注「已被推翻，保留作历史」。

## 0.3.6

- feat: **手机号入口改成官方注册接口（当前不可用，保留待研究）**：`sendSmsCode` → `loginMobile` / `registerMobile`。实测结论：网页点「获取验证码」先弹滑块（`/api/captcha` → `/api/captcha/check`），过完仍提示要 AiPy 客户端；直接 POST `/api/sms/code` 缺滑块 token 恒 400 `{"success":false}`（请求头 / UA / TLS 伪装均无效，不是头的问题）。注册端点 `/api/user/register/mobile` 本身通（假验证码返回「验证码错误或已过期」），但拿不到真验证码。**新号请用 AiPy Pro 客户端注册后走「本机登录」。**
- refactor: 删除 `src/browser-login.mjs`（951 行，自建 Chromium profile + CDP + 自动解滑块）—— 那条路只能登录已注册的号，正是主人说的「没意义」；`methods.mjs` 里对应的 PKCE / 表单注入 / OAuth 回调辅助函数一并删除。
- feat: **恢复造任务 + filler**（主人 2026-10-30 明确「造任务和 filler 请求我要」）：`src/aipy-local.mjs` 恢复 `readAipyApiKey` / `findAipyPort` / `createAipyTask` / `ensureAipyTasks`（与 0.3.4 逐字一致），`src/hooks/checkin.mjs` 恢复补任务块与带 `Aipy-Task-ID` 的 filler 循环，`scripts/aipy-daily.mjs` 恢复刷任务器形态。
- test: `tests/compliance.test.mjs` 更新口径 —— 取消对 `createTask` / `Aipy-Task-ID` / `ensureAipyTasks` / `solveSlider` 等的禁止，改成**正向锁**（造任务 + filler 必须在）；保留「账号身份 / magpie 私有文件 / 写死安装包直链」的禁止；新增「手机号入口走官方注册接口、浏览器登录链已删除」的断言。
- docs: `docs/internals.md` 第十三节改为**如实记录「当前不可用」**：现状（服务端要求滑块 + 客户端身份）、已知尝试（直调注册端点 / `POST /api/sms/code` 恒 400 / 请求头伪装无效）、未验证（后台操控 AiPy 壳，没做、不要再做）、造任务恢复的决策记录。

## 0.3.5

合规整改 —— `magpie-community/plugins` 收录 PR #527 的 review。收录被拒可以接受（Trustoken 是中转站），但 review 指出的插件自身问题必须修。主人的口径：**账号身份不能带。**

- fix: `src/header-groups.mjs` 的 `defaultGroup()` 不再在「本地没有账号信息」时写死 `uid: "182238" / accountId: "138****8000"`（维护者自己的账号身份），改成**空身份**的客户端组；旧版本落盘过的那份带身份的默认组会被丢掉重建（已有安装自愈）。同时删掉 `read189Auth()`（按手机号前缀从 magpie 账号表挑账号借身份）。
- fix: `auth.checkin` 不再刷厂商推广 —— 删掉「用最低价模型补每日任务」的全部逻辑（读本机 AiPy key / 端口 → `POST /api/aipy/createTask` 批量建任务；再发一批带假任务头的 filler 请求）。现在只做：签到 + 领服务端**已经标成 `claimable`** 的奖励。`src/aipy-local.mjs` 只留只读的 `readTrustokenToken()`，建任务那半整段删除；`scripts/aipy-daily.mjs` 改成「看进度 + 领已到手的奖励」。
- fix: 下载入口不再写死 `aipy-pro-2.1.1-x64.exe`，改跳官方下载页 `https://www.aipyaipy.com/`。
- fix: **删除自动解滑块**（`SOLVE_SLIDER` / `cdpInput` / `solveSlider` / `dragSlider`，以及 `waitForLogin()` 里的自动拖拽分支）—— 代替用户完成风控验证属于绕过风控。手机号登录改为打开**可见**窗口：出现滑块时提示用户本人拖动，短信发出后再填验证码。
- test: 新增 `tests/compliance.test.mjs` 5 条（源码锁 + 行为测）覆盖上述五条：账号身份不可带、不读 magpie 私有账号文件、不刷推广任务、下载跳官方页、不代解验证码。

## 0.3.4 — 2026-10-30

- **重新发布**：0.3.3 在 npm 侧卡在一个 staged 状态（registry 查 404，但 publish 报 409 "Cannot publish over previously staged version"），代码相同，改以 0.3.4 发布。功能与 0.3.3 完全一致：登录入口按「本机是否已有账号」自动分流

## 0.3.3

- feat: 添加账号按「本机有没有 Trustoken 账号」自动分流（读 `~/.config/magpie/plugin-auth.json` 的 `trustoken` / `trustoken#…`，只读）：**有账号 → 只留「本机登录（读取 AiPy 会话）」一个入口**，点一下就把 AiPy Pro 客户端里登录的号导入 magpie，无输入、无选择页；**0 账号 → 才出现**「首次使用：下载 AiPy Pro 客户端注册」（下载链接 → 自动等登录态）+「本机登录」+「手机号登录」。有账号时不再弹下载安装包连接。
- fix: `methods[].label` 全部改成稳定文案 —— 原先 label 里拼了动态值，会被 magpie 在插件加载时缓存住、永远显示旧文案（magicrew AGENTS 坑 31 同族）；动态内容改到 `authorize()` 的 `instructions` 现算。
- fix: 「本机登录」查重：当前客户端登录的号已经在 magpie 里时明确报错并要求先在客户端切换，不再静默替换旧账号。
- test: 新增 `tests/login-methods.test.mjs` 5 条 —— 入口集合（0 账号 3 个 / 有账号 1 个）、`hasAccounts` 文件口径（含坏 JSON 保守按有账号）、**旧缓存下下载入口的行为层兜底（绝不返回下载链接）**、本机登录的两种明确报错、label 去动态化。

## 0.3.2

- fix: 上游用 400 报「渠道自己坏了」（`bad response status code 400`）时，magpie 的 `retryable()` 不认这句话 ⇒ 不换号、400 直接摔给客户端，整个会话被它打断。`auth.loader` 现在带一个 `fetch`，按语义把 400/422 翻译成 magpie 认得的状态码：钱（灵石/积分/点数/余额/额度/欠费/充值/insufficient balance…）→ **402**；渠道坏了（`bad response status code` / `bad_response_status_code` / 无可用渠道）→ **502**；模型不存在/未开通/无权 → **404**；400 里明说「每分钟/每秒」的限流 → **429**。上下文过长与请求格式错误（`invalid_text_request`）**原样放行** —— 换号一样失败，还会把「该压缩上下文」的信号弄丢。
- fix: 只读 400/422 的响应体（且是 `clone()` 出来读的），其余状态码连 `clone()` 都不做、`Response` 原对象交回 —— 200 是 SSE 干流，读一下就废。不改请求体、不改 Authorization、不加头。
- test: 新增 `tests/error-classify.mjs`（25 条，报文取 2026-10-30 对 `api.trustoken.cn` 的实测原文），锁死四档翻译 + 「非 400/422 的响应体一个字都不读」+ 「判类读过 clone 之后原 Response 仍完整」；`npm test` 现在把它一起跑。`tests/semantics.test.mjs` 另加 5 条（4 条翻译 + 1 条「装配出来的 loader 必须带 fetch」）。

## 0.2.5

- fix: 默认先走 `/api/user/login/mobile`（已注册号可直接登录）；页面提示“新增账号需下载客户端”时才切 `layout=false` 走 `/api/user/register/mobile` 重试。避免已注册号被强制走注册端点误报。

## 0.2.4

- fix: header 注入脚本里 `/\/api\/user\//` 正则被模板字符串吃掉转义，页面抛 `SyntaxError: Unexpected token 'for'`，导致每轮填充都失败、最终误报“没找到手机号输入框”。
- test: 本地实际跑通 authorize，返回“验证码已发送到 199****0000”。

## 0.2.3

- fix: 不再打开 `/api/oauth/authorize`（它会 302 到 `/login`，headless 下输入框时有时无）；直接打开带 OAuth 参数的 `/login`，保留 PKCE/redirect_uri，登录后由 `window.aipy` 接管跳转。

## 0.2.2

- fix: OAuth 登录页 302/刷新时手机号输入框会短暂出现又消失；填充改为「填完再确认」，页面换了就重新找，不再一次失败就报“登录页没找到手机号输入框”。

## 0.1.7

- feat: 增加「本机登录（读取 AiPy 会话）」，在 AiPy Pro 客户端登录任意手机号后，插件可直接读 token 添加到 magpie。

## 0.1.6

- fix: 显式设置 `sessionStorage.layout="false"`，确保 OAuth 登录页走 `/api/user/register/mobile`，不被 `/api/user/login/mobile` 的“新号需下载客户端”策略拦截。

## 0.1.5

- fix: OAuth 授权页 302 到 /login 有渲染延迟，改为轮询等待手机号输入框（最多 15 秒），不再固定 800ms 后报「没找到手机号输入框」。

## 0.1.4

- fix: OAuth 登录点击后处理「登录或者注册需要同意《用户协议》和《隐私协议》」二次确认；
  实测同意后走 `/api/user/register/mobile`，不再被“新增账号需下载 AiPy Pro 客户端”拦截。

## 0.1.3

- feat: 改用 AiPy 客户端同款 OAuth 授权页（`client_id=aipy-pro` + `redirect_uri=aipy-pro://oauth` + PKCE）；
  登录页注入 `window.aipy`，登录成功后捕获 `aipy-pro://oauth?code=...` 并换 token。

## 0.1.2

- fix: 回调检测「新增账号需下载 AiPy Pro 客户端」等业务错误，立即返回原因，不再转圈 180 秒。

## 0.1.1

- fix: 无头登录返回 `opened: true`，避免 magpie 再开系统默认浏览器（用户看到网页登录页）。

# 更新记录

> 每个版本一节，**一条一行**，说用户能感知的变化。

## 0.1.0 — 2026-10-29

**Trustoken（AiPy）接入 magpie —— 登录、模型、额度、签到、每日任务一次到位**

- **登录**：无头 Chromium 内置登录——自动填手机号、勾协议、获取验证码、解滑块；用户在 magpie 里填短信验证码后自动提交并捕获登录响应。滑块用边缘梯度互相关，连续 10 次实测一次通过 10/10。
- **模型目录**：登录后按账号实时拉 `GET /v1/models`；未登录用 13 个静态模型兜底。图片输入按 trustoken 自己的声明写死（只有 `qwen3.8-flash` / `kimi/kimi-k3` 标了 image）。
- **额度**：`GET /api/user/self` → 灵石余额（quota / 5000），卡片以钱包型窗口展示。
- **签到**：`POST /api/user/checkin`，北京时间 08:00–22:00 窗口；窗口外返回 `failed` 让 magpie 当天重试。
- **每日任务**：`GET /api/user/daily_tasks/status` → 自动领取 `claimable` 的奖励（`POST /api/user/daily_tasks/claim`）。
- **任务 = 会话**：实测 trustoken 的「AI 任务」= AiPy Pro 的一个任务（会话）。插件通过 AiPy 本机 API `POST /api/aipy/createTask`（`force: true`）自动创建缺口任务，模型用最低价 `qwen3.8-flash`；实测 progress 3 → 4 → 5，并成功领取 150 灵石。独立脚本 `scripts/aipy-daily.mjs`。
- **最低消费模型**：`src/rates.mjs` 是 2026-10-29 的实测倍率表；`qwen3.8-flash` 最低（输入 0.7471 / 输出 2.2538 quota/token），插件用它补每日任务。
- **模型错误**：模型级错误统一翻译成 404，不误伤整个账号。
