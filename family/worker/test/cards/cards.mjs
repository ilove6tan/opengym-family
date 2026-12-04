// 家人操作卡截圖：用真的畫面（iPhone 尺寸、繁中）走一遍家人會做的事，每一步截一張
// 第一次使用（邀請碼＋Face ID 註冊、選功能）、換新手機（配對碼）、登不進去（管理員發找回碼）
// 允許通知、接 Claude 要 https，明早在臨時站截
// 用法：test/cards/run.sh（乾淨資料庫、邀請制、Charlie 當管理員、發一張碼給媽）
import fs from 'node:fs';
const { chromium } = await import(process.env.PW_CORE || '/Users/charlie/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core/index.mjs');
const exe = process.env.CHROME || '/Users/charlie/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const BASE = 'http://localhost:8814';
const OUT = process.env.OUT || new URL('./shots/', import.meta.url).pathname;
fs.mkdirSync(OUT, { recursive: true });
const fails = [];
const ok = (label, cond, detail = '') => { console.log(`${cond ? '通過' : '沒過'}  ${label}${detail ? '：' + detail : ''}`); if (!cond) fails.push(label); };
process.on('unhandledRejection', e => { console.log('出錯：', String(e?.message || e).split('\n')[0]); process.exit(2); });

const browser = await chromium.launch({ executablePath: exe, headless: true });
async function phone(name, { sid } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
  if (sid) await ctx.addCookies([{ name: 'gymsid', value: sid, url: BASE }]);
  const p = await ctx.newPage();
  p.on('pageerror', e => console.log(`  ${name} 頁面錯誤`, e.message.slice(0, 200)));
  const cdp = await ctx.newCDPSession(p);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  return {
    p,
    click: async (t, wait = 1200) => { const l = p.getByText(t, { exact: true }).first(); await l.waitFor({ timeout: 10000 }); await l.click(); await p.waitForTimeout(wait); },
    button: async (t, wait = 1200) => { const l = p.getByRole('button', { name: t }).first(); await l.waitFor({ timeout: 10000 }); await l.click(); await p.waitForTimeout(wait); },
    body: () => p.innerText('body'),
    // 要指給家人看的地方畫紅框
    mark: async (t) => { await p.getByText(t, { exact: true }).first().evaluate(el => { el.style.outline = '4px solid #e5484d'; el.style.outlineOffset = '3px'; }); },
    shot: async (file) => { const f = OUT + file + '.png'; await p.screenshot({ path: f }); console.log('  截圖', f); },
  };
}

// ── 卡 1：第一次使用（媽） ──
const mom = await phone('媽');
await mom.p.goto(BASE); await mom.p.waitForTimeout(3000);
await mom.mark('建立新個人檔案');
await mom.shot('卡1-1_打開網站');
await mom.click('建立新個人檔案');
await mom.p.getByPlaceholder('你的名字').fill('媽媽');
await mom.p.getByPlaceholder('邀請碼').fill(process.env.CODE);
await mom.mark('建立通行密鑰');
await mom.shot('卡1-2_填名字和邀請碼');
await mom.button('建立通行密鑰', 3500);
await mom.mark('只管訓練');
await mom.shot('卡1-3_選要多少功能');
ok('卡1 註冊成功', (await mom.body()).includes('嗨，媽媽'));
await mom.click('只管訓練');
await mom.mark('略過');
await mom.shot('卡1-4_導覽可以略過');
await mom.click('略過');
await mom.shot('卡1-5_完成後的首頁');

// ── 卡 2：換新手機（媽的舊手機產生配對碼，新手機輸入） ──
await mom.button('設定', 1500);
await mom.mark('帳號、裝置與同步');
await mom.shot('卡2-1_設定');
await mom.click('帳號、裝置與同步', 1500);
await mom.mark('新增其他裝置');
await mom.shot('卡2-2_帳號頁');
await mom.click('新增其他裝置', 1500);
await mom.click('使用通行密鑰確認', 3000);
await mom.shot('卡2-3_舊手機出現配對碼');
const code = (await mom.body()).split('新增其他裝置').at(-1).match(/[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/)?.[0];
ok('卡2 舊手機顯示配對碼', !!code, code);
const newPhone = await phone('媽的新手機');
await newPhone.p.goto(BASE); await newPhone.p.waitForTimeout(3000);
await newPhone.mark('使用來自另一台裝置的配對碼');
await newPhone.shot('卡2-4_新手機打開網站');
await newPhone.click('使用來自另一台裝置的配對碼', 1500);
await newPhone.p.getByRole('textbox').last().fill(code);
await newPhone.mark('建立通行密鑰');
await newPhone.shot('卡2-5_新手機輸入配對碼');
await newPhone.click('建立通行密鑰', 3500);
if (await newPhone.p.getByText('略過', { exact: true }).count()) await newPhone.click('略過');
await newPhone.shot('卡2-6_新手機登入完成');
ok('卡2 新手機登入成媽媽', (await newPhone.body()).includes('嗨，媽媽'));

// ── 卡 3：登不進去（Charlie 在管理頁發找回碼，媽在手機輸入） ──
const charlie = await phone('Charlie', { sid: process.env.CHARLIE_SID });
await charlie.p.goto(BASE); await charlie.p.waitForTimeout(3000);
// Charlie 也是新帳號：先關掉第一次的選功能和導覽
await charlie.click('全部', 800);
await charlie.click('略過', 1000);
await charlie.button('設定', 1500);
await charlie.click('帳號、裝置與同步', 1500);
await charlie.click('管理員後台', 2500);
await charlie.click('媽媽', 2000);
await charlie.mark('Recovery code');
await charlie.shot('卡3-1_Charlie的管理頁點媽媽');
await charlie.click('Recovery code', 1500);
await charlie.click('Create recovery code', 2000);
await charlie.shot('卡3-2_Charlie產生找回碼');
const rec = (await charlie.body()).split('Recovery code for').at(-1).match(/[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/)?.[0];
ok('卡3 管理員產生找回碼', !!rec, rec);
const lost = await phone('媽借來的手機');
await lost.p.goto(BASE); await lost.p.waitForTimeout(3000);
await lost.mark('無法登入？');
await lost.shot('卡3-3_手機打開網站');
await lost.click('無法登入？', 1500);
await lost.mark('我有代碼');
await lost.shot('卡3-4_無法登入');
await lost.click('我有代碼', 1500);
await lost.p.getByRole('textbox').last().fill(rec);
await lost.mark('建立通行密鑰');
await lost.shot('卡3-5_輸入找回碼');
await lost.click('建立通行密鑰', 3500);
if (await lost.p.getByText('略過', { exact: true }).count()) await lost.click('略過');
await lost.shot('卡3-6_登入完成');
ok('卡3 用找回碼登入成媽媽', (await lost.body()).includes('嗨，媽媽'));

await browser.close();
console.log(fails.length ? `沒過 ${fails.length} 項` : '操作卡截圖全部完成');
process.exit(fails.length ? 1 : 0);
