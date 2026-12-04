// 教練讀、寫家人資料（第 4 段，D25）：原版是整份讀（readState）、整份改完整份合併寫回（writeStateAs）；
// 這裡照第 2 段的一筆一列：
//   讀：訓練紀錄只有「最近的」和「指定的」讀完整內容，其他讀精簡內容（去掉每組細節 entries，0004 存的 lite 欄）
//   寫：只把改到的列當成一次「已蓋好時間戳的差異上傳」交給 commitDelta，跟手機上傳走同一條合併
// 精簡內容的項目整個鎖成唯讀（Object.freeze，模組是嚴格模式，改它會直接丟錯），
// 所以原版程式萬一想改舊紀錄會失敗、不會悄悄寫進一份缺了 entries 的紀錄
// 防什麼：舊紀錄被當成完整內容寫回（掉資料）、讀到的結果跟整份讀不同
// 抓不到什麼：原版 projections、ops 本身的對錯（照搬）；test/member-doc.mjs 拿整份讀寫逐字比對
import { DEL_LISTS } from '../../../../api/sync-stamps.js';
import { TOP, ORDER, rowId, splittable } from '../../../shared/sync-rows.js';

const DAY = 86400000;
const LITE = new WeakSet();
export const isLite = x => !!x && typeof x === 'object' && LITE.has(x);
function freeze(v) {
  if (v && typeof v === 'object') { for (const x of Object.values(v)) freeze(x); Object.freeze(v); }
  return v;
}
// 詳細頁要完整內容的範圍：原版 projections 的 stats 用到每組細節的有兩樣，取遠的那個再多 5 天
//   每週訓練量看 8 週（從 8 週前那週的第一天起，最多 55 天）、動作進步拿最近 120 天比再往前 120 天（240 天）
// 列表（summarize）完全不用每組細節，全部精簡
export const FULL_DAYS = 245;
export const fullSinceOf = today => new Date(Date.parse(today + 'T12:00:00Z') - FULL_DAYS * DAY).toISOString().slice(0, 10);

/**
 * 從 D1 讀一個人的資料列。訓練紀錄：日期 >= fullSince 或鍵在 fullKeys 裡的讀完整內容，其他只拿精簡內容。
 * fullSince 為 null：訓練紀錄全部精簡（看列表）；fullSince 為 '' ：全部完整（測試、除錯）
 */
export async function loadRows(db, uid, { fullSince = null, fullKeys = [] } = {}) {
  const [m, rs] = await db.batch([
    db.prepare('SELECT rev, wid, keys FROM docs WHERE user_id = ?').bind(uid),
    db.prepare(
      `SELECT p, k, h, stamp, lite,
         CASE WHEN p = 'workouts' AND lite IS NOT NULL AND NOT (?2 IS NOT NULL AND d IS NOT NULL AND d >= ?2)
                   AND k NOT IN (SELECT value FROM json_each(?3)) THEN NULL ELSE data END AS data
       FROM doc_rows WHERE user_id = ?1 AND gone = 0`).bind(uid, fullSince, JSON.stringify(fullKeys.map(String))),
  ]);
  const meta = m.results[0] ? { rev: m.results[0].rev, wid: m.results[0].wid, keys: JSON.parse(m.results[0].keys) } : null;
  return { meta, rows: rs.results };
}

/**
 * 拼回一份資料（原版 readState 的樣子，鍵的順序也一樣）。回 { S, orig }：
 * orig 是每列原本的文字和指紋（算差異用）；精簡內容的項目不放進 orig（它的完整內容沒讀，不能拿來比），
 * 只在 lites 記它的指紋：被刪掉時（例如復原教練新增的那筆）一樣要送刪除
 */
export function buildState(meta, rows) {
  if (!meta) return { S: null, orig: new Map(), lites: new Map() };
  const by = new Map(), orig = new Map(), lites = new Map();
  for (const r of rows) {
    const id = rowId(r.p, r.k);
    if (r.data === null || r.data === undefined) {
      by.set(id, { lite: true, text: r.lite });
      lites.set(id, r.h ?? null);
    } else {
      by.set(id, { text: r.data });
      orig.set(id, { text: r.data, h: r.h ?? null });
    }
  }
  const S = {};
  for (const k of meta.keys) {
    const order = by.get(rowId(ORDER, k));
    if (order) {
      S[k] = JSON.parse(order.text).map(ik => {
        const x = by.get(rowId(k, ik));
        if (!x) throw new Error(`missing row ${k}/${ik}`);
        if (!x.lite) return JSON.parse(x.text);
        const v = freeze(JSON.parse(x.text));
        LITE.add(v);
        return v;
      });
    } else {
      const t = by.get(rowId(TOP, k));
      if (t) S[k] = JSON.parse(t.text);
    }
  }
  return { S, orig, lites };
}

/**
 * 改完的 S 跟原本比，做成 commitDelta 收的差異（keys、put、del，附舊版指紋）。
 * 精簡內容的項目一定沒改（鎖住了），直接跳過；被整個換掉的話丟 LiteReplaced（帶鍵），外面把它們改讀完整再重做；
 * 順序列照新的順序重算
 */
export class LiteReplaced extends Error {
  constructor(keys) { super('lite rows replaced: ' + keys.join(',')); this.keys = keys; }
}

export function deltaOf(S, orig, lites = new Map()) {
  const keys = [], put = [], del = [];
  const seen = new Set();
  const replaced = [];
  const putIf = (p, k, text) => {
    const id = rowId(p, k);
    seen.add(id);
    // 精簡內容的項目被換成別的物件：改的程式可能讀了缺 entries 的舊內容，不能寫；叫外面改讀完整再重做
    if (lites.has(id)) { replaced.push(k); return; }
    const o = orig.get(id);
    if (!o || o.text !== text) put.push([p, k, text, o ? o.h : null]);
  };
  for (const [k, v] of Object.entries(S)) {
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
    keys.push(k);
    if (splittable(k, v)) {
      const key = DEL_LISTS[k], order = [];
      for (const x of v) {
        const ik = String(key(x));
        order.push(ik);
        if (isLite(x)) { seen.add(rowId(k, ik)); continue; }
        putIf(k, ik, JSON.stringify(x));
      }
      putIf(ORDER, k, JSON.stringify(order));
    } else {
      putIf(TOP, k, JSON.stringify(v));
    }
  }
  if (replaced.length) throw new LiteReplaced(replaced);
  const gone = (id, h) => { if (seen.has(id)) return; const cut = id.indexOf('\u0000'); del.push([id.slice(0, cut), id.slice(cut + 1), h]); };
  for (const [id, o] of orig) gone(id, o.h);
  for (const [id, h] of lites) gone(id, h);
  return { keys, put, del };
}

/** 原版 writeStateAs 在合併前自己補的兩件事：整份的時間戳設成這次的時間、手機上正在練的那筆不存（手機上傳時這兩個是手機自己處理） */
export function stampAsServer(S, t) { S._ts = t; delete S.active; }

/** 原版 highestStamp：每列存了自己的最大時間戳，取最大 */
export const highestOf = rows => rows.reduce((m, r) => Math.max(m, Number(r.stamp) || 0), 0);

// 原版 projections.js 的 dated()（沒匯出，照抄；test/member-doc.mjs 拿整份讀比對會抓抄錯）
const records = v => (Array.isArray(v) ? v.filter(x => x && typeof x === 'object' && !Array.isArray(x)) : []);
const isISO = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
const num = v => (Number.isFinite(+v) ? +v : 0);
const dated = S => records(S?.workouts).filter(w => isISO(w.d)).sort((a, b) => (a.d < b.d ? 1 : a.d > b.d ? -1 : num(b.start) - num(a.start)));
/** 家人詳細頁這一頁會列出的訓練紀錄（原版 project 的 page），要讀完整內容的鍵 */
export function pageKeys(S, { before = null, limit = 20 } = {}) {
  const all = dated(S).filter(w => !before || w.d < before);
  return all.slice(0, Math.max(1, Math.min(100, limit))).map(w => String(DEL_LISTS.workouts(w)));
}
