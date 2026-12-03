// A8：真瀏覽器兩個視窗（同一個帳號的兩支 iPhone）
// 情境一：A 記一組、結束訓練 → B 不重新整理，30 秒內看到「累計 1 次訓練」
// 情境二：兩邊都斷網，A 把課表改名、B 把同一份課表的槓鈴彎舉上移 → 連線後兩邊都同時有這兩個改動
// 另外記下每次同步送了多少（給 A9 用量估算）
import fs from 'node:fs';
import { open, BASE, SHOTS } from './lib.mjs';
const { browser, A, B } = await open();
const log = [];
const flight = { A: { n: 0, last: 0 }, B: { n: 0, last: 0 } };
for (const [name, w] of [['A', A], ['B', B]]) {
  w.page.on('request', r => { if (new URL(r.url()).pathname.startsWith('/api/data')) { flight[name].n++; flight[name].last = Date.now(); } });
  const done = r => { if (new URL(r.url()).pathname.startsWith('/api/data')) { flight[name].n--; flight[name].last = Date.now(); } };
  w.page.on('requestfinished', done); w.page.on('requestfailed', done);
  w.page.on('request', r => { const u = new URL(r.url()); if (u.pathname.startsWith('/api/data')) log.push({ who: name, t: Date.now(), m: r.method(), path: u.pathname + (u.search ? '?…' : ''), bytes: (r.postDataBuffer() || Buffer.alloc(0)).length }); });
  w.page.on('response', r => { const u = new URL(r.url()); if (u.pathname.startsWith('/api/data') && r.status() >= 400) log.push({ who: name, t: Date.now(), status: r.status(), path: u.pathname }); });
}
const fails = [];
const helpers = w => {
  const p = w.page;
  return {
    p,
    click: async (t, opt = {}) => { const l = p.getByText(t, { exact: true }).first(); await l.waitFor({ timeout: 10000 }); await l.click(); await p.waitForTimeout(opt.wait ?? 1000); },
    nav: async t => { await p.getByRole('button', { name: t, exact: true }).click(); await p.waitForTimeout(1200); },
    body: () => p.innerText('body'),
    // 同步做完：沒有進行中的同步請求，而且 3 秒內沒有新的（原版改動後 1.5 秒才上傳）
    synced: async (ms = 20000) => { const f = flight[w === A ? 'A' : 'B']; const t0 = Date.now(); await p.waitForTimeout(2000); while (Date.now() - t0 < ms) { if (f.n === 0 && Date.now() - f.last > 3000) return true; await p.waitForTimeout(300); } return false; },
  };
};
const a = helpers(A), b = helpers(B);
process.on('uncaughtException', async e => { console.log('出錯：', e.message.split('\n')[0]); try { await A.page.screenshot({ path: SHOTS + 'err-A.png' }); await B.page.screenshot({ path: SHOTS + 'err-B.png' }); } catch {} process.exit(2); });
process.on('unhandledRejection', async e => { console.log('出錯：', String(e?.message || e).split('\n')[0]); try { await A.page.screenshot({ path: SHOTS + 'err-A.png' }); await B.page.screenshot({ path: SHOTS + 'err-B.png' }); } catch {} process.exit(2); });
const shot = async (w, name) => { const f = SHOTS + name + '.png'; await w.page.screenshot({ path: f }); return f; };
async function sideBySide(name, left, right, title) {
  const html = `<html><body style="margin:0;background:#fff;font:16px -apple-system"><div style="padding:8px 12px">${title}</div><div style="display:flex;gap:12px;padding:0 12px 12px">
    <div><div>視窗 A</div><img src="file://${left}" style="width:390px;border:1px solid #ccc"></div>
    <div><div>視窗 B</div><img src="file://${right}" style="width:390px;border:1px solid #ccc"></div></div></body></html>`;
  fs.writeFileSync(SHOTS + name + '.html', html);
  const pg = await browser.newPage({ viewport: { width: 820, height: 900 } });
  await pg.goto('file://' + SHOTS + name + '.html'); await pg.waitForTimeout(500);
  await pg.screenshot({ path: SHOTS + name + '.png', fullPage: true }); await pg.close();
  return SHOTS + name + '.png';
}

// ── 準備：兩個視窗都打開，A 載入初學者計畫 ──
// 第一次打開會跳導覽和「你想要多少功能？」：導覽略過、功能選「全部」（原版預設）
async function dismiss(w) {
  for (let i = 0; i < 4; i++) {
    if (await w.p.getByText('略過', { exact: true }).count()) { await w.click('略過'); continue; }
    const all = w.p.getByRole('button', { name: /^全部/ });
    if (await w.p.getByText('你想要多少功能？').count() && await all.count()) { await all.first().click(); await w.p.waitForTimeout(1000); continue; }
    break;
  }
}
for (const w of [a, b]) { await w.p.goto(BASE); await w.p.waitForTimeout(3000); await dismiss(w); }
await a.click('載入初學者計畫'); await a.click('全身訓練', { wait: 2000 });
console.log('A 載入計畫後同步', await a.synced());

// ── 情境一 ──
await a.nav('開始');
await a.p.getByText('開始', { exact: true }).nth(0).click(); await a.p.waitForTimeout(2500);
const layout = a.p.getByRole('button', { name: /^一次一個/ });
if (await layout.count()) { await layout.first().click(); await a.p.waitForTimeout(1000); }
await a.p.getByRole('textbox', { name: '第 1 組：重量（kg）' }).fill('60');
await a.p.getByRole('textbox', { name: '第 1 組：次數' }).fill('8');
await a.p.locator('button[aria-label="第 1 組完成"]').click(); await a.p.waitForTimeout(1200);
await a.click('結束'); await a.click('結束並儲存', { wait: 2500 });
const tSaved = Date.now();
await shot(A, 'a8-1-A-結束後');
// 結束後可能有總結畫面：回首頁
if (await a.p.getByText('太棒了！', { exact: true }).count()) await a.click('太棒了！');
await a.p.keyboard.press('Escape'); await a.p.waitForTimeout(800);
console.log('A 存訓練後同步', await a.synced());
await a.nav('首頁');
// B 一直停在首頁、不重新整理，看多久出現
let seenAt = null;
while (Date.now() - tSaved < 60000) {
  if ((await b.body()).includes('累計 1 次訓練')) { seenAt = Date.now(); break; }
  await B.page.waitForTimeout(500);
}
const secs = seenAt ? ((seenAt - tSaved) / 1000).toFixed(1) : null;
console.log('情境一：B 看到 A 的訓練', secs ? `${secs} 秒` : '60 秒內沒看到');
if (!secs || Number(secs) > 30) fails.push('情境一：B 沒在 30 秒內看到');
const s1 = await sideBySide('A8-1_A記一組B看到', await shot(A, 'a8-1-A'), await shot(B, 'a8-1-B'), `情境一：A 存了一次訓練（60 kg × 8），B 不重新整理，${secs ?? '超過 60'} 秒後首頁顯示「累計 1 次訓練」`);

// ── 情境二 ──
const openRoutine = async w => { await w.nav('計畫'); await w.click('訓練課表'); await w.p.getByText(/^Full Body A/).first().click(); await w.p.waitForTimeout(1500); };
await openRoutine(a); await openRoutine(b);
await b.synced(); await a.synced();
await A.ctx.setOffline(true); await B.ctx.setOffline(true);
await a.p.getByRole('button', { name: '課表名稱' }).click().catch(() => {});
const nameBox = a.p.getByRole('textbox', { name: '課表名稱' });
if (await nameBox.count()) { await nameBox.fill('Full Body A 爸爸版'); await nameBox.press('Enter'); }
else fails.push('找不到課表名稱輸入框');
await a.p.waitForTimeout(2500);
await b.p.getByRole('button', { name: '上移 槓鈴彎舉 (Barbell Curl)' }).dispatchEvent('click'); await b.p.waitForTimeout(2500);
await b.p.getByText('槓鈴彎舉 (Barbell Curl)').first().scrollIntoViewIfNeeded(); await b.p.mouse.wheel(0, 250); await b.p.waitForTimeout(600);
await sideBySide('A8-2a_兩邊斷網各改一處', await shot(A, 'a8-2a-A'), await shot(B, 'a8-2a-B'), '情境二（斷網中）：A 把課表改名為「Full Body A 爸爸版」，B 把槓鈴彎舉上移一格');
await A.ctx.setOffline(false); await a.synced(30000);
await B.ctx.setOffline(false); await b.synced(30000);
// 等兩邊都拿到對方的改動（最多 60 秒）
const order = async w => { const t = await w.body(); return { name: t.includes('Full Body A 爸爸版'), curlUp: t.indexOf('槓鈴彎舉 (Barbell Curl)') >= 0 && t.indexOf('槓鈴彎舉 (Barbell Curl)') < t.indexOf('啞鈴側平舉 (Dumbbell Lateral Raise)') }; };
let ok2 = false, last;
const t2 = Date.now();
while (Date.now() - t2 < 60000) {
  for (const w of [a, b]) { await w.nav('首頁'); await openRoutineByName(w); }
  last = { A: await order(a), B: await order(b) };
  if (last.A.name && last.A.curlUp && last.B.name && last.B.curlUp) { ok2 = true; break; }
  await A.page.waitForTimeout(3000);
}
async function openRoutineByName(w) { await w.nav('計畫'); await w.click('訓練課表'); await w.p.getByText(/^Full Body A/).first().click(); await w.p.waitForTimeout(1500); }
console.log('情境二：連線後', JSON.stringify(last), ok2 ? `兩邊都保留（${((Date.now() - t2) / 1000).toFixed(0)} 秒內）` : '沒有都保留');
if (!ok2) fails.push('情境二：連線後兩邊沒有都保留');
await sideBySide('A8-2b0_連線後課表名稱', await shot(A, 'a8-2b0-A'), await shot(B, 'a8-2b0-B'), '情境二（連線後，頁面頂端）：兩個視窗的課表名稱都是「Full Body A 爸爸版」');
for (const w of [a, b]) { await w.p.getByText('槓鈴彎舉 (Barbell Curl)').first().scrollIntoViewIfNeeded(); await w.p.mouse.wheel(0, 250); await w.p.waitForTimeout(600); }
const s2 = await sideBySide('A8-2b_連線後兩邊都保留', await shot(A, 'a8-2b-A'), await shot(B, 'a8-2b-B'), '情境二（連線後，捲到動作清單下面）：兩個視窗的槓鈴彎舉都在啞鈴側平舉上面');

// ── 情境三：A 登出，這台瀏覽器裡同步用的「上次對過的版本」要跟原版本機資料一起清掉 ──
const mirrorKeys = pg => pg.evaluate(() => new Promise(res => { const r = indexedDB.open('opengym-sync', 1); r.onupgradeneeded = () => r.result.createObjectStore('mirrors'); r.onsuccess = () => { const tx = r.result.transaction('mirrors'); const q = tx.objectStore('mirrors').getAllKeys(); q.onsuccess = () => res(q.result.length); q.onerror = () => res(-1); }; r.onerror = () => res(-1); }));
const before = await mirrorKeys(A.page);
await a.nav('首頁');
await A.page.getByRole('button', { name: '設定' }).first().click(); await A.page.waitForTimeout(1500);
await A.page.getByText('帳號、裝置與同步').first().click(); await A.page.waitForTimeout(1500);
await A.page.getByText('登出', { exact: true }).last().scrollIntoViewIfNeeded();
await A.page.getByText('登出', { exact: true }).last().click(); await A.page.waitForTimeout(1000);
if (await A.page.getByRole('button', { name: '登出', exact: true }).count()) { await A.page.getByRole('button', { name: '登出', exact: true }).last().click(); }
await A.page.waitForTimeout(2500);
const afterOut = await mirrorKeys(A.page);
await shot(A, 'a8-3-A-登出後');
console.log('情境三：登出前同步副本', before, '份，登出後', afterOut, '份');
if (!(before >= 1 && afterOut === 0)) fails.push('情境三：登出後同步副本沒清掉');

fs.writeFileSync(SHOTS + 'requests.json', JSON.stringify(log, null, 1));
console.log('同步請求', log.length, '次；', JSON.stringify(log.reduce((m, r) => { const k = r.who + ' ' + (r.m || r.status) + ' ' + r.path; m[k] = (m[k] || 0) + 1; return m; }, {})));
console.log('截圖', s1, SHOTS + 'A8-2a_兩邊斷網各改一處.png', SHOTS + 'A8-2b0_連線後課表名稱.png', s2);
await browser.close();
if (fails.length) { console.log('沒過：', fails.join('；')); process.exit(1); }
console.log('A8 通過');
