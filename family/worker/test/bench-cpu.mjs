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
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { PushBox } from '../src/push/box.js';
import { runTick } from '../src/push/ticks.js';
const vk = createRequire(import.meta.url)('web-push').generateVAPIDKeys();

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
const env = { DB, ORIGIN, RP_ID: 'localhost', INVITE_ONLY: '1', FIRST_USER_ADMIN: '1', ALLOW_GUEST: '0', DEFAULT_LANG: 'zh-TW', TRAINERS: 'on', SESSION_SECRET: 'x'.repeat(64), VAPID_PUBLIC: vk.publicKey, VAPID_PRIVATE: vk.privateKey };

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

// ---------- 第 5 段：推播（每人 5 年份） ----------
// 盒子用記憶體版（跟 Cloudflare 一樣每人一個），推播服務換成假的（只回 201，不花網路）
{
  const boxes = new Map();
  let pushes = 0;
  env.PUSH_FETCH = async () => { pushes++; return new Response('', { status: 201 }); };
  env.PUSH_BOX = { idFromName: n => n, get: id => ({ fetch: async (url, init) => {
    if (!boxes.has(id)) { const m = new Map(); boxes.set(id, new PushBox({ storage: { get: async k => structuredClone(m.get(k)), put: async (k, v) => m.set(k, structuredClone(v)), setAlarm: async () => {}, deleteAlarm: async () => {} } }, env)); }
    return boxes.get(id).fetch(new Request(url, init));
  } }) };
  // 一台真鑰匙的假手機
  const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
  const subOf = i => ({ endpoint: 'https://web.push.apple.com/bench-' + i, keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } });
  // 爸的提醒現在到時間：每天都排課、時間是現在、UTC
  const now = new Date();
  const hhmm = now.toISOString().slice(11, 16);
  const cur = (await call('u0', 'GET', '/api/data', undefined, { noTime: true })).body;
  const remind = structuredClone(cur.state);
  remind.reminder = { on: true, time: hhmm, tz: 'UTC', nudge: false };
  remind.week = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(d => [d, [remind.routines[0].id]]));
  const up = await call('u0', 'PUT', '/api/data', { baseRev: cur.rev, stamped: true, ...diffRows(docToRows(cur.state), docToRows(remind)) }, { noTime: true });
  if (up.status !== 200) throw new Error('放提醒設定失敗 ' + JSON.stringify(up.body));
  for (const who of family) await call(who, 'POST', '/api/push/subscribe', { subscription: subOf(who), deviceId: 'dev-' + who + '-01' }, { noTime: true });
  const u0id = users.find(u => u.name === '家人0').id;
  const timeIt = async (name, f) => {
    const t0 = process.cpuUsage(), s0 = sqlMs;
    await f();
    const d = process.cpuUsage(t0), ms = (d.user + d.system) / 1000;
    (times[name] ||= []).push(ms); (jsTimes[name] ||= []).push(ms - (sqlMs - s0));
  };
  for (let i = 0; i < ROUNDS; i++) {
    ip = '10.0.2.' + i;
    await call('u1', 'POST', '/api/push/subscribe', { subscription: subOf('x' + (i % 3)), deviceId: 'dev-u1-02' });
    await call('u1', 'GET', '/api/push/status?endpoint=' + encodeURIComponent(subOf('x0').endpoint));
    await call('u1', 'POST', '/api/activity', { active: true, name: '腿日', startedAt: Date.now() });
    await call('u1', 'POST', '/api/push/rest-timer', { seconds: 90, deviceId: 'dev-u1-02', next: '深蹲' });
    await call('u1', 'POST', '/api/push/rest-timer/cancel', { deviceId: 'dev-u1-02' });
    // 一人 10 分鐘 10 次，輪流換人按
    await call(['u2', 'owner', 'u1'][Math.floor(i / 10)], 'POST', '/api/push/test', {});
    // 定時排程：4 人只讀設定篩人（每次清掉「今天寄過了」，爸每次都到時間）
    sqlite.prepare("UPDATE users SET data = json_remove(data, '$.lastReminder') WHERE id = ?").run(u0id);
    await timeIt('定時排程：篩人（4 人）', () => runTick(env, { runUser: async () => {} }));
    // 盒子裡：讀爸 5 年份精簡資料、判斷、寫「寄過了」、加密簽章寄 1 封
    await timeIt('盒子：爸的提醒（5 年份，寄 1 封）', () => boxes.get(u0id) ? boxes.get(u0id).tick(u0id) : new PushBox({ storage: {} }, env).tick(u0id));
    // 休息時間到：盒子鬧鐘寄 1 封
    const b = env.PUSH_BOX.get(u0id);
    await b.fetch('https://push-box/', { method: 'POST', body: JSON.stringify({ op: 'schedule', args: [u0id, 'dev-u0-01', -1, 'zh-TW', null] }) });
    const box = boxes.get(u0id);
    await timeIt('盒子：休息時間到（寄 1 封）', () => box.alarm());
  }
  // 每回合：測試推播 1 人（1～2 封）、提醒 1 封、休息時間到 1 封；少了就是沒真的寄、量到的是空轉
  if (pushes < ROUNDS * 3) throw new Error(`假推播服務只收到 ${pushes} 封，應該至少 ${ROUNDS * 3}`);
  console.log(`第 5 段：假推播服務收到 ${pushes} 封`);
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
