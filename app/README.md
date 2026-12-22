# Jarvis 手机 App（安卓）

不经过微信，直接连本机 Bridge 的手机端入口：手机浏览器/PWA 页面 + 安卓 WebView 壳（含原生能力扩展）。日常以 App 端为主要入口。

```
app/
  web/        移动端聊天页（PWA，Bridge 的 app adapter 直接托管）；dl/ 存放 APK 与 latest.json
  android/    安卓 App（Android Studio 工程，Java；当前版本 0.5.4）
```

## 架构

```text
安卓 App / 手机浏览器
        │  HTTP + WebSocket（token 鉴权）
        ▼
bridge/adapters/app.mjs（独立端口，默认 0.0.0.0:17779）
        │  onMessage（复用 Bridge 的 routeIncoming）
        │  device_event（票务 / 邮箱 / 支付通知 / 银行短信）
        ▼
principal（当前映射到 owner：user_1efb13a1ec）
        ▼
ConversationService / 工具链 / 记忆 / 工作区 / 通知监听记账与行程同步
        │
        └─ 回复经 adapter.send / sendFile 推回手机
```

- App 与微信是**两个 adapter**，共用同一套 principal、会话、记忆和权限。
- 微信照常可用；App 只是多了一个入口。
- 身份映射：`config/principals.json` 里 owner 的 `accounts` 增加了
  `{ "sourceType": "app", "accountId": "default", "externalUserId": "owner" }`；
  `core/principals.mjs` 的 `resolvePrincipal` 会匹配 `accounts` 数组。

## 启用步骤

1. 确认 `config/bridge.json` 中 `adapters.app.enabled = true`（**示例模板默认是 `false`，复制后要手动改成 `true`**，否则 17779 端口不监听、手机端会白屏）：
   ```json
   "app": { "enabled": true, "accounts": ["default"], "port": 17779, "host": "0.0.0.0" }
   ```
2. 重启 Bridge（**会短暂中断当前微信会话**，建议没在聊天时操作）。
3. 首次部署需要**手动生成** owner 令牌（不会自动生成）：
   `mkdir -p userdata/app-adapter && node -e "console.log(require('crypto').randomBytes(24).toString('hex'))" > userdata/app-adapter/owner-token.txt`
   令牌文件在 `userdata/app-adapter/owner-token.txt`，勿外传。
4. 手机和电脑连同一个 Wi-Fi，浏览器打开：
   `http://<电脑局域网IP>:17779`
   - Windows 防火墙需要放行 17779（首次运行 Bridge 时可能弹窗，选择允许）。
   - 如果想用 App：Android Studio 打开 `app/android` 构建安装（当前 0.5.4），填写同样的地址和 token。
5. 在页面「设置」里填入地址和 token，即可开始聊天。

> 电脑 IP 可用 `ipconfig` 查看（IPv4 地址，通常 192.168.x.x）。

## 页面结构

底部导航：**会话 / 应用 / 用量 / 设置**。

- **会话**：流式对话、附件上传、图片/文件查看、上下文用量条与手动压缩按钮、任务栏；本地缓存最近 120 条消息 + 增量同步（`/api/v1/sync`），断线重连后同步回合状态。
- **应用**：图标墙，目前有 **日程**、**定时任务**、**账本**（按月查看、预算进度）；日程/定时任务可新建、修改、删除、归档查看。
- **用量**：轮数 / LLM 调用次数 / token 总量 / 缓存读利用率 / 估算费用 / 对话明细 / 价格设置。
- **设置**：AI 人设、模型与能力（每用户模型配置、测试连通、上下文窗口）、Jarvis 工具（系统工具 + 外接工具 + 用户工具）、通知设置、自启动设置、应用设置（服务器地址 / 令牌 / 版本更新）。

## API（App adapter）

鉴权：账号 token `Authorization: Bearer <token>`（文件下载可用 `?token=`）；owner 能力再带 `X-Owner-Token` 或 `?ownerToken=`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 移动端聊天页（PWA） |
| GET | `/health` | 健康检查（免鉴权） |
| POST | `/api/message` | `{ text, attachments?: [{ fileName, kind, dataBase64 }] }` |
| GET | `/api/history` | 读取当前会话最近文本消息 |
| GET | `/api/file/:id` | 下载 Jarvis 发来的文件 |
| WS | `/ws?token=&device=` | 收发消息 / 文件 / 通知 / 回合状态；`device_event` 上报 |
| POST | `/api/v1/auth/register\|login` | 注册 / 登录（昵称 + 账号 + 密码） |
| GET/PUT | `/api/v1/me`、`/api/v1/persona`、`/api/v1/settings` | 账号、人设、设置 |
| GET | `/api/v1/session/current\|history`、`/api/v1/sync`、`/api/v1/read` | 会话读取与增量同步 |
| POST | `/api/v1/session/message`、`/api/v1/session/compact` | 发消息 / 手动压缩上下文 |
| GET/POST/PUT/DELETE | `/api/v1/schedules`、`/api/v1/crons` | 日程与定时任务管理 |
| GET | `/api/v1/ledger` | 账本按月汇总 / 明细 |
| GET | `/api/v1/tasks`、`/api/v1/context`、`/api/v1/mood` | 任务栏、上下文、心情 |
| GET | `/api/v1/tools`、`/api/v1/tools/:id` | Jarvis 工具目录与启用状态 |
| GET | `/api/v1/usage/summary\|messages\|message\|pricing\|records` | 用量统计与明细 |
| GET/POST | `/api/v1/settings/models`、`.../models/:id/test` | 每用户模型配置与测试 |
| GET/POST | `/api/v1/admin/approvals`、`.../:id/decide` | 管理员授权请求审批 |
| GET/POST/DELETE | `/api/v1/devices`、`/api/v1/app/version`、`/api/v1/image-feedback` | 设备、版本、图片反馈 |

提醒投递：cron / 日程提醒优先发到已注册的 App 设备（手机离线时先排队、重连后补发）；App 投递异常时回退微信等账号（见 `bridge/server.mjs` 的 `sendToPrincipal` 与 `core/delivery.mjs`）。

限制：单条消息 20000 字；单附件 20MB、最多 3 个；每设备 30 条/分钟；WS 离线时内存队列保留最近 50 条。

## 安全边界（重要）

- 只适合**家庭局域网**。当前是 HTTP + Bearer token，**不要直接映射到公网**。
- 后续做公网访问时，必须加：反向代理 HTTPS、独立鉴权、限流、审计日志，或走 Tailscale/Cloudflare Tunnel 之类的隧道。
- token 存在 `userdata/app-adapter/owner-token.txt`（已在 gitignore 的 userdata 下），不要发到公开群里。
- App 端发来的文件走 Bridge 现有的收件箱落盘和 30 天清理策略。

## 安卓 App（0.5.4）

- 位置：`app/android/`，Java + 平台 WebView，无第三方 UI 依赖（不需要 AndroidX）。
- `compileSdk 34`、`minSdk 24`；`usesCleartextTraffic=true` 仅为局域网 http 连接。
- 首次打开填写「服务器地址 + token + 设备标识」，之后自动加载。
- 支持网页里的文件选择（`onShowFileChooser`）；内置检查更新（读取 `/api/v1/app/version`，APK 在 `app/web/dl/`，通过系统下载安装）。
- 原生能力（通过 `android_native` 外接工具与设备事件调用）：
  - `NotifyService`：前台服务 + WebSocket 长连接，收到回复发系统通知；开机 / 升级后自动拉起，链式精确闹钟看门狗保活（无 FCM / GMS）。
  - `TicketNotificationListener`（通知使用权）：票务通知（12306 等）→ `device_event(ticket_notification)` 自动同步行程；邮箱 App 通知 → `device_event(email_notification)` 触发邮件处理；微信支付 / 支付宝 / 云闪付 / 银行 App 支付通知 → `device_event(payment_notification)` 自动记账。
  - `SmsPushReceiver`：新短信以 `device_event(sms_received)` 转发（只读，用于自动记账）；`SmsHelper` 提供短信只读查询。
  - `AlarmHelper` + `AlarmAutoConfirmService`：通过系统 AlarmClock Intent 创建闹钟，ColorOS 上由无障碍服务自动点保存（仅监听系统时钟窗口）。
  - `LocationHelper`：系统缓存 / 实时定位（`android_location`）。
  - `android_app_status`：读取 App 版本、通知使用权、短信 / 定位权限、后台服务运行状态。
- 权限：通知、闹钟（SET_ALARM）、定位、读取短信、通知使用权、无障碍服务、精确闹钟、忽略电池优化，需在系统设置中按需授予；「设置 → 通知设置 / 自启动设置 / 应用设置」提供入口。
- 构建：Android Studio 直接 Open `app/android`；或 `gradle assembleDebug`（release 需签名配置）。

## 账号体系

- App 支持注册 / 登录：昵称 + 账号 + 密码，密码只存 scrypt hash。
- 存储：`userdata/_auth/users.json`（0600，Agent 文件工具不可访问）。
- owner 权限**只由 owner token 决定**，与普通账号的 `ownerId` 字段无关。
- 每个账号对应自己的 principal，会话 / 记忆 / 工作区互相隔离。

## 已知限制 / 下一步

- 无系统级推送（国内无 GMS/FCM）：依赖前台服务长连接 + 看门狗保活；强行停止 App 后服务不会自动恢复。
- 历史消息会从服务端读取最近 80 条，文件 / 图片气泡不回放。
- 暂不支持语音 / 视频消息（可复用现有文件通道逐步加）。
- 公网访问需要隧道与 HTTPS（当前仅家庭局域网）。
