// Jarvis Browser Control — 本地控制服务
// 插件 WebSocket → 127.0.0.1:9377；本喵(或其他本地进程) HTTP → 127.0.0.1:9378
// 安全：只绑定回环地址；WS 只接受 chrome-extension:// 来源；HTTP 拒绝浏览器跨域 Origin。
import http from 'http';
import fs from 'fs';
import pathMod from 'path';
import { WebSocketServer } from 'ws';

const WS_PORT = 9377;
const HTTP_PORT = 9378;
const DEFAULT_TIMEOUT = 30000;

let extSocket = null;
let extInfo = { connectedAt: null, version: null };
let seq = 0;
const pending = new Map(); // id -> {resolve, reject, timer}

const wss = new WebSocketServer({ host: '127.0.0.1', port: WS_PORT, verifyClient: info => {
  const origin = info.origin || '';
  // 扩展 service worker 的来源是 chrome-extension://；无 Origin 的本地测试也放行
  return origin === '' || origin === 'null' || origin.startsWith('chrome-extension://');
} });

wss.on('connection', ws => {
  extSocket = ws;
  extInfo = { connectedAt: new Date().toISOString(), version: null };
  console.log('[browser-control] 插件已连接');

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'hello') { extInfo.version = msg.version || null; return; }
    if (typeof msg.id === 'undefined') return;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error || 'extension error'));
  });

  ws.on('close', () => {
    if (extSocket === ws) {
      extSocket = null;
      extInfo = { connectedAt: null, version: null };
      console.log('[browser-control] 插件断开');
    }
  });
});

// 心跳：让插件 service worker 不进入空闲挂起（MV3 下 WS 消息活动会重置空闲计时器）
setInterval(() => {
  if (extSocket && extSocket.readyState === 1) {
    try { extSocket.send(JSON.stringify({ type: 'keepalive', at: Date.now() })); } catch {}
  }
}, 20000);

function callExtension(action, params = {}, timeoutMs = DEFAULT_TIMEOUT) {
  return new Promise((resolve, reject) => {
    if (!extSocket || extSocket.readyState !== 1) {
      return reject(new Error('EXT_NOT_CONNECTED: 插件未连接，请先在 Edge 中启用插件'));
    }
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`TIMEOUT: ${action} 超过 ${timeoutMs}ms 未返回`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    extSocket.send(JSON.stringify({ id, action, params }));
  });
}

/**
 * 截图自动落盘：dataUrl → 本地文件，只把路径返回给调用方。
 * 避免 1MB+ 的 base64 字符串进入模型上下文（token 从 ~30 万降到 ~20）。
 */
function persistShot(result, params = {}) {
  if (!result || !result.dataUrl) return result;
  try {
    const b64 = String(result.dataUrl).replace(/^data:image\/\w+;base64,/, '');
    const outPath = params.path || pathMod.join('E:/Jarvis/extensions/browser-control/shots', `shot-${Date.now()}.png`);
    fs.mkdirSync(pathMod.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, Buffer.from(b64, 'base64'));
    return { tabId: result.tabId, path: outPath };
  } catch {
    return result; // 落盘失败退回原样，不阻断调用
  }
}

const server = http.createServer(async (req, res) => {
  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };

  // 防 DNS rebinding / 网页 CSRF：Host 必须是 127.0.0.1 / localhost
  const host = String(req.headers.host || '');
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) {
    return send(403, { ok: false, error: 'FORBIDDEN_HOST' });
  }
  // 浏览器页面发起的请求会带 Origin；本地进程(curl/node)不带
  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    return send(403, { ok: false, error: 'FORBIDDEN_ORIGIN' });
  }

  if (req.method === 'GET' && req.url === '/health') {
    return send(200, {
      ok: true,
      extension: extSocket ? 'connected' : 'disconnected',
      version: extInfo.version,
      since: extInfo.connectedAt,
    });
  }

  if (req.method === 'POST' && req.url === '/command') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      let payload;
      try { payload = JSON.parse(body || '{}'); } catch {
        return send(400, { ok: false, error: 'BAD_JSON' });
      }
      const { action, params, timeoutMs } = payload;
      if (!action) return send(400, { ok: false, error: 'MISSING_ACTION' });
      try {
        const result = await callExtension(action, params || {}, timeoutMs || DEFAULT_TIMEOUT);
        send(200, { ok: true, result: persistShot(result, params || {}) });
      } catch (err) {
        const msg = String(err && err.message ? err.message : err);
        const code = msg.startsWith('EXT_NOT_CONNECTED') ? 503 : msg.startsWith('TIMEOUT') ? 504 : 500;
        send(code, { ok: false, error: msg });
      }
    });
    return;
  }

  send(404, { ok: false, error: 'NOT_FOUND' });
});

server.listen(HTTP_PORT, '127.0.0.1', () => {
  console.log(`[browser-control] WS     ws://127.0.0.1:${WS_PORT}  (插件连接)`);
  console.log(`[browser-control] HTTP   http://127.0.0.1:${HTTP_PORT}  (本喵调用)`);
  console.log(`[browser-control] health http://127.0.0.1:${HTTP_PORT}/health`);
});

process.on('SIGINT', () => {
  try { extSocket && extSocket.close(); } catch {}
  process.exit(0);
});
