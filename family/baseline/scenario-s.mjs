// 上線前安全檢查劇本：把改寫版接口表裡的每一個接口，都用同樣幾種「壞請求」打一次
// 同一份劇本跑兩邊：對原版 v1.4.6 錄標準答案（record-s.mjs），對改寫版逐步比對（worker/test/security.mjs）
// 每個接口試：沒登入、一般家人（不是管理員）、別的網站帶著登入狀態送來（只試會改資料的）、亂送不是 JSON 的內容（只試會改資料的）
// 另外記：首頁和接口回應的安全標頭、登入 cookie 的屬性
// 防什麼：哪個接口忘了檢查登入或管理員、別的網站能借你的登入狀態改資料、壞資料讓伺服器出錯並露出程式內部
// 抓不到什麼：要帶正確編號才看得到的「讀到別人的資料」（第 4～6 段劇本已經逐步比，例如教練沒連線看家人、金鑰越權）；
//            邏輯上的漏洞（例如規則本身就太寬）；Cloudflare 正式站才有的 https 設定
//
// 前提：全新的資料庫、邀請制關、密碼登入關、教練功能開、MCP 開（第一個註冊的人是管理員）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakePasskey } from '../worker/test/fake-passkey.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 改寫版接口表裡的全部接口（從程式檔直接讀，新加接口會自動被試到） */
export function routeKeys() {
  const dir = path.resolve(HERE, '../worker/src/routes');
  const keys = new Set();
  for (const f of fs.readdirSync(dir)) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of text.matchAll(/'((?:GET|POST|PUT|DELETE|PATCH) \/[^' ]*)'\s*:/g)) keys.add(m[1]);
  }
  keys.add('POST /mcp');
  keys.add('GET /mcp');
  return [...keys].sort();
}

const SEC_HEADERS = ['content-security-policy', 'x-frame-options', 'x-content-type-options', 'referrer-policy', 'permissions-policy',
  'cross-origin-opener-policy', 'cross-origin-resource-policy', 'cross-origin-embedder-policy', 'strict-transport-security', 'cache-control'];

export async function scenarioS({ base, rp }) {
  const log = [];
  const jars = {}, keys = {};

  async function rawOnce(who, method, p, body, headers = {}) {
    const h = { 'sec-fetch-site': 'same-origin', ...headers };
    if (body !== undefined && !h['content-type']) h['content-type'] = 'application/json';
    if (jars[who]) h.cookie = jars[who];
    const res = await fetch(base + p, { method, headers: h, redirect: 'manual', body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const cookies = res.headers.getSetCookie();
    for (const c of cookies) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      if (pair.slice(i + 1)) jars[who] = pair; else delete jars[who];
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text ? { text: text.slice(0, 300) } : null; }
    return { status: res.status, body: data, headers: res.headers, cookies, text };
  }
  // 被次數限制擋（429）就照它說的秒數等完重試一次：兩邊的次數限制範圍不同，不讓「剛好被擋」蓋過要比的結果
  async function raw(...a) {
    let r = await rawOnce(...a);
    if (r.status === 429) {
      const wait = Number(r.headers.get('retry-after')) || Number(r.body?.retryAfter) || 61;
      await sleep(Math.min(wait, 70) * 1000 + 500);
      r = await rawOnce(...a);
    }
    return r;
  }
  const keep = r => ({ status: r.status, error: r.body?.error ?? null, code: r.body?.code ?? null, text: r.text.slice(0, 2000) });

  async function register(who, name) {
    keys[who] = new FakePasskey(rp);
    const o = await raw(who, 'POST', '/api/register/options', { name });
    return raw(who, 'POST', '/api/register/verify', { cid: o.body.cid, credential: keys[who].register(o.body.options) });
  }
  async function login(who) {
    const o = await raw(who, 'POST', '/api/login/options', {});
    return raw(who, 'POST', '/api/login/verify', { cid: o.body.cid, credential: keys[who].login(o.body.options) });
  }
  // 一般家人的登入狀態被前一個接口弄掉（登出所有裝置、刪帳號）：先試重新登入，帳號沒了就註冊一個新的
  let fam = 0;
  async function ensureFamily() {
    const me = await raw('fam', 'GET', '/api/me');
    if (me.status === 200 && me.body?.user) return;
    if (keys.fam && (await login('fam')).status === 200) return;
    await register('fam', '家人測試' + ++fam);
  }

  // ---------- 準備：管理員（第一個註冊）、一般家人 ----------
  const admin = await register('admin', 'Charlie測試');
  const regCookie = admin.cookies.map(c => c.split(';').slice(1).map(s => s.trim().split('=')[0].toLowerCase()).sort().join(';'));
  await register('fam', '家人測試0');

  // ---------- 安全標頭、cookie 屬性 ----------
  const pick = h => Object.fromEntries(SEC_HEADERS.map(k => [k, h.get(k)]));
  const home = await raw('anon', 'GET', '/');
  const api = await raw('admin', 'GET', '/api/me');
  log.push({ step: '首頁的安全標頭', kind: 'headers', res: pick(home.headers) });
  log.push({ step: '接口回應的安全標頭', kind: 'headers', res: pick(api.headers) });
  log.push({ step: '登入 cookie 的屬性', kind: 'cookie', res: regCookie });

  // ---------- 每個接口 ----------
  for (const key of routeKeys()) {
    const [method, p] = key.split(' ');
    const writes = method !== 'GET';
    const empty = writes ? {} : undefined;
    log.push({ step: `${key} 沒登入`, kind: 'anon', key, res: keep(await raw('anon', method, p, empty)) });
    await ensureFamily();
    log.push({ step: `${key} 一般家人`, kind: 'family', key, res: keep(await raw('fam', method, p, empty)) });
    if (writes) {
      await ensureFamily();
      log.push({ step: `${key} 別的網站帶登入狀態`, kind: 'cross', key, res: keep(await raw('fam', method, p, {}, { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' })) });
      await ensureFamily();
      log.push({ step: `${key} 亂送內容`, kind: 'garbage', key, res: keep(await raw('fam', method, p, '{"nope', { 'content-type': 'application/json' })) });
    }
  }
  return { log };
}
