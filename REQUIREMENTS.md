# Jarvis 实现基线

> 更新时间：2026-12-27
> 本文描述当前实际实现；功能导览见 [README.md](README.md)，历史版本与旧方案归档在 [docs/legacy/](docs/legacy/README.md)。
> 开发方向见 [docs/development-directions.md](docs/development-directions.md)。

---

## 1. 总体架构

- **Electron 进程**：PC 前端（React + Vite）+ 主会话 `pc-main`（maintainer，独占 main lane）+ main 的 cron / 日程任务。
- **Bridge Server**（`bridge/server.mjs`，HTTP `127.0.0.1:7779` / WS `127.0.0.1:7780`）：外部 adapter（app、微信）、每用户 Scheduler、用户 cron、日程提醒与完成确认、设备事件（device_event）处理、管理员审批、文件与提醒投递。
- **App adapter**（`bridge/adapters/app.mjs`，默认 `0.0.0.0:17779`）：托管移动端页面（`app/web`），提供账号、会话、同步、用量、工具、日程、定时任务、账本、审批等 `/api/v1/*` 接口与 WebSocket。
- **统一对话入口**：所有入口走 `core/conversation.mjs` 的 `runTurn`，按 principal 隔离；同一 principal 串行，Bridge 用户池并发 2（`core/scheduler.mjs`）。
- **Agent 层**：`agents/agent.mjs` 封装 Claude Agent SDK，系统工具在 `agents/tools/<tool>/`，以 MCP stdio 方式挂载。CLI 会话常驻（`agents/agent-session.mjs`，SDK streaming input）：每工作区保活一个已初始化的 CLI + MCP 工具进程，回合之间复用，不再每条消息重付 6~8 秒启动；空闲超过 `JARVIS_AGENT_IDLE_MS`（默认 5 分钟）、配置变化（人设/记忆快照/模型/工具）、压缩换挡、用户打断或进程退出时销毁并杀掉整棵进程树。Bash 的 `run_in_background` 在权限层统一改回前台执行，避免后台任务通知跨回合打断。
- **查询链路**：会话读取与用量汇总走 `core/query-worker.mjs`（worker_threads），带读缓存、会话尾部快照（`*.ui-snapshot.json`）和日 rollup；worker 不可用或超时时回退主线程（`core/query-client.mjs`）。
- **存储**：不建数据库，全部 JSON / JSONL；每用户数据在 `userdata/<principalId>/`，互不读取。

## 2. 角色与权限

| 角色 | 说明 | 工具 | 项目代码 | 受保护文件 |
|---|---|---|---|---|
| `maintainer` | PC 主会话 `pc-main`，唯一 | 全部 | 可改 | 只读，不可外传 |
| `owner` | 手机主人（owner token） | 与 main 相同 | 可改 | 只读，不可外传 |
| `user` | 家人等普通用户 | 普通工具 | 不可改 | 只读，不可外传 |

- owner 权限只由 `userdata/app-adapter/owner-token.txt` 决定（手动生成、0600、不入库）。
- App 账号：昵称 + 账号 + 密码注册登录，密码存 scrypt hash，位于 `userdata/_auth/users.json`；每个账号对应自己的 principal。
- 代码修改权限是 prompt / 策略级，不做 OS 沙箱；Bash 是信任边界。
- 管理员授权：`admin_request` 工具（owner / main）把 PowerShell 请求推送到手机 App 审批，通过后由 Windows 计划任务 `JarvisAdminBridge` 以管理员权限执行（一次性 `setup` 需要本机 UAC 确认）。

## 3. 数据目录

```text
config/
  agent.json            全局模型配置（Claude Code settings 格式，含 token；受保护）
  credentials.json      微信 token / API Key fallback（受保护）
  bridge.json           端口 / adapter / 并发
  principals.json       source/account → principal、角色、能力
  rules.md              全局规则（可读，只有人类能改）
  external-tools.json   外接工具覆盖/新增（可选）
  app-secrets.key       每用户密钥加密主密钥（自动生成，不入库）
  *.example.*           入库模板

userdata/<principalId>/
  persona.md            当前用户人设
  sessions/             index.json + <sessionId>.messages.jsonl + *.ui-snapshot.json
  memory/long-term.jsonl
  workspace/            工作区（永不自动清理；state.json、记账/账目.json、日程历史.md 等）
  files/inbox|outbox|sent|screenshots   收发文件（inbox/sent 30 天、screenshots 7 天）
  crons.json / cron-history.md / cron-archive.jsonl / cron-last-result.json
  schedules.json        日程（含完成确认状态）
  user-context.json     主人状态（位置 / 在做什么 / 能不能打扰）
  app/                  每用户设置、模型（models.json）、工具启用（tools.json）、设备（devices.json）、价格表（pricing.json）、用量（usage/）、媒体（media/）

userdata/_auth/users.json               App 账号
userdata/_secrets/                      加密后的每用户密钥
userdata/app-adapter/                   App 设备令牌、owner-token.txt、临时文件
userdata/tools/<ownerId>/<toolName>/    用户自定义工具，所有用户加载
userdata/admin-bridge/                  管理员授权请求文件
```

## 4. 对话链路

1. `runTurn` 读取 principal、全局 rules、persona、长期记忆，组装 system prompt（优先级：rules → persona → memory → 工作区 / 工具提示；不暴露 source/account）。
2. 选择 / 创建会话，调 `agents/agent.mjs`，流式落盘 user / tool / assistant 记录并发出统一事件。
3. **上下文压缩**：上下文达到窗口 75%（或历史兜底）时，把较早对话摘要写回长期记忆，并换新 Agent 会话、交接最近对话；App 顶部提供手动压缩按钮（`POST /api/v1/session/compact`）。
4. **定时任务与聊天共享会话**：cron 回合 resume 聊天的 Agent 会话，带着最近聊天历史；cron 的内部 prompt 不写入聊天记录。聊天回合末尾会附带最近 2 小时内的定时任务结果，供模型接话。
5. **记忆**：模型可用 `[MEMORY:type:content]` 标记写入长期记忆；压缩摘要写回 `memory/long-term.jsonl`。
6. **正在处理提示**：非主会话处理较久时，Bridge 先发一条基于人设语气的短提示（`core/interim-notice.mjs`）。
7. **用量**：每次 LLM 调用从 SDK transcript 读取 usage，写入 `userdata/<id>/app/usage/YYYY-MM.jsonl`，并按天 rollup 到 `usage/rollup/`，汇总结果缓存 3 分钟。

## 5. 工具系统

- **系统工具**（`agents/tools/`，随项目维护）：天气、日历 / 节日、日程、cron、笔记、人设、状态、主人状态、账本、文件生成 `file_builder`、图片 `image_gen` / `abstract_image` / `image_understand`、视频理解 `video_understand`、视频生成 `video_gen`、语音生成 `speech_gen`、位置、截图、键鼠模拟、输入会话、重启、解压、读 Word、管理员授权等。
- **用户工具**：`_meta` 工具创建，存 `userdata/tools/<ownerId>/`，全局可用；创建者或 main 可改；可设 `access=owner`（仅主人和主会话可见）。
- **外接工具**（`core/external-tools.mjs`）：全局定义、每用户启用；内置安卓原生工具（`android_notification`、`android_alarm`、`android_location`、`android_sms`、`android_app_status`）；MCP 类型已接入本地 stdio server（`core/tool-providers/mcp.mjs`：`impl.command` 启动命令、`args`、`env`、`server` 名称、`timeout`、`alwaysLoad`，设为可用需要 `impl.command`）；HTTP 类型仍为占位；定义存 `config/external-tools.json` 或代码内置。
- 系统工具只能由 maintainer / owner 通过项目文件修改。

## 6. 日程系统

- 存储：`userdata/<principalId>/schedules.json`，字段含 `startAt`、`remindBeforeMinutes`、`status`（pending / unconfirmed / done / cancelled）、`estimatedMinutes`、`expectedDoneAt`、`confirmCount`、`confirmSkipCount`、`autoComplete`、`outcome` 等。
- **提醒**：由独立 cron 引擎触发；每条日程在 `crons.json` 登记内部一次性任务 `schedule_reminder`（用户不可见）；错过「日程时间 + 15 分钟」不补发。
- **完成确认**：预计完成时间到点后询问是否完成（闭环最多 3 次，间隔 4 小时 / 12 小时；第 3 次后 24 小时无回复按规则视为完成）。
  - 到点已知还没完成（主人说过还没做 / 改到某时做 / 备注进度未完成）→ 不发询问、不计次数，顺延次日 10:00；连续跳过 3 次停止询问。
  - 固定时间窗事件（`autoComplete=true` + `expectedDoneAt`）到结束时间自动完成，不询问。
  - 只有主人明确确认或达到超时规则才标 done；完成 / 取消的日程按最近 30 条进入长期记忆，更早归档到 `workspace/日程历史.md`。
- 提醒优先投递 App（离线排队、重连补发），App 异常时回退微信；main 的日程提醒推送到 PC UI。
- 到点提示词会带上主人状态（`core/user-context.mjs`）。

## 7. 定时任务（cron）

- 每用户 `userdata/<id>/crons.json`；用户 cron 在 Bridge 执行，main 在 Electron 执行；任务用 owner 的人设 / 记忆 / 工作区 / 权限执行，结果发回 owner 自己。
- 支持：每日 / 每周 / 每月固定时间、一次性 `at`（到点触发后自动删除，过期 2 小时不补发）、空闲触发（`idleHours` / `refireHours`，安静时段不触发）、每日随机（`dailyRandom`: `sleep-start` / `wake`，配合状态机的作息窗口）。
- 跨进程分钟级去重（`cron-fired/` 原子标记）；App 任务页与任务栏；最近一次结果写 `cron-last-result.json`，完整记录留档 `cron-archive.jsonl`，历史写到 `workspace/cron-history.md`。
- 日程内部任务（`schedule_reminder` / `schedule_confirm`）对用户列表隐藏。

## 8. 主人状态（user-context）

- 文件：`userdata/<principalId>/user-context.json`；包含位置（城市 / 区 / 地址 / 经纬度 / 精度 / 来源）、活动（类型 / 描述 / 截止 / 备注）。
- 由 `user_context` 工具更新；定位工具（`android_location` / `my_location`）会自动写入位置。
- 每轮 prompt 注入一行【主人状态】；日程提醒、完成确认和主动联系会参考它。

## 9. 心情状态机

- 定义在 `core/state-machine.json`（version 2）：属性 `mood`（-2~2）、`energy`（0~100）、`affection`（0~100）；7 档心情 + 修饰状态（睡眠 / 醒着干活 / 起床气 / 困倦 / 没劲 / 元气满满等）；事件表带事件反应与去重；时间规则（动态入睡、精力消耗、心情漂移、夜间打断）。
- `core/state.mjs` 惰性结算（读状态时按时间戳补算，不依赖定时器）；每轮由 `prepareState` 生成【内部状态】注入文本。
- `state` 工具：`event`（按事件表触发）、`set`（直接设置属性）、`get`、`reload`。
- 运行时状态存 `workspace/state.json`（旧 `mood.json` 自动迁移）；定义文件缺失或损坏时使用内置兜底定义。

## 10. 账本（自动记账）

- 数据：`workspace/记账/账目.json`；由手机支付通知 / 银行短信等设备事件自动入账（`core/notify-ledger.mjs`）。
- 来源：微信支付、支付宝、云闪付、银行 App 通知、银行短信（去重：金额一致 + 时间差 ≤5 分钟 + 渠道兼容；同来源指纹 2 分钟去重；记录来源字段便于对账）。
- 分类与规则：不按金额而是按用途分类；差旅类记账并提醒，餐饮 / 普通购物只记账不打扰，收入 / 退款只记账；账单待还提醒短信不入账。
- `ledger` 工具：`summary`（月统计 / 预算进度）、`list`、`add`、`update`、`delete`、`budget`（月预算）、`chart`（当月份类环形图 + 近 6 月趋势，发回图片）。
- App 账本页按月切换；月预算超支每月最多提醒一次；每月 1 号自动发送上月简报与图表。

## 11. 文件与多模态

- **文件收发**（`core/files.mjs`）：收件箱自动解析 txt / md / docx / pdf / xlsx；`file_builder` 生成 txt / md / docx / xlsx / pdf；回合结束后自动发送发件箱文件；传输缓存 inbox / sent 30 天、截图 7 天；单附件 20MB、每条消息最多 3 个附件。
- **多模态能力配置**（`core/multimodal/`）：`config/multimodal.json` 按能力（`imageUnderstanding` / `videoUnderstanding` / `speechUnderstanding` / `imageGeneration` / `videoGeneration` / `speechGeneration`）分别配置 provider / baseUrl / apiKey / model，按能力拆分 Key 便于用量审计；当前默认 provider 为 `aliyun`（阿里云百炼，按能力分发驱动）。
- **图片理解**：`image_understand` 调用视觉大模型（默认 qwen3.8-omni-flash）回答问题或描述画面内容。
- **图片生成**：`image_gen` 文生图 / 图生图（默认 aliyun qwen-image-3.0，可配 necodex / 智谱 GLM-Image），支持存入表情库与图片反馈；`abstract_image` 生成 / 搜索 / 复用抽象表情包，家庭共享库（private / public）。
- **视频理解**：`video_understand` 用 ffmpeg 均匀或按间隔抽帧，视觉模型（默认 aliyun qwen3.8-omni-flash；未配置时回退智谱 GLM-4.6V-Flash / GLM-4V-Flash）只分析画面，不做音频转写。
- **视频生成**：`video_gen` 调用阿里云百炼 Wan 3.0（`wan3.0-video` / `happywan`）生成视频（2–30 秒、可带音轨），完成后把 MP4 发回。
- **语音理解 / 生成**（`core/voice.mjs`）：语音转写默认 aliyun qwen-audio-3.0-asr-flash（收件箱音频自动转写）；`speech_gen` 文字转语音（默认 qwen-audio-3.1-tts-plus）并作为音频消息发回。未配置多模态时回退智谱 GLM-ASR / GLM-TTS。
- **位置**：`my_location`（Windows 精确定位 + IP 兜底，缓存 10 分钟）；`android_location` 读手机定位。

## 12. 浏览器控制与键鼠

- `tools/computer-use/server.mjs`：Playwright 驱动的本地服务（`127.0.0.1:9379`），使用系统 Edge + 持久化 profile，**默认无头**（`COMPUTER_USE_HEADED=1` 切回有窗口）；用户工具 `browser_control` 封装 open / click / fill / type / press / text / html / title / url / eval / wait / shot / tabs / newtab / close。
- 键鼠模拟（`mouse_control` / `keyboard_control` / `input_session`）与截图、`image_gen`、`admin_request` 都是 `access=owner`。
- `extensions/browser-control/` 另有一套 Edge 插件 + 本地服务方案（说明见其 README）；网页操作优先走无头 `browser_control`。

## 13. 安卓 App（0.5.4）

- 页面：`app/web`（PWA，Bridge 的 App adapter 托管）；安卓壳：`app/android`（Java + 平台 WebView，无第三方 UI 依赖）。
- 底部导航：会话 / 应用 / 用量 / 设置；应用页为图标墙（日程、定时任务、账本等），工具管理在「设置 → Jarvis 工具」。
- 原生能力：
  - 通知监听（`TicketNotificationListener`）：票务通知 → 自动同步行程；邮箱 App 通知 → 触发邮件处理；支付宝 / 微信支付 / 云闪付 / 银行 App 支付通知 → 自动记账。
  - 银行短信广播（`SmsPushReceiver`）→ `device_event(sms_received)` 自动记账。
  - `NotifyService` 前台服务：不依赖 FCM，WebSocket 常驻接收回复并发系统通知；开机 / 升级 / 看门狗（链式精确闹钟）拉起。
  - 闹钟（`AlarmHelper` + `AlarmAutoConfirmService` 无障碍服务）：优先 ColorOS 系统时钟静默创建。
  - 定位（`LocationHelper`）、短信只读（`SmsHelper`）、App 状态自检（`android_app_status`）。
  - 自更新：`app/web/dl/latest.json` + APK，App 内检查更新后走系统下载安装。
- 鉴权：账号登录 token（Bearer 或 `?token=`）+ 可选 owner token（`X-Owner-Token`）；WS `/ws?token=&device=` 接收回复 / 文件 / 通知；`/api/v1/sync` 增量同步 + 本地缓存。

## 14. 进程、重启与运维

- 开发模式：`npm run dev` → `scripts/dev-supervisor.mjs` 托管 Vite + Electron（控制端口 `127.0.0.1:7781`）。
- 重启工具：`restart__renderer`（刷新 React）、`restart__bridge`（重启 Bridge 并等待 `/health`）、`restart__electron`（等当前主回合结束）、`restart__all`（两端一起）。
- 重启前默认运行 `scripts/restart-preflight.mjs`（后端语法、配置 JSON、前端构建），失败不重启；回合卡死超过 10 分钟自动强制重启；Electron 崩溃 60 秒内最多自动拉起 3 次。
- 日志在 `logs/`；`backups/`、`userdata/` 不入库。

## 15. 安全与隐私

- 受保护文件：`config/credentials.json`、`config/agent.json`、`config/app-secrets.key`；所有 Agent（含 main）不可读写；`config/rules.md` 可读不可写；`config/_legacy-*` 与 `agents/memory` / `agents/sessions` 历史数据拒绝访问。
- 权限检查在 `core/permissions.mjs`（Read/Glob/Grep/Write/Edit 路径级）；`config/` 根目录整目录搜索拒绝，防止绕过。
- 其他用户的数据拒绝访问；项目代码仅在 `editJarvisCode` 为 true 时可改。
- 所有个人数据只在本地 `userdata/`；每用户模型 / 工具密钥用 `app-secrets.key` 加密存 `userdata/_secrets/`；App 账号密码只存 scrypt hash。
- App 的 HTTP + token 只适合家庭局域网，不要直接映射到公网（公网需要 HTTPS 反向代理或隧道 + 独立鉴权）。

## 16. 已知边界

- 不做数据库、Redis / 消息队列 / Docker、OS 沙箱、密钥 vault、跨进程锁。
- 用户工具与主进程同权限（信任家人）。
- 安卓端无系统级推送（厂商 FCM 不可用），靠前台服务长连接 + 看门狗保活；强行停止 App 后通知服务不会自动恢复。
- 视频理解只处理画面，不做音频转写；实时视频流未做。
- 执行进程拆分（架构拆分阶段 3）待做，详见 [docs/architecture-split.md](docs/architecture-split.md)。
