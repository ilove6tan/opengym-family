// 個人金鑰（第 6 段）：設定頁自己發、收回（3 個，要登入），程式拿金鑰讀寫自己的資料（4 個，要金鑰）
// 原版 server.js 2999～3030、3096～3150；規則全用原版 api/tokens.js 的函式
// 金鑰從來不是登入：只有這幾個接口認它，其他接口（含 /api/data）都當沒登入
import { json, readBody, text, MAX_SYNC_BODY } from '../http.js';
import { readSession } from '../session.js';
import { getUser } from '../store/users.js';
import { tokensOf, tokenByValue } from '../store/tokens.js';
import { takeWindow, tooMany } from '../store/throttle.js';
import { createShareStore } from '../store/share.js';
import { readWhole, commitTokenWrite } from '../sync/token-write.js';
import { highestStamp } from '../../../../api/sync-stamps.js';
import {
  createToken, findToken, touchToken, listTokens, revokeTokens, scopedState, mergeScoped, readCategories,
  ScopeError, TOKEN_CATEGORIES, TOKEN_DAYS, DEFAULT_DAYS, TOKEN_PREFIX,
} from '../../../../api/tokens.js';

// 原版 1319～1320：每把金鑰每分鐘 120 次請求、每小時 60 次寫入（原版放記憶體，這裡放 strikes 表）
const TOKEN_READS = { max: 120, windowMs: 60000 };
const TOKEN_WRITES = { max: 60, windowMs: 3600000 };
const tokenActor = row => ({ kind: 'token', id: row.id, name: row.name });

/** 原版 logToken：分享紀錄記一筆「發了／收回一把金鑰」 */
export async function logToken(db, uid, ev, row) {
  try {
    await createShareStore(db).append(uid, { ev, actor: { kind: 'self', id: uid, name: '' }, peer: tokenActor(row), msg: Object.entries(row.scopes || {}).filter(([, v]) => v !== 'off').map(([k, v]) => k + ':' + v).join(' ') });
  } catch (e) { console.error('share log', e.message); }
}
// 原版 noteTokenRead：同一把金鑰同一類一天記一次「看過」。原版用記憶體記今天記過沒；
// 這裡同一台機器上也用記憶體（換機器會多記一次，分享紀錄本來就把同一天同一人同一類合成一行，結果一樣）
const tokenLooks = new Set();
async function noteTokenRead(db, t) {
  const day = new Date().toISOString().slice(0, 10);
  for (const cat of readCategories(t.row.scopes)) {
    const k = `${t.row.id}|${cat}|${day}`;
    if (tokenLooks.has(k)) continue;
    if (tokenLooks.size > 20000) tokenLooks.clear();
    tokenLooks.add(k);
    try { await createShareStore(db).noteAccess(t.user.id, tokenActor(t.row), cat); } catch (e) { console.error('share log', e.message); }
  }
}

/**
 * 原版 tokenAuth：請求帶的金鑰和它的主人，或回應（401、429）。
 * 回 { row, user } 或 { res }
 */
export async function tokenAuth(ctx) {
  const auth = ctx.req.headers.get('authorization') || '';
  const tok = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  let found = null;
  if (tok.startsWith(TOKEN_PREFIX)) {
    const { box } = await tokenByValue(ctx.db, tok);
    const owner = box.apiTokens[0] ? await getUser(ctx.db, box.apiTokens[0].userId) : null;
    found = findToken(box, tok, uid => (owner && owner.id === uid ? owner : null));
    if (found) found = { row: found, user: owner };
  }
  // 日曆訂閱的金鑰只能讀日曆（第二批），這裡不收
  if (!found || found.row.kind) {
    return { res: json(401, { error: 'token not accepted', code: 'token-invalid' }, { 'WWW-Authenticate': 'Bearer error="invalid_token"' }) };
  }
  const wait = await takeWindow(ctx.db, 'tokr|' + found.row.id, TOKEN_READS);
  if (wait) return { res: tooMany(wait) };
  if (touchToken(found.row)) {
    await ctx.db.prepare("UPDATE api_tokens SET data = json_set(data, '$.used', ?) WHERE id = ?").bind(found.row.used, found.row.id).run();
  }
  return found;
}

// 原版 ScopeError → 回應
const scopeAnswer = e => json(e.status, { error: e.message, code: e.code });

export const tokenRoutes = {
  'GET /api/tokens': async (ctx) => {
    if (!ctx.cfg.API_TOKENS) return json(404, { error: 'not found' });
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const { box } = await tokensOf(ctx.db, user.id);
    return json(200, { tokens: listTokens(box, user), categories: TOKEN_CATEGORIES, days: TOKEN_DAYS, defaultDays: DEFAULT_DAYS, mcp: ctx.cfg.MCP });
  },
  'POST /api/tokens': async (ctx) => {
    if (!ctx.cfg.API_TOKENS) return json(404, { error: 'not found' });
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const body = await readBody(ctx.req);
    const t = await tokensOf(ctx.db, user.id);
    let made;
    try { made = createToken(t.box, user, { name: text(body.name), scopes: body.scopes, days: body.days }); }
    catch (e) { if (e instanceof ScopeError) return scopeAnswer(e); throw e; }
    await ctx.db.batch(t.stmts());
    await logToken(ctx.db, user.id, 'token.create', made.row);
    return json(200, { token: made.token, tokens: listTokens(t.box, user), id: made.row.id });
  },
  'POST /api/tokens/revoke': async (ctx) => {
    if (!ctx.cfg.API_TOKENS) return json(404, { error: 'not found' });
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const body = await readBody(ctx.req);
    const t = await tokensOf(ctx.db, user.id);
    const gone = revokeTokens(t.box, user.id, text(body.id) || null);
    if (gone.length) {
      await ctx.db.batch(t.stmts());
      for (const r of gone) await logToken(ctx.db, user.id, 'token.end', r);
    }
    return json(200, { ok: true, revoked: gone.length, tokens: listTokens(t.box, user) });
  },

  'GET /api/token/me': async (ctx) => {
    if (!ctx.cfg.API_TOKENS) return json(404, { error: 'not found' });
    const t = await tokenAuth(ctx); if (t.res) return t.res;
    return json(200, { user: { id: t.user.id, name: t.user.name || '' }, token: { id: t.row.id, name: t.row.name, scopes: { ...t.row.scopes }, exp: t.row.exp || null } });
  },
  // 金鑰看得到的那部分資料（原版 scopedState），和寫回要用的版本
  'GET /api/token/data': async (ctx) => {
    if (!ctx.cfg.API_TOKENS) return json(404, { error: 'not found' });
    const t = await tokenAuth(ctx); if (t.res) return t.res;
    const { doc } = await readWhole(ctx.db, t.user.id);
    await noteTokenRead(ctx.db, t);
    return json(200, { state: doc ? scopedState(doc, t.row.scopes) : null, rev: doc?._rev || 0, ...(doc?._wid ? { wid: doc._wid } : {}) });
  },
  'GET /api/token/data/rev': async (ctx) => {
    if (!ctx.cfg.API_TOKENS) return json(404, { error: 'not found' });
    const t = await tokenAuth(ctx); if (t.res) return t.res;
    const meta = await ctx.db.prepare('SELECT rev, wid FROM docs WHERE user_id = ?').bind(t.user.id).first();
    return json(200, { rev: meta?.rev || 0, ...(meta?.wid ? { wid: meta.wid } : {}) });
  },
  // 寫入：只能改金鑰能改的那幾類，而且一定寫在讀到的版本上（不會蓋掉沒看過的改動）
  'PUT /api/token/data': async (ctx) => {
    if (!ctx.cfg.API_TOKENS) return json(404, { error: 'not found' });
    const t = await tokenAuth(ctx); if (t.res) return t.res;
    const body = await readBody(ctx.req, { max: MAX_SYNC_BODY });
    if (!body.state || typeof body.state !== 'object' || Array.isArray(body.state)) return json(400, { error: 'state required' });
    if (!Number.isInteger(body.baseRev)) return json(400, { error: 'baseRev required: write over the revision you read', code: 'base-rev' });
    const whole = await readWhole(ctx.db, t.user.id);
    const cur = whole.doc;
    if (!cur) return json(409, { error: 'this profile has not synced from a device yet', code: 'not-synced' });
    const curRev = cur._rev || 0;
    if (body.baseRev !== curRev || (typeof body.baseWid === 'string' && cur._wid && body.baseWid !== cur._wid)) {
      return json(409, { error: 'conflict', rev: curRev, state: scopedState(cur, t.row.scopes), ...(cur._wid ? { wid: cur._wid } : {}) });
    }
    let merged;
    try { merged = mergeScoped(cur, body.state, t.row.scopes); }
    catch (e) { if (e instanceof ScopeError) return scopeAnswer(e); throw e; }
    if (!merged.touched.length) return json(200, { ok: true, unchanged: true, rev: curRev, ...(cur._wid ? { wid: cur._wid } : {}) });
    const next = merged.next;
    const list = v => v == null || Array.isArray(v);
    if (!list(next.workouts) || !list(next.routines)) return json(400, { error: 'invalid state' });
    // 原版 records()：清單裡不是物件的項目丟掉
    for (const k of ['workouts', 'routines']) if (Array.isArray(next[k])) next[k] = next[k].filter(x => !!x && typeof x === 'object' && !Array.isArray(x));
    const wait = await takeWindow(ctx.db, 'tokw|' + t.row.id, TOKEN_WRITES);
    if (wait) return tooMany(wait);
    const done = await commitTokenWrite(ctx.db, t.user.id, whole, next, Math.max(Date.now(), highestStamp(cur) + 1));
    if (done.status === 200) {
      const log = createShareStore(ctx.db);
      for (const cat of merged.touched) {
        try { await log.append(t.user.id, { ev: 'token.write', actor: tokenActor(t.row), cat }); } catch (e) { console.error('share log', e.message); }
      }
    }
    return json(done.status, done.body);
  },
};
