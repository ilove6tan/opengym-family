// 第 4 段比對：家人教練 25 個接口跟原版逐步比（劇本 baseline/scenario-d.mjs，標準答案 recordings/phase-d.json）
// 防什麼：教練、分享、收件匣、復原的回應和被改成的家人資料跟原版不一樣，原版前端就會壞或資料錯
// 抓不到什麼：畫面、推播；計算時間另外量（A5）
// 每次都會不同的東西（帳號、連線、碼、收件匣編號、時間）換成「第幾個出現的」代號再比，所以「同一個編號出現在哪」也會比到
// 刻意不同的地方（改動單第 4 節）列在 EXPECTED，比對時跳過並印出來
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { scenarioD } from '../../baseline/scenario-d.mjs';
import { docToRows, diffRows } from '../../shared/sync-rows.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.resolve(HERE, '..');
const REC = path.resolve(WORKER, '../baseline/recordings');
const PORT = 8798;
const BASE = `http://localhost:${PORT}`;
const wrangler = path.join(WORKER, 'node_modules/.bin/wrangler');
const PERSIST = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-test-d-'));
const only = process.argv[2] || '';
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
// SHIFT_DAYS：假裝晚幾天跑（劇本的日期和送給伺服器的「今天」一起往後移），用來找哪些欄位跟星期幾有關
// 只能移 1 天（伺服器只收跟它差一天半以內的「今天」）；伺服器自己蓋的日期（看過紀錄的日子、最近重量的日期）不會跟著移，那幾處會差一天，正常跑不會
const SHIFT = Number(process.env.SHIFT_DAYS) || 0;
if (SHIFT) { const real = Date.now; Date.now = () => real() + SHIFT * 86400000; }

// 刻意跟原版不同：步驟 → 為什麼（差異還是會印出來，只是不算失敗）
const EXPECTED = {
  'D84': 'D22 不做健身房：/api/sharing/leave 沒有這個接口',
};

let pass = 0, fail = 0, skipped = 0, d24steps = 0, weekdaySkipped = 0;
const check = (name, ok, why = '') => { ok ? pass++ : fail++; if (!ok || process.env.VERBOSE) console.log(`${ok ? '通過' : '失敗'}  ${name}${ok ? '' : '\n      ' + why}`); };

// 把會變的值換成代號：同一側第一次看到的編號叫 #1、第二個叫 #2……；時間一律叫「時間」
function normalizer(today) {
  const T = Date.parse(today + 'T00:00:00Z');
  const relDate = d => `今天${Math.round((Date.parse(d + 'T00:00:00Z') - T) / 86400000)}`;
  const seen = new Map();
  const tag = v => { if (!seen.has(v)) seen.set(v, `#${seen.size + 1}`); return seen.get(v); };
  const ID = /^([a-z]{1,2}_[A-Za-z0-9_-]{6,}|[A-Za-z0-9_-]{16}|TR-[A-Z0-9]{5}-[A-Z0-9]{5}|[0-9a-f]{16})$/;
  const walk = (x, k) => {
    if (Array.isArray(x)) return x.map(y => walk(y, k));
    // 欄位名稱裡的編號也換（被刪的課表 deleted.routines.<編號>、復原指紋 routines|<編號>）
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([kk, v]) => [kk.split('|').map(p => (ID.test(p) && !/^\d+$/.test(p) ? tag(p) : today && /^\d{4}-\d{2}-\d{2}$/.test(p) ? relDate(p) : p)).join('|'), walk(v, kk)]));
    if (typeof x === 'number' && x > 1e12 && x < 1e13) return '時間';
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
  '--var', `ORIGIN:${BASE}`, '--var', 'RP_ID:localhost', '--var', 'INVITE_ONLY:0', '--var', 'TRAINERS:on',
  '--var', `SESSION_SECRET:${crypto.randomBytes(32).toString('hex')}`], { cwd: WORKER, stdio: ['pipe', 'pipe', 'pipe'] });
dev.stderr.on('data', d => process.env.DEBUG && process.stderr.write(d));
try {
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await new Promise(r => setTimeout(r, 300)); try { up = (await fetch(BASE + '/api/health')).ok; } catch {} }
  if (!up) throw new Error('本機伺服器沒起來');
  const fixture = JSON.parse(fs.readFileSync(path.resolve(REC, '../fixtures/charlie_after_first_workout.json'), 'utf8'));
  // 改寫版的上傳格式：跟伺服器現在的那份比出有改的幾列
  // SYNC_WHOLE=1：改用原版的整份上傳（手機 App 的格式，伺服器自己算差異，D53），結果要跟標準答案一樣
  const pushState = process.env.SYNC_WHOLE ? async (raw, who, state, rev = 0) => raw(who, 'PUT', '/api/data', { state, baseRev: rev, stamped: true }) : async (raw, who, state, rev = 0) => {
    const cur = rev ? (await raw(who, 'GET', '/api/data')).body : null;
    const before = cur?.state ? docToRows(cur.state) : { keys: [], rows: new Map() };
    return raw(who, 'PUT', '/api/data', { baseRev: rev ? cur.rev : 0, stamped: true, ...diffRows(before, docToRows(state)) });
  };
  const { log, ids, raw } = await scenarioD({ base: BASE, rp: { rpId: 'localhost', origin: BASE }, pushState, state: fixture.state });
  const rec = JSON.parse(fs.readFileSync(path.join(REC, 'phase-d.json'), 'utf8'));
  const todayOfLog = l => l.find(x => x.step.startsWith('D31'))?.res.body?.today;
  const recToday = todayOfLog(rec), myToday = todayOfLog(log);
  const nb = normalizer(recToday), ng = normalizer(myToday);
  const sameWeekday = new Date(recToday + 'T00:00:00Z').getUTCDay() === new Date(myToday + 'T00:00:00Z').getUTCDay();
  console.log(`標準答案錄於 ${recToday}，這次「今天」是 ${myToday}${sameWeekday ? '（同一個星期幾，全部比）' : '（星期幾不同）'}`);
  const mine = Object.fromEntries(log.map(x => [x.step, x]));
  for (const b of rec) {
    const g = mine[b.step];
    const A = nb(keepFixtureDates(b.res)), B = g ? ng(keepFixtureDates(g.res)) : null;
    if (only && !b.step.startsWith(only)) continue;
    if (!g) { check(b.step, false, '改寫版沒跑到這一步'); continue; }
    // D24：家人版預設課表「直接改」。用預設值連線的人（女朋友）連線範圍也跟著不同，這種差異逐行認出來算刻意不同
    const all = diff(A, B);
    // 只放過兩種：同意書預設值本身（defaults.plans），和女朋友用預設值連線的那兩步（D79、D81）裡她那條連線的課表等級
    const gfSteps = /^D(79|81) /.test(b.step);
    const d24 = all.filter(l => /plans 原版 "suggest"，改寫版 "apply"$/.test(l) && (/\.defaults\.plans /.test(l) || gfSteps));
    // 星期幾不同時，跟星期幾有關的欄位（連續週數、本週次數、錯過的日子、每週訓練量的週起始日）不比：
    // 它們是原版 projections.js 算的，test/member-doc.mjs 每次用隨機資料跟原版算法逐字比過
    const wk = sameWeekday ? [] : all.filter(l => /\.(summary|metrics)\.(streak|week\.|stats\.weeks|flags(\[\d+\])?(\.(n|days))?)/.test(l));
    if (wk.length) { weekdaySkipped += wk.length; }
    const d = all.filter(l => !d24.includes(l) && !wk.includes(l));
    if (d24.length) console.log(`刻意不同  ${b.step}：D24 預設課表直接改（${d24.length} 處）`);
    const key = b.step.split(' ')[0];
    if (EXPECTED[key]) { skipped++; console.log(`刻意不同  ${b.step}：${EXPECTED[key]}${d.length ? '\n      ' + d.join('\n      ') : '（這次沒差）'}`); continue; }
    check(b.step, d.length === 0, d.join('\n      '));
    if (d24.length) d24steps++;
  }
  if (!only) {
    // A7 刪帳號：照原版 server.js 1627，連線、同意書、教練身分、分享紀錄清掉；當過教練的名字從家人的紀錄拿掉
    const sql = q => JSON.parse(execFileSync(wrangler, ['d1', 'execute', 'DB', '--env', 'localtest', '--local', '--persist-to', PERSIST, '--command', q, '--json'], { cwd: WORKER, encoding: 'utf8' }))[0].results;
    const org = () => JSON.parse(sql('SELECT data FROM org')[0].data);
    const del = await raw('charlie', 'POST', '/api/admin/user/delete', { id: ids.dad });
    const o1 = org();
    const left = sql(`SELECT (SELECT COUNT(*) FROM share_log WHERE member_id = '${ids.dad}') + (SELECT COUNT(*) FROM share_inbox WHERE member_id = '${ids.dad}') + (SELECT COUNT(*) FROM share_undo WHERE member_id = '${ids.dad}') AS n`)[0].n;
    check('A7 刪掉家人：分享紀錄三張表都清空', del.status === 200 && left === 0, `刪除 ${del.status}，剩 ${left} 筆`);
    check('A7 刪掉家人：教練關係裡沒有他的連線和同意書', !JSON.stringify(o1).includes(ids.dad), JSON.stringify(o1).slice(0, 200));
    // 媽當教練、女朋友連上，再刪媽
    await raw('charlie', 'POST', '/api/admin/user/trainer', { id: ids.mom, free: true });
    const c = await raw('mom', 'POST', '/api/trainer/codes', {});
    const share = (await raw('gf', 'GET', '/api/sharing')).body;
    const cn = await raw('gf', 'POST', '/api/sharing/connect', { code: c.body.code, consent: { v: share.consent.v, hash: share.consent.hash }, scopes: share.defaults });
    await raw('mom', 'POST', '/api/trainer/requests/answer', { id: cn.body.id, accept: true });
    const gfLogBefore = JSON.stringify((await raw('gf', 'GET', '/api/sharing/log?limit=200')).body);
    const del2 = await raw('charlie', 'POST', '/api/admin/user/delete', { id: ids.mom });
    const gfLog = JSON.stringify((await raw('gf', 'GET', '/api/sharing/log?limit=200')).body);
    check('A7 刪掉教練：家人的紀錄裡本來有他', gfLogBefore.includes(ids.mom));
    check('A7 刪掉教練：家人的紀錄裡不再有他的名字和編號', del2.status === 200 && !gfLog.includes(ids.mom) && !gfLog.includes('媽測試'), gfLog.slice(0, 300));
    const o2 = org();
    check('A7 刪掉教練：教練名單、碼都沒有他；女朋友那條連線結束', !o2.trainers.some(t => t.userId === ids.mom) && !o2.codes.some(x => x.ownerId === ids.mom) && o2.grants.find(g => g.id === cn.body.id)?.status === 'ended', JSON.stringify(o2.grants.find(g => g.id === cn.body.id)));
  }
} finally {
  if (dev.exitCode === null) { const done = new Promise(r => dev.once('exit', r)); dev.kill('SIGTERM'); await done; }
  fs.rmSync(PERSIST, { recursive: true, force: true });
}
if (weekdaySkipped) console.log(`星期幾不同，略過跟星期幾有關的欄位 ${weekdaySkipped} 處`);
console.log(`第 4 段對照組共 ${pass + fail + skipped} 步，通過 ${pass}（其中 ${d24steps} 步只差 D24 預設課表），失敗 ${fail}，不比的 ${skipped}`);
process.exit(fail ? 1 : 0);
