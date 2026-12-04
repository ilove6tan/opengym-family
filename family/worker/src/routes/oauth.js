// AI 助理連接器的登入（OAuth，第 6 段）：Claude 加上網站時走這幾個接口，最後拿到一把一般的個人金鑰
// 原版 server.js 2430～2565；規則全用原版 api/oauth.js 的函式，這裡只負責把資料從 D1 讀出來交給它、再寫回
// 原版放記憶體的「等同意中的請求」「一次性代碼」改放 D1 oauth_parked（Cloudflare 每次請求可能在不同機器）
// 只有 MCP 開著才有（原版 MCP_ON ? oauthRoutes() : {}）
import * as oauth from '../../../../api/oauth.js';
import { createToken, findToken, revokeTokens, ScopeError } from '../../../../api/tokens.js';
import { json, readBody, text, HttpError } from '../http.js';
import { readSession } from '../session.js';
import { listUsers } from '../store/users.js';
import { tokensOf, tokenByValue, connectorTokens, loadClients, loadParked } from '../store/tokens.js';
import { addressOf, takeWindow, tooMany } from '../store/throttle.js';
import { logToken } from './tokens.js';

// 原版 OAUTH_ANON：不用登入的兩個（註冊、開始登入）每個地址每分鐘 30 次
const OAUTH_ANON = { max: 30, windowMs: 60000 };
const budget = async ctx => {
  const wait = await takeWindow(ctx.db, 'oauth|' + addressOf(ctx.req), OAUTH_ANON);
  return wait ? tooMany(wait) : null;
};
const issuerOf = cfg => cfg.ORIGIN.replace(/\/+$/, '');
const redirectTo = location => new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store' } });
const oauthJson = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Pragma: 'no-cache' } });
const plain = msg => new Response(msg, { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

/** 原版 readForm：表單或 JSON 都收，最多 16 KB */
async function readForm(req) {
  const buf = await req.arrayBuffer();
  if (buf.byteLength > 16384) throw new HttpError(413, 'body too large');
  const raw = new TextDecoder().decode(buf);
  if (/json/i.test(req.headers.get('content-type') || '')) {
    try { const o = JSON.parse(raw || '{}'); return new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v)])); } catch { return new URLSearchParams(); }
  }
  return new URLSearchParams(raw);
}

/** 原版 CIMD 的抓文件：只抓公開網路（Cloudflare 本來就連不到內網）、5 秒、5 KB、不跟轉址 */
async function fetchDoc(url) {
  const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'openGym' }, redirect: 'manual', signal: AbortSignal.timeout(5000) });
  if (res.status !== 200) throw new Error('HTTP ' + res.status);
  // 邊收邊數，超過 5 KB 立刻停（原版一樣切斷；整包收完才看會被很大的回應吃掉記憶體）
  const reader = res.body.getReader(), parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 5120) { reader.cancel().catch(() => {}); throw new Error('larger than 5 KB'); }
    parts.push(value);
  }
  const buf = new Uint8Array(size); let at = 0;
  for (const p of parts) { buf.set(p, at); at += p.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(buf)); } catch { throw new Error('not JSON'); }
}

/** 全家帳號，給原版函式查「這把金鑰的主人還能不能登入」（原版 userById 是同步的） */
async function ownerLookup(db) {
  const byId = new Map((await listUsers(db)).map(u => [u.id, u]));
  return uid => byId.get(uid) || null;
}

const meta = ctx => json(200, oauth.authServerMetadata(issuerOf(ctx.cfg)));
const resource = ctx => json(200, oauth.protectedResourceMetadata(issuerOf(ctx.cfg)));
const onlyMcp = fn => async ctx => (ctx.cfg.API_TOKENS && ctx.cfg.MCP ? fn(ctx) : json(404, { error: 'not found' }));

export const oauthRoutes = Object.fromEntries(Object.entries({
  'GET /.well-known/oauth-authorization-server': meta,
  'GET /.well-known/openid-configuration': meta,
  'GET /.well-known/oauth-protected-resource': resource,
  'GET /.well-known/oauth-protected-resource/mcp': resource,

  'POST /api/oauth/register': async (ctx) => {
    const over = await budget(ctx); if (over) return over;
    const body = await readBody(ctx.req).catch(() => ({}));
    const c = await loadClients(ctx.db);
    const r = oauth.registerClient(c.box, body);
    if (r.status === 201) await ctx.db.batch(c.stmts());
    return json(r.status, r.body);
  },
  // Claude 把瀏覽器送到這裡；檢查完轉到網站的同意頁（原版前端 views/Connect.jsx）
  'GET /api/oauth/authorize': async (ctx) => {
    const over = await budget(ctx); if (over) return over;
    const q = new URL(ctx.req.url).searchParams;
    const issuer = issuerOf(ctx.cfg);
    const opts = { issuer, resource: issuer + '/mcp' };
    let box = { oauthClients: [] };
    if (oauth.isCimdId(q.get('client_id'))) {
      const c = await oauth.resolveCimd(q.get('client_id'), { fetchDoc });
      if (!c.ok) return plain('openGym could not start this sign-in: ' + c.error);
      opts.client = c.client;
    } else {
      box = (await loadClients(ctx.db, q.get('client_id') || '')).box;
    }
    const pending = await loadParked(ctx.db, 'r');
    const r = oauth.startAuthorize(box, q, pending.map, Date.now(), opts);
    if (r.ok) {
      await ctx.db.batch(pending.stmts());
      return redirectTo(`${issuer}/#/connect/${r.request.id}`);
    }
    if (r.redirect) return redirectTo(r.redirect);
    return plain('openGym could not start this sign-in: ' + r.error);
  },
  'GET /api/oauth/request': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const id = new URL(ctx.req.url).searchParams.get('id') || '';
    const pending = await loadParked(ctx.db, 'r', [id]);
    const d = oauth.describeRequest(pending.map, id);
    if (!d) return json(404, { error: 'this sign-in has expired; start it again from the assistant', code: 'expired' });
    return json(200, d);
  },
  'POST /api/oauth/approve': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const body = await readBody(ctx.req);
    const id = text(body.id);
    const [pending, codes, t] = await Promise.all([loadParked(ctx.db, 'r', [id]), loadParked(ctx.db, 'c'), tokensOf(ctx.db, user.id)]);
    let made = null;
    try {
      const r = oauth.approve(pending.map, codes.map, id, { scopes: body.scopes, days: body.days }, (name, scopes, days) => {
        // 金鑰滿 10 把時，最久沒用的一個助理連線讓位（原版：Claude 重連十次不能卡在按不下同意的畫面）
        made = createToken(t.box, user, { name, scopes, days, evict: row => !!row.connector });
        return { value: made.token, scopes: made.row.scopes, expiresIn: made.row.exp ? Math.round((made.row.exp - Date.now()) / 1000) : null, row: made.row };
      });
      if (!r.ok) return json(r.status, { error: r.error, code: 'expired' });
      await ctx.db.batch([...pending.stmts(), ...codes.stmts(), ...t.stmts()]);
      await logToken(ctx.db, user.id, 'token.create', made.row);
      return json(200, { redirect: r.redirect });
    } catch (e) { if (e instanceof ScopeError) return json(e.status, { error: e.message, code: e.code }); throw e; }
  },
  'POST /api/oauth/deny': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const body = await readBody(ctx.req);
    const id = text(body.id);
    const pending = await loadParked(ctx.db, 'r', [id]);
    const r = oauth.deny(pending.map, id);
    if (!r.ok) return json(r.status, { error: r.error, code: 'expired' });
    await ctx.db.batch(pending.stmts());
    return json(200, { redirect: r.redirect });
  },
  'POST /api/oauth/token': async (ctx) => {
    const form = await readForm(ctx.req);
    if (!form.get('client_id')) { const id = oauth.basicClientId(ctx.req.headers.get('authorization')); if (id) form.set('client_id', id); }
    if (form.get('grant_type') === 'refresh_token') {
      const [t, c, ownerOf] = await Promise.all([connectorTokens(ctx.db), loadClients(ctx.db), ownerLookup(ctx.db)]);
      const box = { apiTokens: t.box.apiTokens, oauthClients: c.box.oauthClients };
      const r = oauth.refresh(box, form, ownerOf);
      t.box.apiTokens = box.apiTokens;
      if (r.changed) await ctx.db.batch([...t.stmts(), ...c.stmts()]);
      return oauthJson(r.status, r.body);
    }
    const [codes, c] = await Promise.all([loadParked(ctx.db, 'c', [form.get('code') || '']), loadClients(ctx.db)]);
    const r = oauth.exchange(codes.map, form, c.box);
    // 代碼不管成不成功都只能用一次（原版先刪再檢查）
    const stmts = [...codes.stmts(), ...(r.status === 200 ? c.stmts() : [])];
    if (stmts.length) await ctx.db.batch(stmts);   // D1 不收空的一批（代碼本來就不存在時沒有要刪的）
    return oauthJson(r.status, r.body);
  },
  // RFC 7009：不管認不認得都回 200，不透露哪些存在
  'POST /api/oauth/revoke': async (ctx) => {
    const form = await readForm(ctx.req);
    const value = form.get('token') || '';
    const [t, byValue, ownerOf] = await Promise.all([connectorTokens(ctx.db), value.startsWith('ogt_') ? tokenByValue(ctx.db, value) : null, ownerLookup(ctx.db)]);
    const extra = (byValue?.box.apiTokens || []).filter(r => !t.box.apiTokens.some(x => x.id === r.id));
    t.box.apiTokens.push(...extra);
    const row = oauth.revocable(t.box, value, v => findToken(t.box, v, ownerOf));
    if (row) {
      const gone = revokeTokens(t.box, row.userId, row.id);
      await ctx.db.batch(t.stmts());
      for (const r of gone) await logToken(ctx.db, row.userId, 'token.end', r);
    }
    return new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
  },
}).map(([k, fn]) => [k, onlyMcp(fn)]));
