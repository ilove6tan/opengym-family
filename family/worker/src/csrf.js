// 擋別的網站偽造的請求：照搬原版 server.js csrfOk（第 828～914 行）
// 免檢清單只留這一段有的接口；之後的段落加接口時，原版免檢的要一起加回來
import { cookieToken, sessionUser } from './session.js';

const CSRF_EXEMPT = new Set([]);
const PASSKEY_ROUTES = new Set([
  'POST /api/register/options', 'POST /api/register/verify',
  'POST /api/login/options', 'POST /api/login/verify'
]);
const originsMatch = (a, b) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');

async function bearerAuthenticates(ctx) {
  const auth = ctx.req.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ') || cookieToken(ctx.cfg, ctx.req)) return false;
  return !!(await sessionUser(ctx.cfg, ctx.db, auth.slice(7).trim()));
}

export async function csrfOk(ctx, key) {
  const m = ctx.req.method;
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return true;
  if (CSRF_EXEMPT.has(key)) return true;
  if (!PASSKEY_ROUTES.has(key) && await bearerAuthenticates(ctx)) return true;
  const site = ctx.req.headers.get('sec-fetch-site');
  if (site) return site === 'same-origin' || site === 'none';
  const origin = ctx.req.headers.get('origin');
  if (!origin) return true;
  return originsMatch(origin, ctx.cfg.ORIGIN);
}
