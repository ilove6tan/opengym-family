// 家庭健身 Step 2：對原版 v1.4.6 錄「標準答案」
// 防什麼：改寫成 Cloudflare 版後，登入、邀請、同步、教練功能的行為跟原版不一樣
// 範圍：第一批接口（帳號、邀請碼、同步、家人教練、AI 連接用的個人金鑰）
// 抓不到什麼：畫面行為、推播、手錶、第三批功能
//
// 用法：
//   node record.mjs a   邀請制關閉時跑：管理員登入、發 3 張邀請碼
//   （用 INVITE_ONLY=1 重開對照組）
//   node record.mjs b   邀請制開啟時跑：家人註冊、同步、衝突、隔離、教練、金鑰
// 結果寫到 recordings/phase-<a|b>.json；測試帳號和密碼都是假的
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE || 'http://localhost:8080';
const PW = 'baseline-test-pass-01';
const STATE_FILE = path.join(HERE, 'recordings', 'shared-state.json'); // 兩段之間要傳的東西（邀請碼、帳號 id）
const phase = process.argv[2];
if (!['a', 'b'].includes(phase)) { console.error('用法：node record.mjs a|b'); process.exit(1); }

const log = [];
// 每個人一個「瀏覽器」：自己的登入 cookie
function client(who) {
  let cookie = '';
  return async function call(step, method, p, body, headers = {}) {
    const res = await fetch(BASE + p, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    log.push({ step, who, req: { method, path: p, body }, res: { status: res.status, body: json } });
    console.log(`${res.status}  ${who.padEnd(8)} ${method} ${p}  ← ${step}`);
    return { status: res.status, body: json };
  };
}

const shared = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};

if (phase === 'a') {
  const c = client('charlie');
  await c('A0 第一個帳號註冊（自動成為管理員）', 'POST', '/api/register/password', { name: 'Charlie測試', password: PW });
  await c('A1 密碼錯誤登入要被擋', 'POST', '/api/login/password', { name: 'Charlie測試', password: 'wrong-password-xx' });
  await c('A2 正確密碼登入', 'POST', '/api/login/password', { name: 'Charlie測試', password: PW });
  const me = await c('A3 讀自己的帳號（應該是管理員）', 'GET', '/api/me');
  shared.charlieId = me.body?.user?.id || me.body?.id;
  shared.invites = [];
  for (const note of ['爸', '媽', '女朋友', '同名測試']) {
    const r = await c(`A4 發邀請碼給${note}`, 'POST', '/api/admin/invites/new', { note });
    shared.invites.push(r.body?.code || r.body?.invite?.code);
  }
  await c('A5 列出邀請碼', 'GET', '/api/admin/invites');
}

if (phase === 'b') {
  const [codeDad, codeMom, codeGf, codeSpare] = shared.invites;
  const anon = client('anon');
  await anon('B1 沒有邀請碼註冊要被擋', 'POST', '/api/register/password', { name: '路人測試', password: PW });
  const dad = client('dad'), mom = client('mom'), gf = client('gf');
  await dad('B2 爸用邀請碼註冊', 'POST', '/api/register/password', { name: '爸測試', password: PW, code: codeDad });
  await mom('B2 媽用邀請碼註冊', 'POST', '/api/register/password', { name: '媽測試', password: PW, code: codeMom });
  await gf('B2 女朋友用邀請碼註冊', 'POST', '/api/register/password', { name: '女友測試', password: PW, code: codeGf });
  await anon('B3 用過的邀請碼要被擋', 'POST', '/api/register/password', { name: '路人二測試', password: PW, code: codeDad });
  await anon('B4 同名註冊要被擋', 'POST', '/api/register/password', { name: '媽測試', password: PW, code: codeSpare });
  const momMe = await mom('B5 媽讀自己的帳號（不是管理員）', 'GET', '/api/me');
  shared.momId = momMe.body?.user?.id || momMe.body?.id;
  await mom('B6 媽不能用管理員功能', 'POST', '/api/admin/invites/new', { note: '偷發' });

  // 同步：拿 Charlie 那份真實資料去掉訓練紀錄，當媽的第一份資料
  const fixture = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'charlie_after_first_workout.json'), 'utf8'));
  const momState = { ...fixture.state, workouts: [] };
  delete momState._rev; delete momState._wid; delete momState._wids; delete momState._ts;
  await mom('B7 媽第一次讀資料（空的、版本 0）', 'GET', '/api/data');
  const put1 = await mom('B8 媽第一次上傳資料（版本 0 → 1）', 'PUT', '/api/data', { state: momState, baseRev: 0 });
  await mom('B9 媽讀版本號', 'GET', '/api/data/rev');
  await mom('B10 舊版本上傳要回衝突並附最新資料', 'PUT', '/api/data', { state: momState, baseRev: 0 });
  await mom('B11 空資料上傳要被擋', 'PUT', '/api/data', { state: {}, baseRev: put1.body?.rev });
  const momData = await mom('B12 媽讀回資料，不能有 Charlie 的訓練', 'GET', '/api/data');
  const leaked = (momData.body?.state?.workouts || []).length;
  console.log(`   媽的訓練筆數：${leaked}（應該是 0）`);

  // 家人教練：管理員把 Charlie 設成自由教練
  const charlie = client('charlie');
  await charlie('B13 Charlie 登入', 'POST', '/api/login/password', { name: 'Charlie測試', password: PW });
  await mom('B14 未連線前，媽看不到教練功能資料', 'GET', `/api/trainer/member?id=${shared.charlieId}`);
  await charlie('B15 管理員把自己設成自由教練', 'POST', '/api/admin/user/trainer', { id: shared.charlieId, free: true });
  const code = await charlie('B16 Charlie 發教練碼', 'POST', '/api/trainer/codes', {});
  const trCode = code.body?.code;
  const preview = await mom('B17 媽輸入教練碼看說明', 'POST', '/api/sharing/code', { code: trCode });
  const consent = preview.body?.consent || preview.body?.consents?.trainer;
  const scopes = { metrics: 'view', workouts: 'view', plans: 'apply', bodyweight: 'view' };
  await mom('B18 媽同意連線（課表可直接改）', 'POST', '/api/sharing/connect', { code: trCode, scopes, consent: consent && { v: consent.v, hash: consent.hash } });
  const tr = await charlie('B19 Charlie 看待確認的請求', 'GET', '/api/trainer');
  const pending = (tr.body?.requests || tr.body?.pending || [])[0];
  await charlie('B20 Charlie 確認連線', 'POST', '/api/trainer/requests/answer', { id: pending?.id, accept: true });
  await charlie('B21 Charlie 看家人清單', 'GET', '/api/trainer/members');
  await charlie('B22 Charlie 看媽的資料', 'GET', `/api/trainer/member?id=${shared.momId}`);
  const routine = { ...fixture.state.routines[0], name: '媽的週三課表' };
  delete routine.id;
  await charlie('B23 Charlie 幫媽加一份課表', 'POST', '/api/trainer/ops', { memberId: shared.momId, ops: [{ op: 'routine.put', routine }] });
  const after = await mom('B24 媽讀回資料，要看到新課表', 'GET', '/api/data');
  console.log('   媽的課表：', (after.body?.state?.routines || []).map(r => r.name).join('、'));
  await gf('B25 女朋友沒連線，看不到媽的資料', 'GET', `/api/trainer/member?id=${shared.momId}`);

  // AI 連接器用的個人金鑰
  const tok = await mom('B26 媽建立個人金鑰', 'POST', '/api/tokens', { name: 'AI 助理測試', scopes: { workouts: 'view', plans: 'apply' } });
  const secret = tok.body?.token;
  const bearer = client('mom-token');
  await bearer('B27 用金鑰讀自己的資料', 'GET', '/api/token/data', undefined, secret ? { authorization: `Bearer ${secret}` } : {});
  await bearer('B28 沒帶金鑰要被擋', 'GET', '/api/token/data');
}

// 金鑰原文不進錄音檔（錄音會存進公開倉庫）
const scrub = o => Array.isArray(o) ? o.map(scrub)
  : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, ['token', 'secret', 'authorization'].includes(k) && typeof v === 'string' ? '［已遮蔽］' : scrub(v)]))
  : o;
log.splice(0, log.length, ...scrub(log));
fs.mkdirSync(path.join(HERE, 'recordings'), { recursive: true });
fs.writeFileSync(STATE_FILE, JSON.stringify(shared, null, 2));
fs.writeFileSync(path.join(HERE, 'recordings', `phase-${phase}.json`), JSON.stringify(log, null, 2));
console.log(`\n寫入 recordings/phase-${phase}.json，共 ${log.length} 步`);
