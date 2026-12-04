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
import { docToRows, diffRows } from '../../shared/sync-rows.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sqlite = new DatabaseSync(':memory:');
for (const f of fs.readdirSync(path.join(HERE, '../migrations')).sort()) sqlite.exec(fs.readFileSync(path.join(HERE, '../migrations', f), 'utf8'));

// 最小的 D1 替身：只做這份程式用到的 prepare/bind/first/all/run/batch
// 資料庫自己花的時間另外記（sqlMs）：Cloudflare 上 D1 在別台機器跑，不算進 Worker 的 10 毫秒
let sqlMs = 0;
const timed = f => { const t0 = process.cpuUsage(); try { return f(); } finally { const d = process.cpuUsage(t0); sqlMs += (d.user + d.system) / 1000; } };
class Stmt {
  constructor(sql, args = []) { this.sql = sql; this.args = args; }
  bind(...a) { return new Stmt(this.sql, a); }
  async first() { return this._first(); }
  _first() { return timed(() => sqlite.prepare(this.sql).get(...this.args) ?? null); }
  async all() { return { results: timed(() => sqlite.prepare(this.sql).all(...this.args)) }; }
  async run() { return this._run(); }
  _run() { return timed(() => this._run0()); }
  _run0() {
    const st = sqlite.prepare(this.sql);
    // 讀的句子（SELECT、RETURNING）在一批裡也要回資料，跟 D1 一樣
    if (st.columns().length) return { results: st.all(...this.args), meta: { changes: 0 } };
    const r = st.run(...this.args); return { meta: { changes: Number(r.changes) } };
  }
}
const DB = {
  prepare: sql => new Stmt(sql),
  async batch(stmts) {
    timed(() => sqlite.exec('BEGIN'));
    try { const out = stmts.map(s => s._run()); timed(() => sqlite.exec('COMMIT')); return out; }
    catch (e) { timed(() => sqlite.exec('ROLLBACK')); throw e; }
  },
};
const ORIGIN = 'http://localhost:8787';
const env = { DB, ORIGIN, RP_ID: 'localhost', INVITE_ONLY: '1', FIRST_USER_ADMIN: '1', ALLOW_GUEST: '0', DEFAULT_LANG: 'zh-TW', TRAINERS: 'on', SESSION_SECRET: 'x'.repeat(64) };

const times = {}, jsTimes = {};
// 來源地址：帳號類接口每個地址每分鐘限 60 次，量時間時每回合換一個地址，不讓限制擋住
let ip = '10.0.0.1';
const jar = {};
async function call(who, method, p, body, { noTime = false } = {}) {
  const h = { 'sec-fetch-site': 'same-origin', 'cf-connecting-ip': ip };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (jar[who]) h.cookie = jar[who];
  const req = new Request(ORIGIN + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const t0 = process.cpuUsage(), s0 = sqlMs;
  const res = await worker.fetch(req, env);
  const data = await res.json();
  const d = process.cpuUsage(t0);
  const ms = (d.user + d.system) / 1000;
  if (!noTime) { (times[method + ' ' + p.split('?')[0]] ||= []).push(ms); (jsTimes[method + ' ' + p.split('?')[0]] ||= []).push(ms - (sqlMs - s0)); }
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

// ---------- 第 3 段：管理員看全家、單人頁（每人 5 年份資料），帳號設定 ----------
// 5 年份：每 2.3 天練一次、每次 6 個動作各 4 組（跟第 2 段量上傳時同一套假資料）
const fixture = JSON.parse(fs.readFileSync(path.join(HERE, '../../baseline/fixtures/charlie_after_first_workout.json'), 'utf8')).state;
function fiveYears() {
  const S = structuredClone(fixture), w0 = fixture.workouts[0];
  S.workouts = []; S.edited = { ...(S.edited || {}) };
  let t = 1700000000000;
  for (let i = 0; i < 5 * 156; i++) {
    t += 2.3 * 86400000;
    const id = 'w' + i.toString(36).padStart(8, '0');
    S.workouts.push({ ...w0, id, d: new Date(t).toISOString().slice(0, 10), start: t, end: t + 3600000,
      entries: ['0043', '0025', '2330', '0586', '0101', '0202'].map(e => ({ id: e, sets: [0, 1, 2, 3].map(k => ({ w: 40 + k * 2.5, r: 8, done: true, sid: 's' + i + e + k, at: t + k * 90000 })) })), prs: [], vol: 4000 });
    S.edited['workouts:' + id] = t;
  }
  return S;
}
const big = fiveYears();
const empty = { keys: [], rows: new Map() };
const family = ['owner', 'u0', 'u1', 'u2'];
for (const who of ['u0', 'u1', 'u2']) await login(who);
for (const who of family) {
  const r = await call(who, 'PUT', '/api/data', { baseRev: 0, stamped: true, ...diffRows(empty, docToRows(structuredClone(big))) }, { noTime: true });
  if (r.status !== 200) throw new Error('放 5 年份資料失敗 ' + JSON.stringify(r.body));
}
const users = (await call('owner', 'GET', '/api/admin/users')).body.users;
const proof = async who => { const o = await call(who, 'POST', '/api/login/options', {}, { noTime: true }); return { cid: o.body.cid, credential: keys[who].login(o.body.options) }; };
for (let i = 0; i < ROUNDS; i++) {
  ip = '10.0.1.' + i;
  await call('owner', 'GET', '/api/admin/users');
  for (const u of users.slice(0, 4)) await call('owner', 'GET', '/api/admin/user?id=' + u.id);
  await call('u0', 'GET', '/api/account/passkeys');
  const add = await call('u0', 'POST', '/api/account/passkeys/options', await proof('u0'));
  const extra = new FakePasskey({ rpId: 'localhost', origin: ORIGIN });
  await call('u0', 'POST', '/api/account/passkeys/verify', { cid: add.body.cid, credential: extra.register(add.body.options), name: '平板' + i });
  await call('u0', 'POST', '/api/account/passkeys/rename', { id: extra.id, name: '改名' + i });
  await call('u0', 'DELETE', '/api/account/passkeys?id=' + encodeURIComponent(extra.id), await proof('u0'));
  const link = await call('u0', 'POST', '/api/account/device-link', await proof('u0'));
  const lo = await call('new' + i, 'POST', '/api/device-link/options', { code: link.body.code });
  const phone = new FakePasskey({ rpId: 'localhost', origin: ORIGIN });
  const v = await call('new' + i, 'POST', '/api/device-link/verify', { code: link.body.code, cid: lo.body.cid, credential: phone.register(lo.body.options) });
  if (v.status !== 200) throw new Error('換機失敗 ' + JSON.stringify(v.body));
  // 換機後那支刪掉，Face ID 不會越加越多
  await call('u0', 'DELETE', '/api/account/passkeys?id=' + encodeURIComponent(phone.id), await proof('u0'), { noTime: true });
  const rec = await call('owner', 'POST', '/api/admin/user/recovery', { id: users[2].id });
  void rec;
  await login('u1');
  await call('owner', 'POST', '/api/admin/user/disable', { id: users[3].id, disabled: true });
  await call('owner', 'POST', '/api/admin/user/disable', { id: users[3].id, disabled: false });
  await call('owner', 'POST', '/api/admin/user/role', { id: users[3].id, admin: i % 2 === 0 });
}
// ---------- 第 4 段：家人教練（擁有者當教練，3 個家人連線，每人 5 年份） ----------
await call('owner', 'POST', '/api/admin/user/trainer', { id: users[0].id, free: true }, { noTime: true });
const tcode = (await call('owner', 'POST', '/api/trainer/codes', { maxUses: 3, days: 7 }, { noTime: true })).body.code;
const sh = (await call('u0', 'GET', '/api/sharing', undefined, { noTime: true })).body;
const consentNow = { v: sh.consent.v, hash: sh.consent.hash };
const scopesAll = { ...sh.defaults, bodyweight: 'apply', workouts: 'apply' };
for (const who of ['u0', 'u1', 'u2']) {
  const c = await call(who, 'POST', '/api/sharing/connect', { code: tcode, consent: consentNow, scopes: scopesAll }, { noTime: true });
  await call('owner', 'POST', '/api/trainer/requests/answer', { id: c.body.id, accept: true }, { noTime: true });
}
const today = new Date().toISOString().slice(0, 10);
const oldWk = big.workouts[100].id;
for (let i = 0; i < ROUNDS; i++) {
  await call('owner', 'GET', `/api/trainer/members?today=${today}`);
  for (const u of users.slice(1, 4)) await call('owner', 'GET', `/api/trainer/member?id=${u.id}&today=${today}`);
  await call('owner', 'GET', '/api/trainer');
  const op = await call('owner', 'POST', '/api/trainer/ops', { memberId: users[1].id, ops: [{ op: 'routine.put', routine: { name: '腿日' + i, ex: [{ id: '0043', sets: 4, reps: 8 }] } }, { op: 'week.set', day: i % 7, ids: [] }] });
  if (op.status !== 200) throw new Error('教練改課表失敗 ' + JSON.stringify(op.body));
  // 改一筆很舊的訓練（要讀那一筆的完整內容）
  await call('owner', 'POST', '/api/trainer/ops', { memberId: users[2].id, ops: [{ op: 'workout.edit', id: oldWk, sets: [{ e: 0, s: 0, ex: '0043', w: 50 + i, r: 8 }] }] });
  await call('owner', 'POST', '/api/trainer/comment', { memberId: users[1].id, workoutId: big.workouts.at(-1).id, text: '不錯' + i });
  await call('u0', 'GET', '/api/sharing');
  await call('u0', 'GET', '/api/sharing/inbox');
  await call('u0', 'GET', '/api/sharing/log');
  await call('u0', 'POST', '/api/sharing/undo', { id: op.body.undoId, force: true });
}

// 刪一個 5 年份的帳號（刪的列最多，一次量）
await call('owner', 'POST', '/api/admin/user/role', { id: users[3].id, admin: false }, { noTime: true });
await call('owner', 'POST', '/api/admin/user/delete', { id: users[3].id });

const rows = Object.entries(times).map(([k, v]) => {
  // 只量一次的（刪 5 年份帳號）沒有暖機後的數字，就拿那一次當最大
  const warm = (v.length > 1 ? v.slice(1) : v).sort((a, b) => a - b);
  const js = (jsTimes[k].length > 1 ? jsTimes[k].slice(1) : jsTimes[k]).sort((a, b) => a - b);
  return { 接口: k, 次數: v.length, 第一次: v[0].toFixed(2), 中位數: warm[Math.floor(warm.length / 2)]?.toFixed(2), 最大: Math.max(...warm).toFixed(2),
    扣掉資料庫中位數: js[Math.floor(js.length / 2)].toFixed(2), 扣掉資料庫最大: Math.max(...js).toFixed(2) };
});
console.table(rows);
const worst = Math.max(...rows.map(r => +r.最大));
const worstMed = Math.max(...rows.map(r => +r.扣掉資料庫中位數));
console.log(`暖機後最慢一次：${worst.toFixed(2)} 毫秒；扣掉資料庫後中位數最慢的接口：${worstMed.toFixed(2)} 毫秒（上限 10，A5 看中位數）`);
process.exit(worstMed < 10 ? 0 : 1);
