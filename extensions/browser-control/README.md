# Jarvis Browser Control（Edge 插件）

让 Jarvis 通过本地服务控制 Edge：打开页面、执行脚本、在页面上下文里发请求（带登录态）、截图、点按钮、填表。

## 结构

```
browser-control/
├── manifest.json    # Edge 扩展（Manifest V3）
├── background.js    # 插件后台：连接本地 WS，执行指令
├── popup.html/js    # 插件状态面板
└── server.mjs       # 本地控制服务：WS 9377（插件）/ HTTP 9378（Jarvis）
```

## 安装（一次性）

1. 启动本地服务：

```bash
node E:/Jarvis/extensions/browser-control/server.mjs
```

2. Edge 打开 `edge://extensions` → 打开「开发人员模式」→「加载解压缩的扩展」→ 选择 `E:\Jarvis\extensions\browser-control`
3. 点插件图标，看到「已连接」即成功。

## 使用（Jarvis 侧）

```bash
# 健康检查
curl http://127.0.0.1:9378/health

# 打开页面
curl -X POST http://127.0.0.1:9378/command -d '{"action":"navigate","params":{"url":"http://example.com"}}'

# 读页面文字
curl -X POST http://127.0.0.1:9378/command -d '{"action":"page_text"}'

# 在页面上下文发请求（自动带 cookie，用于需要登录态的接口）
curl -X POST http://127.0.0.1:9378/command -d '{"action":"fetch_same_origin","params":{"url":"http://testmall.punch.com.cn/Master/QueryGoodsInfo","method":"POST","headers":{"Content-Type":"application/json"},"body":"{\"objId\":\"12477\",\"prodcd\":\"SSWH\"}"}}'
```

## 指令一览

| action | 参数 | 说明 |
|---|---|---|
| ping | — | 连通测试 |
| list_tabs | — | 列出所有标签页 |
| navigate | url, tabId?, wait?, timeoutMs? | 打开/跳转页面，默认等加载完成 |
| page_text | tabId? | 读页面可见文字 |
| page_html | tabId? | 读页面 HTML |
| eval | code, tabId? | 在页面隔离环境执行 JS（async 函数体） |
| fetch_same_origin | url, method?, headers?, body?, tabId? | 在页面上下文 fetch（带登录 cookie） |
| screenshot | tabId? | 截当前窗口可见区域（返回 dataURL） |
| click | selector, tabId? | 点击元素 |
| fill | selector, value, tabId? | 填表单并触发 input/change |

## 安全说明

- 只监听 `127.0.0.1`，外部网络无法访问
- WS 只接受 `chrome-extension://` 来源，网页无法连入控制
- HTTP 接口拒绝浏览器 Origin、校验 Host，防网页 CSRF / DNS rebinding
- `eval` / `fetch_same_origin` 只应在受信任的本地控制流中使用
