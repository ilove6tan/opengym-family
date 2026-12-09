// 第 6 段比對：AI 助理連接器跟原版逐步比（劇本 baseline/scenario-f.mjs，標準答案 recordings/phase-f.json，原版含 mcp 容器）
// 防什麼：個人金鑰、金鑰讀寫、OAuth 授權的回應和擋下的情況，/mcp 16 個工具的回答，AI 寫入後手機讀到的資料，跟原版不一樣
// 抓不到什麼：真的 Claude 連線（臨時站實測，A6）；CIMD（原版要連外網，另外單元檢查）；計算時間（A5）
// 劇本跑完再查資料庫：刪帳號清掉金鑰（A4）
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { scenarioF } from '../../baseline/scenario-f.mjs';
import { docToRows, diffRows } from '../../shared/sync-rows.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.resolve(HERE, '..');
const REC = path.resolve(WORKER, '../baseline/recordings');
const PORT = 8803;
const BASE = `http://localhost:${PORT}`;
const wrangler = path.join(WORKER, 'node_modules/.bin/wrangler');
const PERSIST = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-test-f-'));

let pass = 0, fail = 0, skipped = 0;
// 起始資料裡寫死的練習最近重量日期（0043 是 2026-12-03）不跟今天換算，不然隔天跑就會差一天
// 只認 exWeights 裡日期跟起始資料一模一樣的那幾筆，伺服器當天蓋的日期照樣換算
const FIXTURE_EXW = JSON.parse(fs.readFileSync(path.resolve(REC, '../fixtures/charlie_after_first_workout.json'), 'utf8')).state.exWeights || {};
const keepFixtureDates = x => {
  if (Array.isArray(x)) return x.map(keepFixtureDates);
  if (!x || typeof x !== 'object') return x;
  return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, k === 'exWeights' && v && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).map(([id, e]) => [id, e && FIXTURE_EXW[id] && e.d === FIXTURE_EXW[id].d ? { ...e, d: '起始資料的日期' } : e]))
    : keepFixtureDates(v)]));
};
// 整份內容跟今天星期幾有關的步驟：星期幾不同時不比（第 4 段 compare-d 也這樣做），同一個星期幾跑才比
const WEEKDAY_STEPS = { F29: '週計畫按星期幾排' };
const check = (name, ok, why = '') => { ok ? pass++ : fail++; if (!ok || process.env.VERBOSE) console.log(`${ok ? '通過' : '失敗'}  ${name}${ok ? '' : '\n      ' + why}`); };

// 把會變的值換成代號：同一側第一次看到的編號叫 #1、第二個叫 #2……；時間一律叫「時間」
function normalizer(today) {
  const T = Date.parse(today + 'T00:00:00Z');
  const relDate = d => `今天${Math.round((Date.parse(d + 'T00:00:00Z') - T) / 86400000)}`;
  const seen = new Map();
  const tag = v => { if (!seen.has(v)) seen.set(v, `#${seen.size + 1}`); return seen.get(v); };
  const ID = /^([a-z]{1,2}_[A-Za-z0-9_-]{6,}|[A-Za-z0-9_-]{16}|TR-[A-Z0-9]{5}-[A-Z0-9]{5}|[0-9a-f]{16})$/;
  // 第 6 段：金鑰（ogt_）、換卡碼（ogr_）、client（ogc_）、同意請求編號和一次性代碼、App 自己產生的課表和訓練編號
  const ID6_WORDS = new Set(['measurements']);
  const ID6 = /^(og[tr]_[A-Za-z0-9_-]{43}|ogc_[A-Za-z0-9_-]{24}|[A-Za-z0-9_-]{24}|[A-Za-z0-9_-]{43}|m[a-z0-9]{10,14})$/;
  const host = s => s.replace(/https?:\/\/localhost:\d+/g, '伺服器').replace(/http%3A%2F%2Flocalhost%3A\d+/g, '伺服器')
    .replace(/([?&#](code|connect\/)=?|#\/connect\/)([A-Za-z0-9_%-]{20,})/g, (m, a, b, v) => a + tag(decodeURIComponent(v)));
  const walk = (x, k) => {
    if (Array.isArray(x)) return x.map(y => walk(y, k));
    if (k === 'hint' && typeof x === 'string') return '前幾碼';
    if ((k === 'expires_in' || k === 'client_id_issued_at') && typeof x === 'number') return '秒數';
    // 欄位名（measurements）長得像 App 編號 m[a-z0-9]{10,14}，明列不換；不能用「全是字母就不換」：
    // App 編號＝時間的 36 進位＋亂數，偶爾整串剛好全是字母（mrmx…），會漏換、後面代號整排差 1 號（2026-12-09 LifeOS 4-2 第 4 張）
    if (typeof x === 'string' && ID6.test(x) && !/^\d+$/.test(x) && !ID6_WORDS.has(x)) return tag(x);
    if (typeof x === 'string' && /localhost(:|%3A)\d+/.test(x)) x = host(x);
    // 欄位名稱裡的編號也換（被刪的課表 deleted.routines.<編號>、復原指紋 routines|<編號>）
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([kk, v]) => [kk.split('|').map(p => (ID.test(p) && !/^\d+$/.test(p) ? tag(p) : today && /^\d{4}-\d{2}-\d{2}$/.test(p) ? relDate(p) : p)).join('|'), walk(v, kk)]));
    if (typeof x === 'number' && x > 1e12 && x < 1e13) return '時間';
    // 連線協定版本號（例如 2025-06-18）長得像日期，但它是固定值，不換算
    if (k === 'protocolVersion') return x;
    if (typeof x === 'string') {
      if (ID.test(x) && !/^\d+$/.test(x)) return tag(x);
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(x)) return '時間';
      // 只有日期的（今天、上次訓練、每週起始日）換成「今天往前幾天」，哪天跑都一樣
      const rel = d => `今天${Math.round((Date.parse(d + 'T00:00:00Z') - T) / 86400000)}`;
      if (today && /^\d{4}-\d{2}-\d{2}$/.test(x)) return rel(x);
      // 句子裡夾的日期（分享紀錄「bodyweight.put 2026-12-04」）也換
      if (today && /\d{4}-\d{2}-\d{2}/.test(x)) return x.replace(/\d{4}-\d{2}-\d{2}/g, rel);
      if (/^https?:\/\/localhost:\d+/.test(x)) return x.replace(/^https?:\/\/localhost:\d+/, '伺服器').replace(/code=[^&]+/, m => 'code=' + tag(decodeURIComponent(m.slice(5))));
      if (k === 'retryAfter') return '秒';
    }
    return x;
  };
  return walk;
}
function diff(a, b, at = '') {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return [`${at} 一邊不是陣列`];
    const n = Math.max(a.length, b.length);
    const out = a.length === b.length ? [] : [`${at} 陣列長度 原版 ${a.length}，改寫版 ${b.length}`];
    for (let i = 0; i < n && out.length < 8; i++) out.push(...diff(a[i], b[i], `${at}[${i}]`));
    return out;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(k => {
      if (!(k in a)) return [`${at}.${k} 原版沒有（改寫版 ${JSON.stringify(b[k]).slice(0, 80)}）`];
      if (!(k in b)) return [`${at}.${k} 改寫版沒有（原版 ${JSON.stringify(a[k]).slice(0, 80)}）`];
      return diff(a[k], b[k], `${at}.${k}`);
    });
  }
  return a === b ? [] : [`${at} 原版 ${JSON.stringify(a)?.slice(0, 120)}，改寫版 ${JSON.stringify(b)?.slice(0, 120)}`];
}

execFileSync(wrangler, ['d1', 'migrations', 'apply', 'DB', '--env', 'localtest', '--local', '--persist-to', PERSIST], { cwd: WORKER, stdio: 'ignore' });
const dev = spawn(wrangler, ['dev', '--env', 'localtest', '--port', String(PORT), '--persist-to', PERSIST, '--log-level', 'error',
  '--var', `ORIGIN:${BASE}`, '--var', 'RP_ID:localhost', '--var', 'INVITE_ONLY:0', '--var', 'TRAINERS:on', '--var', 'MCP:on',
  '--var', `SESSION_SECRET:${crypto.randomBytes(32).toString('hex')}`], { cwd: WORKER, stdio: ['pipe', 'pipe', 'pipe'] });
dev.stderr.on('data', d => process.env.DEBUG && process.stderr.write(d));
try {
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await new Promise(r => setTimeout(r, 300)); try { up = (await fetch(BASE + '/api/health')).ok; } catch {} }
  if (!up) throw new Error('本機伺服器沒起來');
  const fixture = JSON.parse(fs.readFileSync(path.join(WORKER, '../baseline/fixtures/charlie_after_first_workout.json'), 'utf8'));
  // SYNC_WHOLE=1：改用原版的整份上傳（手機 App 的格式，伺服器自己算差異，D53），結果要跟標準答案一樣
  const pushState = process.env.SYNC_WHOLE ? async (raw, who, state, rev = 0) => raw(who, 'PUT', '/api/data', { state, baseRev: rev, stamped: true })
    : async (raw, who, state, rev = 0) => raw(who, 'PUT', '/api/data', { baseRev: rev, stamped: true, ...diffRows({ keys: [], rows: new Map() }, docToRows(state)) });
  const { log, ids, raw } = await scenarioF({ base: BASE, rp: { rpId: 'localhost', origin: BASE }, pushState, state: fixture.state });
  const rec = JSON.parse(fs.readFileSync(path.join(REC, 'phase-f.json'), 'utf8'));
  // 標準答案用錄的那天當基準、這次用今天，不然隔天跑每個日期都差一天
  const todayOf = l => (JSON.stringify(l).match(/today\\?": ?\\?"(\d{4}-\d{2}-\d{2})/) || [])[1];
  const recToday = todayOf(rec), myToday = todayOf(log) || new Date().toISOString().slice(0, 10);
  if (!recToday) throw new Error('標準答案裡找不到錄製當天的日期');
  const nb = normalizer(recToday), ng = normalizer(myToday);
  const sameWeekday = new Date(recToday + 'T00:00:00Z').getUTCDay() === new Date(myToday + 'T00:00:00Z').getUTCDay();
  console.log(`標準答案錄於 ${recToday}，這次「今天」是 ${myToday}${sameWeekday ? '（同一個星期幾，全部比）' : '（星期幾不同）'}`);
  const mine = Object.fromEntries(log.map(x => [x.step, x]));
  for (const b of rec) {
    const g = mine[b.step];
    if (!g) { check(b.step, false, '改寫版沒跑到這一步'); continue; }
    const d = diff(nb(keepFixtureDates(b.res)), ng(keepFixtureDates(g.res)));
    const wk = WEEKDAY_STEPS[b.step.split(' ')[0]];
    if (wk && !sameWeekday) { skipped++; console.log(`不比  ${b.step}：星期幾不同，${wk}（同一個星期幾跑才比）`); continue; }
    check(b.step, d.length === 0, d.join('\n      '));
  }
  // A4：刪帳號清掉金鑰（原版 removeAccount 的 revokeTokens）
  const sql = q => JSON.parse(execFileSync(wrangler, ['d1', 'execute', 'DB', '--env', 'localtest', '--local', '--persist-to', PERSIST, '--command', q, '--json'], { cwd: WORKER, encoding: 'utf8' }))[0].results;
  const n = uid => sql(`SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = '${uid}'`)[0].n;
  await raw('mom', 'POST', '/api/tokens', { name: 'x', scopes: { workouts: 'view' } });
  await raw('charlie', 'POST', '/api/tokens', { name: 'y', scopes: { workouts: 'view' } });
  const before = n(ids.mom);
  const del = await raw('charlie', 'POST', '/api/admin/user/delete', { id: ids.mom });
  check('A4 刪掉媽：她的金鑰清空、Charlie 的還在', before === 1 && del.status === 200 && n(ids.mom) === 0 && n(ids.charlie) === 1, `刪之前 ${before}、${del.status}、刪之後 ${n(ids.mom)}、Charlie ${n(ids.charlie)}`);
} finally {
  if (dev.exitCode === null) { const done = new Promise(r => dev.once('exit', r)); dev.kill('SIGTERM'); await done; }
  fs.rmSync(PERSIST, { recursive: true, force: true });
}
console.log(`第 6 段對照組共 ${pass + fail + skipped} 步，通過 ${pass}，失敗 ${fail}，不比的 ${skipped}`);
process.exit(fail ? 1 : 0);
