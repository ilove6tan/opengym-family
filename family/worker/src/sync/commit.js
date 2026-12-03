// 收一次「只有差異」的上傳，算出要寫回哪些列（D16、D17）。
// 結果要跟原版 api/server.js 的 PUT /api/data → commitState → stampPut（stamped: true 那條路）逐字相同。
// 原版的合併函式（mergeDeletions、mergeEdits、mergeChallenges）直接 import 原檔；
// 原版「整份掃一遍」的兩件事改成只看有改的那幾列：
//   - highestStamp：每列存自己的最大時間戳，用 SQL 取最大（等資料庫的時間不算計算時間）
//   - keepHeld（刪了又出現的項目標成加回來）：只檢查「這次有改的項目」和「這次刪除紀錄有變的鍵」。
//     其他項目在上一次寫入時已經檢查過，項目和刪除紀錄都沒變，結果不會變。
// 防什麼：手機的「上次對過的版本」跟伺服器不同（指紋對不上）、清單順序和項目對不上 → 回衝突要手機整份重抓。
// 抓不到什麼：原版規則本身的對錯（我們照搬）。
import { DEL_LISTS, mergeDeletions, mergeEdits, mergeChallenges } from '../../../../api/sync-stamps.js';
import { rowSig, TOP, ORDER, rowId, hashText, rowStamp } from '../../../shared/sync-rows.js';

const isMap = v => !!v && typeof v === 'object' && !Array.isArray(v);
const list = v => (Array.isArray(v) ? v : []);
const record = x => isMap(x);
export const WID_KEEP = 50;   // 原版 server.js

// 原版 sync-stamps.js 的 DEL_TIME（沒匯出，照抄；等價測試會抓抄錯）
const workoutTime = w => Number(w?._ts) || Number(w?.end) || Number(w?.start) || 0;
const DEL_TIME = {
  workouts: workoutTime, routines: x => Number(x?._ts) || 0, customEx: x => Number(x?._ts) || 0,
  bodyweight: e => Number(e?.t) || 0, measurements: e => Number(e?.t) || 0,
  gymCards: x => Number(x?._ts) || 0, equipProfiles: x => Number(x?._ts) || 0,
};
// 伺服器要真的讀進來處理的最上層欄位；其他欄位只搬文字
const NEED = ['deleted', 'edited', 'challenges', 'resetAt', 'resetIds', '_rev', '_wid', '_wids', '_ts', '_unstamped', '_prior', 'active'];
const LAZY = Symbol('lazy');

export class SyncError extends Error {
  constructor(status, body) { super(body.error); this.status = status; this.body = body; }
}
const bad = (status, body) => { throw new SyncError(status, body); };

/**
 * store（資料庫的介面，測試用記憶體版、上線用 D1 版）：
 *   load(ids)         → { meta: { rev, wid, keys } 或 null, index: Set(還在的最上層和順序列編號), rows: Map(列編號 → { text, h, stamp }) }
 *                       一趟讀完；rows 只回 ids 裡還在的
 *   rows(ids)         → 同上的 rows，另外再讀幾列時用
 *   listKeys(f)       → 清單 f 還在的項目鍵
 *   maxStamp(exclude) → 還在的列中、不在 exclude 裡的最大時間戳（沒有就 0）
 * 回 { body: 回給手機的答案, writes: { meta, rows: [{p,k,text|null,h,stamp}] } }
 */
export async function commitDelta(store, body, { now = Date.now(), newWid }) {
  // 1. 形狀檢查（原版順序：state required → invalid state → 衝突）
  if (!isMap(body)) bad(400, { error: 'state required' });
  if (body.stamped !== true) bad(400, { error: 'unstamped writes are not supported', code: 'unstamped' });   // D17
  const keys = body.keys, put = list(body.put), del = list(body.del);
  if (!Array.isArray(keys) || !keys.every(k => typeof k === 'string') || new Set(keys).size !== keys.length) bad(400, { error: 'state required' });
  if (!keys.some(k => k !== '_rev' && k !== '_ts')) bad(400, { error: 'state required' });
  if (!Number.isInteger(body.baseRev)) bad(400, { error: 'baseRev required: write over the revision you read', code: 'base-rev' });

  // 2. 新內容：每列解析一次、轉回標準 JSON 文字（跟原版 JSON.stringify 一致）
  const overlay = new Map();   // 列編號 → { p, k, text|null, value, h0 }
  for (const r of put) {
    if (!Array.isArray(r) || typeof r[0] !== 'string' || typeof r[1] !== 'string' || typeof r[2] !== 'string') bad(400, { error: 'invalid state' });
    const [p, k, text, h0] = r, id = rowId(p, k);
    if (overlay.has(id)) bad(400, { error: 'invalid state' });
    let value;
    try { value = JSON.parse(text); } catch { bad(400, { error: 'invalid json' }); }
    if (p === TOP && (k === 'workouts' || k === 'routines')) {
      if (value != null && !Array.isArray(value)) bad(400, { error: 'invalid state' });
      if (Array.isArray(value)) value = value.filter(record);   // 原版 records()：壞項目丟掉不擋
    }
    if (p === ORDER && (!Array.isArray(value) || !value.every(x => typeof x === 'string'))) bad(400, { error: 'invalid state' });
    if ((p === 'workouts' || p === 'routines') && !record(value)) bad(400, { error: 'invalid state' });
    overlay.set(id, { p, k, text: JSON.stringify(value), value, h0: h0 ?? null, sent: text });
  }
  for (const r of del) {
    if (!Array.isArray(r) || typeof r[0] !== 'string' || typeof r[1] !== 'string') bad(400, { error: 'invalid state' });
    const id = rowId(r[0], r[1]);
    if (overlay.has(id)) bad(400, { error: 'invalid state' });
    overlay.set(id, { p: r[0], k: r[1], text: null, value: undefined, h0: r[2] ?? null });
  }

  // 3. 一趟把要用的都讀進來（每跟資料庫來回一趟都有固定的計算成本）
  //    清單只有「項目有增減或順序列有改」時才要核對順序和項目，改既有的一筆不會改變有哪些項目
  const needIds = NEED.map(k => rowId(TOP, k));
  const touchedLists = new Set();
  for (const o of overlay.values()) {
    if (o.p === ORDER) touchedLists.add(o.k);
    else if (o.p !== TOP && (o.text === null || o.h0 === null)) touchedLists.add(o.p);
  }
  const { meta, index, rows: cur } = await store.load([...new Set([...overlay.keys(), ...needIds, ...[...touchedLists].map(f => rowId(ORDER, f))])]);

  // 衝突：手機讀的版本不是現在的版本
  const curRev = meta?.rev || 0;
  const conflict = code => bad(409, { error: 'conflict', ...(code ? { code } : {}), rev: curRev, ...(meta?.wid ? { wid: meta.wid } : {}) });
  if (body.baseRev !== curRev || (typeof body.baseWid === 'string' && meta?.wid && body.baseWid !== meta.wid)) conflict();

  // 4. 手機以為的舊版要跟伺服器存的一樣（指紋），不然回衝突要它整份重抓
  for (const [id, o] of overlay) {
    const stored = cur.get(id);
    if ((stored ? stored.h : null) !== o.h0) conflict('drift');
  }
  // 只用在最上層和順序列（index 只有這兩種）
  const has = id => (overlay.has(id) ? overlay.get(id).text !== null : (index.has(id) || cur.has(id)));
  // 每個最上層欄位剛好有一種存法；拆開的清單，順序和項目要對得上
  const keySet = new Set(keys);
  for (const k of keys) if (has(rowId(TOP, k)) === has(rowId(ORDER, k))) conflict('drift');
  for (const id of index) {
    const cut = id.indexOf('\u0000'), p = id.slice(0, cut), k = id.slice(cut + 1);   // 只切第一個：鍵裡可能有這個字元
    if (!keySet.has(k) && has(id)) conflict('drift');
  }
  for (const o of overlay.values()) if (o.text !== null && o.p !== TOP && o.p !== ORDER && !has(rowId(ORDER, o.p))) conflict('drift');
  for (const f of touchedLists) {
    const orderRow = overlay.get(rowId(ORDER, f));
    const storedOrder = cur.get(rowId(ORDER, f));
    const order = orderRow ? (orderRow.text === null ? [] : orderRow.value) : storedOrder ? JSON.parse(storedOrder.text) : [];
    const live = new Set(await store.listKeys(f));
    for (const o of overlay.values()) if (o.p === f) { if (o.text === null) live.delete(o.k); else live.add(o.k); }
    if (order.length !== live.size || new Set(order).size !== order.length || !order.every(k => live.has(k))) conflict('drift');
  }

  // 5. 照原版的步驟處理：先組出一份「只放需要的欄位」的資料，其他欄位用 LAZY 佔位，鍵的順序跟手機送來的一樣
  const curVal = k => { const r = cur.get(rowId(TOP, k)); return r ? JSON.parse(r.text) : undefined; };
  const C = meta ? Object.fromEntries(NEED.map(k => [k, curVal(k)]).filter(([, v]) => v !== undefined)) : null;
  const nextText = id => (overlay.has(id) ? overlay.get(id).text : cur.get(id)?.text);
  const N = Object.create(null);   // 鍵名可能是 __proto__，用沒有原型的物件才不會出事
  for (const k of keys) {
    if (NEED.includes(k)) {
      const t = nextText(rowId(TOP, k));
      N[k] = t === undefined || t === null ? undefined : (overlay.get(rowId(TOP, k))?.value ?? JSON.parse(t));
    } else N[k] = LAZY;
  }
  // 手機送來的版本（先轉成文字：後面的步驟會原地改物件）
  const proposed = new Map(NEED.map(k => [k, k in N && N[k] !== undefined ? JSON.stringify(N[k]) : null]));
  const proposedKeys = keys;

  // ── 原版 commitState ──
  delete N.active;
  const storedReset = Number(C?.resetAt) || 0;
  if (storedReset > (Number(N.resetAt) || 0)) {
    N.resetAt = C.resetAt;
    if (C.resetIds && typeof C.resetIds === 'object') N.resetIds = C.resetIds;
    else delete N.resetIds;
  }

  // ── 原版 stampPut（stamped: true，_unstamped 不存在）──
  // t 只在「刪了又出現」真的發生時才用得到，到時候再算（要問資料庫）
  const resetAtAtStart = N.resetAt;
  let tCache;
  const getT = async () => {
    if (tCache !== undefined) return tCache;
    const changed = new Set(overlay.keys());
    changed.add(rowId(TOP, 'resetAt'));
    changed.add(rowId(TOP, 'resetIds'));
    changed.add(rowId(TOP, 'active'));
    const hsCur = meta ? await store.maxStamp(new Set()) : 0;
    let hsNext = meta ? await store.maxStamp(changed) : 0;
    for (const [id, o] of overlay) {
      if (o.text === null || id === rowId(TOP, 'resetAt') || id === rowId(TOP, 'resetIds') || id === rowId(TOP, 'active')) continue;
      hsNext = Math.max(hsNext, rowStamp(o.p, o.k, o.value));
    }
    for (const k of ['resetIds']) if (N[k] !== undefined && N[k] !== LAZY) hsNext = Math.max(hsNext, rowStamp(TOP, k, N[k]));
    if (resetAtAtStart !== undefined) hsNext = Math.max(hsNext, rowStamp(TOP, 'resetAt', resetAtAtStart));
    tCache = Math.max(Number(now) || 0, hsCur + 1, hsNext + 1);
    return tCache;
  };
  const reset = (Number(N.resetAt) || 0) > (Number(C?.resetAt) || 0);
  delete N._unstamped;
  delete N._prior;
  if (C && !reset) {
    const d = mergeDeletions(C.deleted, N.deleted);
    if (d) N.deleted = d; else delete N.deleted;
    const e = mergeEdits(C.edited, N.edited);
    if (e) { delete e._wid; delete e._wids; }
    if (e && Object.keys(e).length) N.edited = e; else delete N.edited;
    if (isMap(N.challenges) && isMap(C.challenges)) N.challenges = mergeChallenges(N.challenges, C.challenges);
  }
  // keepHeld：只看可能變的鍵
  if (isMap(N.deleted)) {
    for (const [f, key] of Object.entries(DEL_LISTS)) {
      const m = N.deleted[f];
      if (!isMap(m)) continue;
      const time = DEL_TIME[f] || (() => 0);
      const curM = isMap(C?.deleted?.[f]) ? C.deleted[f] : {};
      const check = async (k, x) => {
        const at = Number(m[k]) || 0;
        if (at > 0 && at >= time(x)) m[k] = -Math.max(await getT(), at + 1);
      };
      if (!keySet.has(f)) continue;
      if (has(rowId(ORDER, f))) {
        const cand = new Set();
        for (const [k, v] of Object.entries(m)) if (Number(v) > 0 && v !== curM[k]) cand.add(k);
        for (const o of overlay.values()) if (o.p === f && o.text !== null) cand.add(o.k);
        const look = [...cand].map(k => rowId(f, k)).filter(id => !overlay.has(id));
        const got = look.length ? await store.rows(look) : new Map();
        for (const k of cand) {
          const id = rowId(f, k);
          const o = overlay.get(id);
          if (o ? o.text === null : !got.has(id)) continue;
          await check(k, o ? o.value : JSON.parse(got.get(id).text));
        }
      } else {
        const id = rowId(TOP, f);
        const changedList = overlay.has(id);
        let anyNew = false;
        for (const [k, v] of Object.entries(m)) if (Number(v) > 0 && v !== curM[k]) { anyNew = true; break; }
        if (!changedList && !anyNew) continue;
        const text = overlay.has(id) ? overlay.get(id).text : (cur.get(id) || (await store.rows([id])).get(id))?.text;
        if (text == null) continue;
        const v = overlay.get(id)?.value ?? JSON.parse(text);
        for (const x of list(v)) {
          if (x == null) continue;
          await check(String(key(x)), x);
        }
      }
    }
  }
  // ── 原版 commitState 後半 ──
  N._rev = curRev + 1;
  N._wids = [...(Array.isArray(C?._wids) ? C._wids : []), ...(C?._wid ? [C._wid] : [])]
    .filter(x => typeof x === 'string').slice(-WID_KEEP);
  N._wid = newWid;

  // 6. 算出最後的列
  const finalKeys = Object.keys(N).filter(k => N[k] !== undefined);
  const final = new Map();   // 列編號 → { p, k, text|null, value }
  for (const o of overlay.values()) final.set(rowId(o.p, o.k), { p: o.p, k: o.k, text: o.text, value: o.value });
  const sync = [];
  // 伺服器整理過的（例如原版過濾壞項目、文字轉成標準格式）也要回給手機
  for (const o of overlay.values()) {
    if (o.text === null || (o.p === TOP && NEED.includes(o.k))) continue;
    if (o.sent !== o.text) sync.push([o.p, o.k, o.text]);
  }
  for (const k of NEED) {
    const id = rowId(TOP, k);
    const v = k in N ? N[k] : undefined;
    const text = v === undefined ? null : JSON.stringify(v);
    final.set(id, { p: TOP, k, text, value: v });
    if (proposed.get(k) !== text) sync.push([TOP, k, text]);
  }
  const writes = [];
  let sig = meta?.sig || 0;
  for (const [id, f] of final) {
    const stored = cur.get(id);
    if ((stored ? stored.text : null) === f.text) continue;
    if (stored) sig = (sig - rowSig(f.p, f.k, stored.text)) >>> 0;
    if (f.text !== null) sig = (sig + rowSig(f.p, f.k, f.text)) >>> 0;
    if (f.text === null) { if (stored) writes.push({ p: f.p, k: f.k, text: null, h: null, stamp: 0 }); continue; }
    writes.push({ p: f.p, k: f.k, text: f.text, h: hashText(f.text), stamp: rowStamp(f.p, f.k, f.value) });
  }
  const keysChanged = JSON.stringify(finalKeys) !== JSON.stringify(proposedKeys);
  return {
    body: {
      ok: true, ts: N._ts || null, rev: curRev + 1, wid: newWid,
      // 給手機更新「上次對過的版本」：伺服器改過、跟手機送來的不一樣的列，和最後的欄位順序
      sync: { rows: sync, sig, ...(keysChanged ? { keys: finalKeys } : {}) },
    },
    writes: { meta: { rev: curRev + 1, wid: newWid, keys: finalKeys, sig }, rows: writes },
    base: meta,
  };
}
