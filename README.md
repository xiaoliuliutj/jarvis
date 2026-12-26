# Jarvis

本机运行的个人 AI 助手：一个 PC 主维护会话，加上手机 App / 浏览器、微信等外部入口和多个独立用户。所有入口共用同一套 `ConversationService` / `agent.run`，区别只在 principal、权限和数据目录。

仓库：<https://github.com/xiaoliuliutj/jarvis>

完整实现基线见 [REQUIREMENTS.md](REQUIREMENTS.md)，开发方向见 [docs/development-directions.md](docs/development-directions.md)，历史 / 临时文档归档在 [docs/legacy/](docs/legacy/README.md)。

## 功能

- **多入口聊天**：PC（Electron + React）、手机 App / 手机浏览器（PWA + 安卓壳，当前 0.5.4）、微信（可选 adapter）
- **多用户隔离**：每个用户独立的人设、会话、长期记忆、工作区、日程、定时任务和文件
- **工具系统**：系统工具（`agents/tools/`）、用户自定义工具（`_meta` 创建、所有用户可用）、外接工具（安卓原生能力、第三方 MCP / HTTP）
- **安卓原生与设备事件**：通知监听（支付通知 → 自动记账；票务通知 → 同步行程；邮箱通知 → 邮件处理）、银行短信推送、系统通知、闹钟静默创建、定位、短信只读、App 状态自检
- **日程与提醒**：提醒 + 完成确认闭环（预计耗时、固定时间窗自动完成、已知未完成静默跳过）；提醒优先投递 App，离线排队、重连补发
- **定时任务**：每用户 cron，支持固定时间、一次性时间点、空闲触发、每日随机；与聊天共享会话上下文
- **主人状态**：位置 + 在做什么 + 能不能打扰，日程提醒与对话上下文共享
- **账本**：支付通知 / 银行短信自动记账、跨来源去重、分类汇总、月预算、月报与图表，`ledger` 工具 + App 账本页
- **用量统计**：按轮 / 按次记录 token 用量，展示缓存读利用率，按用户自填价格表估算费用；日 rollup + 汇总缓存
- **心情状态机**：`core/state-machine.json`（v2）定义属性 / 7 档心情 / 修饰状态 / 事件表 / 时间规则 / 表达轮盘，`core/state.mjs` 惰性结算，`state` 工具可自设状态
- **文件收发**：收件箱自动解析 txt/md/docx/pdf/xlsx，`file_builder` 生成 md/docx/xlsx/pdf，发件箱自动发送；截图 7 天、收发归档 30 天清理
- **多模态**：AI 插图 / 图生图、抽象表情包家庭共享库；视频理解（ffmpeg 抽帧 + 视觉模型，只分析画面）
- **浏览器控制**：Playwright 无头 Edge 本地服务（默认静默不弹窗）+ 键鼠模拟（owner 限定）+ 截图
- **远程管理员授权**：`admin_request` 通过手机 App 推送审批，按计划任务提权执行

## 架构

```text
Electron（PC，React + Vite，主会话）
        │
手机 App / 浏览器 ── Bridge Server ── 微信（可选 adapter）
        │                 │
        └─────────────┬───┘
                      ▼
            ConversationService
          （principal / 权限 / 人设 / 记忆 / 工具）
                      │
                      ▼
            Claude Agent SDK ── 模型（全局配置或每用户配置）
```

- 每个入口是独立 adapter（`bridge/adapters/app.mjs`、`weixin.mjs`），共用同一个 Bridge 和用户体系。
- Electron 跑 PC UI、主会话 `pc-main`（maintainer，独占 main lane）和 main 的 cron / 日程任务；Bridge 跑外部 adapter、每用户 Scheduler（并发 2、同 principal 串行）、用户 cron、日程提醒、设备事件和管理员审批。
- 会话读取与用量统计走 `worker_threads` 查询 worker（`core/query-worker.mjs`）+ 读缓存 / 会话尾部快照，worker 异常自动回退主线程。
- Agent CLI 会话常驻（`agents/agent-session.mjs`）：每个工作区保活一个已初始化 CLI + MCP 工具进程的会话，后续消息直接复用（空闲 5 分钟或配置变化时回收，`JARVIS_AGENT_IDLE_MS` 可调）。
- 不建数据库，全部使用 JSON / JSONL；每用户数据在 `userdata/<principalId>/`，互不读取。

## 快速开始

```powershell
npm install
npm run dev
```

首次运行前要先初始化配置（仓库只保留 `*.example.*` 模板，缺少实际配置时 Bridge 会直接退出，手机端表现为白屏）：

```powershell
Copy-Item config/bridge.example.json config/bridge.json
Copy-Item config/agent.example.json config/agent.json
Copy-Item config/credentials.example.json config/credentials.json
Copy-Item config/principals.example.json config/principals.json
Copy-Item config/rules.example.md config/rules.md
```

然后按「配置」一节填写模型 Key；要用手机 App / 手机浏览器，还要把 `config/bridge.json` 里的 `adapters.app.enabled` 改成 `true`（示例模板默认是 `false`，不改 17779 端口不会监听）。

开发模式请用 `npm run dev`。如果直接运行 `npm start` 或 `electron .`，Vite 没启动时 Electron 会回退加载 `dist/index.html`；`npm start` 会先构建 dist。

`npm run dev` 由 [scripts/dev-supervisor.mjs](scripts/dev-supervisor.mjs) 托管 Vite + Electron：

- Electron 自重启时 Vite 不会退出
- 关闭窗口时一起退出，不留后台 Vite
- 控制端口只在 `127.0.0.1:7781`

微信等外部消息需要另外启动 Bridge：

```powershell
powershell -ExecutionPolicy Bypass -File bridge/start-bridge.ps1
```

Bridge 只绑定 `127.0.0.1`，HTTP `7779` / WS `7780`，`/health` 可做存活检查。

### 手机端

1. 在 `config/bridge.json` 中开启 `adapters.app`（默认端口 `17779`）。
2. 首次部署需要**手动生成** owner 令牌（不会自动生成）：

   ```bash
   mkdir -p userdata/app-adapter
   node -e "console.log(require('crypto').randomBytes(24).toString('hex'))" > userdata/app-adapter/owner-token.txt
   ```

   令牌文件在 `userdata/app-adapter/owner-token.txt`，勿外传。
3. 手机与电脑同一局域网，浏览器打开 `http://<电脑IP>:17779`，在「设置」里填地址和令牌。
4. 或用 Android Studio 打开 `app/android` 构建安装（当前版本 **0.5.4**；App 内可从 `app/web/dl/latest.json` 检查更新）。

App 支持注册 / 登录（昵称 + 账号 + 密码，密码只存 scrypt hash，见 `userdata/_auth/`）；每个账号对应自己的 principal。owner 权限**只由 owner token 决定**，与账号的 ownerId 无关。

底部导航为「会话 / 应用 / 用量 / 设置」；应用页是图标墙（日程、定时任务、账本等），工具管理在「设置 → Jarvis 工具」。细节见 [app/README.md](app/README.md)。

## 目录

```text
config/                 实际配置（不入库，只保留 *.example.* 模板）
  agent.json            全局模型配置，Claude Code settings 格式；含 token，Agent 不可读写
  credentials.json      微信 token + API Key fallback；Agent 不可读写
  bridge.json           端口 / adapter / 并发
  principals.json       source/account → principal、角色、能力
  rules.md              全局规则；可读，只有人类能改
  external-tools.json   外接工具覆盖/新增（可选，内置定义在代码里）
  app-secrets.key       每用户模型/工具密钥的加密主密钥（自动生成，勿入库）

core/                   通用后端：config / principals / user-store / prompt /
                        permissions / conversation / scheduler / cron / state /
                        schedule / user-context / notify-ledger / delivery /
                        query-worker / app-store / external-tools / usage 等
agents/                 Claude Agent SDK 适配层（agent.mjs）、系统工具 tools/
bridge/                 Bridge Server、adapter（app / weixin）、启动脚本
electron/               Electron 主进程 / preload
src/                    React 前端（PC 端）
app/                    手机端：移动页面（web/，含 dl/ 更新包）+ 安卓原生壳（android/）
tools/                  本地辅助服务：computer-use（无头浏览器）、ffmpeg 等
extensions/             Edge 浏览器插件（browser-control）
scripts/                dev supervisor、重启前检查、账单汇总 / 图表、结构图渲染等
docs/                   当前设计 / 实现文档；legacy/ 为过时文档归档（只收不删）

userdata/               每用户数据 + 用户工具（不入库）
  <principalId>/        persona.md、sessions/、memory/、workspace/、
                        crons.json、schedules.json、user-context.json、files/、app/
    app/                settings、models.json、tools.json、devices.json、
                        usage/*.jsonl、pricing.json、media/
  _secrets/             加密后的每用户密钥
  _auth/                App 账号（scrypt hash）
  tools/<ownerId>/      用户创建的工具，所有用户加载
  app-adapter/          App 设备令牌、owner-token.txt、临时文件
```

## 配置

- **全局模型**：直接编辑 `config/agent.json`，支持整段粘贴 Claude Code settings；模板见 [config/agent.example.json](config/agent.example.json)。
- **每用户模型**：App「模型与能力」里管理。展示元数据在 `userdata/<id>/app/models.json`，API Key 等敏感内容加密存 `userdata/_secrets/`，都不入库。模板见 [config/model-config.example.json](config/model-config.example.json)（可整段粘贴到 App 的 LLM 配置）。
- **微信凭证**：编辑 `config/credentials.json`；模板见 [config/credentials.example.json](config/credentials.example.json)。
- **全局规则**：`config/rules.md`，Agent 只能读不能改。
- **模板**：`config/*.example.json|md` 是唯一入库的配置文件；其余配置和 `userdata/`、`backups/` 都在 `.gitignore` 中。

### 家人微信账号

iLink 不支持分享机器人名片。每个家人的微信账号需要单独绑定一个机器人：

```powershell
node bridge/adapters/weixin.mjs invite family_xiaoming
```

扫码确认后会自动写入 `credentials.json`、加入 `bridge.json` 的 `accounts` 并重启 Bridge。每个家人使用不同的 `accountKey`（如 `family_mom`），消息最终都进入同一个 Jarvis。

## 新用户引导

新用户第一次发消息时，Bridge 会先发送风格选择菜单（默认 / 简洁高效 / 温柔陪伴 / 元气活泼 / 自定义），选择后写入 `userdata/<principalId>/persona.md`，之后恢复正常聊天。已存在的用户不会补发。

## 工具

- **系统工具**：`agents/tools/`，随项目代码维护。包括天气、日历 / 节日、日程、定时任务、笔记、人设、心情状态、主人状态、账本、文件生成、图片生成 / 抽象表情、视频理解、位置、截图、键鼠模拟、重启、解压、读 Word、管理员授权等；键鼠 / 截图 / 图片生成 / 管理员授权等仅 owner 可见。
- **用户自定义工具**：通过 `_meta` 工具创建，存 `userdata/tools/<ownerId>/`，默认所有用户可用；只有创建者或主会话能改；可设 `access=owner`。
- **外接工具**：全局定义，内置安卓通知 / 闹钟 / 定位 / 短信 / App 状态自检；也支持以 MCP / HTTP 形式接入自定义外接工具。启用状态按用户保存在 `userdata/<id>/app/tools.json`；只有 owner / 主会话能增删改定义。

启用与管理入口在 App「设置 → Jarvis 工具」。

## 日程

通过聊天里的 `schedule__add / list / update / delete` 管理自己的日程，`remindBeforeMinutes` 选择提前多久提醒。

- 日程只属于设置者，其他用户不可见
- 提醒由独立定时任务引擎触发；提醒窗口为 `[startAt - remindBefore, startAt + 15 分钟]`，错过不补发
- 添加日程时按内容预估耗时 `estimatedMinutes`，硬节点（火车到站、航班落地、面试结束等）可传 `expectedDoneAt`；固定时间窗事件传 `autoComplete=true` + `expectedDoneAt=结束时间`，到结束时间自动完成、不询问
- 普通任务到预计完成时间后询问是否完成（最多 3 次，间隔 4 小时 / 12 小时；第 3 次后 24 小时无回复按规则视为完成）；到点时已知还没完成则静默跳过、顺延次日 10:00，连续跳过 3 次停止询问
- 完成 / 取消的日程按最近 30 条进入长期记忆，更早的归档到工作区 `日程历史.md`
- 提醒优先投递到 App（离线时排队、重连补发）；App 投递异常时回退微信等渠道

## 定时任务

通过 `cron__add / list / update / delete` 管理当前用户的定时任务，App「应用 → 定时任务」可查看和操作。

- 支持每天 / 每周 / 每月固定时间，一次性 `at`，空闲触发 `idleHours`（+ `refireHours`），以及每日随机作息任务
- 任务使用 owner 的人设、记忆、工作区和权限执行，结果发回 owner 自己；与聊天共用同一个显示会话和 Agent 会话，能看到最近聊天上下文
- 跨进程分钟级去重；完整记录留档 `cron-archive.jsonl`，历史写入工作区 `cron-history.md`
- 日程内部任务（提醒 / 完成确认）对用户列表隐藏

## 主人状态与心情状态机

- **主人状态**（`userdata/<id>/user-context.json`）：记录主人位置、在做什么、能不能打扰（`user_context` 工具更新；定位工具自动写入位置），每轮对话、日程提醒和完成确认都会参考。
- **心情状态机**：`core/state-machine.json` 定义 `mood` / `energy` / `affection` 三个属性、7 档心情与修饰状态、事件表与时间规则；`core/state.mjs` 按时间戳惰性结算，每轮注入【内部状态】；`state` 工具支持 `event` / `set` / `get` / `reload`；运行时状态存 `workspace/state.json`。

## 账本

- 手机通知监听与银行短信推送经 `device_event` 自动入账（`core/notify-ledger.mjs`），数据存 `workspace/记账/账目.json`。
- 来源包括微信支付、支付宝、云闪付、银行 App 通知和银行短信；跨来源去重（金额一致 + 5 分钟内 + 渠道兼容），同来源 2 分钟内按内容指纹去重，并记录来源方便对账。
- 按用途分类：差旅类记账并提醒，餐饮 / 普通购物只记账不提醒，收入 / 退款只记账；账单待还提醒短信不入账。
- `ledger` 工具支持 `summary` / `list` / `add` / `update` / `delete` / `budget` / `chart`；App「应用 → 账本」按月查看；支持月预算（超支每月最多提醒一次）和每月 1 号的月报与图表。

## 多模态、浏览器与文件

- **图片**：`image_gen` 文生图 / 图生图（provider 可配，默认 necodex，另有智谱 GLM-Image）；`abstract_image` 抽象表情包生成 / 检索 / 家庭共享库；生成前参考 `workspace/image-feedback.json`。
- **视频理解**：`video_understand` 用 ffmpeg 抽帧，交给视觉模型（GLM-4.6V-Flash，忙时回退 GLM-4V-Flash）分析，只处理画面、不做音频转写。
- **浏览器控制**：`tools/computer-use/server.mjs`（`127.0.0.1:9379`，Playwright + 系统 Edge 持久化 profile，默认无头，`COMPUTER_USE_HEADED=1` 切回有窗口）；用户工具 `browser_control` 封装 open / click / fill / type / text / eval / shot 等动作。桌面键鼠模拟用 `mouse_control` / `keyboard_control` / `input_session`。
- **文件收发**：收件箱自动解析 txt/md/docx/pdf/xlsx；`file_builder` 生成 md/docx/xlsx/pdf；发件箱文件回合结束后自动发送并归档。

## 用量与费用

- 每次 LLM 调用写入 `userdata/<id>/app/usage/YYYY-MM.jsonl`（轮级 + 调用级），按天 rollup 到 `usage/rollup/`，汇总结果缓存 3 分钟。
- 价格设置是每用户的 `userdata/<id>/app/pricing.json`，`input / output / cacheRead / cacheWrite` 按每 1M token 自填，货币支持 CNY / USD；代码中**不内置任何供应商价格**。
- 用量页展示：轮数、LLM 调用次数、token 总量、缓存读利用率、按价格表估算的费用，可展开查看每次调用明细；对话明细默认只展示会话开头、时间、LLM 调用次数和总 Token，其余在展开详情里。

## 重启

Jarvis 的工具：

- `restart__renderer`：只刷新 React。
- `restart__bridge`：重启 Bridge，并等待 `/health` 恢复。
- `restart__electron`：重启 Electron，等待当前主回合结束；`force` 可强制中断。
- `restart__all`：同时重启 Bridge 和 Electron。

重启前默认运行 [scripts/restart-preflight.mjs](scripts/restart-preflight.mjs)：后端语法、配置 JSON、前端构建。失败不会重启。回合卡死超过 10 分钟会自动强制重启。重启会等待当前回合结束，但不会等待自行 detach 的常驻后台进程。

## 安全与隐私

- 受保护配置（`agent.json` / `credentials.json` / `app-secrets.key` / `rules.md`）的规则见 `core/permissions.mjs` 和 `config/rules.md`。
- 所有个人数据只在本地 `userdata/`，不入库；敏感密钥使用 `app-secrets.key` 加密；App 账号密码只存 scrypt hash。
- 手机 App 的 HTTP + Bearer token 只适合家庭局域网，**不要直接映射到公网**；公网访问需要 HTTPS 反向代理 / 隧道 + 独立鉴权。
- 个人项目不做 OS 沙箱；Bash 是信任边界。

## 开发约定

- 不建数据库，使用 JSON/JSONL。
- 每个用户的数据在 `userdata/<principalId>/`，互不读取。
- 改代码先建分支，自测后提交；合并 main、推送远程要经过确认。
- UI 配色和字体集中在 [src/theme.js](src/theme.js)。
- **文档整理约定**：过时或临时的旧文档不删除，统一用 `git mv` 移入 `docs/legacy/`，在该目录 README 索引里标注**整理日期**和**文档是干什么的**，并在文件标题下补一行归档说明。当前有效的说明文档保持最新：实现基线 `REQUIREMENTS.md`、总览 `README.md`、手机端 `app/README.md`、开发方向 `docs/development-directions.md`。
