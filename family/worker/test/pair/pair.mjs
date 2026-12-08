// 手機 App 配對：網站這一側真瀏覽器走一遍（改動單 2026-12-08_手機App配對接AppleWatch）
// 媽用邀請碼註冊 → 設定 → 帳號、裝置與同步 → 配對手機 App → 用通行密鑰確認 → 出現配對碼和伺服器網址
// 再用那組碼照 App 的方式兌換（從 App 的網址送），拿到手機憑證、能讀資料
// 用法：test/cards/run.sh ../pair/pair.mjs，截圖放 OUT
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
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
const p = await ctx.newPage();
const errors = [];
p.on('pageerror', e => { errors.push(e.message); console.log('  頁面錯誤', e.message.slice(0, 200)); });
const cdp = await ctx.newCDPSession(p);
await cdp.send('WebAuthn.enable');
await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
const click = async (t, w = 1200) => { const l = p.getByText(t, { exact: true }).first(); await l.waitFor({ timeout: 10000 }); await l.click(); await p.waitForTimeout(w); };
const button = async (t, w = 1200) => { const l = p.getByRole('button', { name: t }).first(); await l.waitFor({ timeout: 10000 }); await l.click(); await p.waitForTimeout(w); };
const shot = async f => { await p.screenshot({ path: OUT + f + '.png' }); console.log('  截圖', OUT + f + '.png'); };

await p.goto(BASE); await p.waitForTimeout(3000);
await click('建立新個人檔案');
await p.getByPlaceholder('你的名字').fill('媽媽');
await p.getByPlaceholder('邀請碼').fill(process.env.CODE);
await button('建立通行密鑰', 3500);
await click('只管訓練'); await click('略過');
await button('設定', 1500);
await click('帳號、裝置與同步', 1500);
await shot('1_帳號頁有配對手機App');
await click('配對手機 App', 1500);
await shot('2_先確認是本人');
await click('使用通行密鑰確認', 3000);
await shot('3_出現配對碼');
const body = await p.innerText('body');
const code = body.split('配對手機 App').at(-1).match(/\b[A-HJ-NP-Z2-9]{8}\b/)?.[0];
ok('網站顯示 8 碼配對碼', !!code, code);
ok('網站顯示伺服器網址給 App 填', body.includes('localhost:8814'));

// 照 App 的方式兌換：從 capacitor://localhost 送、不帶 cookie
const r = await fetch(BASE + '/api/pair/redeem', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'capacitor://localhost', 'sec-fetch-site': 'cross-site' }, body: JSON.stringify({ code }) });
const j = await r.json();
ok('App 用這組碼換到手機憑證、是媽的帳號', r.status === 200 && !!j.token && j.user?.name === '媽媽', `${r.status} ${j.user?.name}`);
const me = await fetch(BASE + '/api/data', { headers: { authorization: 'Bearer ' + j.token, origin: 'capacitor://localhost' } });
ok('App 用手機憑證讀得到資料、有跨網域允許', me.status === 200 && me.headers.get('access-control-allow-origin') === 'capacitor://localhost', `${me.status} ${me.headers.get('access-control-allow-origin')}`);
ok('沒有頁面錯誤', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(fails.length ? `沒過 ${fails.length} 項：${fails.join('、')}` : '全部通過');
process.exit(fails.length ? 1 : 0);
