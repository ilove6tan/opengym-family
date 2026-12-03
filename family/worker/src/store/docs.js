// 每人資料（一筆一列）的 D1 讀寫。介面跟 test/equiv.mjs 的記憶體版一樣，給 sync/commit.js 用
import { rowId, TOP, ORDER } from '../../../shared/sync-rows.js';

export function docStore(db, uid) {
  const metaQ = () => db.prepare('SELECT rev, wid, keys, sig FROM docs WHERE user_id = ?').bind(uid);
  const indexQ = () => db.prepare("SELECT p, k FROM doc_rows WHERE user_id = ? AND gone = 0 AND p IN (?, ?)").bind(uid, TOP, ORDER);
  // 一次查很多列：把 [p, k] 清單當 JSON 傳進去，用主鍵逐列找（不掃整份）
  const rowsQ = ids => db.prepare(
    `SELECT r.p, r.k, r.data, r.h, r.stamp FROM json_each(?2) j
     JOIN doc_rows r ON r.user_id = ?1 AND r.p = json_extract(j.value, '$[0]') AND r.k = json_extract(j.value, '$[1]')
     WHERE r.gone = 0`).bind(uid, JSON.stringify(ids.map(id => { const i = id.indexOf('\u0000'); return [id.slice(0, i), id.slice(i + 1)]; })));
  const toMeta = r => (r ? { rev: r.rev, wid: r.wid, keys: JSON.parse(r.keys), sig: r.sig } : null);
  const toRows = results => new Map(results.map(r => [rowId(r.p, r.k), { text: r.data, h: r.h, stamp: r.stamp }]));
  return {
    // 上傳用：版本、索引、要用的列，一趟讀完
    async load(ids) {
      const [m, ix, rs] = await db.batch([metaQ(), indexQ(), rowsQ(ids)]);
      return { meta: toMeta(m.results[0]), index: new Set(ix.results.map(r => rowId(r.p, r.k))), rows: toRows(rs.results) };
    },
    async meta() { return toMeta(await metaQ().first()); },
    async index() { return new Set((await indexQ().all()).results.map(r => rowId(r.p, r.k))); },
    async rows(ids) { return ids.length ? toRows((await rowsQ(ids).all()).results) : new Map(); },
    async listKeys(f) {
      const { results } = await db.prepare('SELECT k FROM doc_rows WHERE user_id = ? AND p = ? AND gone = 0').bind(uid, f).all();
      return results.map(r => r.k);
    },
    async maxStamp(exclude) {
      const { results } = await db.prepare('SELECT p, k, stamp FROM doc_rows WHERE user_id = ? AND gone = 0 ORDER BY stamp DESC LIMIT ?')
        .bind(uid, exclude.size + 1).all();
      for (const r of results) if (!exclude.has(rowId(r.p, r.k))) return r.stamp;
      return 0;
    },
  };
}

/**
 * 寫入一次上傳的結果，整批一起成功或一起不算。
 * 版本號有條件地更新（還是讀到的那個版本才寫）；每一列都要「這次的寫入編號已經寫進去」才寫，
 * 所以兩支手機同時上傳時，只有先到的那批會生效。回傳 true＝寫入成功、false＝被別人搶先
 */
export async function writeDoc(db, uid, oldMeta, writes, now) {
  const { meta, rows } = writes;
  const stmts = [];
  stmts.push(oldMeta
    ? db.prepare('UPDATE docs SET rev = ?, wid = ?, keys = ?, sig = ?, updated = ? WHERE user_id = ? AND rev = ? AND wid = ?')
      .bind(meta.rev, meta.wid, JSON.stringify(meta.keys), meta.sig, now, uid, oldMeta.rev, oldMeta.wid)
    : db.prepare('INSERT INTO docs (user_id, rev, wid, keys, sig, updated) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id) DO NOTHING')
      .bind(uid, meta.rev, meta.wid, JSON.stringify(meta.keys), meta.sig, now));
  for (const r of rows) {
    stmts.push(db.prepare(
      `INSERT INTO doc_rows (user_id, p, k, rev, gone, h, stamp, data)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE EXISTS (SELECT 1 FROM docs WHERE user_id = ?1 AND wid = ?9)
       ON CONFLICT(user_id, p, k) DO UPDATE SET rev = excluded.rev, gone = excluded.gone, h = excluded.h, stamp = excluded.stamp, data = excluded.data`)
      .bind(uid, r.p, r.k, meta.rev, r.text === null ? 1 : 0, r.h, r.stamp, r.text, meta.wid));
  }
  const res = await db.batch(stmts);
  return res[0].meta.changes === 1;
}

/**
 * 下載差異用：版本資訊、最近的寫入編號、某版本之後改過的列，放同一批一起讀（D1 一批是同一個交易，三樣是同一個時間點的）。
 * 分開讀的話，中間別支手機寫入，改到的列會跳到新版本、超過這次的上限而漏掉（第二個 AI 挑錯 2026-12-03）
 */
export async function changesSnapshot(db, uid, { since, upto, after, limit }) {
  const cur = after || [since, '', ''];
  const [m, w, rs] = await db.batch([
    db.prepare('SELECT rev, wid, keys, sig FROM docs WHERE user_id = ?').bind(uid),
    db.prepare('SELECT data FROM doc_rows WHERE user_id = ? AND p = ? AND k = ? AND gone = 0').bind(uid, TOP, '_wids'),
    db.prepare(
      `SELECT p, k, rev, gone, data FROM doc_rows
       WHERE user_id = ?1 AND rev > ?2 AND rev <= MIN(?3, IFNULL((SELECT rev FROM docs WHERE user_id = ?1), 0))
         AND (rev, p, k) > (?4, ?5, ?6) ${since === 0 ? 'AND gone = 0' : ''}
       ORDER BY rev, p, k LIMIT ?7`).bind(uid, since, upto ?? Number.MAX_SAFE_INTEGER, cur[0], cur[1], cur[2], limit + 1),
  ]);
  const r = m.results[0];
  const meta = r ? { rev: r.rev, wid: r.wid, keys: JSON.parse(r.keys), sig: r.sig } : null;
  let wids = [];
  try { wids = w.results[0] ? JSON.parse(w.results[0].data) : []; } catch { wids = []; }
  const more = rs.results.length > limit;
  const page = more ? rs.results.slice(0, limit) : rs.results;
  return { meta, wids: Array.isArray(wids) ? wids : [], rows: page, more, last: page.length ? [page.at(-1).rev, page.at(-1).p, page.at(-1).k] : null };
}

/** 整份資料目前還在的列（GET /api/data 用） */
export async function allRows(db, uid) {
  const { results } = await db.prepare('SELECT p, k, data FROM doc_rows WHERE user_id = ? AND gone = 0').bind(uid).all();
  return results;
}

/** 原版 notePull：最後下載時間最多 10 分鐘記一次 */
export const PULL_NOTE_MS = 10 * 60 * 1000;
export async function notePull(db, uid, now) {
  await db.prepare('UPDATE docs SET pulled = ? WHERE user_id = ? AND (pulled IS NULL OR pulled <= ?)').bind(now, uid, now - PULL_NOTE_MS).run();
}
