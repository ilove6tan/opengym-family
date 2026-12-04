// 第 4 段真瀏覽器（改動單 A6）：原版畫面接上新的教練接口
// Charlie 在教練頁產生代碼 → 爸打開代碼連結、同意連線 → Charlie 接受 → Charlie 指派課表給爸
// → 爸的課表頁 30 秒內出現新課表（不重新整理） → 爸在「教練與健身房」復原 → 新課表不見
// 防什麼：接口回應跟原版一樣，但原版畫面實際走不完（少欄位、順序、同步沒跟上）
// 抓不到什麼：真 iPhone、推播（還沒做）
import fs from 'node:fs';
import { FakePasskey } from '../fake-passkey.mjs';
import { docToRows, diffRows } from '../../../shared/sync-rows.js';
import { BASE, SHOTS } from './lib.mjs';
const { chromium } = await import(process.env.PW_CORE || '/Users/charlie/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core/index.mjs');
const exe = process.env.CHROME || '/Users/charlie/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const RP = { rpId: 'localhost', origin: BASE };
const fails = [];
const ok = (label, cond, detail = '') => { console.log(`${cond ? '通過' : '沒過'}  ${label}${detail ? '：' + detail : ''}`); if (!cond) fails.push(label); };
process.on('unhandledRejection', e => { console.log('出錯：', String(e?.message || e).split('\n')[0]); process.exit(2); });

// ── 用接口準備：Charlie（第一個，管理員）有課表；爸有一筆訓練；管理員把 Charlie 設成教練（D23） ──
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
  return { jar, id: v.body.user.id };
}
const charlie = await register('Charlie');
const dad = await register('爸爸');
const fixture = JSON.parse(fs.readFileSync(new URL('../../../baseline/fixtures/charlie_after_first_workout.json', import.meta.url), 'utf8')).state;
const empty = { keys: [], rows: new Map() };
await call(charlie.jar, 'PUT', '/api/data', { baseRev: 0, stamped: true, ...diffRows(empty, docToRows(fixture)) });
await call(dad.jar, 'PUT', '/api/data', { baseRev: 0, stamped: true, ...diffRows(empty, docToRows(fixture)) });
const setT = await call(charlie.jar, 'POST', '/api/admin/user/trainer', { id: charlie.id, free: true });
console.log('準備：兩人各放一份資料，Charlie 設成教練', setT.status);
const routineName = fixture.routines[0].name;

// ── 兩個視窗 ──
const browser = await chromium.launch({ executablePath: exe, headless: true });
async function phone(name, person) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
  await ctx.addCookies([{ name: 'gymsid', value: person.jar.c.split('=')[1], url: BASE }]);
  const p = await ctx.newPage();
  p.on('pageerror', e => console.log(`  ${name} 頁面錯誤`, e.message.slice(0, 200)));
  return {
    p,
    go: async hash => { await p.goto(BASE + '/#' + hash); await p.waitForTimeout(2500); },
    // 真的重新載入（原版教練頁會暫存清單一小段時間，只換網址後半段不會重讀）
    fresh: async hash => { await p.goto(BASE + '/#' + hash); await p.reload(); await p.waitForTimeout(2500); },
    click: async (t, { exact = true, wait = 1500, last = false } = {}) => { const all = p.getByText(t, { exact }); const l = last ? all.last() : all.first(); await l.waitFor({ timeout: 10000 }); await l.click(); await p.waitForTimeout(wait); },
    button: async (t, { wait = 1500, last = false } = {}) => { const all = p.getByRole('button', { name: t }); const l = last ? all.last() : all.first(); await l.waitFor({ timeout: 10000 }); await l.click(); await p.waitForTimeout(wait); },
    body: () => p.innerText('body'),
    shot: async file => { const f = SHOTS + file + '.png'; await p.screenshot({ path: f }); console.log('  截圖', f); return f; },
    dismiss: async () => {
      for (let i = 0; i < 5; i++) {
        for (const t of ['太棒了！', '略過', '知道了']) if (await p.getByText(t, { exact: true }).count()) { await p.getByText(t, { exact: true }).first().click(); await p.waitForTimeout(800); }
        const all = p.getByRole('button', { name: /^全部/ });
        if (await p.getByText('你想要多少功能？').count() && await all.count()) { await all.first().click(); await p.waitForTimeout(800); continue; }
        break;
      }
    },
  };
}
const C = await phone('Charlie', charlie), D = await phone('爸', dad);
const dump = async (w, n = 600) => (await w.body()).replace(/\s+/g, ' ').slice(0, n);

// 1. Charlie 的教練頁：產生代碼
await C.go('/trainer'); await C.dismiss();
await C.button('連結成員');
console.log('  連結成員畫面：', await dump(C, 500));
await C.button('產生代碼', { last: true });
await C.shot('S4-1_Charlie產生代碼');
const ov = await call(charlie.jar, 'GET', '/api/trainer');
ok('A6-1 Charlie 在教練頁產生代碼', ov.body?.codes?.length === 1, await dump(C, 200));
// 代碼只在畫面上出現一次：從畫面讀
const codeText = (await C.body()).match(/TR-[A-Z0-9]{5}-[A-Z0-9]{5}/)?.[0];
ok('A6-1 畫面上看得到代碼', !!codeText, codeText || await dump(C));

// 2. 爸打開代碼連結（QR 掃出來的就是這個網址），看到同意畫面，按連線
await D.go('/settings/trainer?code=' + encodeURIComponent(codeText || '')); await D.dismiss();
await D.p.waitForTimeout(1500);
await D.shot('S4-2a_爸看到同意畫面');
await D.button('連線', { last: true });
await D.shot('S4-2b_爸送出連線');
const share = await call(dad.jar, 'GET', '/api/sharing');
ok('A6-2 爸送出連線（等教練接受）', share.body?.connections?.[0]?.status === 'pending', JSON.stringify(share.body?.connections?.map(c => c.status)));

// 3. Charlie 重新整理教練頁，接受爸
await C.fresh('/trainer');
await C.shot('S4-3a_Charlie看到待接受');
const acceptBtn = C.p.getByRole('button', { name: /^確認$/ });
if (await acceptBtn.count()) { await acceptBtn.first().click(); await C.p.waitForTimeout(1500); }
else console.log('  找不到接受按鈕，畫面：', await dump(C));
await C.shot('S4-3b_Charlie接受後');
const ov2 = await call(charlie.jar, 'GET', '/api/trainer');
ok('A6-3 Charlie 接受後爸在成員清單', ov2.body?.members?.length === 1 && ov2.body.members[0].member.id === dad.id, JSON.stringify(ov2.body?.requests?.length));

// 4. Charlie 進爸的頁面，指派自己的課表
await C.fresh('/trainer/m/' + dad.id);
console.log('  爸的頁面：', await dump(C, 500));
await C.shot('S4-4a_Charlie看爸的進度');
await C.p.getByRole('tab', { name: '計畫' }).or(C.p.getByRole('radio', { name: '計畫' })).first().click().catch(async () => { await C.click('計畫'); });
await C.p.waitForTimeout(1200);
console.log('  計畫分頁：', await dump(C, 500));
await C.button(/指派課表|建議一個課表/);
await C.p.waitForTimeout(800);
await C.shot('S4-4b_指派課表選單');
// 課表預設選好第一份（Full Body A），直接送出
const sendBtn = C.p.getByRole('button', { name: /送出|傳送給/ });
if (await sendBtn.count()) { await sendBtn.last().click(); await C.p.waitForTimeout(2000); }
else console.log('  找不到送出按鈕，畫面：', await dump(C));
await C.shot('S4-4c_指派送出');

// 5. 爸的課表頁：不重新整理，30 秒內出現新課表
// 爸的資料本來就有同名課表，所以看「教練指派」的數量：課表數多一份
const before = fixture.routines.length;
await D.go('/plan'); await D.dismiss();
// 新課表沒排在某天，「排程」分頁看不到，切到「訓練課表」分頁（切分頁不重新載入）
await D.click('訓練課表', { wait: 800 });
const t0 = Date.now();
let seen = false, count = 0;
while (Date.now() - t0 < 30000) {
  const st = (await call(dad.jar, 'GET', '/api/data')).body?.state;
  count = st?.routines?.length || 0;
  const onScreen = await D.p.evaluate(() => document.body.innerText);
  if (count > before && (onScreen.match(new RegExp(routineName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length >= 2) { seen = true; break; }
  await D.p.waitForTimeout(1000);
}
await D.shot('S4-5_爸的課表頁出現新課表');
ok('A6-4 爸的課表頁 30 秒內出現教練指派的課表（不重新整理）', seen, `${((Date.now() - t0) / 1000).toFixed(1)} 秒，伺服器上 ${count} 份課表（原本 ${before}）`);

// 6. 爸在「教練與健身房」看到修改，按復原
await D.go('/settings/trainer'); await D.dismiss();
await D.shot('S4-6a_爸的教練頁');
const undoBtn = D.p.getByRole('button', { name: /^復原$/ });
if (await undoBtn.count()) { await undoBtn.first().click(); await D.p.waitForTimeout(1500); }
else console.log('  找不到復原按鈕，畫面：', await dump(D));
// 有確認視窗就再按一次
const again = D.p.getByRole('button', { name: /^復原$|仍要復原/ });
if (await again.count()) { await again.last().click().catch(() => {}); await D.p.waitForTimeout(1500); }
await D.shot('S4-6b_爸按復原後');
const after = (await call(dad.jar, 'GET', '/api/data')).body?.state?.routines?.length || 0;
ok('A6-5 爸復原後課表回到原本的數量', after === before, `現在 ${after} 份`);

await browser.close();
console.log(fails.length ? `沒過 ${fails.length} 項：${fails.join('、')}` : '第 4 段真瀏覽器全部通過');
process.exit(fails.length ? 1 : 0);
