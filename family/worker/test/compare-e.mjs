// 第 5 段比對：推播提醒 7 個接口＋正在練回報跟原版逐步比（劇本 baseline/scenario-e.mjs，標準答案 recordings/phase-e.json）
// 防什麼：訂閱、查狀態、搬帳號、上限、休息倒數、次數限制、管理頁「有沒有推播」「正在練」跟原版不一樣，原版前端就會判斷錯
// 抓不到什麼：真的寄出去（webpush.mjs、ticks.mjs、push-send.mjs）；休息倒數時間到寄出（push-send.mjs 用假的盒子時間）
// 劇本跑完再查資料庫：刪帳號、找回碼也照原版清掉推播訂閱和正在練（A7）
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { scenarioE } from '../../baseline/scenario-e.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.resolve(HERE, '..');
const REC = path.resolve(WORKER, '../baseline/recordings');
const PORT = 8797;
const BASE = `http://localhost:${PORT}`;
const wrangler = path.join(WORKER, 'node_modules/.bin/wrangler');
const PERSIST = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-test-e-'));
const vk = createRequire(import.meta.url)('web-push').generateVAPIDKeys();

let pass = 0, fail = 0;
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
  '--var', `VAPID_PUBLIC:${vk.publicKey}`, '--var', `VAPID_PRIVATE:${vk.privateKey}`,
  '--var', `SESSION_SECRET:${crypto.randomBytes(32).toString('hex')}`], { cwd: WORKER, stdio: ['pipe', 'pipe', 'pipe'] });
dev.stderr.on('data', d => process.env.DEBUG && process.stderr.write(d));
try {
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await new Promise(r => setTimeout(r, 300)); try { up = (await fetch(BASE + '/api/health')).ok; } catch {} }
  if (!up) throw new Error('本機伺服器沒起來');
  const { log, ids, raw } = await scenarioE({ base: BASE, rp: { rpId: 'localhost', origin: BASE } });
  const rec = JSON.parse(fs.readFileSync(path.join(REC, 'phase-e.json'), 'utf8'));
  const nb = normalizer(null), ng = normalizer(null);
  const mine = Object.fromEntries(log.map(x => [x.step, x]));
  for (const b of rec) {
    const g = mine[b.step];
    if (!g) { check(b.step, false, '改寫版沒跑到這一步'); continue; }
    const d = diff(nb(b.res), ng(g.res));
    check(b.step, d.length === 0, d.join('\n      '));
  }
  // A7：刪帳號、找回碼、停用時清掉的東西（原版 removeAccount、issueRecovery、disable）
  const sql = q => JSON.parse(execFileSync(wrangler, ['d1', 'execute', 'DB', '--env', 'localtest', '--local', '--persist-to', PERSIST, '--command', q, '--json'], { cwd: WORKER, encoding: 'utf8' }))[0].results;
  const n = (t, uid) => sql(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = '${uid}'`)[0].n;
  check('A7 停用媽：正在練拿掉、推播訂閱留著（原版一樣）', n('presence', ids.mom) === 0 && n('push_subs', ids.mom) === 19, `正在練 ${n('presence', ids.mom)}、訂閱 ${n('push_subs', ids.mom)}`);
  check('A7 爸登出所有裝置：推播訂閱全清', n('push_subs', ids.dad) === 0);
  await raw('gf', 'POST', '/api/push/subscribe', { subscription: { endpoint: 'https://web.push.apple.com/gf', keys: { p256dh: 'B' + 'G'.repeat(86), auth: 'G'.repeat(22) } } });
  await raw('gf', 'POST', '/api/activity', { active: true, name: '腿' });
  const rc = await raw('charlie', 'POST', '/api/admin/user/recovery', { id: ids.gf });
  check('A7 發找回碼：女朋友從正在練拿掉、訂閱留著', rc.status === 200 && n('presence', ids.gf) === 0 && n('push_subs', ids.gf) === 1, `${rc.status} 正在練 ${n('presence', ids.gf)}、訂閱 ${n('push_subs', ids.gf)}`);
  await raw('charlie', 'POST', '/api/push/subscribe', { subscription: { endpoint: 'https://web.push.apple.com/c2', keys: { p256dh: 'B' + 'H'.repeat(86), auth: 'H'.repeat(22) } } });
  await raw('mom', 'POST', '/api/activity', { active: true });
  const del = await raw('charlie', 'POST', '/api/admin/user/delete', { id: ids.mom });
  check('A7 刪掉媽：推播訂閱、正在練都清空', del.status === 200 && n('push_subs', ids.mom) === 0 && n('presence', ids.mom) === 0, `${del.status} 訂閱 ${n('push_subs', ids.mom)}`);
  check('A7 刪掉媽：別人的訂閱沒被動到（Charlie 有 localhost、電腦、c2 三個）', n('push_subs', ids.charlie) === 3 && n('push_subs', ids.gf) === 1);
} finally {
  if (dev.exitCode === null) { const done = new Promise(r => dev.once('exit', r)); dev.kill('SIGTERM'); await done; }
  fs.rmSync(PERSIST, { recursive: true, force: true });
}
console.log(`第 5 段對照組共 ${pass + fail} 步，通過 ${pass}，失敗 ${fail}`);
process.exit(fail ? 1 : 0);
