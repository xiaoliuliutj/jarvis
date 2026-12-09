// Jarvis Browser Control — background service worker (MV3)
// 常驻连接本地控制服务 ws://127.0.0.1:9377，接收指令并执行。

const WS_URL = 'ws://127.0.0.1:9377';
const RECONNECT_MS = 3000;
const ALARM_NAME = 'jbc-keepalive';

let socket = null;
let reconnectTimer = null;
let lastError = '';
let connectedAt = 0;

function logStatus(status, detail = '') {
  chrome.storage.local.set({
    status,
    detail,
    updatedAt: new Date().toISOString(),
    connectedAt: status === 'connected' ? Date.now() : connectedAt,
  }).catch(() => {});
}

function connect() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  try {
    socket = new WebSocket(WS_URL);
  } catch (err) {
    lastError = String(err);
    logStatus('error', lastError);
    scheduleReconnect();
    return;
  }

  socket.onopen = () => {
    lastError = '';
    connectedAt = Date.now();
    logStatus('connected', '');
    send({ type: 'hello', version: chrome.runtime.getManifest().version });
  };

  socket.onclose = () => {
    logStatus('disconnected', lastError || 'connection closed');
    scheduleReconnect();
  };

  socket.onerror = () => {
    lastError = 'websocket error（本地服务没开？）';
    logStatus('error', lastError);
    try { socket.close(); } catch {}
  };

  socket.onmessage = async event => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg && msg.type === 'keepalive') return; // 心跳保持 service worker 存活
    if (!msg || typeof msg.id === 'undefined') return;
    try {
      const result = await handleCommand(msg.action, msg.params || {});
      send({ id: msg.id, ok: true, result });
    } catch (err) {
      send({ id: msg.id, ok: false, error: String(err && err.message ? err.message : err) });
    }
  };
}

function send(obj) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try { socket.send(JSON.stringify(obj)); return true; } catch { return false; }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, RECONNECT_MS);
}

// ── 指令处理 ────────────────────────────────────────────────────────────

async function handleCommand(action, params) {
  switch (action) {
    case 'ping':
      return { pong: true, at: Date.now() };

    case 'list_tabs':
      return (await chrome.tabs.query({})).map(t => ({
        id: t.id, title: t.title, url: t.url, active: t.active, windowId: t.windowId, status: t.status,
      }));

    case 'navigate': {
      const { url, tabId, wait = true, timeoutMs = 30000 } = params;
      if (!url) throw new Error('navigate 需要 url');
      let tab;
      if (tabId) {
        tab = await chrome.tabs.update(tabId, { url, active: true });
      } else {
        tab = await chrome.tabs.create({ url, active: true });
      }
      if (wait) await waitForComplete(tab.id, timeoutMs);
      const final = await chrome.tabs.get(tab.id);
      return { tabId: final.id, url: final.url, title: final.title, status: final.status };
    }

    case 'page_text': {
      const tabId = await ensureTabId(params.tabId);
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => (document.body ? document.body.innerText.slice(0, 200000) : ''),
      });
      return result;
    }

    case 'page_html': {
      const tabId = await ensureTabId(params.tabId);
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => document.documentElement.outerHTML.slice(0, 300000),
      });
      return result;
    }

    case 'eval': {
      const tabId = await ensureTabId(params.tabId);
      if (!params.code) throw new Error('eval 需要 code');
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: async (code) => {
          const fn = new Function('return (async () => { ' + code + '\n })()');
          const value = await fn();
          try { return JSON.parse(JSON.stringify(value === undefined ? null : value)); }
          catch { return String(value); }
        },
        args: [String(params.code)],
      });
      return result;
    }

    case 'fetch_same_origin': {
      if (!params.url) throw new Error('fetch_same_origin 需要 url');
      // 未指定 tabId 时，优先找与该 URL 同源的标签页，避免跨域失败
      const tabId = params.tabId || await findTabByOrigin(String(params.url)) || await ensureTabId();
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        func: async (url, opts) => {
          const res = await fetch(url, opts);
          const text = await res.text();
          return { status: res.status, ok: res.ok, url: res.url, body: text.slice(0, 300000) };
        },
        args: [String(params.url), {
          method: params.method || 'GET',
          headers: params.headers || {},
          body: params.body === undefined ? undefined : params.body,
          credentials: 'include',
        }],
      });
      return result;
    }

    case 'screenshot': {
      const tab = await getTab(params.tabId);
      await chrome.tabs.update(tab.id, { active: true });
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      return { tabId: tab.id, dataUrl };
    }

    case 'click': {
      const tabId = await ensureTabId(params.tabId);
      if (!params.selector) throw new Error('click 需要 selector');
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        func: (selector) => {
          const el = document.querySelector(selector);
          if (!el) return { clicked: false, error: 'element not found: ' + selector };
          el.click();
          return { clicked: true };
        },
        args: [String(params.selector)],
      });
      return result;
    }

    case 'fill': {
      const tabId = await ensureTabId(params.tabId);
      if (!params.selector) throw new Error('fill 需要 selector');
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        func: (selector, value) => {
          const el = document.querySelector(selector);
          if (!el) return { ok: false, error: 'element not found: ' + selector };
          el.focus();
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(el, String(value));
          else el.value = String(value);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true };
        },
        args: [String(params.selector), params.value === undefined ? '' : String(params.value)],
      });
      return result;
    }

    default:
      throw new Error('unknown action: ' + action);
  }
}

async function findTabByOrigin(url) {
  try {
    const u = new URL(url);
    const tabs = await chrome.tabs.query({ url: u.origin + '/*' });
    const tab = tabs.find(t => t.id);
    return tab ? tab.id : null;
  } catch { return null; }
}

async function ensureTabId(tabId) {
  if (tabId) return tabId;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || !tab.id) throw new Error('没有活动标签页，请先 navigate 或传 tabId');
  return tab.id;
}

async function getTab(tabId) {
  if (tabId) return chrome.tabs.get(tabId);
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error('没有活动标签页');
  return tab;
}

function waitForComplete(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = async () => {
      try {
        const t = await chrome.tabs.get(tabId);
        if (t.status === 'complete') return resolve(t);
      } catch (e) {
        return reject(e);
      }
      if (Date.now() - started > timeoutMs) return resolve(null);
      setTimeout(tick, 500);
    };
    tick();
  });
}

// ── 生命周期 ────────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
  connect();
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
  connect();
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name !== ALARM_NAME) return;
  if (!socket || socket.readyState === WebSocket.CLOSED) connect();
});

connect();
