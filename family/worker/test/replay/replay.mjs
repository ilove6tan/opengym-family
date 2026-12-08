// 3D 訓練回放（B06）真瀏覽器驗收：用真的網站畫面（iPhone 尺寸、繁中）走一遍
// A3：練完自動播 → 略過或播完接原版總結；總結和歷史紀錄能重播
// R2：模型載不到直接跳總結；A6：首頁沒有下載 three.js 和模型
// 用法：test/cards/run.sh ../replay/replay.mjs（乾淨資料庫、Charlie 登入），截圖放 OUT
import fs from 'node:fs';
const { chromium } = await import(process.env.PW_CORE || '/Users/charlie/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core/index.mjs');
const exe = process.env.CHROME || '/Users/charlie/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const BASE = 'http://localhost:8814';
const OUT = process.env.OUT || new URL('./shots/', import.meta.url).pathname;
fs.mkdirSync(OUT, { recursive: true });
const fails = [];
const ok = (label, cond, detail = '') => { console.log(`${cond ? '通過' : '沒過'}  ${label}${detail ? '：' + detail : ''}`); if (!cond) fails.push(label); };
process.on('unhandledRejection', e => { console.log('出錯：', String(e?.message || e).split('\n')[0]); process.exit(2); });

const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
await ctx.addCookies([{ name: 'gymsid', value: process.env.CHARLIE_SID, url: BASE }]);
const p = await ctx.newPage();
const errors = [];
p.on('pageerror', e => { errors.push(e.message); console.log('  頁面錯誤', e.message.slice(0, 200)); });
const requests = [];
p.on('request', r => requests.push(r.url()));
const click = async (t, w = 1200) => { const l = p.getByText(t, { exact: true }).first(); await l.waitFor({ timeout: 10000 }); await l.click(); await p.waitForTimeout(w); };
const shot = async f => { await p.screenshot({ path: OUT + f + '.png' }); console.log('  截圖', OUT + f + '.png'); };

// ── A6：首頁不下載回放 ──
await p.goto(BASE); await p.waitForTimeout(4000);
ok('A6 首頁沒有下載回放程式和模型', !requests.some(u => /WorkoutReplay|replay\/.*\.glb/.test(u)), requests.filter(u => /Replay|glb/.test(u)).join(' '));
await click('只管訓練'); await click('略過');

// ── 一次訓練：臥推、划船、深蹲、肩推各 3 組 ──
await p.getByRole('button', { name: '開始' }).first().click(); await p.waitForTimeout(1500);
await click('自由訓練（邊練邊選動作）', 2000);
await click('全部在一頁', 1500);
await click('新增動作', 1500);
const EX = [['Barbell Bench Press', 8, 60], ['Barbell Bent Over Row', 10, 50], ['Barbell Full Squat', 6, 80], ['Dumbbell Seated Shoulder Press', 10, 20]];
for (const [q, r, w] of EX) {
  await p.getByPlaceholder(/搜尋/).fill(q); await p.waitForTimeout(1200);
  const label = (await p.locator('button[aria-label^="新增「"]').first().getAttribute('aria-label')).slice(3, -1);
  console.log('  加入', label);
  const zh = label.split(' (')[0].replace(/[()（）]/g, '.');
  await p.locator(`text=/^${zh}/`).first().click(); await p.waitForTimeout(1500);
  await p.getByLabel('次數', { exact: true }).fill(String(r));
  await p.getByLabel(/^重量（kg）$/).fill(String(w));
  await click('新增至本次訓練', 1500);
}
await p.keyboard.press('Escape'); await p.waitForTimeout(1200);
const ticks = p.locator('button[aria-label*="組完成"]');
const n = await ticks.count();
ok('四個動作共 12 組', n === 12, String(n));
for (let i = 0; i < n; i++) { await ticks.nth(i).click(); await p.waitForTimeout(400); }
await shot('1_練完打勾');
console.log('  打勾後跳出：', (await p.locator('#modal-root').innerText()).slice(0, 300).replace(/\n/g, ' / '));
// 打完最後一組原版會跳「完成整趟訓練！」，按「結束訓練」（全部打勾就直接存，不再問）
await p.locator('#modal-root').getByText('結束訓練', { exact: true }).click(); await p.waitForTimeout(300);
if (await p.getByText('完成並儲存', { exact: true }).count()) await click('完成並儲存', 300);

// ── A3：自動播回放 ──
await p.locator('.rp').waitFor({ timeout: 8000 });
ok('A3 按完成並儲存後出現回放', true);
ok('A6 回放打開才下載模型', requests.some(u => /replay\/body\.glb/.test(u)));
for (const [ms, f] of [[1800, '2_回放_第一個動作'], [3500, '3_回放_第二個動作'], [3500, '4_回放_第三四個動作'], [5500, '5_回放_完成畫面']]) { await p.waitForTimeout(ms); await shot(f); }
const doneText = await p.locator('.rp-done').innerText();
const replayVol = (doneText.match(/([\d,]+)\s*公斤/) || [])[1];
ok('完成畫面總重量有數字和公斤', !!replayVol, doneText.replace(/\n/g, ' '));
ok('完成畫面 12 組', /12\s*組/.test(doneText));
ok('完成畫面有物體換算', doneText.includes('差不多是'));
ok('完成畫面有授權', (await p.locator('.rp-credit').innerText()).includes('CC BY 4.0'));
// 播完自動接原版總結
await p.locator('.rp').waitFor({ state: 'detached', timeout: 10000 });
await p.waitForTimeout(800);
const sum = await p.innerText('body');
ok('A3 播完接原版總結', sum.includes('訓練完成！'));
const sumVol = (sum.match(/總訓練量\s*\n?\s*([\d,]+)\s*kg/) || [])[1];
ok('總結的總訓練量跟回放一樣', !!sumVol && sumVol === replayVol, `回放 ${replayVol}、總結 ${sumVol}`);
await shot('6_原版總結');
// 總結的「看回放」→ 重播 → 略過回到總結
await p.getByText('看回放', { exact: true }).scrollIntoViewIfNeeded();
await shot('7_總結最下面看回放');
await click('看回放', 1500);
ok('A3 總結能重播', await p.locator('.rp').count() === 1);
await click('略過', 800);
ok('A3 略過回到總結', (await p.locator('.rp').count()) === 0 && (await p.innerText('body')).includes('訓練完成！'));

// ── 歷史紀錄選單的「看回放」 ──
await click('太棒了！', 1500);
await p.goto(BASE + '/#/history'); await p.waitForTimeout(2500);
await p.locator('text=/自由訓練/').first().click(); await p.waitForTimeout(1500);
await p.getByRole('button', { name: /選項|更多/ }).last().click(); await p.waitForTimeout(1000);
await shot('8_歷史選單');
await click('看回放', 2500);
ok('A3 歷史紀錄能重播', await p.locator('.rp').count() === 1);
await click('略過', 800);

// ── R3：女生模型（設定 → 外觀與首頁 → 身體肌群分佈圖 選女性），電腦寬度 1440×900 從歷史重播 ──
await p.goto(BASE + '/#/settings/look'); await p.waitForTimeout(2000);
await p.getByText('身體肌群分佈圖', { exact: true }).first().locator('xpath=following::*[normalize-space(text())="女性"][1]').click(); await p.waitForTimeout(800);
await p.setViewportSize({ width: 1440, height: 900 });
const glbBefore = requests.length;
await p.goto(BASE + '/#/history'); await p.waitForTimeout(2500);
await p.locator('text=/自由訓練/').first().click(); await p.waitForTimeout(1500);
await p.getByRole('button', { name: /選項|更多/ }).last().click(); await p.waitForTimeout(1000);
await click('看回放', 300);
await p.locator('.rp').waitFor({ timeout: 8000 });
ok('R3 選女性就載女生模型', requests.slice(glbBefore).some(u => /replay\/body_female\.glb/.test(u)));
await p.waitForTimeout(2200); await shot('10_女生_電腦寬度_第一個動作');
await p.waitForTimeout(9000); await shot('11_女生_電腦寬度_完成畫面');
ok('R3 女生版授權寫 Urban Athlete', (await p.locator('.rp-credit').innerText()).includes('Urban Athlete'));
await click('略過', 800);
await p.setViewportSize({ width: 390, height: 844 });

// ── R2：模型載不到直接跳總結（新開一次訓練，擋掉模型） ──
await p.route('**/replay/*.glb', r => r.abort());
await p.goto(BASE); await p.waitForTimeout(2500);
await p.getByRole('button', { name: '開始' }).first().click(); await p.waitForTimeout(1500);
await click('自由訓練（邊練邊選動作）', 2000);
await click('新增動作', 1500);
await p.getByPlaceholder(/搜尋/).fill('槓鈴臥推'); await p.waitForTimeout(1200);
await p.locator('text=/^槓鈴臥推/').first().click(); await p.waitForTimeout(1500);
await p.getByLabel(/^重量（kg）$/).fill('40');
await click('新增至本次訓練', 1500);
await p.keyboard.press('Escape'); await p.waitForTimeout(1000);
for (const b of await p.locator('button[aria-label*="組完成"]').all()) { await b.click(); await p.waitForTimeout(400); }
await p.locator('#modal-root').getByText('結束訓練', { exact: true }).click(); await p.waitForTimeout(2500);
if (await p.getByText('完成並儲存', { exact: true }).count()) await click('完成並儲存', 2500);
ok('R2 模型載不到直接接總結', (await p.locator('.rp').count()) === 0 && (await p.innerText('body')).includes('訓練完成！'));
await shot('9_模型載不到直接總結');

// ── R2：回放程式下載卡住（健身房網路很爛）：8 秒後自動接總結；新開一個不讓離線快取插手的視窗 ──
{
  const c2 = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'zh-TW', timezoneId: 'Asia/Taipei', serviceWorkers: 'block' });
  await c2.addCookies([{ name: 'gymsid', value: process.env.CHARLIE_SID, url: BASE }]);
  const q = await c2.newPage();
  q.on('pageerror', e => { errors.push(e.message); console.log('  頁面錯誤', e.message.slice(0, 200)); });
  await q.route(/WorkoutReplay-.*\.js/, () => {}); // 永遠不回應
  await q.goto(BASE); await q.waitForTimeout(3000);
  const qc = async (t, w = 1200) => { const l = q.getByText(t, { exact: true }).first(); await l.waitFor({ timeout: 10000 }); await l.click(); await q.waitForTimeout(w); };
  for (const t of ['只管訓練', '略過']) if (await q.getByText(t, { exact: true }).count()) await qc(t)
  // 新視窗會跳原版「1.4.6 新功能」，按「太棒了！」關掉
  if (await q.locator('#modal-root').getByText('太棒了！', { exact: true }).count()) { await q.locator('#modal-root').getByText('太棒了！', { exact: true }).click(); await q.waitForTimeout(1000) }
  await qc('選擇其他訓練', 1500);
  await qc('自由訓練（邊練邊選動作）', 2000);
  await qc('新增動作', 1500);
  await q.getByPlaceholder(/搜尋/).fill('槓鈴臥推'); await q.waitForTimeout(1200);
  await q.locator('text=/^槓鈴臥推/').first().click(); await q.waitForTimeout(1500);
  await q.getByLabel(/^重量（kg）$/).fill('40');
  await qc('新增至本次訓練', 1500);
  await q.keyboard.press('Escape'); await q.waitForTimeout(1000);
  for (const b of await q.locator('button[aria-label*="組完成"]').all()) { await b.click(); await q.waitForTimeout(400); }
  await q.locator('#modal-root').getByText('結束訓練', { exact: true }).click(); await q.waitForTimeout(1500);
  ok('下載中有略過可按', await q.locator('.rp-wait').getByText('略過', { exact: true }).count() === 1);
  await q.screenshot({ path: OUT + '12_回放下載中.png' });
  await q.waitForTimeout(8000);
  ok('R2 下載卡住 8 秒後自動接總結', (await q.locator('.rp-wait').count()) === 0 && (await q.innerText('body')).includes('訓練完成！'));
  await c2.close();
}

ok('沒有頁面錯誤', errors.length === 0, errors.join(' | ').slice(0, 300));
await browser.close();
console.log(fails.length ? `沒過 ${fails.length} 項：${fails.join('、')}` : '全部通過');
process.exit(fails.length ? 1 : 0);
