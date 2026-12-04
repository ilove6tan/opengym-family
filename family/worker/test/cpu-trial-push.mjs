// Cloudflare 實測計算時間（第 5 段 A5）：對臨時部署的測試站準備資料、送請求，讓每分鐘排程和盒子真的跑起來
// 計算時間從 Cloudflare 即時紀錄（wrangler tail）讀，這支只負責準備和觸發
// 資料：4 人各 5 年份（同 cpu-trial.mjs），每人一個推播訂閱
//   訂閱網址指回測試站自己（/api/push/test，沒登入回 401）：封信、簽章照做，對方收不到也不會刪訂閱，不會寄到任何外部服務
// 每分鐘：4 人的提醒時間改成「現在」，時區輪流換基里巴斯（+14）和美屬薩摩亞（-11），兩地日期永遠不同，所以每分鐘都算「今天還沒寄」
//         再設一個 2 秒的休息倒數、按一次測試推播
// 用法：node test/cpu-trial-push.mjs <測試站網址> prep|run  （run 的分鐘數：MINUTES，預設 8）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { FakePasskey } from './fake-passkey.mjs';
import { docToRows, diffRows } from '../../shared/sync-rows.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const [BASE, mode] = process.argv.slice(2);
const host = new URL(BASE).hostname;
const STATE = path.join(process.env.TRIAL_DIR || HERE, 'cpu-trial-push-state.json');
const WHO = ['owner', 'u0', 'u1', 'u2'];
const jar = {};
async function call(who, method, p, body) {
  const ck = Object.entries(jar[who] || {}).map(([k, v]) => `${k}=${v}`).join('; ');
  const h = { 'sec-fetch-site': 'same-origin', ...(ck ? { cookie: ck } : {}) };
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(BASE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const c of res.headers.getSetCookie()) { const pair = c.split(';')[0], i = pair.indexOf('='), k = pair.slice(0, i), v = pair.slice(i + 1); jar[who] = { ...(jar[who] || {}) }; if (v) jar[who][k] = v; else delete jar[who][k]; }
  let data = null; try { data = await res.json(); } catch {}
  return { status: res.status, body: data };
}
const fixture = JSON.parse(fs.readFileSync(path.join(HERE, '../../baseline/fixtures/charlie_after_first_workout.json'), 'utf8')).state;
function fiveYears() {
  const S = structuredClone(fixture), w0 = fixture.workouts[0];
  S.workouts = []; S.edited = { ...(S.edited || {}) };
  const n = Math.round((Number(process.env.YEARS) || 5) * 156);
  let t = Date.now() - (n + 2) * 2.3 * 86400000;   // 最後一次練是兩三天前：今天還沒練，提醒會寄
  for (let i = 0; i < n; i++) {
    t += 2.3 * 86400000;
    const id = 'w' + i.toString(36).padStart(8, '0');
    S.workouts.push({ ...w0, id, d: new Date(t).toISOString().slice(0, 10), start: t, end: t + 3600000,
      entries: ['0043', '0025', '2330', '0586', '0101', '0202'].map(e => ({ id: e, sets: [0, 1, 2, 3].map(k => ({ w: 40 + k * 2.5, r: 8, done: true, sid: 's' + i + e + k, at: t + k * 90000 })) })), prs: [], vol: 4000 });
    S.edited['workouts:' + id] = t;
  }
  S.week = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(d => [d, [S.routines[0].id]]));
  S.lang = 'zh-TW';
  return S;
}
const ZONES = ['Pacific/Kiritimati', 'Pacific/Pago_Pago'];
const localHHMM = (tz, t) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(t));

if (mode === 'prep') {
  const st = { ids: {}, docs: {}, revs: {} };
  for (const who of WHO) {
    const key = new FakePasskey({ rpId: host, origin: BASE });
    const o = await call(who, 'POST', '/api/register/options', { name: who });
    const v = await call(who, 'POST', '/api/register/verify', { cid: o.body.cid, credential: key.register(o.body.options) });
    if (v.status !== 200) throw new Error('註冊失敗 ' + JSON.stringify(v.body));
    st.ids[who] = v.body.user.id;
    const S = fiveYears();
    const r = await call(who, 'PUT', '/api/data', { baseRev: 0, stamped: true, ...diffRows({ keys: [], rows: new Map() }, docToRows(structuredClone(S))) });
    if (r.status !== 200) throw new Error('放資料失敗 ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
    st.docs[who] = S; st.revs[who] = r.body.rev;
    const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
    const s = await call(who, 'POST', '/api/push/subscribe', { subscription: { endpoint: (process.env.PUSH_TO || BASE) + '/api/push/test?who=' + who, keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } }, deviceId: 'trial-' + who + '-dev' });
    if (s.status !== 200) throw new Error('訂閱失敗 ' + JSON.stringify(s.body));
  }
  st.jar = jar;
  fs.writeFileSync(STATE, JSON.stringify(st));
  console.log('準備好：4 人各 5 年份、各一個推播訂閱');
} else {
  const st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  Object.assign(jar, st.jar);
  // 訂閱指回測試站自己，Cloudflare 偶爾回 404 被當成失效刪掉：每次跑之前補回來
  for (const who of WHO) {
    const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
    await call(who, 'POST', '/api/push/subscribe', { subscription: { endpoint: (process.env.PUSH_TO || BASE) + '/api/push/test?who=' + who, keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } }, deviceId: 'trial-' + who + '-dev' });
  }
  const M = Number(process.env.MINUTES) || 8;
  for (let m = 0; m < M; m++) {
    // 等到下一分鐘的第 50 秒才改設定：排程在整分鐘跑，改成「下一分鐘」的時間
    const now = Date.now(), next = Math.ceil((now + 15000) / 60000) * 60000;
    await new Promise(r => setTimeout(r, Math.max(0, next - 10000 - Date.now())));
    const tz = ZONES[m % 2];
    for (const who of WHO) {
      const put = async () => {
        const prev = st.docs[who], S = structuredClone(prev);
        S.reminder = { on: true, time: localHHMM(tz, next), tz, nudge: false };
        return [S, await call(who, 'PUT', '/api/data', { baseRev: st.revs[who], stamped: true, ...diffRows(docToRows(prev), docToRows(S)) })];
      };
      let [S, r] = await put();
      // 版本號對不上（上一次跑的沒存回檔案）：重抓伺服器那份再改一次
      if (r.status === 409) { const cur = (await call(who, 'GET', '/api/data')).body; st.docs[who] = cur.state; st.revs[who] = cur.rev; [S, r] = await put(); }
      if (r.status !== 200) throw new Error('改提醒失敗 ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));
      st.docs[who] = S; st.revs[who] = r.body.rev;
    }
    fs.writeFileSync(STATE, JSON.stringify(st));
    await new Promise(r => setTimeout(r, Math.max(0, next + 15000 - Date.now())));
    await call('u1', 'POST', '/api/push/rest-timer', { seconds: 2, deviceId: 'trial-u1-dev', next: '深蹲 80 kg × 8' });
    await call('u2', 'POST', '/api/push/test', {});
    await call('u0', 'POST', '/api/activity', { active: true, name: '腿日' });
    process.stdout.write(`${m + 1} `);
  }
  console.log(` 跑完 ${M} 分鐘`);
}
