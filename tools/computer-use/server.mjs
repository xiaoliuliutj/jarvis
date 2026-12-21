// Jarvis Computer Use — Playwright 驱动的浏览器/页面级 computer use 服务
// 用系统 Edge + 持久化 profile，元素级操作（不靠坐标猜）
// 默认无头模式（后台静默操作、不弹窗口）；需要肉眼调试时设 COMPUTER_USE_HEADED=1
// 本喵(或其他本地进程)通过 POST http://127.0.0.1:9379/cmd 调用
import http from 'http';
import { chromium } from 'playwright-core';

const PORT = 9379;
const PROFILE = 'E:/Jarvis/tools/computer-use/profile';
const HEADLESS = process.env.COMPUTER_USE_HEADED !== '1';

let context = null;
let page = null;

async function ensure() {
  if (!context) {
    context = await chromium.launchPersistentContext(PROFILE, {
      channel: 'msedge',
      headless: HEADLESS,
      viewport: { width: 1440, height: 900 },
    });
    const pages = context.pages();
    page = pages[0] || await context.newPage();
    context.on('page', async p => { if (!page || page.isClosed()) page = p; });
  }
  if (!page || page.isClosed()) page = await context.newPage();
  return page;
}

async function cmd(action, p) {
  const pg = await ensure();
  switch (action) {
    case 'open': {
      await pg.goto(p.url, { waitUntil: 'domcontentloaded', timeout: p.timeout || 30000 });
      return { url: pg.url(), title: await pg.title() };
    }
    case 'click': {
      const t = { timeout: p.timeout || 10000 };
      if (p.selector) await pg.click(p.selector, t);
      else if (p.text) await pg.getByText(p.text, { exact: false }).first().click(t);
      else if (p.role && p.name) await pg.getByRole(p.role, { name: p.name }).first().click(t);
      else throw new Error('click 需要 selector / text / (role+name)');
      return { clicked: true };
    }
    case 'fill': {
      if (!p.selector) throw new Error('fill 需要 selector');
      await pg.fill(p.selector, p.value ?? '');
      return { ok: true };
    }
    case 'type': {
      await pg.keyboard.type(p.text || '', { delay: p.delay ?? 10 });
      return { ok: true };
    }
    case 'press': {
      await pg.keyboard.press(p.key || 'Enter');
      return { ok: true };
    }
    case 'text': {
      return await pg.evaluate(() => (document.body ? document.body.innerText.slice(0, 100000) : ''));
    }
    case 'html': {
      return await pg.evaluate(() => document.documentElement.outerHTML.slice(0, 200000));
    }
    case 'title': return await pg.title();
    case 'url': return pg.url();
    case 'shot': {
      const path = p.path || 'E:/Jarvis/tools/computer-use/shot.png';
      await pg.screenshot({ path, fullPage: !!p.full });
      return { path };
    }
    case 'eval': {
      if (!p.code) throw new Error('eval 需要 code');
      return await pg.evaluate(p.code);
    }
    case 'wait': {
      if (p.selector) await pg.waitForSelector(p.selector, { timeout: p.timeout || 15000 });
      else await new Promise(r => setTimeout(r, p.ms || 1000));
      return { ok: true };
    }
    case 'tabs': {
      return context.pages().map((x, i) => ({ i, url: x.url(), title: '' }));
    }
    case 'newtab': {
      page = await context.newPage();
      if (p.url) await page.goto(p.url, { waitUntil: 'domcontentloaded', timeout: p.timeout || 30000 });
      return { url: page.url() };
    }
    case 'close': {
      if (context) await context.close();
      context = null; page = null;
      return { closed: true };
    }
    default: throw new Error('unknown action: ' + action);
  }
}

const server = http.createServer((req, res) => {
  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };
  if (req.method !== 'POST' || req.url !== '/cmd') return send(404, { ok: false, error: 'NOT_FOUND' });
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const { action, params } = JSON.parse(body || '{}');
      if (!action) return send(400, { ok: false, error: 'MISSING_ACTION' });
      const result = await cmd(action, params || {});
      send(200, { ok: true, result });
    } catch (e) {
      send(500, { ok: false, error: String(e && e.message ? e.message : e) });
    }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('[computer-use] listening on 127.0.0.1:' + PORT);
});
