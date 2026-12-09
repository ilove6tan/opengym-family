// 家庭健身 Cloudflare 版入口：/api/* 走這裡，其他交給靜態檔
// 分派流程照原版 api/server.js 第 3740～3810 行
import { configOf } from './config.js';
import { json, HttpError } from './http.js';
import { csrfOk } from './csrf.js';
import { cookieToken, sessionUser } from './session.js';
import { addressOf, takeBurst, pausedFor, tooMany } from './store/throttle.js';
import { authRoutes } from './routes/auth.js';
import { adminRoutes } from './routes/admin.js';
import { accountRoutes } from './routes/account.js';
import { dataRoutes } from './routes/data.js';
import { trainerRoutes } from './routes/trainer.js';
import { pushRoutes } from './routes/push.js';
import { tokenRoutes } from './routes/tokens.js';
import { oauthRoutes } from './routes/oauth.js';
import { handleMcp } from './mcp/handler.js';
import { meteredEnv } from './d1-meter.js';
import { withSecurityHeaders } from './security-headers.js';
import { runTick } from './push/ticks.js';
export { PushBox } from './push/box.js';

const routes = { ...authRoutes, ...adminRoutes, ...accountRoutes, ...dataRoutes, ...trainerRoutes, ...pushRoutes, ...tokenRoutes, ...oauthRoutes };

// 原版 THROTTLED（server.js 1236）只留這裡有的接口：每個地址每分鐘 60 次；輸換機碼另外算輸錯次數
const THROTTLED = {
  'POST /api/device-link/options': 'link', 'POST /api/device-link/verify': 'link',
  'POST /api/account/passkeys/options': null, 'POST /api/account/device-link': null,
  'DELETE /api/account/passkeys': null, 'POST /api/account/delete': null,
  'POST /api/pair/create': null,
};

// 流量限制（wrangler.jsonc ratelimits）：只算外面進來的 /api、/.well-known、/mcp，先於查登入、查資料庫，被擋的不碰 D1；
// /mcp 在程式裡轉呼叫 /api 的那幾次不再算（內部請求沒有來源地址）。沒設這個綁定（本機測試）就不限
async function overLimit(req, env) {
  if (!env.API_LIMIT) return false;
  const { success } = await env.API_LIMIT.limit({ key: addressOf(req) });
  return !success;
}

async function handleApi(req, env, ectx) {
  let cfg;
  try { cfg = configOf(env); }
  catch (e) { console.error(e.message); return json(500, { error: 'server misconfigured' }); }
  const url = new URL(req.url);
  const key = req.method + ' ' + url.pathname;
  const handler = routes[key];
  if (!handler) return json(404, { error: 'not found' });
  // waitUntil：回應送出後還要做完的事（教練通知的推播；原版是不等它寄完就回應）
  const ctx = { cfg, db: env.DB, req, env, waitUntil: p => (ectx?.waitUntil ? ectx.waitUntil(p) : p) };
  // 檢查用：env.PUSH_FETCH 換成假的推播服務（正式環境沒有這個設定）
  if (typeof env.PUSH_FETCH === 'function') ctx.pushOpts = { fetchFn: env.PUSH_FETCH };
  if (!await csrfOk(ctx, key)) {
    const auth = req.headers.get('authorization') || '';
    if (auth.startsWith('Bearer ') && !cookieToken(cfg, req) && !await sessionUser(cfg, env.DB, auth.slice(7).trim())) {
      return json(401, { error: 'not signed in' });
    }
    console.warn(`refused cross-origin ${key}`);
    return json(403, { error: 'cross-origin request refused', code: 'origin-mismatch', expected: cfg.ORIGIN });
  }
  if (key in THROTTLED) {
    const addr = addressOf(req);
    const kind = THROTTLED[key];
    const wait = await takeBurst(env.DB, addr) || (kind ? await pausedFor(env.DB, kind, addr) : 0);
    if (wait) return tooMany(wait);
  }
  try {
    return await handler(ctx);
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { error: e.message });
    console.error(key, e);
    return json(500, { error: 'server error' });
  }
}

// 手機 App 配對後從自己的網址呼叫接口（原版 server.js 3711～3740 行）。App 不帶 cookie、用 Authorization 標頭，
// 所以永遠不送 Allow-Credentials，別的網站就算被允許也拿不到 cookie 登入的資料。
// 原版對所有網址都回允許；這裡只放行 App 的三個網址（改動單 2026-12-08_手機App配對接AppleWatch）
const APP_ORIGINS = new Set(['https://localhost', 'capacitor://localhost', 'http://localhost']);
const PREFLIGHT = {
  'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, CF-Access-Client-Id, CF-Access-Client-Secret, X-OpenGym-Account, If-Match, Content-Encoding',
  'Access-Control-Max-Age': '86400',
};
async function withCors(req, run) {
  const origin = req.headers.get('origin');
  const app = !!origin && APP_ORIGINS.has(origin);
  let res;
  // App 的預檢回 204；別的網址照舊交給接口表（沒有這種接口，回 404）
  if (req.method === 'OPTIONS' && app) res = new Response(null, { status: 204, headers: PREFLIGHT });
  else res = await run();
  if (!app) return res;
  const out = new Response(res.body, res);
  out.headers.set('Access-Control-Allow-Origin', origin);
  out.headers.append('Vary', 'Origin');
  return out;
}

export default {
  async fetch(req, env, ectx) {
    env = meteredEnv(env);   // 只有本機檢查開 D1_METER 時才換
    const path = new URL(req.url).pathname;
    if ((path.startsWith('/api/') || path.startsWith('/.well-known/') || path === '/mcp' || path === '/mcp/') && await overLimit(req, env)) {
      return withSecurityHeaders(await withCors(req, async () => tooMany(60)));   // 手機 App 也看得到 429
    }
    // 接口回應也帶安全標頭（原版 nginx 每個回應都加）
    if (path.startsWith('/api/')) return withSecurityHeaders(await withCors(req, () => handleApi(req, env, ectx)));
    if (path.startsWith('/.well-known/')) return withSecurityHeaders(await handleApi(req, env, ectx));
    // 第 6 段 AI 助理連接器：原版 mcp 容器（MCP=on 才有）；工具讀寫資料直接交給上面的接口處理
    if (path === '/mcp' || path === '/mcp/') {
      let cfg;
      try { cfg = configOf(env); } catch (e) { console.error(e.message); return json(500, { error: 'server misconfigured' }); }
      if (!cfg.API_TOKENS || !cfg.MCP) return json(404, { error: 'not found' });
      return withSecurityHeaders(await handleMcp({ cfg, db: env.DB, req }, r => handleApi(r, env, ectx)));
    }
    return env.ASSETS.fetch(req);
  },
  // 每分鐘一次（wrangler.jsonc triggers）：巡提醒，篩出可能要寄的人交給各自的盒子
  async scheduled(event, env, ectx) {
    env = meteredEnv(env);
    ectx.waitUntil(runTick(env).catch(e => console.error('reminder tick', e)));
  },
};
