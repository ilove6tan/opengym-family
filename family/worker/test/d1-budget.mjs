// 資料庫用量檢查（D1 免費方案：每天讀 500 萬列、寫 10 萬列，全帳號共用）
// 本機開計數器（src/d1-meter.js，D1_METER=1）跑一遍家裡平常會做的事，每一步記下翻了幾列，對照 BUDGET 上限表
// 資料：4 人各 5 年份（每週 3 次、每次 6 個動作 4 組），Charlie 當教練、3 人連線、每人一個推播訂閱、一把 AI 金鑰
// 防什麼：查詢寫法讓 D1 挑錯查法、每次把整份資料翻一遍（2026-12-04 推播臨時站一天讀 3,674 萬列，原因是 4 句查詢）
//         本機 SQLite 有資料統計會挑對，Cloudflare 的 D1 沒有，所以要用計數器量「翻了幾列」，不能只看快不快
// 抓不到什麼：Cloudflare 真的 D1 和本機算列數的細微差異（臨時站量計算時間時順便對一次）
// 規則表：現況/B09_資料庫用量.md；上限改了兩邊一起改
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { FakePasskey } from './fake-passkey.mjs';
import { docToRows, diffRows } from '../../shared/sync-rows.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.resolve(HERE, '..');
const PORT = 8811;
const BASE = `http://localhost:${PORT}`;
const wrangler = path.join(WORKER, 'node_modules/.bin/wrangler');
const PERSIST = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-d1-budget-'));
const vk = createRequire(import.meta.url)('web-push').generateVAPIDKeys();

// ---------- 上限表（跟 現況/B09_資料庫用量.md 同一份） ----------
// 每一步：一次最多翻幾列；每天：全家 4 人一天大概做幾次（估一天總量用，寧可估多）
const ONE_QUERY_MAX = 15000;      // 任何一句查詢：超過就是在整份翻
const DAY_MAX = 1000000;          // 全家一天：免費額度的 20%（D33；一天幾次故意估多，危險情況另有單句、每種操作上限擋）
const BUDGET = {
  '開 App（帳號、設定）':        { max: 50,    perDay: 4 * 20 },
  '手機拉更新（沒有新東西）':    { max: 50,    perDay: 4 * 100 },
  // 同步規則要列出這個人全部訓練的編號（跟訓練筆數成正比，5 年份 780 列），讀到的每列都有用
  '手機上傳一次訓練':            { max: 1200,  perDay: 4 * 30 },
  '另一支手機拉到這次更新':      { max: 600,   perDay: 4 * 30 },
  // 整份約 870 列要讀一遍，分頁每頁從這段版本的開頭找起（5 年份約 4,500 列）
  '手機第一次下載全部':          { max: 6000,  perDay: 4 * 1 },
  '教練：家人清單':              { max: 6000,  perDay: 10 },
  '教練：家人詳細頁':            { max: 6000,  perDay: 3 * 10 },
  '教練：改課表':                { max: 6000,  perDay: 5 },
  '教練：改訓練紀錄':            { max: 6000,  perDay: 5 },
  '教練：留言':                  { max: 6000,  perDay: 5 },
  '家人：看通知':                { max: 200,   perDay: 3 * 10 },
  '推播：休息倒數':              { max: 50,    perDay: 4 * 60 },
  '推播：正在練回報':            { max: 50,    perDay: 4 * 60 },
  'AI：讀資料（版本變了）':      { max: 2500,  perDay: 30 },
  'AI：同一段對話的下一個工具':  { max: 50,    perDay: 60 },
  'AI：新增課表':                { max: 3000,  perDay: 10 },
  '排程：沒人要提醒的一分鐘':    { max: 50,    perDay: 1440 },
  '排程：4 人都要檢查提醒':      { max: 50000, perDay: 5 },
  // 晚上催促時段（20:00～21:30）裡今天已經練過、不用催：原版不記「看過了」，每分鐘都會再判斷一次
  '排程：催促時段第 1 分鐘（今天練過）':  { max: 15000, perDay: 4 },
  '排程：催促時段第 2 分鐘（同樣不用催）': { max: 50,    perDay: 4 * 89 },
};

let pass = 0, fail = 0;
const check = (name, ok, why = '') => { ok ? pass++ : fail++; if (!ok || process.env.VERBOSE) console.log(`${ok ? '通過' : '失敗'}  ${name}${ok ? '' : '\n      ' + why}`); };

// ---------- 本機伺服器，收它印出的 [d1] 紀錄 ----------
const logs = [];
execFileSync(wrangler, ['d1', 'migrations', 'apply', 'DB', '--env', 'localtest', '--local', '--persist-to', PERSIST], { cwd: WORKER, stdio: 'ignore' });
const dev = spawn(wrangler, ['dev', '--env', 'localtest', '--port', String(PORT), '--test-scheduled', '--persist-to', PERSIST, '--log-level', 'log',
  '--var', `ORIGIN:${BASE}`, '--var', 'RP_ID:localhost', '--var', 'INVITE_ONLY:0', '--var', 'TRAINERS:on', '--var', 'MCP:on', '--var', 'D1_METER:1',
  '--var', `VAPID_PUBLIC:${vk.publicKey}`, '--var', `VAPID_PRIVATE:${vk.privateKey}`,
  '--var', `SESSION_SECRET:${crypto.randomBytes(32).toString('hex')}`], { cwd: WORKER, stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
dev.stdout.on('data', d => {
  buf += d; const parts = buf.split('\n'); buf = parts.pop();
  for (const l of parts) { const i = l.indexOf('[d1] '); if (i >= 0) try { logs.push(JSON.parse(l.slice(i + 5))); } catch {} }
});
dev.stderr.on('data', d => process.env.DEBUG && process.stderr.write(d));

// 量一步：做完等紀錄停下來（300 毫秒沒有新的）再算
const results = [];
async function measure(label, fn) {
  if (process.env.VERBOSE) console.log('量', label);
  await settle();
  const from = logs.length;
  await fn();
  await settle();
  const qs = logs.slice(from);
  const r = qs.reduce((a, q) => a + q.r, 0), w = qs.reduce((a, q) => a + q.w, 0);
  const worst = qs.reduce((a, q) => (q.r > a.r ? q : a), { r: 0, sql: '' });
  results.push({ label, r, w, n: qs.length, worst });
}
async function settle() {
  let n = -1;
  while (n !== logs.length) { n = logs.length; await new Promise(r => setTimeout(r, 300)); }
}

// ---------- 帳號和請求 ----------
const jar = {};
async function call(who, method, p, body, headers = {}) {
  const ck = Object.entries(jar[who] || {}).map(([k, v]) => `${k}=${v}`).join('; ');
  const h = { 'sec-fetch-site': 'same-origin', ...(ck && !headers.authorization ? { cookie: ck } : {}), ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(BASE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const c of res.headers.getSetCookie()) { const pair = c.split(';')[0], i = pair.indexOf('='), k = pair.slice(0, i), v = pair.slice(i + 1); jar[who] = { ...(jar[who] || {}) }; if (v) jar[who][k] = v; else delete jar[who][k]; }
  let data = null; try { data = await res.json(); } catch {}
  if (res.status >= 400 && !headers.okFail) throw new Error(`${method} ${p} ${res.status} ${JSON.stringify(data).slice(0, 200)}`);
  return { status: res.status, body: data };
}
const fixture = JSON.parse(fs.readFileSync(path.join(WORKER, '../baseline/fixtures/charlie_after_first_workout.json'), 'utf8')).state;
function fiveYears() {
  const S = structuredClone(fixture), w0 = fixture.workouts[0];
  S.workouts = []; S.edited = { ...(S.edited || {}) };
  const n = 5 * 156;
  let t = Date.now() - (n + 2) * 2.3 * 86400000;
  for (let i = 0; i < n; i++) {
    t += 2.3 * 86400000;
    const id = 'w' + i.toString(36).padStart(8, '0');
    S.workouts.push({ ...w0, id, d: new Date(t).toISOString().slice(0, 10), start: t, end: t + 3600000,
      entries: ['0043', '0025', '2330', '0586', '0101', '0202'].map(e => ({ id: e, sets: [0, 1, 2, 3].map(k => ({ w: 40 + k * 2.5, r: 8, done: true, sid: 's' + i + e + k, at: t + k * 90000 })) })), prs: [], vol: 4000 });
    S.edited['workouts:' + id] = t;
  }
  return S;
}
const ZONES = ['Pacific/Kiritimati', 'Pacific/Pago_Pago'];   // 兩地日期永遠不同：輪流換，每次都算「今天還沒提醒」
const localHHMM = (tz, t) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(t));

try {
  let up = false;
  for (let i = 0; i < 120 && !up; i++) { await new Promise(r => setTimeout(r, 300)); try { up = (await fetch(BASE + '/api/health')).ok; } catch {} }
  if (!up) throw new Error('本機伺服器沒起來');

  // 準備：4 人各 5 年份、連線、推播訂閱、金鑰（不量）
  const WHO = ['owner', 'u0', 'u1', 'u2'], ids = {}, docs = {}, revs = {}, wids = {};
  for (const who of WHO) {
    if (process.env.VERBOSE) console.log('準備', who);
    const key = new FakePasskey({ rpId: 'localhost', origin: BASE });
    const o = await call(who, 'POST', '/api/register/options', { name: who });
    const v = await call(who, 'POST', '/api/register/verify', { cid: o.body.cid, credential: key.register(o.body.options) });
    ids[who] = v.body.user.id;
    docs[who] = fiveYears();
    const first = (await call(who, 'PUT', '/api/data', { baseRev: 0, stamped: true, ...diffRows({ keys: [], rows: new Map() }, docToRows(structuredClone(docs[who]))) })).body;
    revs[who] = first.rev; wids[who] = first.wid;
    // 訂閱網址用保留網域 .invalid：永遠連不上，推播送不出去但訂閱留著，不會碰到外部服務
    await call(who, 'POST', '/api/push/subscribe', { subscription: { endpoint: 'https://push.invalid/' + who, keys: { p256dh: 'B' + crypto.randomBytes(64).toString('base64url').slice(0, 86), auth: crypto.randomBytes(16).toString('base64url') } }, deviceId: 'dev-' + who });
  }
  await call('owner', 'POST', '/api/admin/user/trainer', { id: ids.owner, free: true });
  const code = (await call('owner', 'POST', '/api/trainer/codes', { maxUses: 3, days: 7 })).body.code;
  const sh = (await call('u0', 'GET', '/api/sharing')).body;
  for (const who of ['u0', 'u1', 'u2']) {
    const c = await call(who, 'POST', '/api/sharing/connect', { code, consent: { v: sh.consent.v, hash: sh.consent.hash }, scopes: { ...sh.defaults, workouts: 'apply' } });
    await call('owner', 'POST', '/api/trainer/requests/answer', { id: c.body.id, accept: true });
  }
  const token = (await call('owner', 'POST', '/api/tokens', { name: 'ai', scopes: { workouts: 'apply', plans: 'apply', bodyweight: 'view' }, days: 7 })).body.token;
  const today = new Date().toISOString().slice(0, 10);
  const oldWk = docs.u1.workouts[100].id, lastWk = docs.u2.workouts.at(-1).id;
  const upload = async (who, change) => {
    const prev = docs[who], S = structuredClone(prev); change(S);
    const r = await call(who, 'PUT', '/api/data', { baseRev: revs[who], stamped: true, ...diffRows(docToRows(prev), docToRows(S)) });
    docs[who] = S; revs[who] = r.body.rev; wids[who] = r.body.wid; return r;
  };

  // ---------- 量 ----------
  await measure('開 App（帳號、設定）', async () => { await call('u0', 'GET', '/api/me'); await call('u0', 'GET', '/api/config'); });
  // 手機拉更新：帶上次對過的版本和那次的寫入編號（不帶編號伺服器會當成對不上、整份重給）
  await measure('手機拉更新（沒有新東西）', async () => { const r = await call('u0', 'GET', `/api/data/changes?since=${revs.u0}&wid=${wids.u0}`); if (r.body.full) throw new Error('拉更新變成整份重給：檢查帶的版本不對'); });
  const before = revs.u0, beforeWid = wids.u0;
  await measure('手機上傳一次訓練', () => upload('u0', S => {
    const w = structuredClone(S.workouts.at(-1)); w.id = 'wnew' + Date.now().toString(36); w.d = today; S.workouts.push(w); S.edited['workouts:' + w.id] = Date.now();
  }));
  await measure('另一支手機拉到這次更新', async () => { const r = await call('u0', 'GET', `/api/data/changes?since=${before}&wid=${beforeWid}`); if (r.body.full) throw new Error('拉更新變成整份重給：檢查帶的版本不對'); });
  await measure('手機第一次下載全部', async () => {
    // 手機的分頁：第 2 頁起帶上一頁的 next（JSON）和第一頁的 upto；最多 50 頁，防寫錯變成無限迴圈
    let next = null, upto = null, pages = 0;
    do {
      const r = await call('u0', 'GET', `/api/data/changes?since=0${upto != null ? '&upto=' + upto : ''}${next ? '&after=' + encodeURIComponent(JSON.stringify(next)) : ''}`);
      upto = r.body.upto; next = r.body.next; pages++;
    } while (next && pages < 50);
    if (pages >= 50) throw new Error('下載全部超過 50 頁，分頁沒有往下走');
  });
  await measure('教練：家人清單', () => call('owner', 'GET', `/api/trainer/members?today=${today}`));
  await measure('教練：家人詳細頁', () => call('owner', 'GET', `/api/trainer/member?id=${ids.u1}&today=${today}`));
  let undoId;
  await measure('教練：改課表', async () => { undoId = (await call('owner', 'POST', '/api/trainer/ops', { memberId: ids.u0, ops: [{ op: 'routine.put', routine: { name: '腿日', ex: [{ id: '0043', sets: 4, reps: 8 }] } }] })).body?.undoId; });
  await measure('教練：改訓練紀錄', () => call('owner', 'POST', '/api/trainer/ops', { memberId: ids.u1, ops: [{ op: 'workout.edit', id: oldWk, sets: [{ e: 0, s: 0, ex: '0043', w: 55, r: 8 }] }] }));
  await measure('教練：留言', () => call('owner', 'POST', '/api/trainer/comment', { memberId: ids.u2, workoutId: lastWk, text: '不錯' }));
  await measure('家人：看通知', () => call('u0', 'GET', '/api/sharing/inbox'));
  void undoId;
  await measure('推播：休息倒數', () => call('u1', 'POST', '/api/push/rest-timer', { seconds: 90, deviceId: 'dev-u1', next: '深蹲 80 kg × 8' }));
  await measure('推播：正在練回報', () => call('u0', 'POST', '/api/activity', { active: true, name: '腿日' }));
  let rpc = 0;
  const tool = (name, args = {}) => call('owner', 'POST', '/mcp', { jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } }, { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream' });
  await measure('AI：讀資料（版本變了）', () => tool('list_workouts', { limit: 10 }));
  await measure('AI：同一段對話的下一個工具', () => tool('estimate_1rm'));
  await measure('AI：新增課表', () => tool('create_routine', { name: '量測', exercises: [{ exercise: 'barbell squat', sets: 3, reps: 5 }] }));
  await measure('排程：沒人要提醒的一分鐘', () => fetch(BASE + '/cdn-cgi/handler/scheduled?cron=*+*+*+*+*'));
  // 4 人的提醒時間都改成「現在」（輪流換時區，日期一定是還沒提醒過的那天），再跑一次排程
  const tz = ZONES[0];
  // 前面教練、AI 改過資料：先抓最新的再改（不量）
  await settle();
  for (const who of WHO) { const cur = (await call(who, 'GET', '/api/data')).body; docs[who] = cur.state; revs[who] = cur.rev; }
  await settle();
  for (const who of WHO) await upload(who, S => { S.reminder = { on: true, time: localHHMM(tz, Date.now()), tz, nudge: false }; });
  await measure('排程：4 人都要檢查提醒', () => fetch(BASE + '/cdn-cgi/handler/scheduled?cron=*+*+*+*+*'));
  // 催促時段：找一個「現在」是當地 20:00～21:25 的時區；u0 今天（當地日期）練過，提醒設早上 08:00（課表提醒時段已過）
  const zone = Intl.supportedValuesOf('timeZone').find(z => { const h = localHHMM(z, Date.now()); return h >= '20:00' && h <= '21:25'; });
  const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  { const cur = (await call('u0', 'GET', '/api/data')).body; docs.u0 = cur.state; revs.u0 = cur.rev; }
  await upload('u0', S => {
    S.reminder = { on: true, time: '08:00', tz: zone, nudge: true };
    const w = structuredClone(S.workouts.at(-1)); w.id = 'wnudge' + Date.now().toString(36); w.d = localDate; S.workouts.push(w); S.edited['workouts:' + w.id] = Date.now();
  });
  for (const who of ['owner', 'u1', 'u2']) await upload(who, S => { S.reminder = { on: false }; });
  await measure('排程：催促時段第 1 分鐘（今天練過）', () => fetch(BASE + '/cdn-cgi/handler/scheduled?cron=*+*+*+*+*'));
  await measure('排程：催促時段第 2 分鐘（同樣不用催）', () => fetch(BASE + '/cdn-cgi/handler/scheduled?cron=*+*+*+*+*'));

  // ---------- 對照上限表 ----------
  let day = 0;
  const rows = [];
  for (const x of results) {
    const b = BUDGET[x.label];
    if (!b) { check(x.label, false, '上限表裡沒有這一步'); continue; }
    day += x.r * b.perDay;
    rows.push({ 步驟: x.label, 翻幾列: x.r, 上限: b.max, 寫幾列: x.w, 查詢次數: x.n, 一天幾次: b.perDay });
    check(`${x.label}：翻 ${x.r} 列（上限 ${b.max}）`, x.r <= b.max, `最多的一句 ${x.worst.r} 列：${x.worst.sql}`);
    check(`${x.label}：每一句都不超過 ${ONE_QUERY_MAX} 列`, x.worst.r <= ONE_QUERY_MAX, `${x.worst.r} 列：${x.worst.sql}`);
  }
  check('上限表每一步都有量到', results.length === Object.keys(BUDGET).length, `量了 ${results.length} 步，表上 ${Object.keys(BUDGET).length} 步`);
  // 排程那一步真的有去檢查提醒（不然量到的是「今天提醒過了、直接跳過」）
  const tick = results.find(x => x.label === '排程：4 人都要檢查提醒');
  check('排程那一步 4 人都有讀訓練紀錄', tick && tick.worst.sql.includes('json_group_array'), tick?.worst.sql);
  if (process.env.VERBOSE || fail) console.table(rows);
  check(`全家一天估計 ${Math.round(day).toLocaleString()} 列（上限 ${DAY_MAX.toLocaleString()}，免費額度的 20%）`, day <= DAY_MAX);
  console.log(`全家一天估計讀 ${Math.round(day).toLocaleString()} 列，是免費額度 500 萬列的 ${(day / 5e6 * 100).toFixed(1)}%`);
} finally {
  if (dev.exitCode === null) { const done = new Promise(r => dev.once('exit', r)); dev.kill('SIGTERM'); await done; }
  fs.rmSync(PERSIST, { recursive: true, force: true });
}
console.log(`資料庫用量 ${pass + fail} 項，通過 ${pass}，失敗 ${fail}`);
process.exit(fail ? 1 : 0);
