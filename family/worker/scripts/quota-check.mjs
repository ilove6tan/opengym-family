// 部署臨時站前查這個 Cloudflare 帳號「今天」用了多少免費額度（每天台北 08:00 重置）
// 任何一項超過 20% 就回失敗（結束碼 1），部署腳本用 && 接在後面，沒過就不部署
// 防什麼：同一天已經有別的測試吃掉大半額度，再部署量測就爆，拖累同帳號的正式網站（2026-12-04 推播臨時站一天讀 3,674 萬列）
// 抓不到什麼：統計有幾分鐘延遲，剛剛跑的還沒算進去
// 用法：CLOUDFLARE_ACCOUNT_ID=<帳號> node scripts/quota-check.mjs   登入憑證讀 wrangler 自己存的（不印出來）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!ACCOUNT) { console.error('要設 CLOUDFLARE_ACCOUNT_ID'); process.exit(2); }
const MAX_SHARE = 0.2;
// 免費方案每天的上限（官方 limits／pricing 頁，2026-12-04 查）
const FREE = { 'Worker 請求': 100000, 'D1 讀取列數': 5000000, 'D1 寫入列數': 100000, 'Durable Objects 請求': 100000 };

// wrangler 存的登入憑證幾小時就過期，它自己每次執行時才換新：先叫它跑一次查帳號，再讀檔
if (!process.env.CLOUDFLARE_API_TOKEN) {
  try { execFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../node_modules/.bin/wrangler'), ['whoami'], { stdio: 'ignore', timeout: 60000 }); } catch {}
}
const cfgFile = [path.join(os.homedir(), 'Library/Preferences/.wrangler/config/default.toml'), path.join(os.homedir(), '.wrangler/config/default.toml')].find(f => fs.existsSync(f));
const token = process.env.CLOUDFLARE_API_TOKEN || (cfgFile && /^oauth_token\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(cfgFile, 'utf8'))?.[1]);
if (!token) { console.error('找不到 Cloudflare 登入憑證：先跑 wrangler login'); process.exit(2); }

const today = new Date().toISOString().slice(0, 10);   // 額度照 UTC 日期算
const query = `query{viewer{accounts(filter:{accountTag:"${ACCOUNT}"}){
  w:workersInvocationsAdaptive(limit:1000,filter:{date:"${today}"}){sum{requests}}
  d:d1AnalyticsAdaptiveGroups(limit:1000,filter:{date:"${today}"}){sum{rowsRead rowsWritten}}
  o:durableObjectsInvocationsAdaptiveGroups(limit:1000,filter:{date:"${today}"}){sum{requests}}}}}`;
const res = await fetch('https://api.cloudflare.com/client/v4/graphql', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
const body = await res.json();
if (body.errors?.length || !body.data) { console.error('查不到用量：' + (body.errors?.[0]?.message || res.status) + '（登入過期就重跑 wrangler login）'); process.exit(2); }
const a = body.data.viewer.accounts[0] || {};
const sum = (list, k) => (list || []).reduce((n, g) => n + (g.sum?.[k] || 0), 0);
const used = { 'Worker 請求': sum(a.w, 'requests'), 'D1 讀取列數': sum(a.d, 'rowsRead'), 'D1 寫入列數': sum(a.d, 'rowsWritten'), 'Durable Objects 請求': sum(a.o, 'requests') };
let over = false;
for (const [k, v] of Object.entries(used)) {
  const share = v / FREE[k];
  if (share > MAX_SHARE) over = true;
  console.log(`${share > MAX_SHARE ? '超過' : '可以'}  ${k}：今天 ${v.toLocaleString()}，上限 ${FREE[k].toLocaleString()}（${(share * 100).toFixed(1)}%）`);
}
console.log(over ? `有一項超過 ${MAX_SHARE * 100}%：今天不要在這個帳號部署或量測，等台北 08:00 重置` : `都在 ${MAX_SHARE * 100}% 以內，可以部署`);
process.exit(over ? 1 : 0);
