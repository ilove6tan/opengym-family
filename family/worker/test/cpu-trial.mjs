// Cloudflare 實測計算時間（第 4 段 A5，照第 2 段 A4 的做法）：對臨時部署的測試站送請求，
// 計算時間由 scripts/cpu-trial.sh 從 Cloudflare 的即時紀錄（wrangler tail）讀，這支只負責準備資料和送請求
// 資料：4 人各 5 年份（跟 bench-cpu.mjs 同一套假資料），擁有者當教練、其他 3 人連線
// 用法：node test/cpu-trial.mjs <測試站網址> prep|run
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakePasskey } from './fake-passkey.mjs';
import { docToRows, diffRows } from '../../shared/sync-rows.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const [BASE, mode] = process.argv.slice(2);
const host = new URL(BASE).hostname;
const STATE = path.join(process.env.TRIAL_DIR || HERE, 'cpu-trial-state.json');
const jar = {};
async function call(who, method, p, body) {
  const ck = Object.entries(jar[who] || {}).map(([k, v]) => `${k}=${v}`).join('; ');
  const h = { 'sec-fetch-site': 'same-origin', ...(ck ? { cookie: ck } : {}) };
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(BASE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  // https 下 cookie 叫 __Host-gymsid，同時會把舊名 gymsid 清掉：每個名字分開記
  for (const c of res.headers.getSetCookie()) { const pair = c.split(';')[0], i = pair.indexOf('='), k = pair.slice(0, i), v = pair.slice(i + 1); jar[who] = { ...(jar[who] || {}) }; if (v) jar[who][k] = v; else delete jar[who][k]; }
  let data = null; try { data = await res.json(); } catch {}
  return { status: res.status, body: data };
}

const fixture = JSON.parse(fs.readFileSync(path.join(HERE, '../../baseline/fixtures/charlie_after_first_workout.json'), 'utf8')).state;
function fiveYears() {
  const S = structuredClone(fixture), w0 = fixture.workouts[0];
  S.workouts = []; S.edited = { ...(S.edited || {}) };
  // 結尾落在今天附近，詳細頁最近 245 天才有完整內容可讀
  // 幾年份：環境變數 YEARS，預設 5
  const n = Math.round((Number(process.env.YEARS) || 5) * 156);
  let t = Date.now() - n * 2.3 * 86400000;
  for (let i = 0; i < n; i++) {
    t += 2.3 * 86400000;
    const id = 'w' + i.toString(36).padStart(8, '0');
    S.workouts.push({ ...w0, id, d: new Date(t).toISOString().slice(0, 10), start: t, end: t + 3600000,
      entries: ['0043', '0025', '2330', '0586', '0101', '0202'].map(e => ({ id: e, sets: [0, 1, 2, 3].map(k => ({ w: 40 + k * 2.5, r: 8, done: true, sid: 's' + i + e + k, at: t + k * 90000 })) })), prs: [], vol: 4000 });
    S.edited['workouts:' + id] = t;
  }
  return S;
}

if (mode === 'prep') {
  const big = fiveYears();
  const ids = {};
  for (const who of ['owner', 'u0', 'u1', 'u2']) {
    const key = new FakePasskey({ rpId: host, origin: BASE });
    const o = await call(who, 'POST', '/api/register/options', { name: who });
    const v = await call(who, 'POST', '/api/register/verify', { cid: o.body.cid, credential: key.register(o.body.options) });
    if (v.status !== 200) throw new Error('註冊失敗 ' + JSON.stringify(v.body));
    ids[who] = v.body.user.id;
    const r = await call(who, 'PUT', '/api/data', { baseRev: 0, stamped: true, ...diffRows({ keys: [], rows: new Map() }, docToRows(structuredClone(big))) });
    if (r.status !== 200) throw new Error('放資料失敗 ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
  }
  await call('owner', 'POST', '/api/admin/user/trainer', { id: ids.owner, free: true });
  const code = (await call('owner', 'POST', '/api/trainer/codes', { maxUses: 3, days: 7 })).body.code;
  const sh = (await call('u0', 'GET', '/api/sharing')).body;
  for (const who of ['u0', 'u1', 'u2']) {
    const c = await call(who, 'POST', '/api/sharing/connect', { code, consent: { v: sh.consent.v, hash: sh.consent.hash }, scopes: { ...sh.defaults, workouts: 'apply' } });
    await call('owner', 'POST', '/api/trainer/requests/answer', { id: c.body.id, accept: true });
  }
  fs.writeFileSync(STATE, JSON.stringify({ ids, jar, oldWk: big.workouts[Math.min(100, big.workouts.length - 60)].id, lastWk: big.workouts.at(-1).id }));
  console.log('準備好：4 人各 5 年份、3 人連線');
} else {
  const st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  Object.assign(jar, st.jar);
  const today = new Date().toISOString().slice(0, 10);
  const N = Number(process.env.ROUNDS) || 20;
  for (let i = 0; i < N; i++) {
    await call('owner', 'GET', `/api/trainer/members?today=${today}`);
    for (const who of ['u0', 'u1', 'u2']) await call('owner', 'GET', `/api/trainer/member?id=${st.ids[who]}&today=${today}`);
    const op = await call('owner', 'POST', '/api/trainer/ops', { memberId: st.ids.u0, ops: [{ op: 'routine.put', routine: { name: '腿日' + i, ex: [{ id: '0043', sets: 4, reps: 8 }] } }] });
    await call('owner', 'POST', '/api/trainer/ops', { memberId: st.ids.u1, ops: [{ op: 'workout.edit', id: st.oldWk, sets: [{ e: 0, s: 0, ex: '0043', w: 50 + i, r: 8 }] }] });
    await call('owner', 'POST', '/api/trainer/comment', { memberId: st.ids.u2, workoutId: st.lastWk, text: '不錯' + i });
    await call('u0', 'GET', '/api/sharing/inbox');
    await call('u0', 'POST', '/api/sharing/undo', { id: op.body?.undoId, force: true });
    process.stdout.write('.');
  }
  console.log(` 送完 ${N} 回合`);
}
