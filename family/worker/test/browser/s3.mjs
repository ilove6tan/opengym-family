// 第 3 段真瀏覽器：原版畫面接上新接口
// A4 自己的 Face ID：加一支、改名、刪掉；只剩一支時刪不掉
// A2 換新手機：A 產生換機碼，全新的 B 輸入後登入成同一個人、訓練資料同步過來
// A3 管理員：管理頁列出全家，幫爸產生找回碼，爸在新瀏覽器用碼登入；停用後登不進去
// 瀏覽器裡的 Face ID 用 Chromium 的虛擬驗證器（WebAuthn 測試工具），把測試帳號的鑰匙放進去，畫面就能真的走完 Face ID 流程
import fs from 'node:fs';
import { FakePasskey } from '../fake-passkey.mjs';
import { docToRows, diffRows } from '../../../shared/sync-rows.js';
import { BASE, SHOTS } from './lib.mjs';
const { chromium } = await import(process.env.PW_CORE || '/Users/charlie/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core/index.mjs');
const exe = process.env.CHROME || '/Users/charlie/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const RP = { rpId: 'localhost', origin: BASE };
const fails = [];
const ok = (label, cond, detail = '') => { console.log(`${cond ? '通過' : '沒過'}  ${label}${detail ? '：' + detail : ''}`); if (!cond) fails.push(label); };

// ── 用接口準備帳號：Charlie（第一個，管理員）、爸；Charlie 放一筆訓練 ──
async function call(jar, method, p, body) {
  const h = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...(jar.c ? { cookie: jar.c } : {}) };
  const r = await fetch(BASE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const c of r.headers.getSetCookie()) { const [pair] = c.split(';'); if (pair.startsWith('gymsid=')) jar.c = pair.endsWith('=') ? null : pair; }
  return { status: r.status, body: await r.json().catch(() => null) };
}
async function register(name) {
  const key = new FakePasskey(RP), jar = {};
  const o = await call(jar, 'POST', '/api/register/options', { name });
  const v = await call(jar, 'POST', '/api/register/verify', { cid: o.body.cid, credential: key.register(o.body.options) });
  return { key, jar, id: v.body.user.id };
}
const charlie = await register('Charlie');
const dad = await register('爸爸');
const fixture = JSON.parse(fs.readFileSync(new URL('../../../baseline/fixtures/charlie_after_first_workout.json', import.meta.url), 'utf8')).state;
const put = await call(charlie.jar, 'PUT', '/api/data', { baseRev: 0, stamped: true, ...diffRows({ keys: [], rows: new Map() }, docToRows(fixture)) });
console.log('準備：Charlie 放一筆訓練', put.status);

// ── 瀏覽器：每個視窗一支 iPhone，各自有虛擬 Face ID ──
const browser = await chromium.launch({ executablePath: exe, headless: true });
async function phone(name, { person } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
  const page = await ctx.newPage();
  page.on('pageerror', e => console.log(`  ${name} 頁面錯誤`, e.message.slice(0, 200)));
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  if (person) {
    // 把這個人的鑰匙放進這支手機（等於這支手機本來就有他的 Face ID）
    await cdp.send('WebAuthn.addCredential', { authenticatorId, credential: {
      credentialId: person.key.credId.toString('base64'), isResidentCredential: true, rpId: 'localhost',
      privateKey: person.key.priv.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
      userHandle: Buffer.from(person.id).toString('base64'), signCount: person.key.counter + 1,
    } });
    await ctx.addCookies([{ name: 'gymsid', value: person.jar.c.split('=')[1], url: BASE }]);
  }
  const creds = async () => (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials;
  // 暫時把這支手機現有的鑰匙拿出來（模擬「在另一個裝置上建立」），之後放回去
  let held = [];
  const hide = async () => { held = await creds(); for (const c of held) await cdp.send('WebAuthn.removeCredential', { authenticatorId, credentialId: c.credentialId }); };
  const drop = async (c) => cdp.send('WebAuthn.removeCredential', { authenticatorId, credentialId: c.credentialId });
  const unhide = async () => { for (const c of held) await cdp.send('WebAuthn.addCredential', { authenticatorId, credential: { credentialId: c.credentialId, isResidentCredential: true, rpId: c.rpId || 'localhost', privateKey: c.privateKey, userHandle: c.userHandle, signCount: c.signCount } }); held = []; };
  const p = page;
  const w = {
    name, ctx, p, creds, hide, unhide, drop,
    text: (t) => p.getByText(t, { exact: true }).first(),
    click: async (t, wait = 1200) => { const l = p.getByText(t, { exact: true }).first(); await l.waitFor({ timeout: 10000 }); await l.click(); await p.waitForTimeout(wait); },
    button: async (t, wait = 1200) => { const l = p.getByRole('button', { name: t }).first(); await l.waitFor({ timeout: 10000 }); await l.click(); await p.waitForTimeout(wait); },
    body: () => p.innerText('body'),
    shot: async (file) => { const f = SHOTS + file + '.png'; await p.screenshot({ path: f }); console.log('  截圖', f); return f; },
    dismiss: async () => {
      for (let i = 0; i < 5; i++) {
        if (await p.getByText('太棒了！', { exact: true }).count()) { await p.getByText('太棒了！', { exact: true }).first().click(); await p.waitForTimeout(800); continue; }
        if (await p.getByText('略過', { exact: true }).count()) { await p.getByText('略過', { exact: true }).first().click(); await p.waitForTimeout(800); continue; }
        const all = p.getByRole('button', { name: /^全部/ });
        if (await p.getByText('你想要多少功能？').count() && await all.count()) { await all.first().click(); await p.waitForTimeout(800); continue; }
        break;
      }
    },
  };
  return w;
}
process.on('unhandledRejection', e => { console.log('出錯：', String(e?.message || e).split('\n')[0]); process.exit(2); });

const A = await phone('A', { person: charlie });
await A.p.goto(BASE); await A.p.waitForTimeout(3000); await A.dismiss();
await A.button('設定');
await A.click('帳號、裝置與同步');
await A.shot('s3-0-帳號頁');
// ── A4 自己的 Face ID ──
await A.click('通行密鑰');
await A.shot('s3-1a-Face ID 清單');
await A.click('新增通行密鑰', 1500);
await A.p.getByPlaceholder('名稱，例如：工作用筆電').fill('iPad');
await A.click('使用通行密鑰確認', 3000);
await A.shot('s3-1b-確認身分後');
ok('A4 用 Face ID 確認身分', (await A.body()).includes('驗證成功'));
await A.hide();
await A.click('建立通行密鑰', 3000);
// 新建的那支在「iPad」上：從這支測試手機拿走，放回原本的
const made = await A.creds();
for (const c of made) await A.drop(c);
await A.unhide();
ok('A4 瀏覽器建立了新的 Face ID', made.length === 1);
await A.shot('s3-1c-新增後');
ok('A4 清單出現新加的 iPad', (await A.body()).includes('iPad'));
await A.click('iPad', 1500);
await A.p.getByRole('textbox').last().fill('平板');
await A.click('儲存', 1500);
await A.shot('s3-1d-改名後');
ok('A4 改名成平板', (await A.body()).includes('平板'));
await A.click('平板', 1500);
await A.click('移除通行密鑰', 1500);
await A.shot('s3-1e-移除確認');
await A.click('使用通行密鑰確認', 3000);
await A.shot('s3-1f-移除後');
const afterRemove = await A.body();
ok('A4 確認身分後平板移除，剩一支', !afterRemove.includes('平板') && afterRemove.includes('這是你唯一的登入管道'));
await A.click('通行密鑰 1', 1500);
await A.shot('s3-1g-只剩一支');
ok('A4 只剩一支時沒有移除按鈕', !(await A.body()).split('通行密鑰 1').at(-1).includes('移除通行密鑰'));
await A.p.keyboard.press('Escape'); await A.p.waitForTimeout(800);
await A.p.keyboard.press('Escape'); await A.p.waitForTimeout(800);

// ── A2 換新手機 ──
await A.click('新增其他裝置', 1500);
await A.click('使用通行密鑰確認', 3000);
await A.shot('s3-2a-換機碼');
const linkText = (await A.body()).split('新增其他裝置').at(-1);
const code = linkText.match(/[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/)?.[0];
ok('A2 舊手機確認身分後顯示換機碼', !!code, code || linkText.slice(0, 300));
console.log(linkText.slice(0, 400));
// 新手機：全新的瀏覽器，沒有任何 Face ID、沒登入
const B = await phone('B');
await B.p.goto(BASE); await B.p.waitForTimeout(3000);
await B.shot('s3-2b-新手機登入頁');
await B.click('使用來自另一台裝置的配對碼', 1500);
await B.p.getByRole('textbox').last().fill(code);
await B.shot('s3-2c-輸入碼');
await B.click('建立通行密鑰', 3000);
await B.dismiss();
await B.p.waitForTimeout(3000);
await B.shot('s3-2d-新手機登入後');
const bHome = await B.body();
ok('A2 新手機登入成 Charlie', bHome.includes('Charlie'));
ok('A2 新手機看到舊手機的訓練', bHome.includes('累計 1 次訓練'));
ok('A2 新手機有了自己的 Face ID', (await B.creds()).length === 1);

// ── A3 管理員 ──
await A.p.keyboard.press('Escape'); await A.p.waitForTimeout(800);
await A.click('管理員後台', 2500);
await A.shot('s3-3a-管理員後台');
const adm = await A.body();
ok('A3 管理頁列出全家', adm.includes('Charlie') && adm.includes('爸爸') && /1 workouts/.test(adm), adm.match(/Users\s+Everyone[\s\S]{0,120}/)?.[0]);
await A.click('爸爸', 2000);
await A.shot('s3-3b-爸的帳號');
await A.click('Recovery code', 1500);
await A.click('Create recovery code', 2000);
await A.shot('s3-3c-找回碼');
const recCode = (await A.body()).split('Recovery code for').at(-1).match(/[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/)?.[0];
ok('A3 管理員產生爸的找回碼', !!recCode, recCode);
// 爸的新手機
const C = await phone('C');
await C.p.goto(BASE); await C.p.waitForTimeout(3000);
await C.click('無法登入？', 1500);
await C.shot('s3-3d-無法登入');
await C.click('我有代碼', 1500);
await C.p.getByRole('textbox').last().fill(recCode);
await C.click('建立通行密鑰', 3000);
await C.dismiss(); await C.p.waitForTimeout(2000);
await C.shot('s3-3e-爸用找回碼登入');
ok('A3 爸用找回碼在新手機登入', (await C.body()).includes('爸爸'));
await A.click('Done', 1500);
await A.click('爸爸', 2000);
await A.click('Disable account', 1500);
await A.shot('s3-3f-停用確認');
// 可能有確認視窗：按確認那顆
for (const t of ['Disable', '停用']) if (await A.p.getByRole('button', { name: t, exact: true }).count()) { await A.p.getByRole('button', { name: t, exact: true }).last().click(); await A.p.waitForTimeout(1500); break; }
await A.shot('s3-3g-停用後');
ok('A3 管理頁顯示爸已停用', /disabled/i.test((await A.body()).split('Users').at(-1)));
await C.p.reload(); await C.p.waitForTimeout(3500);
await C.shot('s3-3h-停用後爸的手機');
const cAfter = await C.body();
ok('A3 停用後爸的手機被登出', cAfter.includes('使用通行密鑰登入'));
// 看伺服器怎麼回這次 Face ID 登入（畫面上的提示一下就消失，用回應判斷）
const verifyRes = C.p.waitForResponse(r => r.url().endsWith('/api/login/verify'), { timeout: 15000 });
await C.click('使用通行密鑰登入', 500);
const vr = await verifyRes;
const vBody = await vr.json().catch(() => null);
await C.p.waitForTimeout(800);
await C.shot('s3-3i-停用後爸試著登入');
ok('A3 停用後爸用 Face ID 登不進去', vr.status() === 403 && vBody?.code === 'disabled' && !(await C.body()).includes('嗨，爸爸'), `${vr.status()} ${JSON.stringify(vBody)}`);
await browser.close();
console.log(fails.length ? `沒過 ${fails.length} 項` : '第 3 段真瀏覽器全部通過');
process.exit(fails.length ? 1 : 0);
