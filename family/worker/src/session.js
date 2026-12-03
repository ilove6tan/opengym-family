// 登入 cookie：簽法跟原版一樣（內容 `帳號:到期:版本:種類`，HMAC-SHA256 簽章，base64url）
// 原版 server.js 第 703～826 行
import crypto from 'node:crypto';
import { getUser } from './store/users.js';

function sign(cfg, payload) {
  const mac = crypto.createHmac('sha256', cfg.SECRET).update(payload).digest('base64url');
  return payload + '.' + mac;
}
function verifySig(cfg, token) {
  const i = token.lastIndexOf('.');
  if (i < 0) return null;
  const payload = token.slice(0, i), mac = token.slice(i + 1);
  const expect = crypto.createHmac('sha256', cfg.SECRET).update(payload).digest('base64url');
  const a = Buffer.from(mac), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return payload;
}

export const sessionVersion = user => user.sv || 0;

export function makeSession(cfg, user, kind = 'b', at = null) {
  const exp = Date.now() + cfg.SESSION_DAYS * 86400000;
  return sign(cfg, user.id + ':' + exp + ':' + sessionVersion(user) + ':' + kind + (at ? ':' + Math.floor(at).toString(36) : ''));
}

const LEGACY_COOKIE = 'gymsid';
const cookieName = cfg => (cfg.SECURE ? '__Host-gymsid' : 'gymsid');

function cookieValues(req, name) {
  const out = [];
  for (const c of (req.headers.get('cookie') || '').split(';')) {
    const i = c.indexOf('=');
    if (i < 0) continue;
    if (c.slice(0, i).trim() === name) out.push(c.slice(i + 1).trim());
  }
  return out;
}
export function cookieToken(cfg, req) {
  const COOKIE = cookieName(cfg);
  for (const name of (COOKIE === LEGACY_COOKIE ? [COOKIE] : [COOKIE, LEGACY_COOKIE])) {
    const vals = cookieValues(req, name);
    if (!vals.length) continue;
    // 同名 cookie 兩個值不一樣：有人偷塞，兩個都不認
    if (vals.some(v => v !== vals[0])) return null;
    return vals[0];
  }
  return null;
}

// 一個 token 代表的登入狀態 { user, exp, kind, at }，或 null
export async function sessionUser(cfg, db, tok) {
  if (!tok) return null;
  const payload = verifySig(cfg, tok);
  if (!payload) return null;
  const [uid, exp, ver, kind, at] = payload.split(':');
  if (!uid || +exp < Date.now()) return null;
  const user = await getUser(db, uid);
  if (!user || user.disabled) return null;
  const claimed = ver === undefined ? 0 : Number(ver);
  if (!Number.isInteger(claimed) || claimed !== sessionVersion(user)) return null;
  return { user, exp: +exp, kind: kind || null, at: at ? parseInt(at, 36) || null : null };
}

// 這個請求的登入狀態；同一個請求只查一次資料庫
export function sessionOf(ctx) {
  if (!ctx._session) {
    const { cfg, db, req } = ctx;
    const auth = req.headers.get('authorization') || '';
    const cookie = cookieToken(cfg, req);
    const tok = cookie || (auth.startsWith('Bearer ') ? auth.slice(7).trim() : null);
    ctx._session = sessionUser(cfg, db, tok).then(s => s && { ...s, bearer: !cookie });
  }
  return ctx._session;
}
export const readSession = async ctx => (await sessionOf(ctx))?.user || null;

const expireCookie = (cfg, name) => `${name}=; Path=/; Max-Age=0; HttpOnly;${cfg.SECURE} SameSite=${cfg.SAME_SITE}`;
export function sessionCookie(cfg, user, at = null) {
  const COOKIE = cookieName(cfg);
  const fresh = `${COOKIE}=${makeSession(cfg, user, 'c', at)}; Path=/; Max-Age=${cfg.SESSION_DAYS * 86400}; HttpOnly;${cfg.SECURE} SameSite=${cfg.SAME_SITE}`;
  return COOKIE === LEGACY_COOKIE ? [fresh] : [fresh, expireCookie(cfg, LEGACY_COOKIE)];
}
export function clearCookie(cfg) {
  const COOKIE = cookieName(cfg);
  return COOKIE === LEGACY_COOKIE ? [expireCookie(cfg, LEGACY_COOKIE)] : [expireCookie(cfg, COOKIE), expireCookie(cfg, LEGACY_COOKIE)];
}
