// 擋別的網站偽造的請求：照搬原版 server.js csrfOk（第 828～914 行）
// 免檢清單只留這一段有的接口；之後的段落加接口時，原版免檢的要一起加回來
import { cookieToken, sessionUser } from './session.js';

// 原版 861 行的免檢清單裡這幾個（手機 App 配對：App 從自己的網址呼叫，請求裡的配對碼就是憑證）；第 6 段（OAuth 是別的網站的伺服器直接打、金鑰寫入是程式打，都不是瀏覽器帶 cookie）
const CSRF_EXEMPT = new Set(['POST /api/oauth/register', 'POST /api/oauth/token', 'POST /api/oauth/revoke', 'PUT /api/token/data', 'POST /api/pair/redeem']);
// 原版 PASSKEY_ROUTES＋SIGN_IN_ROUTES：請求內容本身就是憑證（Face ID、換機碼），不看 Bearer
const PASSKEY_ROUTES = new Set([
  'POST /api/register/options', 'POST /api/register/verify',
  'POST /api/login/options', 'POST /api/login/verify',
  'POST /api/device-link/options', 'POST /api/device-link/verify'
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
