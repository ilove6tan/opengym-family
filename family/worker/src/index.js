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

const routes = { ...authRoutes, ...adminRoutes, ...accountRoutes, ...dataRoutes, ...trainerRoutes };

// 原版 THROTTLED（server.js 1236）只留這裡有的接口：每個地址每分鐘 60 次；輸換機碼另外算輸錯次數
const THROTTLED = {
  'POST /api/device-link/options': 'link', 'POST /api/device-link/verify': 'link',
  'POST /api/account/passkeys/options': null, 'POST /api/account/device-link': null,
  'DELETE /api/account/passkeys': null, 'POST /api/account/delete': null,
};

async function handleApi(req, env) {
  let cfg;
  try { cfg = configOf(env); }
  catch (e) { console.error(e.message); return json(500, { error: 'server misconfigured' }); }
  const url = new URL(req.url);
  const key = req.method + ' ' + url.pathname;
  const handler = routes[key];
  if (!handler) return json(404, { error: 'not found' });
  const ctx = { cfg, db: env.DB, req };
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

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (path.startsWith('/api/')) return handleApi(req, env);
    return env.ASSETS.fetch(req);
  },
};
