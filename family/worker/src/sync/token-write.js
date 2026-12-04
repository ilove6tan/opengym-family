// 金鑰寫入（PUT /api/token/data，第 6 段）：原版 server.js 3117～3150 → commitState(overRead: true, stamped: false)
// AI 助理（或程式）讀整份、改幾樣、整份送回，而且一定寫在它讀到的那個版本上（版本不對回 409，不會合併別人的改動）。
// 伺服器替它蓋時間戳：直接用原版 stampPut（stamped: false 那條路），整份比對後只把有變的列寫回（D17：不走整份覆蓋）
// 刻意不同：原版會在檔案裡留 _unstamped、_prior 兩份伺服器筆記（給「舊版 App 在衝突後合併」用，不會給任何人讀到）。
//   這裡的寫入一定在讀到的版本上、AI 衝突後是重讀不是合併，兩份筆記用不到；手機上傳那條路（sync/commit.js）也不存它們（D17）
// 防什麼：AI 寫進去的課表、訓練沒有時間戳，下一支手機合併時被當成舊的蓋掉（原版就是為這個蓋時間戳）
// 抓不到什麼：同時兩個金鑰寫同一個人（後到的版本不對 → 409，AI 重讀再寫）
import crypto from 'node:crypto';
import { stampPut } from '../../../../api/sync-stamps.js';
import { docToRows, rowsToText, rowId, hashText, rowStamp, sigOf } from '../../../shared/sync-rows.js';
import { writeDoc } from '../store/docs.js';
import { WID_KEEP } from './commit.js';

/** 一個人的整份資料，跟原版 readStateStrict 一樣（含 _rev、_wid 這些伺服器欄位）；還有寫回要的版本資訊和每列原文 */
export async function readWhole(db, uid) {
  const [m, rs] = await db.batch([
    db.prepare('SELECT rev, wid, keys, sig FROM docs WHERE user_id = ?').bind(uid),
    db.prepare('SELECT p, k, data FROM doc_rows WHERE user_id = ? AND gone = 0').bind(uid),
  ]);
  const r = m.results[0];
  if (!r) return { meta: null, doc: null, rows: new Map() };
  const meta = { rev: r.rev, wid: r.wid, keys: JSON.parse(r.keys), sig: r.sig };
  const rows = new Map(rs.results.map(x => [rowId(x.p, x.k), x.data]));
  const doc = JSON.parse(rowsToText(meta.keys, (p, k) => rows.get(rowId(p, k))));
  return { meta, doc, rows };
}

/**
 * 原版 commitState(uid, cur, next, { overRead: true, stamped: false })。next 會被改。
 * 回 { status, body }；寫的時候被別人搶先（D1 條件不成立）回 409，跟版本不對一樣
 */
export async function commitTokenWrite(db, uid, { meta, doc: cur, rows }, next, now = Date.now()) {
  const curRev = cur?._rev || 0;
  delete next.active;
  const storedReset = Number(cur?.resetAt) || 0;
  if (storedReset > (Number(next.resetAt) || 0)) {
    next.resetAt = cur.resetAt;
    if (cur.resetIds && typeof cur.resetIds === 'object') next.resetIds = cur.resetIds;
    else delete next.resetIds;
  }
  const report = {};
  try { stampPut(cur, next, { overRead: true, stamped: false, report, now }); }
  catch (e) { if (e instanceof RangeError) return { status: 400, body: { error: 'invalid state' } }; throw e; }
  delete next._unstamped;
  delete next._prior;
  next._rev = curRev + 1;
  if (report.changed) next._rev = curRev + 2;
  next._wids = [...(Array.isArray(cur?._wids) ? cur._wids : []), ...(cur?._wid ? [cur._wid] : [])].filter(x => typeof x === 'string').slice(-WID_KEEP);
  next._wid = crypto.randomBytes(8).toString('hex');
  let split;
  try { split = docToRows(next); }
  catch (e) { if (e instanceof RangeError) return { status: 400, body: { error: 'invalid state' } }; throw e; }
  // 只寫有變的列；整份的總指紋照第 2 段的算法重算
  const writes = [];
  for (const [id, r] of split.rows) {
    if (rows.get(id) === r.text) continue;
    writes.push({ p: r.p, k: r.k, text: r.text, h: hashText(r.text), stamp: rowStamp(r.p, r.k, JSON.parse(r.text)) });
  }
  for (const id of rows.keys()) {
    if (split.rows.has(id)) continue;
    const i = id.indexOf('\u0000');
    writes.push({ p: id.slice(0, i), k: id.slice(i + 1), text: null, h: null, stamp: 0 });
  }
  const sig = sigOf([...split.rows.values()]);
  const ok = await writeDoc(db, uid, meta, { meta: { rev: next._rev, wid: next._wid, keys: split.keys, sig }, rows: writes }, now);
  if (!ok) return { status: 409, body: { error: 'conflict', rev: curRev } };
  return { status: 200, body: { ok: true, ts: next._ts || null, rev: curRev + 1, wid: next._wid } };
}
