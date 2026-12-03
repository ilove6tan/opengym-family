// 量每個接口花多少計算時間（驗收 A8：免費方案每個請求 10 毫秒）
// 做法：在 Node 裡直接呼叫同一份 Worker 程式，資料庫換成記憶體裡的 SQLite（同步、幾乎不花時間），
//       用 process.cpuUsage 量每個請求用掉的處理器時間
// 抓不到什麼：Cloudflare 機器和這台 Mac 速度不同、Cloudflare 自己的開銷；上線後要用 Cloudflare 的紀錄再確認
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../src/index.js';
import { FakePasskey } from './fake-passkey.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sqlite = new DatabaseSync(':memory:');
for (const f of fs.readdirSync(path.join(HERE, '../migrations')).sort()) sqlite.exec(fs.readFileSync(path.join(HERE, '../migrations', f), 'utf8'));

// 最小的 D1 替身：只做這份程式用到的 prepare/bind/first/all/run/batch
class Stmt {
  constructor(sql, args = []) { this.sql = sql; this.args = args; }
  bind(...a) { return new Stmt(this.sql, a); }
  async first() { return this._first(); }
  _first() { return sqlite.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: sqlite.prepare(this.sql).all(...this.args) }; }
  async run() { return this._run(); }
  _run() { const r = sqlite.prepare(this.sql).run(...this.args); return { meta: { changes: Number(r.changes) } }; }
}
const DB = {
  prepare: sql => new Stmt(sql),
  async batch(stmts) {
    sqlite.exec('BEGIN');
    try { const out = stmts.map(s => s._run()); sqlite.exec('COMMIT'); return out; }
    catch (e) { sqlite.exec('ROLLBACK'); throw e; }
  },
};
const ORIGIN = 'http://localhost:8787';
const env = { DB, ORIGIN, RP_ID: 'localhost', INVITE_ONLY: '1', FIRST_USER_ADMIN: '1', ALLOW_GUEST: '0', DEFAULT_LANG: 'zh-TW', SESSION_SECRET: 'x'.repeat(64) };

const times = {};
const jar = {};
async function call(who, method, p, body) {
  const h = { 'sec-fetch-site': 'same-origin' };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (jar[who]) h.cookie = jar[who];
  const req = new Request(ORIGIN + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const t0 = process.cpuUsage();
  const res = await worker.fetch(req, env);
  const data = await res.json();
  const d = process.cpuUsage(t0);
  const ms = (d.user + d.system) / 1000;
  (times[method + ' ' + p] ||= []).push(ms);
  for (const c of res.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); if (k === 'gymsid') jar[who] = v ? `gymsid=${v}` : undefined; }
  return { status: res.status, body: data };
}

// 第一個人（邀請制下第一個人要先有碼：直接寫一張進資料庫，跟之後上線的做法一樣）
sqlite.prepare("INSERT INTO invites (code, used_by, created, data) VALUES ('FIRST', NULL, '2026-01-01', '{}')").run();
const keys = {};
async function reg(who, name, code) {
  keys[who] = new FakePasskey({ rpId: 'localhost', origin: ORIGIN });
  const o = await call(who, 'POST', '/api/register/options', { name, code });
  return call(who, 'POST', '/api/register/verify', { cid: o.body.cid, credential: keys[who].register(o.body.options) });
}
async function login(who) {
  const o = await call(who, 'POST', '/api/login/options', {});
  return call(who, 'POST', '/api/login/verify', { cid: o.body.cid, credential: keys[who].login(o.body.options) });
}

const ROUNDS = 30;
await reg('owner', '擁有者', 'FIRST');
for (let i = 0; i < ROUNDS; i++) {
  const code = (await call('owner', 'POST', '/api/admin/invites/new', { note: 'n' + i })).body.invite.code;
  const who = 'u' + i;
  const r = await reg(who, '家人' + i, code);
  if (r.status !== 200) throw new Error('註冊失敗 ' + JSON.stringify(r));
  await call(who, 'GET', '/api/me');
  await call(who, 'GET', '/api/config');
  await call(who, 'POST', '/api/logout', {});
  await login(who);
  await call(who, 'POST', '/api/logout/all', {});
  await call('owner', 'GET', '/api/admin/invites');
  const spare = (await call('owner', 'POST', '/api/admin/invites/new', { note: 's' })).body.invite.code;
  await call('owner', 'POST', '/api/admin/invites/revoke', { code: spare });
  await call('anon', 'GET', '/api/health');
}

const rows = Object.entries(times).map(([k, v]) => {
  const warm = v.slice(1).sort((a, b) => a - b);
  return { 接口: k, 次數: v.length, 第一次: v[0].toFixed(2), 中位數: warm[Math.floor(warm.length / 2)]?.toFixed(2), 最大: Math.max(...warm).toFixed(2) };
});
console.table(rows);
const worst = Math.max(...rows.map(r => +r.最大));
console.log(`暖機後最慢一次：${worst.toFixed(2)} 毫秒（上限 10）`);
process.exit(worst < 10 ? 0 : 1);
