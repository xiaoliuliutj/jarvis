// 短链接 Demo — MySQL 持久化 + Redis 缓存与访问计数
// 启动：MYSQL_PASSWORD=xxx node server.mjs
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import mysql from 'mysql2/promise';
import { createClient } from 'redis';

const PORT = 8080;
const DB_NAME = 'jarvis_demo';
const DB = {
  host: '127.0.0.1',
  port: 3306,
  user: 'root',
  password: process.env.MYSQL_PASSWORD || '',
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------- MySQL ----------
async function initMySQL() {
  const root = await mysql.createConnection({ ...DB, multipleStatements: false });
  await root.query(`CREATE DATABASE IF NOT EXISTS ${DB_NAME} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await root.changeUser({ database: DB_NAME });
  await root.query(`CREATE TABLE IF NOT EXISTS short_links (
    id INT AUTO_INCREMENT PRIMARY KEY,
    code VARCHAR(16) NOT NULL UNIQUE,
    url VARCHAR(2048) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await root.end();
  console.log('[mysql] database & table ready');
  return mysql.createPool({ ...DB, database: DB_NAME, waitForConnections: true, connectionLimit: 5 });
}

// ---------- Redis ----------
const redis = createClient({ url: 'redis://127.0.0.1:6379' });
redis.on('error', e => console.error('[redis]', e.message));
await redis.connect();
console.log('[redis] connected');

const pool = await initMySQL();

// ---------- helpers ----------
const CODE_CHARS = 'abcdefghijkmnpqrstuvwxyz23456789';
function genCode(len = 6) {
  let s = '';
  for (let i = 0; i < len; i++) s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return s;
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(obj));
}
async function readBody(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body;
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = u.pathname;

  try {
    // 静态首页
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    // 创建短链
    if (req.method === 'POST' && p === '/api/shorten') {
      const body = await readBody(req);
      let url = '';
      try { url = String(JSON.parse(body).url || '').trim(); } catch {}
      if (!/^https?:\/\/.+/.test(url)) return json(res, 400, { ok: false, error: '需要合法的 http(s) URL' });

      let code = genCode();
      for (let i = 0; i < 5; i++) {
        try {
          await pool.query('INSERT INTO short_links (code, url) VALUES (?, ?)', [code, url]);
          break;
        } catch (e) {
          if (e.code === 'ER_DUP_ENTRY' && i < 4) { code = genCode(); continue; }
          throw e;
        }
      }
      // 预热缓存（EX 1 小时）
      await redis.set(`cache:link:${code}`, url, { EX: 3600 });
      return json(res, 200, { ok: true, code, shortUrl: `http://127.0.0.1:${PORT}/${code}`, url });
    }

    // 列表
    if (req.method === 'GET' && p === '/api/links') {
      const [rows] = await pool.query(
        'SELECT code, url, created_at FROM short_links ORDER BY id DESC LIMIT 20'
      );
      const out = [];
      for (const r of rows) {
        const hits = Number(await redis.get(`hits:${r.code}`)) || 0;
        out.push({ code: r.code, url: r.url, hits, createdAt: r.created_at });
      }
      return json(res, 200, { ok: true, links: out });
    }

    // 统计
    const statMatch = p.match(/^\/api\/stats\/([a-z0-9]{4,16})$/);
    if (req.method === 'GET' && statMatch) {
      const code = statMatch[1];
      const [rows] = await pool.query('SELECT code, url FROM short_links WHERE code = ?', [code]);
      if (!rows.length) return json(res, 404, { ok: false, error: 'not found' });
      const hits = Number(await redis.get(`hits:${code}`)) || 0;
      const cached = await redis.exists(`cache:link:${code}`);
      return json(res, 200, { ok: true, code, url: rows[0].url, hits, cached: cached === 1 });
    }

    // 短链跳转（Redis 缓存优先 + INCR 计数）
    const jumpMatch = p.match(/^\/([a-z0-9]{4,16})$/);
    if (req.method === 'GET' && jumpMatch) {
      const code = jumpMatch[1];
      let url = await redis.get(`cache:link:${code}`);
      let source = 'redis';
      if (!url) {
        const [rows] = await pool.query('SELECT url FROM short_links WHERE code = ?', [code]);
        if (!rows.length) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('短链不存在喵');
        }
        url = rows[0].url;
        source = 'mysql';
        await redis.set(`cache:link:${code}`, url, { EX: 3600 });
      }
      const hits = await redis.incr(`hits:${code}`);
      res.writeHead(302, { Location: url, 'X-Cache': source, 'X-Hits': String(hits) });
      return res.end();
    }

    json(res, 404, { ok: false, error: 'NOT_FOUND' });
  } catch (e) {
    console.error('[server]', e);
    json(res, 500, { ok: false, error: String(e.message || e) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[demo] http://127.0.0.1:${PORT}`);
});
