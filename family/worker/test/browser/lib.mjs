// A8 共用：開兩個瀏覽器視窗（兩支手機），各自帶自己的登入
// 需要：playwright-core（借撲克網站測試用的那份，路徑可用 PW_CORE 換）和 Playwright 的 Chromium 1255（CHROME 可換）
// 用法：test/browser/run.sh（會自己開埠 8796 的本機伺服器、建乾淨資料庫、註冊登入、跑完關掉）
import fs from 'node:fs';
const { chromium } = await import(process.env.PW_CORE || '/Users/charlie/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core/index.mjs');
export const BASE = 'http://localhost:8796';
export const SHOTS = new URL('./shots/', import.meta.url).pathname;
fs.mkdirSync(SHOTS, { recursive: true });
const exe = process.env.CHROME || '/Users/charlie/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
export async function open() {
  const sids = JSON.parse(fs.readFileSync(new URL('./cookies.json', import.meta.url)));
  const browser = await chromium.launch({ executablePath: exe, headless: true });
  const make = async sid => {
    // iPhone 尺寸（家人都用 iPhone）
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
    await ctx.addCookies([{ name: 'gymsid', value: sid, url: BASE }]);
    const page = await ctx.newPage();
    page.on('pageerror', e => console.log('  頁面錯誤', e.message.slice(0, 200)));
    return { ctx, page };
  };
  return { browser, A: await make(sids[0]), B: await make(sids[1]) };
}
