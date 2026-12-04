// Cloudflare 實測計算時間（第 6 段 A5）：對臨時部署的測試站準備資料、送 /mcp 工具呼叫
// 計算時間從 Cloudflare 即時紀錄（wrangler tail）讀，這支只負責準備和觸發
// 資料：1 人 5 年份（同 cpu-trial.mjs 的假資料），一把什麼都能看、訓練和課表能改的金鑰
// 每一輪依序呼叫各工具，最後會新增課表和訓練（版本號變了，下一輪第一個工具要重讀整份＝最慢的情況）；
//         每個工具呼叫前面標一個網址參數 ?t=<工具名>，紀錄裡分得出是哪一個
// 用法：node test/cpu-trial-mcp.mjs <測試站網址> prep|run（run 的輪數：ROUNDS，預設 6）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakePasskey } from './fake-passkey.mjs';
import { docToRows, diffRows } from '../../shared/sync-rows.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const [BASE, mode] = process.argv.slice(2);
const host = new URL(BASE).hostname;
const STATE = path.join(process.env.TRIAL_DIR || HERE, 'cpu-trial-mcp-state.json');
const jar = {};
async function call(method, p, body, headers = {}) {
  const ck = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const h = { 'sec-fetch-site': 'same-origin', ...(ck && !headers.authorization ? { cookie: ck } : {}), ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(BASE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const c of res.headers.getSetCookie()) { const pair = c.split(';')[0], i = pair.indexOf('='), k = pair.slice(0, i), v = pair.slice(i + 1); if (v) jar[k] = v; else delete jar[k]; }
  let data = null; try { data = await res.json(); } catch {}
  return { status: res.status, body: data };
}
const fixture = JSON.parse(fs.readFileSync(path.join(HERE, '../../baseline/fixtures/charlie_after_first_workout.json'), 'utf8')).state;
function fiveYears() {
  const S = structuredClone(fixture), w0 = fixture.workouts[0];
  S.workouts = []; S.edited = { ...(S.edited || {}) };
  const n = Math.round((Number(process.env.YEARS) || 5) * 156);
  let t = Date.now() - (n + 2) * 2.3 * 86400000;
  for (let i = 0; i < n; i++) {
    t += 2.3 * 86400000;
    const id = 'w' + i.toString(36).padStart(8, '0');
    S.workouts.push({ ...w0, id, d: new Date(t).toISOString().slice(0, 10), start: t, end: t + 3600000,
      entries: ['0043', '0025', '2330', '0586', '0101', '0202'].map(e => ({ id: e, sets: [0, 1, 2, 3].map(k => ({ w: 40 + k * 2.5, r: 8, done: true, sid: 's' + i + e + k, at: t + k * 90000 })) })), prs: [], vol: 4000 });
    S.edited['workouts:' + id] = t;
  }
  S.bodyweight = Array.from({ length: 300 }, (_, i) => ({ d: new Date(Date.now() - i * 6 * 86400000).toISOString().slice(0, 10), w: 72 + (i % 7) / 10, t: Date.now() - i * 6 * 86400000 }));
  return S;
}

if (mode === 'prep') {
  const key = new FakePasskey({ rpId: host, origin: BASE });
  const o = await call('POST', '/api/register/options', { name: 'bench' });
  const v = await call('POST', '/api/register/verify', { cid: o.body.cid, credential: key.register(o.body.options) });
  if (v.status !== 200) throw new Error('註冊失敗 ' + JSON.stringify(v.body));
  const S = fiveYears();
  const r = await call('PUT', '/api/data', { baseRev: 0, stamped: true, ...diffRows({ keys: [], rows: new Map() }, docToRows(structuredClone(S))) });
  if (r.status !== 200) throw new Error('放資料失敗 ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
  const t = await call('POST', '/api/tokens', { name: 'bench', scopes: { workouts: 'apply', plans: 'apply', bodyweight: 'view', measurements: 'view', notes: 'view' }, days: 7 });
  if (t.status !== 200) throw new Error('發金鑰失敗 ' + JSON.stringify(t.body));
  fs.writeFileSync(STATE, JSON.stringify({ jar, token: t.body.token, routine: S.routines[0].id }));
  console.log('準備好：5 年份、一把金鑰');
} else {
  const st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  Object.assign(jar, st.jar);
  let id = 0;
  const tool = async (name, args = {}) => {
    const r = await call('POST', '/mcp?t=' + name, { jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }, { authorization: 'Bearer ' + st.token, accept: 'application/json, text/event-stream' });
    const c = r.body?.result?.content?.[0]?.text || '';
    if (r.status !== 200 || r.body?.result?.isError) console.log(`\n${name} ${r.status} ${c.slice(0, 150)}`);
    return r;
  };
  const R = Number(process.env.ROUNDS) || 6;
  for (let i = 0; i < R; i++) {
    await tool('list_workouts', { limit: 10 });          // 上一輪新增了課表、版本變了：這一個要重讀整份（最慢）
    await tool('list_routines');
    await tool('get_workout', { workout_id: 'w' + (Math.round((Number(process.env.YEARS) || 5) * 156) - 1).toString(36).padStart(8, '0') });
    await tool('estimate_1rm');
    await tool('muscle_balance', { period: 'all' });
    await tool('preview_session', { routine_id: st.routine });
    await tool('get_bodyweight');
    await tool('search_exercises', { query: 'squat', limit: 5 });
    await tool('create_routine', { name: '量測' + i, exercises: [{ exercise: 'barbell squat', sets: 3, reps: 5 }], dry_run: true });
    await tool('create_routine', { name: '量測' + i, exercises: [{ exercise: 'barbell squat', sets: 3, reps: 5 }] });
    await tool('log_workout', { date: new Date(Date.now() - (i + 1) * 86400000).toISOString().slice(0, 10), start: '07:00', name: '量測' + i, exercises: [{ exercise: 'barbell squat', sets: [{ reps: 5, weight: 60 + i }] }] });
    process.stdout.write(`${i + 1} `);
  }
  console.log(` 跑完 ${R} 輪`);
}
