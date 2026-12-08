// 手機 App 配對比對：跟原版逐步比（劇本 baseline/scenario-p.mjs，標準答案 recordings/phase-p.json）
// 防什麼：配對碼產生、兌換、擋下的情況、配對後手機憑證讀寫、App 網址的跨網域回應跟原版不一樣（驗收 A1）
//        別的網址拿不到跨網域允許（驗收 A2，改寫版刻意比原版嚴，這裡單獨驗）
// 抓不到什麼：真的 iPhone App 和 Apple Watch（上線後實測）；5 分鐘過期（下面直接改資料庫的到期時間驗）
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { scenarioP, APP } from '../../baseline/scenario-p.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.resolve(HERE, '..');
const REC = path.resolve(WORKER, '../baseline/recordings');
const PORT = 8815;
const BASE = `http://localhost:${PORT}`;
const wrangler = path.join(WORKER, 'node_modules/.bin/wrangler');
const PERSIST = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-test-p-'));

// 刻意跟原版不同、早就定好的（不是這次改動造成的）
const KNOWN = [
  // 上傳照片影片沒做，設定不回上傳上限，前端就不顯示上傳（routes/auth.js GET /api/config 的註解）
  { at: '.body.media 改寫版沒有' },
];
let pass = 0, fail = 0;
const check = (name, ok, why = '') => { ok ? pass++ : fail++; if (!ok || process.env.VERBOSE) console.log(`${ok ? '通過' : '失敗'}  ${name}${ok ? '' : '\n      ' + why}`); };

// 會變的值換成代號：帳號編號照出現順序叫 #1、#2；配對碼、手機憑證、伺服器網址換成固定字
function normalizer() {
  const seen = new Map();
  const tag = v => { if (!seen.has(v)) seen.set(v, `#${seen.size + 1}`); return seen.get(v); };
  const walk = (x, k) => {
    if (Array.isArray(x)) return x.map(y => walk(y, k));
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([kk, v]) => [kk, walk(v, kk)]));
    if (k === 'token' && typeof x === 'string') return '憑證';
    if (k === 'id' && typeof x === 'string') return tag(x);
    // 每次寫入的亂數編號（wid、_wid、_wids），兩邊各自產生：照出現順序比
    if ((k === 'wid' || k === '_wid' || k === '_wids') && typeof x === 'string' && /^[0-9a-f]{16}$/.test(x)) return tag('寫入' + x);
    if (k === 'code' && typeof x === 'string' && /^[A-HJ-NP-Z2-9]{8}$/.test(x)) return '配對碼';
    if (typeof x === 'string') return x.replace(/http:\/\/localhost:\d+/g, '伺服器');
    return x;
  };
  return v => walk(v);
}
function diff(a, b, at = '') {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return [`${at} 陣列長度不同`];
    return a.flatMap((x, i) => diff(x, b[i], `${at}[${i}]`));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(k => {
      if (!(k in a)) return [`${at}.${k} 原版沒有：${JSON.stringify(b[k])}`];
      if (!(k in b)) return [`${at}.${k} 改寫版沒有：${JSON.stringify(a[k])}`];
      return diff(a[k], b[k], `${at}.${k}`);
    });
  }
  return a === b ? [] : [`${at} 原版 ${JSON.stringify(a)}，改寫版 ${JSON.stringify(b)}`];
}

execFileSync(wrangler, ['d1', 'migrations', 'apply', 'DB', '--env', 'localtest', '--local', '--persist-to', PERSIST], { cwd: WORKER, stdio: 'ignore' });
const dev = spawn(wrangler, ['dev', '--env', 'localtest', '--port', String(PORT), '--persist-to', PERSIST, '--log-level', 'error',
  '--var', `ORIGIN:${BASE}`, '--var', 'RP_ID:localhost', '--var', 'INVITE_ONLY:0', '--var', 'TRAINERS:off',
  '--var', `SESSION_SECRET:${crypto.randomBytes(32).toString('hex')}`], { cwd: WORKER, stdio: ['pipe', 'pipe', 'pipe'] });
dev.stderr.on('data', d => process.env.DEBUG && process.stderr.write(d));
try {
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await new Promise(r => setTimeout(r, 300)); try { up = (await fetch(BASE + '/api/health')).ok; } catch {} }
  if (!up) throw new Error('本機伺服器沒起來');
  const { log, ids, keys, raw, create, redeem } = await scenarioP({ base: BASE, rp: { rpId: 'localhost', origin: BASE } });
  const rec = JSON.parse(fs.readFileSync(path.join(REC, 'phase-p.json'), 'utf8'));
  const nb = normalizer(), ng = normalizer();
  const mine = Object.fromEntries(log.map(x => [x.step, x]));
  for (const b of rec) {
    const g = mine[b.step];
    if (!g) { check(b.step, false, '改寫版沒跑到這一步'); continue; }
    const d = diff(nb(b.res), ng(g.res)).filter(x => !KNOWN.some(k => x.startsWith(k.at)));
    check(b.step, d.length === 0, d.join('\n      '));
  }

  // A2：別的網址拿不到跨網域允許（原版會回，改寫版只放行 App 的三個網址）
  const evil = 'https://evil.example';
  const pre = await fetch(BASE + '/api/me', { method: 'OPTIONS', headers: { origin: evil, 'access-control-request-method': 'GET' } });
  check('A2 別的網址預檢：沒有允許標頭', pre.status === 404 && !pre.headers.get('access-control-allow-origin') && !pre.headers.get('access-control-allow-methods'), `${pre.status} ${pre.headers.get('access-control-allow-origin')}`);
  const get = await fetch(BASE + '/api/config', { headers: { origin: evil } });
  check('A2 別的網址讀設定：沒有允許標頭', get.status === 200 && !get.headers.get('access-control-allow-origin'), `${get.status} ${get.headers.get('access-control-allow-origin')}`);
  for (const o of ['https://localhost', 'http://localhost', APP]) {
    const r = await fetch(BASE + '/api/config', { headers: { origin: o } });
    check(`A2 App 網址 ${o}：有允許標頭、不帶 cookie 允許`, r.headers.get('access-control-allow-origin') === o && !r.headers.get('access-control-allow-credentials') && /Origin/.test(r.headers.get('vary') || ''), `${r.headers.get('access-control-allow-origin')} ${r.headers.get('access-control-allow-credentials')} ${r.headers.get('vary')}`);
  }
  const page = await fetch(BASE + '/', { headers: { origin: APP } });
  check('A2 網頁本身（不是接口）不加跨網域標頭', !page.headers.get('access-control-allow-origin'), page.headers.get('access-control-allow-origin') || '');

  // 配對碼怎麼存、5 分鐘過期：直接看資料庫、把到期時間改成過去
  const sql = q => JSON.parse(execFileSync(wrangler, ['d1', 'execute', 'DB', '--env', 'localtest', '--local', '--persist-to', PERSIST, '--command', q, '--json'], { cwd: WORKER, encoding: 'utf8' }))[0].results;
  check('劇本跑完：用掉、蓋掉、失效的配對碼都不在資料庫', sql("SELECT COUNT(*) AS n FROM challenges WHERE cid LIKE 'pair:%'")[0].n === 0);
  // 兩支手機同時兌換同一組碼：只有一支拿到
  const both = await create('額外 同時兌換用', 'charlie');
  const rs = await Promise.all([redeem('額外 同時 1', both.body.code), redeem('額外 同時 2', both.body.code)]);
  check('兩支手機同時兌換同一組碼，只有一支成功', rs.filter(r => r.status === 200).length === 1, rs.map(r => r.status).join('、'));
  // 管理員發找回碼：還沒用的配對碼失效（登入版本 +1 的第二條路）。用爸（不是管理員），先恢復、重新登入
  const login = who => raw(who, 'POST', '/api/login/options', {}).then(o => raw(who, 'POST', '/api/login/verify', { cid: o.body.cid, credential: keys[who].login(o.body.options) }));
  await raw('charlie', 'POST', '/api/admin/user/disable', { id: ids.dad, disabled: false });
  await login('dad');
  const before = await create('額外 找回前產生', 'dad');
  const recov = await raw('charlie', 'POST', '/api/admin/user/recovery', { id: ids.dad });
  const afterRec = await redeem('額外 找回後兌換', before.body.code);
  check('管理員發找回碼後，之前的配對碼不能用', before.status === 200 && recov.status === 200 && afterRec.status === 400 && afterRec.body?.code === 'pair-invalid', `${before.status} ${recov.status} ${JSON.stringify(recov.body)} ${afterRec.status}`);
  const c = await create('額外 產生', 'charlie');
  const rows = sql("SELECT cid FROM challenges WHERE cid LIKE 'pair:%'");
  check('資料庫只存配對碼的雜湊、不存碼本身', rows.length === 1 && rows[0].cid !== 'pair:' + c.body.code && rows[0].cid.length === 5 + 43, JSON.stringify(rows));
  sql(`UPDATE challenges SET exp = ${Date.now() - 1000} WHERE cid LIKE 'pair:%'`);
  const late = await redeem('額外 過期', c.body.code);
  check('超過 5 分鐘的配對碼不能用', late.status === 400 && late.body?.code === 'pair-invalid', JSON.stringify(late));
} finally {
  if (dev.exitCode === null) { const done = new Promise(r => dev.once('exit', r)); dev.kill('SIGTERM'); await done; }
  fs.rmSync(PERSIST, { recursive: true, force: true });
}
console.log(`手機 App 配對對照組共 ${pass + fail} 步，通過 ${pass}，失敗 ${fail}`);
process.exit(fail ? 1 : 0);
