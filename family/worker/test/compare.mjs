// 比對測試：Cloudflare 版跟原版對照組（family/baseline/recordings）逐步比
// 防什麼：改寫後回應的狀態碼、錯誤代碼、欄位跟原版不一樣，原版前端就會壞
// 範圍：第 1 段的 12 個接口（改動單驗收 A2～A7）
// 抓不到什麼：真手機的 Face ID 行為、上線後的計算時間（A8 另外量）
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { FakePasskey } from './fake-passkey.mjs';
import zlib from 'node:zlib';
import { scenarioC } from '../../baseline/scenario-c.mjs';
import { docToRows, diffRows } from '../../shared/sync-rows.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.resolve(HERE, '..');
const REC = path.resolve(WORKER, '../baseline/recordings');
const PORT = 8797;
const BASE = `http://localhost:${PORT}`;
const RP = { rpId: 'localhost', origin: BASE };
let PERSIST = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-test-'));
const SECRET = crypto.randomBytes(32).toString('hex');
const wrangler = path.join(WORKER, 'node_modules/.bin/wrangler');

const baseline = Object.fromEntries(
  ['phase-a.json', 'phase-b.json'].flatMap(f => JSON.parse(fs.readFileSync(path.join(REC, f), 'utf8')).map(s => [s.step, s]))
);

// ---------- 開關本機伺服器 ----------
let dev = null;
async function startDev(inviteOnly) {
  const args = ['dev', '--env', 'localtest', '--port', String(PORT), '--persist-to', PERSIST, '--log-level', 'error',
    '--var', `ORIGIN:${BASE}`, '--var', 'RP_ID:localhost', '--var', `INVITE_ONLY:${inviteOnly}`,
    '--var', `SESSION_SECRET:${SECRET}`,
    // 第 1～3 段的標準答案是原版教練功能關著錄的；開著的情況在 compare-d.mjs 比（第 4 段）
    '--var', 'TRAINERS:off'];
  dev = spawn(wrangler, args, { cwd: WORKER, stdio: ['pipe', 'pipe', 'pipe'] });
  dev.stderr.on('data', d => process.env.DEBUG && process.stderr.write(d));
  for (let i = 0; i < 100; i++) {
    await new Promise(r => setTimeout(r, 300));
    try { if ((await fetch(BASE + '/api/health')).ok) return; } catch {}
  }
  throw new Error('本機伺服器沒起來');
}
async function stopDev() {
  if (!dev) return;
  if (dev.exitCode === null && dev.signalCode === null) {
    const done = new Promise(r => dev.once('exit', r));
    dev.kill('SIGTERM');
    await done;
  }
  dev = null;
}
function sql(command) {
  return execFileSync(wrangler, ['d1', 'execute', 'DB', '--env', 'localtest', '--local', '--persist-to', PERSIST, '--command', command, '--json'], { cwd: WORKER, encoding: 'utf8' });
}

// ---------- 每個人一個 cookie 罐 ----------
const jars = {};
async function call(who, method, p, body, headers = {}) {
  const h = { ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (jars[who] && !('cookie' in h)) h.cookie = jars[who];
  if (!('sec-fetch-site' in h) && !('origin' in h)) h['sec-fetch-site'] = 'same-origin';
  const res = await fetch(BASE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(';');
    const [k, v] = pair.split('=');
    if (k === 'gymsid') jars[who] = v ? `gymsid=${v}` : undefined;
  }
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, body: data };
}
const keys = {};
async function registerFace(who, name, code) {
  keys[who] = new FakePasskey(RP);
  const o = await call(who, 'POST', '/api/register/options', { name, ...(code ? { code } : {}) });
  if (o.status !== 200) return o;
  return call(who, 'POST', '/api/register/verify', { cid: o.body.cid, credential: keys[who].register(o.body.options) });
}
async function loginFace(who) {
  const o = await call(who, 'POST', '/api/login/options', {});
  return call(who, 'POST', '/api/login/verify', { cid: o.body.cid, credential: keys[who].login(o.body.options) });
}

// ---------- 比對 ----------
// 每次都會變的值（帳號編號、邀請碼、時間）只比型別，其他逐字比
const VOLATILE = new Set(['id', 'code', 'created', 'createdBy', 'usedBy', 'usedAt', 'wid', '_wid', '_wids']);
function diff(a, b, at = '') {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return [`${at} 陣列長度不同`];
    return a.flatMap((x, i) => diff(x, b[i], `${at}[${i}]`));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ks = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...ks].flatMap(k => {
      if (!(k in a)) return [`${at}.${k} 原版沒有`];
      if (!(k in b)) return [`${at}.${k} 改寫版沒有`];
      if (VOLATILE.has(k)) return typeof a[k] === typeof b[k] ? [] : [`${at}.${k} 型別不同`];
      return diff(a[k], b[k], `${at}.${k}`);
    });
  }
  return a === b ? [] : [`${at} 原版 ${JSON.stringify(a)}，改寫版 ${JSON.stringify(b)}`];
}

const results = [];
function check(label, ok, detail = '') {
  results.push({ label, ok, detail });
  console.log(`${ok ? '通過' : '失敗'}  ${label}${detail ? '：' + detail : ''}`);
}
function vsBaseline(step, got, { alsoName } = {}) {
  const b = baseline[step];
  const d = [...(b.res.status === got.status ? [] : [`狀態碼 原版 ${b.res.status}，改寫版 ${got.status}`]), ...diff(b.res.body, got.body)]
    .filter(x => !(alsoName && x.includes('.name ')));
  check(`對照組 ${step}`, d.length === 0, d.join('；'));
}
const expect = (label, got, status, code) =>
  check(label, got.status === status && (code === undefined || got.body?.code === code),
    got.status === status && (code === undefined || got.body?.code === code) ? '' : `得到 ${got.status} ${JSON.stringify(got.body)}`);

// ---------- 第一階段：不限邀請（跟對照組 phase-a 一樣） ----------
execFileSync(wrangler, ['d1', 'migrations', 'apply', 'DB', '--env', 'localtest', '--local', '--persist-to', PERSIST], { cwd: WORKER, stdio: 'ignore' });
try {
  await startDev(0);
  const cfgAnon = await call('anon', 'GET', '/api/config');
  check('A1 設定沒有密碼登入', cfgAnon.status === 200 && !('password_login' in cfgAnon.body), JSON.stringify(cfgAnon.body));

  vsBaseline('A0 第一個帳號註冊（自動成為管理員）', await registerFace('charlie', 'Charlie測試'));
  vsBaseline('A3 讀自己的帳號（應該是管理員）', await call('charlie', 'GET', '/api/me'));
  const codes = {};
  for (const [who, note] of [['dad', '爸'], ['mom', '媽'], ['gf', '女朋友'], ['dup', '同名測試']]) {
    const r = await call('charlie', 'POST', '/api/admin/invites/new', { note });
    vsBaseline(`A4 發邀請碼給${note}`, r);
    codes[who] = r.body.invite.code;
  }
  vsBaseline('A5 列出邀請碼', await call('charlie', 'GET', '/api/admin/invites'));
  await stopDev();

  // ---------- 第二階段：邀請制（跟對照組 phase-b 一樣） ----------
  await startDev(1);
  vsBaseline('B1 沒有邀請碼註冊要被擋', await registerFace('anon', '路人測試'));
  vsBaseline('B2 爸用邀請碼註冊', await registerFace('dad', '爸測試', codes.dad));
  vsBaseline('B2 媽用邀請碼註冊', await registerFace('mom', '媽測試', codes.mom));
  vsBaseline('B2 女朋友用邀請碼註冊', await registerFace('gf', '女友測試', codes.gf));
  vsBaseline('B3 用過的邀請碼要被擋', await registerFace('anon2', '路人二測試', codes.dad));
  // 原版 B4 是密碼註冊才擋同名；Face ID 註冊原版本來就不擋（改動單第 5 段）
  const dup = await registerFace('dup', '媽測試', codes.dup);
  expect('A3 同名用 Face ID 可以註冊（跟原版 Face ID 一樣）', dup, 200);
  vsBaseline('B5 媽讀自己的帳號（不是管理員）', await call('mom', 'GET', '/api/me'));
  vsBaseline('B6 媽不能用管理員功能', await call('mom', 'POST', '/api/admin/invites/new', { note: '偷發' }));

  // ---------- 同步（第 2 段）：原版整份上傳改成送差異（D16），所以把錄下來的整份資料先轉成差異再送 ----------
  const empty = { keys: [], rows: new Map() };
  const asDelta = (b, mirror = empty) => ({ baseRev: b.baseRev, ...(b.baseWid ? { baseWid: b.baseWid } : {}), stamped: true, ...diffRows(mirror, docToRows(b.state)) });
  vsBaseline('B7 媽第一次讀資料（空的、版本 0）', await call('mom', 'GET', '/api/data'));
  const b8 = baseline['B8 媽第一次上傳資料（版本 0 → 1）'].req.body;
  expect('D17 沒標新版 App 的整份上傳要擋', await call('mom', 'PUT', '/api/data', b8), 400, 'unstamped');
  // 新版回應多一個 sync（伺服器改過哪些列，給手機更新「上次對過的版本」），其他欄位跟原版比
  const r8 = await call('mom', 'PUT', '/api/data', asDelta(b8));
  const { sync: sync8, ...body8 } = r8.body || {};
  vsBaseline('B8 媽第一次上傳資料（版本 0 → 1）', { status: r8.status, body: body8 });
  check('B8 回應帶 sync（伺服器補上的版本號和寫入編號）', Array.isArray(sync8?.rows) && sync8.rows.some(r => r[1] === '_rev'), JSON.stringify(sync8));
  vsBaseline('B9 媽讀版本號', await call('mom', 'GET', '/api/data/rev'));
  // 原版 B10 的衝突回應附整份資料；新版只回版本號，手機改用 changes 拿（改動單第 3 節）
  const b10 = baseline['B10 舊版本上傳要回衝突並附最新資料'];
  const c10 = await call('mom', 'PUT', '/api/data', asDelta(b10.req.body));
  check('B10 舊版本上傳要回衝突（版本號跟原版一樣，最新資料改由 changes 拿）', c10.status === 409 && c10.body.error === 'conflict' && c10.body.rev === b10.res.body.rev, JSON.stringify(c10.body));
  const ch = await call('mom', 'GET', '/api/data/changes?since=0');
  check('B10 changes 拿到的最新資料跟原版衝突回應附的一樣', ch.status === 200 && ch.body.full === true && diff(b10.res.body.state, JSON.parse('{' + ch.body.keys.map(k => {
    const order = ch.body.rows.find(r => r[0] === '#' && r[1] === k);
    const val = order ? '[' + JSON.parse(order[2]).map(ik => ch.body.rows.find(r => r[0] === k && r[1] === ik)[2]).join(',') + ']' : ch.body.rows.find(r => r[0] === '$' && r[1] === k)?.[2];
    return val === undefined ? null : JSON.stringify(k) + ':' + val;
  }).filter(Boolean).join(',') + '}')).length === 0);
  vsBaseline('B11 空資料上傳要被擋', await call('mom', 'PUT', '/api/data', { ...asDelta(baseline['B11 空資料上傳要被擋'].req.body), stamped: true }));
  const b12 = await call('mom', 'GET', '/api/data');
  vsBaseline('B12 媽讀回資料，不能有 Charlie 的訓練', b12);
  check('B12 欄位順序也跟原版一樣', JSON.stringify(Object.keys(b12.body.state || {})) === JSON.stringify(Object.keys(baseline['B12 媽讀回資料，不能有 Charlie 的訓練'].res.body.state)));
  // 壓縮上傳（原版前端在伺服器說可以時會壓縮）
  {
    const st = structuredClone(b12.body.state); st.theme = 'light';
    const mirror = docToRows(b12.body.state);
    const body = JSON.stringify({ ...asDelta({ state: st, baseRev: b12.body.rev, baseWid: b12.body.state._wid }, mirror) });
    const res = await fetch(`${BASE}/api/data`, { method: 'PUT', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', origin: BASE, cookie: jars.mom }, body: zlib.gzipSync(body) });
    check('壓縮過的上傳可以收', res.status === 200, String(res.status) + ' ' + await res.text());
    const res2 = await fetch(`${BASE}/api/data`, { method: 'PUT', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', origin: BASE, cookie: jars.mom }, body: 'not gzip' });
    check('壞掉的壓縮上傳回 400 invalid gzip', res2.status === 400 && (await res2.json()).error === 'invalid gzip');
    const r3 = await call('mom', 'GET', '/api/data');
    check('壓縮上傳後讀回來是新的設定', r3.body.state?.theme === 'light' && r3.body.rev === b12.body.rev + 1);
    const r4 = await call('mom', 'GET', `/api/data/changes?since=${b12.body.rev}&wid=${b12.body.state._wid}`);
    check('changes 只回有改的列', r4.body.full === undefined && r4.body.rows.some(r => r[1] === 'theme') && r4.body.rows.length <= 6, JSON.stringify(r4.body.rows.map(r => r[1])));
    const r5 = await call('mom', 'GET', `/api/data/changes?since=${b12.body.rev}&wid=nope`);
    check('changes 遇到不認得的寫入編號就整份重給', r5.body.full === true);
  }

  // 撤銷
  const extra = (await call('charlie', 'POST', '/api/admin/invites/new', { note: '要撤銷' })).body.invite.code;
  expect('A4 撤銷沒用過的碼', await call('charlie', 'POST', '/api/admin/invites/revoke', { code: extra }), 200);
  expect('A3 撤銷的碼不能註冊', await registerFace('anon3', '路人三', extra), 403, 'invite');
  expect('A4 用過的碼不能撤銷', await call('charlie', 'POST', '/api/admin/invites/revoke', { code: codes.dad }), 400);
  expect('A4 不存在的碼撤銷回 404', await call('charlie', 'POST', '/api/admin/invites/revoke', { code: 'NOPE' }), 404);
  const list = await call('charlie', 'GET', '/api/admin/invites');
  check('A4 列表顯示誰用掉了碼', list.body.invites.find(i => i.code === codes.mom)?.usedByName === '媽測試');

  // 註冊到一半碼被撤銷：選項拿到了，驗證時碼已失效
  const late = (await call('charlie', 'POST', '/api/admin/invites/new', { note: '晚撤' })).body.invite.code;
  keys.late = new FakePasskey(RP);
  const lo = await call('late', 'POST', '/api/register/options', { name: '晚到', code: late });
  await call('charlie', 'POST', '/api/admin/invites/revoke', { code: late });
  expect('A3 註冊途中碼被撤銷要擋', await call('late', 'POST', '/api/register/verify', { cid: lo.body.cid, credential: keys.late.register(lo.body.options) }), 403, 'invite');
  const users = JSON.parse(sql("SELECT COUNT(*) AS n FROM users WHERE name = '晚到'"))[0].results[0].n;
  check('A3 被擋的人沒有留下帳號', users === 0);

  // ---------- 登入、登出 ----------
  delete jars.mom;
  expect('A5 沒登入讀 /api/me 回 401', await call('mom', 'GET', '/api/me'), 401);
  const ml = await loginFace('mom');
  check('A5 媽用 Face ID 登入', ml.status === 200 && ml.body.user.name === '媽測試' && ml.body.user.admin === false, JSON.stringify(ml.body));
  expect('A5 登入後讀 /api/me', await call('mom', 'GET', '/api/me'), 200);
  await call('mom', 'POST', '/api/logout', {});
  expect('A5 登出後讀 /api/me 回 401', await call('mom', 'GET', '/api/me'), 401);

  await loginFace('mom');
  const oldCookie = jars.mom;
  jars.momPhone = oldCookie; // 另一台裝置拿著同一個登入
  expect('A5 登出所有裝置', await call('mom', 'POST', '/api/logout/all', {}), 200);
  expect('A5 登出所有裝置後舊 cookie 失效', await call('x', 'GET', '/api/me', undefined, { cookie: oldCookie }), 401);
  const back = await loginFace('mom');
  expect('A5 登出所有裝置後 Face ID 還能再登入', back, 200);

  // 管理員登入看到擁有者
  delete jars.charlie;
  const cl = await loginFace('charlie');
  check('A2 Charlie 重新登入仍是管理員兼擁有者', cl.body?.user?.admin === true && cl.body?.user?.owner === true, JSON.stringify(cl.body));
  const unk = new FakePasskey(RP);
  const uo = await call('u', 'POST', '/api/login/options', {});
  expect('A5 沒註冊過的 Face ID 登入回 404', await call('u', 'POST', '/api/login/verify', { cid: uo.body.cid, credential: unk.login(uo.body.options) }), 404, 'unknown-credential');

  // ---------- 挑戰碼 ----------
  const o1 = await call('mom', 'POST', '/api/login/options', {});
  const cred1 = keys.mom.login(o1.body.options);
  expect('A6 挑戰碼第一次可用', await call('mom', 'POST', '/api/login/verify', { cid: o1.body.cid, credential: cred1 }), 200);
  expect('A6 同一個挑戰碼第二次被擋', await call('mom', 'POST', '/api/login/verify', { cid: o1.body.cid, credential: cred1 }), 400, 'challenge-expired');
  const o2 = await call('mom', 'POST', '/api/login/options', {});
  sql(`UPDATE challenges SET exp = exp - ${6 * 60000} WHERE cid = '${o2.body.cid.replace(/'/g, '')}'`);
  expect('A6 過 6 分鐘的挑戰碼被擋', await call('mom', 'POST', '/api/login/verify', { cid: o2.body.cid, credential: keys.mom.login(o2.body.options) }), 400, 'challenge-expired');
  const o3 = await call('mom', 'POST', '/api/login/options', {});
  expect('A6 登入的挑戰碼不能拿去註冊', await call('mom', 'POST', '/api/register/verify', { cid: o3.body.cid, credential: keys.mom.register(o3.body.options) }), 400, 'challenge-expired');
  const o4 = await call('mom', 'POST', '/api/login/options', {});
  const wrong = await call('mom', 'POST', '/api/login/verify', { cid: o4.body.cid, credential: keys.mom.login(o4.body.options, { origin: 'https://evil.example' }) });
  expect('A6 別的網址簽的 Face ID 被擋', wrong, 400, 'origin-mismatch');

  // ---------- 偽造請求 ----------
  expect('A7 別的網站（cross-site）送 POST 被擋', await call('charlie', 'POST', '/api/admin/invites/new', { note: 'x' }, { 'sec-fetch-site': 'cross-site' }), 403, 'origin-mismatch');
  expect('A7 同站不同子網域（same-site）送 POST 被擋', await call('charlie', 'POST', '/api/logout/all', {}, { 'sec-fetch-site': 'same-site' }), 403, 'origin-mismatch');
  expect('A7 舊 Safari 沒帶 sec-fetch-site、Origin 是別的網站被擋', await call('charlie', 'POST', '/api/admin/invites/new', { note: 'x' }, { origin: 'https://evil.example' }), 403, 'origin-mismatch');
  expect('A7 Origin 是自己網址可以', await call('charlie', 'POST', '/api/admin/invites/new', { note: 'ok' }, { origin: BASE }), 200);
  expect('A7 登入接口也要擋 cross-site', await call('anon', 'POST', '/api/login/options', {}, { 'sec-fetch-site': 'cross-site' }), 403, 'origin-mismatch');
  expect('A7 GET 不檢查', await call('charlie', 'GET', '/api/me', undefined, { 'sec-fetch-site': 'cross-site' }), 200);

  // 原版擋「沒標明 JSON」的請求（第二道防線）
  const form = await fetch(BASE + '/api/register/options', { method: 'POST', headers: { 'content-type': 'text/plain', 'sec-fetch-site': 'same-origin' }, body: '{"name":"x"}' });
  expect('A7 沒標明 JSON 的註冊回 415', { status: form.status, body: await form.json().catch(() => null) }, 415);
  const formLogin = await fetch(BASE + '/api/login/verify', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-origin' }, body: 'cid=x' });
  expect('A7 表單格式送登入驗證回 415', { status: formLogin.status, body: null }, 415);

  // ---------- 其他 ----------
  expect('不存在的接口回 404', await call('anon', 'GET', '/api/nope'), 404);
  const health = await call('anon', 'GET', '/api/health');
  check('health 回人數', health.body?.ok === true && health.body.users === 5, JSON.stringify(health.body));
  const page = await fetch(BASE + '/');
  check('A1 首頁是原版網頁並帶安全標頭', page.status === 200 && (await page.text()).includes('<div id="root">')
    && page.headers.get('x-frame-options') === 'DENY' && !!page.headers.get('content-security-policy'));
  const img = await fetch(BASE + '/exercise-media/still/0001.webp');
  check('A1 動作圖片拿得到', img.status === 200 && img.headers.get('content-type') === 'image/webp', `${img.status} ${img.headers.get('content-type')}`);
  const noImg = await fetch(BASE + '/exercise-media/still/99999.webp', { headers: { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' } });
  // 刻意跟原版不同：原版回 404，這裡回首頁網頁（Cloudflare 單頁網站模式）。前端 sw.js realMedia 不存網頁、
  // 圖片標籤拿到網頁也算載入失敗，所以使用上一樣；要回 404 得讓每張圖都經過程式，多吃請求額度（決策紀錄 D15）
  check('A1 不存在的動作圖片回網頁（前端當載入失敗，刻意跟原版不同）', /text\/html/.test(noImg.headers.get('content-type') || ''), `${noImg.status} ${noImg.headers.get('content-type')}`);
  const spa = await fetch(BASE + '/settings/whatever');
  check('網頁內的路徑都回首頁', spa.status === 200);
} finally {
  await stopDev();
  fs.rmSync(PERSIST, { recursive: true, force: true });
}

// ---------- 第 3 段：Face ID 管理、刪帳號、換新手機、管理員（全新資料庫，跟對照組 phase-c 同一份劇本） ----------
// 每次都會變的值：挑戰碼、碼的期限、最近使用和同步時間
const VOLATILE_C = new Set([...VOLATILE, 'cid', 'challenge', 'expires', 'lastUsed', 'lastSync', 'recoveryUntil', 'now']);
function diffC(a, b, at = '') {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return [`${at} 陣列長度不同`];
    return a.flatMap((x, i) => diffC(x, b[i], `${at}[${i}]`));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(k => {
      if (!(k in a)) return [`${at}.${k} 原版沒有`];
      if (!(k in b)) return [`${at}.${k} 改寫版沒有`];
      if (VOLATILE_C.has(k)) return (a[k] === null) === (b[k] === null) && typeof a[k] === typeof b[k] ? [] : [`${at}.${k} 型別不同 原版 ${JSON.stringify(a[k])}，改寫版 ${JSON.stringify(b[k])}`];
      return diffC(a[k], b[k], `${at}.${k}`);
    });
  }
  return a === b ? [] : [`${at} 原版 ${JSON.stringify(a)}，改寫版 ${JSON.stringify(b)}`];
}
PERSIST = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-test-c-'));
execFileSync(wrangler, ['d1', 'migrations', 'apply', 'DB', '--env', 'localtest', '--local', '--persist-to', PERSIST], { cwd: WORKER, stdio: 'ignore' });
try {
  await startDev(0);
  const recC = JSON.parse(fs.readFileSync(path.join(REC, 'phase-c.json'), 'utf8'));
  const fixture = JSON.parse(fs.readFileSync(path.resolve(REC, '../fixtures/charlie_after_first_workout.json'), 'utf8'));
  const empty = { keys: [], rows: new Map() };
  // SYNC_WHOLE=1：改用原版的整份上傳（手機 App 的格式，伺服器自己算差異，D53），結果要跟標準答案一樣
  const pushState = process.env.SYNC_WHOLE ? (raw, who, state) => raw(who, 'PUT', '/api/data', { state, baseRev: 0, stamped: true })
    : (raw, who, state) => raw(who, 'PUT', '/api/data', { baseRev: 0, stamped: true, ...diffRows(empty, docToRows(state)) });
  const mine = await scenarioC({ base: BASE, rp: RP, pushState, state: fixture.state });
  const byStep = Object.fromEntries(mine.map(x => [x.step, x]));
  for (const b of recC) {
    const g = byStep[b.step];
    if (!g) { check(`對照組 ${b.step}`, false, '改寫版沒跑到這一步'); continue; }
    const d = [...(b.res.status === g.res.status ? [] : [`狀態碼 原版 ${b.res.status}，改寫版 ${g.res.status}`]), ...diffC(b.res.body, g.res.body)];
    check(`對照組 ${b.step}`, d.length === 0, d.join('；'));
  }
  // A5 刪帳號：刪掉的人每張表都沒資料，其他人一筆不少
  const count = q => JSON.parse(sql(q))[0].results[0].n;
  const left = count("SELECT (SELECT COUNT(*) FROM users WHERE name IN ('爸測試','女朋友測試')) + (SELECT COUNT(*) FROM passkeys WHERE user_id NOT IN (SELECT id FROM users)) + (SELECT COUNT(*) FROM docs WHERE user_id NOT IN (SELECT id FROM users)) + (SELECT COUNT(*) FROM doc_rows WHERE user_id NOT IN (SELECT id FROM users)) + (SELECT COUNT(*) FROM device_links WHERE user_id NOT IN (SELECT id FROM users)) AS n");
  check('第3段A5 刪掉的帳號在每張表都沒資料', left === 0, `剩 ${left} 筆`);
  const stay = count("SELECT COUNT(*) AS n FROM users WHERE name IN ('Charlie測試','媽測試')") + count('SELECT COUNT(*) AS n FROM passkeys WHERE user_id IN (SELECT id FROM users)');
  check('第3段A5 其他人的帳號和 Face ID 還在', stay === 2 + 3, `帳號＋Face ID 共 ${stay}（應該 2 人、Charlie 2 支、媽 1 支）`);
} finally {
  await stopDev();
  fs.rmSync(PERSIST, { recursive: true, force: true });
}
// ---------- 第 3 段 A6：兩支伺服器指令（全新、邀請制的資料庫） ----------
PERSIST = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-test-cli-'));
execFileSync(wrangler, ['d1', 'migrations', 'apply', 'DB', '--env', 'localtest', '--local', '--persist-to', PERSIST], { cwd: WORKER, stdio: 'ignore' });
try {
  await startDev(1);
  const cli = (script, ...args) => {
    try { return { ok: true, out: execFileSync('node', [path.join(WORKER, 'scripts', script), ...args, '--local', '--env', 'localtest', '--persist-to', PERSIST], { cwd: WORKER, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }; }
    catch (e) { return { ok: false, out: String(e.stdout) + String(e.stderr) }; }
  };
  const inv = cli('first-invite.mjs');
  const invCode = inv.out.match(/\b[0-9A-F]{16}\b/)?.[0];
  check('第3段A6 第一張邀請碼指令產生一張碼', inv.ok && !!invCode, inv.out.trim());
  const reg = await registerFace('owner', '擁有者測試', invCode);
  check('第3段A6 用這張碼註冊，第一個人是管理員兼擁有者', reg.status === 200 && reg.body.user.admin === true && reg.body.user.owner === true, JSON.stringify(reg.body));
  check('第3段A6 已經有人註冊就不再發', !cli('first-invite.mjs').ok);
  check('第3段A6 找回指令：找不到名字要擋', !cli('recover.mjs', '沒有這個人').ok);
  const rec = cli('recover.mjs', '擁有者測試');
  const recCode = rec.out.match(/[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/)?.[0];
  check('第3段A6 找回指令產生找回碼', rec.ok && !!recCode, rec.out.trim());
  check('第3段A6 產生後原本的登入失效', (await call('owner', 'GET', '/api/me')).status === 401);
  const o = await call('owner2', 'POST', '/api/device-link/options', { code: recCode });
  keys.owner2 = new FakePasskey(RP);
  const v = await call('owner2', 'POST', '/api/device-link/verify', { code: recCode, cid: o.body?.cid, credential: o.body?.options && keys.owner2.register(o.body.options) });
  check('第3段A6 用找回碼在新手機登入成擁有者', o.body?.recovery === true && v.status === 200 && v.body.user.owner === true, JSON.stringify(v.body));
} finally {
  await stopDev();
  fs.rmSync(PERSIST, { recursive: true, force: true });
}
// ---------- 第 3 段：同時輸錯（輸錯次數不能被互相蓋掉） ----------
// 其他「檢查完、寫入前」的空檔本機同時送撞不到，改在 test/races.mjs 用插隊的方式每次都撞到
// 抓不到什麼：Cloudflare 上真的多台機器同時跑
PERSIST = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-test-race-'));
execFileSync(wrangler, ['d1', 'migrations', 'apply', 'DB', '--env', 'localtest', '--local', '--persist-to', PERSIST], { cwd: WORKER, stdio: 'ignore' });
try {
  await startDev(0);
  // 同一個地址同時輸錯 25 次：第 26 次要被暫停（原版前 20 次不算）
  const wrong = { 'cf-connecting-ip': '10.9.9.9' };
  await Promise.all(Array.from({ length: 25 }, () => call('x', 'POST', '/api/device-link/options', { code: 'AAAA-BBBB-CCCC' }, wrong)));
  const after = await call('x', 'POST', '/api/device-link/options', { code: 'AAAA-BBBB-CCCC' }, wrong);
  check('第3段同時 同時輸錯 25 次，下一次被暫停', after.status === 429, `狀態碼 ${after.status}`);
} finally {
  await stopDev();
  fs.rmSync(PERSIST, { recursive: true, force: true });
}
const bad = results.filter(r => !r.ok);
console.log(`\n共 ${results.length} 項，通過 ${results.length - bad.length}，失敗 ${bad.length}`);
process.exit(bad.length ? 1 : 0);
