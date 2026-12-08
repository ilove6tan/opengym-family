// 每人資料（一筆一列）的 D1 讀寫。介面跟 test/equiv.mjs 的記憶體版一樣，給 sync/commit.js 用
import { rowId, TOP, ORDER } from '../../../shared/sync-rows.js';

export function docStore(db, uid) {
  const metaQ = () => db.prepare('SELECT rev, wid, keys, sig FROM docs WHERE user_id = ?').bind(uid);
  // +gone：叫 SQLite 不要拿 gone 挑索引，才會用主鍵（user_id, p）直接找那兩類；不加會用 doc_rows_stamp 把這個人每一列翻一遍
  const indexQ = () => db.prepare("SELECT p, k FROM doc_rows WHERE user_id = ? AND +gone = 0 AND p IN (?, ?)").bind(uid, TOP, ORDER);
  // 一次查很多列：把 [p, k] 清單當 JSON 傳進去，用主鍵逐列找（不掃整份）
  // 一定要 CROSS JOIN：SQLite 照寫的順序查（先清單、再用主鍵拿）。寫 JOIN 時 D1 沒有資料統計，
  // 會改成「把這個人每一列翻一遍、每列再比清單」，2026-12-04 實測一次翻 1.2 萬列（這個人才 870 列），把每天 500 萬列的額度吃光
  const rowsQ = ids => db.prepare(
    `SELECT r.p, r.k, r.data, r.h, r.stamp FROM json_each(?2) j
     CROSS JOIN doc_rows r ON r.user_id = ?1 AND r.p = json_extract(j.value, '$[0]') AND r.k = json_extract(j.value, '$[1]')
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
    // App 整份上傳用（D53）：版本資訊和全部的列同一批讀，中間不會被別人的寫入插隊
    async snapshot() {
      const [m, rs] = await db.batch([metaQ(), db.prepare('SELECT p, k, data FROM doc_rows WHERE user_id = ? AND gone = 0').bind(uid)]);
      return { meta: toMeta(m.results[0]), rows: rs.results };
    },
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
/**
 * 訓練紀錄那幾列的日期和精簡內容（D25）：教練看家人進度時，舊紀錄只解析精簡內容。
 * 只在寫入的那幾列算（通常一兩列），其他清單、刪掉的列都是空的
 */
export function liteOf(r) {
  if (r.p !== 'workouts' || r.text === null) return [null, null];
  let o;
  try { o = JSON.parse(r.text); } catch { return [null, null]; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return [null, null];
  const d = typeof o.d === 'string' ? o.d : null;
  delete o.entries;
  return [d, JSON.stringify(o)];
}

// extra(wid)：要跟這批一起寫的其他句子（自己帶「寫入編號是這次的 wid」條件），例如教練改資料的可復原紀錄
export async function writeDoc(db, uid, oldMeta, writes, now, extra = null) {
  const { meta, rows } = writes;
  const stmts = [];
  stmts.push(oldMeta
    ? db.prepare('UPDATE docs SET rev = ?, wid = ?, keys = ?, sig = ?, updated = ? WHERE user_id = ? AND rev = ? AND wid = ?')
      .bind(meta.rev, meta.wid, JSON.stringify(meta.keys), meta.sig, now, uid, oldMeta.rev, oldMeta.wid)
    : db.prepare('INSERT INTO docs (user_id, rev, wid, keys, sig, updated) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id) DO NOTHING')
      .bind(uid, meta.rev, meta.wid, JSON.stringify(meta.keys), meta.sig, now));
  for (const r of rows) {
    stmts.push(db.prepare(
      `INSERT INTO doc_rows (user_id, p, k, rev, gone, h, stamp, data, d, lite)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?10, ?11 WHERE EXISTS (SELECT 1 FROM docs WHERE user_id = ?1 AND wid = ?9)
       ON CONFLICT(user_id, p, k) DO UPDATE SET rev = excluded.rev, gone = excluded.gone, h = excluded.h, stamp = excluded.stamp, data = excluded.data,
         d = excluded.d, lite = excluded.lite`)
      .bind(uid, r.p, r.k, meta.rev, r.text === null ? 1 : 0, r.h, r.stamp, r.text, meta.wid, ...liteOf(r)));
  }
  if (extra) stmts.push(...extra(meta.wid));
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

// ---------- 第 3 段：管理員看的數字（不整份讀，B02 邊界：直接數列） ----------
const recordsIn = text => { try { const v = JSON.parse(text); return Array.isArray(v) ? v.filter(x => x && typeof x === 'object' && !Array.isArray(x)).length : 0; } catch { return 0; } };
const tsOf = text => { try { return Number(JSON.parse(text)) || 0; } catch { return 0; } };
const utf8 = s => new TextEncoder().encode(s).length;

/** 全家清單用：每人練了幾次、最近同步（原版 records(S.workouts).length、lastSyncOf） */
export async function usersWithStats(db) {
  const { results } = await db.prepare(
    `SELECT u.*, d.pulled,
       (SELECT COUNT(*) FROM doc_rows r WHERE r.user_id = u.id AND r.p = 'workouts' AND r.gone = 0) AS nw,
       (SELECT data FROM doc_rows r WHERE r.user_id = u.id AND r.p = '$' AND r.k = 'workouts' AND r.gone = 0) AS wtop,
       (SELECT data FROM doc_rows r WHERE r.user_id = u.id AND r.p = '$' AND r.k = '_ts' AND r.gone = 0) AS ts
     FROM users u LEFT JOIN docs d ON d.user_id = u.id ORDER BY u.rowid`).all();
  return results.map(r => ({ row: r, workouts: r.wtop != null ? recordsIn(r.wtop) : r.nw, lastSync: Math.max(r.ts ? tsOf(r.ts) : 0, r.pulled || 0) || null }));
}

/**
 * 單人頁用（原版 GET /api/admin/user）：單位、最近同步、資料大小、四種紀錄的筆數。
 * 資料大小照「拼回整份文字」的位元組數算，但不真的拼：每列的大小加上逗號、括號、欄位名（B02-R4 的拼法）
 */
export async function docStats(db, uid) {
  const LISTS = ['workouts', 'bodyweight', 'measurements', 'routines'];
  const [d, lists, top, orders, picks] = await db.batch([
    db.prepare('SELECT keys, pulled FROM docs WHERE user_id = ?').bind(uid),
    db.prepare("SELECT p, COUNT(*) AS n, SUM(LENGTH(CAST(data AS BLOB))) AS b FROM doc_rows WHERE user_id = ? AND gone = 0 AND p NOT IN ('$', '#') GROUP BY p").bind(uid),
    db.prepare("SELECT SUM(LENGTH(CAST(data AS BLOB))) AS b FROM doc_rows WHERE user_id = ? AND gone = 0 AND p = '$'").bind(uid),
    db.prepare("SELECT k FROM doc_rows WHERE user_id = ? AND gone = 0 AND p = '#'").bind(uid),
    db.prepare(`SELECT k, data FROM doc_rows WHERE user_id = ? AND gone = 0 AND p = '$' AND k IN ('unit', '_ts', ${LISTS.map(x => `'${x}'`).join(', ')})`).bind(uid),
  ]);
  const meta = d.results[0];
  const byList = Object.fromEntries(lists.results.map(r => [r.p, r]));
  const topOf = Object.fromEntries(picks.results.map(r => [r.k, r.data]));
  const counts = Object.fromEntries(LISTS.map(x => [x, topOf[x] != null ? recordsIn(topOf[x]) : (byList[x]?.n || 0)]));
  let unit = 'kg';
  try { const u = topOf.unit != null ? JSON.parse(topOf.unit) : null; if (u) unit = u; } catch {}
  let bytes = 0;
  if (meta) {
    const keys = JSON.parse(meta.keys || '[]');
    bytes = 2 + Math.max(0, keys.length - 1) + (top.results[0]?.b || 0);
    for (const k of keys) bytes += utf8(JSON.stringify(k)) + 1;
    for (const { k } of orders.results) {
      const l = byList[k];
      bytes += 2 + (l ? l.b + l.n - 1 : 0);
    }
  }
  const lastSync = Math.max(topOf._ts != null ? tsOf(topOf._ts) : 0, meta?.pulled || 0) || null;
  return { unit, lastSync, bytes, counts };
}

/** 讀某人資料最上層的幾個欄位（例如 lang、reminder），不讀清單；沒有的欄位不出現 */
export async function topFields(db, uid, names) {
  const q = names.map(() => '?').join(', ');
  const rows = (await db.prepare(`SELECT k, data FROM doc_rows WHERE user_id = ? AND p = ? AND gone = 0 AND k IN (${q})`).bind(uid, TOP, ...names).all()).results;
  const out = {};
  for (const r of rows) { try { out[r.k] = JSON.parse(r.data); } catch { /* 壞掉的欄位當沒有 */ } }
  return out;
}
