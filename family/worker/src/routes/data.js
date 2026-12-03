// 同步（第 2 段，D16、D17）：每人資料一筆一列
// 原版接口：GET /api/data、GET /api/data/rev、PUT /api/data（原版 server.js 3166～3263）
// 新增：GET /api/data/changes（手機只拿「某個版本之後改了什麼」）
// PUT /api/data 收的是差異（keys、put、del），不是整份；合併規則見 sync/commit.js
import crypto from 'node:crypto';
import { json, readBody, MAX_SYNC_BODY } from '../http.js';
import { readSession } from '../session.js';
import { docStore, writeDoc, changesSnapshot, allRows, notePull } from '../store/docs.js';
import { commitDelta, SyncError } from '../sync/commit.js';
import { rowsToText, rowId, TOP } from '../../../shared/sync-rows.js';

const PAGE_ROWS = 100;   // 每頁最多幾列：200 列實機量到 7～9 毫秒，太接近 10 毫秒（2026-12-03）
const raw = (code, text) => new Response(text, { status: code, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const int = v => (/^\d{1,15}$/.test(v || '') ? Number(v) : null);

export const dataRoutes = {
  // 原版：整份資料和版本號。手機改用 changes，這支留著給對照組和除錯
  'GET /api/data': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const meta = await docStore(ctx.db, user.id).meta();
    await notePull(ctx.db, user.id, Date.now());
    if (!meta) return json(200, { state: null, rev: 0 });
    const rows = new Map((await allRows(ctx.db, user.id)).map(r => [rowId(r.p, r.k), r.data]));
    const text = rowsToText(meta.keys, (p, k) => rows.get(rowId(p, k)));
    return raw(200, '{"state":' + text + ',"rev":' + meta.rev + '}');
  },

  'GET /api/data/rev': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const meta = await docStore(ctx.db, user.id).meta();
    return json(200, { rev: meta?.rev || 0, ...(meta?.wid ? { wid: meta.wid } : {}) });
  },

  // 某個版本之後改了哪些列。since=手機「上次對過的版本」、wid=那個版本的寫入編號；
  // 伺服器的資料不是從那個版本接下來的（例如資料庫退回過）→ 回 full: true，整份重給
  'GET /api/data/changes': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const q = new URL(ctx.req.url).searchParams;
    const asked = int(q.get('since')) ?? 0;
    const wid = q.get('wid') || '';
    const uptoAsked = int(q.get('upto'));
    let after = null;
    try { after = q.get('after') ? JSON.parse(q.get('after')) : null; } catch { after = null; }
    if (after && !(Array.isArray(after) && after.length === 3)) after = null;
    // 先照手機說的版本讀；伺服器資料不是從那個版本接下來的，就改成整份（另一批，同樣是同一個時間點）
    const fits = s => s.meta && !(asked > s.meta.rev) && (asked === 0 || wid === s.meta.wid || s.wids.includes(wid));
    let snap = await changesSnapshot(ctx.db, user.id, { since: asked, upto: uptoAsked, after, limit: PAGE_ROWS });
    let since = asked;
    if (snap.meta && !fits(snap)) {
      since = 0;   // 分頁的游標照留：第 2 頁以後手機可能還帶著舊版本號，要接著上一頁給，不從頭
      snap = await changesSnapshot(ctx.db, user.id, { since: 0, upto: uptoAsked, after, limit: PAGE_ROWS });
    }
    const meta = snap.meta;
    if (!meta) return json(200, { rev: 0, full: true, keys: [], rows: [] });
    const upto = Math.min(uptoAsked ?? meta.rev, meta.rev);
    const page = snap;
    if (!after) await notePull(ctx.db, user.id, Date.now());
    // 內容已經是 JSON 文字，直接接起來，不重新解析
    const rows = page.rows.map(r => '[' + JSON.stringify(r.p) + ',' + JSON.stringify(r.k) + ',' + (r.gone ? 'null' : JSON.stringify(r.data)) + ']');
    const head = { rev: meta.rev, wid: meta.wid, sig: meta.sig, since, upto, ...(since === 0 ? { full: true } : {}), keys: meta.keys, ...(page.more ? { next: page.last } : {}) };
    return raw(200, JSON.stringify(head).slice(0, -1) + ',"rows":[' + rows.join(',') + ']}');
  },

  'PUT /api/data': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const body = await readBody(ctx.req, { max: MAX_SYNC_BODY, gzip: true });
    const store = docStore(ctx.db, user.id);
    let r;
    try { r = await commitDelta(store, body, { now: Date.now(), newWid: crypto.randomBytes(8).toString('hex') }); }
    catch (e) { if (e instanceof SyncError) return json(e.status, e.body); throw e; }
    if (!await writeDoc(ctx.db, user.id, r.base, r.writes, Date.now())) {
      // 讀完到寫入之間別的手機先寫了：跟版本不符一樣回衝突
      const m = await store.meta();
      return json(409, { error: 'conflict', rev: m?.rev || 0, ...(m?.wid ? { wid: m.wid } : {}) });
    }
    return json(200, r.body);
  },
};
