// 每人資料「一筆一列」的共用規則（D16）：伺服器和手機 import 同一份，避免兩邊各寫一套對不上。
//
// 一份資料（原版 state）切成很多列，每列有「類別 p」和「鍵 k」，內容是那一段的 JSON 文字：
//   p = '$'      最上層的一個欄位整個一列（設定、edited、deleted…），k 是欄位名
//   p = 清單名   可以拆開的清單（訓練、課表、體重…）每個項目一列，k 是原版 DEL_LISTS 的鍵
//   p = '#'      拆開的清單的順序（鍵的陣列），k 是清單名
// 拼回時照「最上層欄位順序」和每個清單的順序把文字接起來，結果跟原版 JSON.stringify(state) 逐字相同。
//
// 防什麼：手機和伺服器切法不同 → 比差異比錯、拼回少東西。
// 抓不到什麼：合併規則本身對不對（那是 sync-stamps.js 和等價測試的事）。
import { DEL_LISTS, STAMPED_MAPS } from '../../api/sync-stamps.js';

export const TOP = '$';
export const ORDER = '#';
// 原版 sync-stamps.js 的 ENTRY_LISTS（沒匯出，照抄；等價測試會抓抄錯）
export const ENTRY_LISTS = ['routines', 'customEx', 'equipProfiles', 'gymCards', 'workouts'];
const ENTRY_SET = new Set(ENTRY_LISTS);
const STAMPED_SET = new Set(STAMPED_MAPS);

export const rowId = (p, k) => `${p}\u0000${k}`;
const isMap = v => !!v && typeof v === 'object' && !Array.isArray(v);
const record = x => isMap(x);

/** 列內容的指紋（兩種 32 位元雜湊加長度）：用來確認手機以為的舊版跟伺服器存的是同一份 */
export function hashText(str) {
  let a = 0x811c9dc5, b = 5381;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = (Math.imul(b, 33) + c) >>> 0;
  }
  return `${str.length}.${a.toString(36)}.${b.toString(36)}`;
}

/**
 * 整份的總指紋：每列（含列編號）算一個數字加總。伺服器每次寫入只加減改到的列，手機把手上整份加一次比對，
 * 對不上就是「上次對過的版本」壞了（指紋只擋手機有上傳的列，這個連沒上傳的列也擋）
 */
export function rowSig(p, k, text) {
  const s = rowId(p, k) + '\u0001' + text;
  let a = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) a = Math.imul(a ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return a;
}
export const sigOf = rows => { let x = 0; for (const r of rows) x = (x + rowSig(r.p, r.k, r.text)) >>> 0; return x; };

/** 這個清單能不能一個項目一列：全是物件（favEx 是字串）、鍵不重複；不行就整個清單當一列，不猜 */
export function splittable(f, v) {
  if (!(f in DEL_LISTS) || !Array.isArray(v) || !v.length) return false;
  const key = DEL_LISTS[f], seen = new Set();
  for (const x of v) {
    if (f === 'favEx' ? typeof x !== 'string' : !record(x)) return false;
    const k = String(key(x));
    // 列編號用 \u0000 分隔類別和鍵（rowId），鍵裡有這個字元就拆不回來，整個清單當一列
    if (seen.has(k) || k.includes('\u0000')) return false;
    seen.add(k);
  }
  return true;
}

/** 一份資料 → { keys: 最上層欄位順序, rows: Map(列編號 → {p,k,text}) }。值是 undefined 的欄位照 JSON 規則略過 */
export function docToRows(doc) {
  const keys = [], rows = new Map();
  for (const [k, v] of Object.entries(doc || {})) {
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
    keys.push(k);
    if (splittable(k, v)) {
      const key = DEL_LISTS[k], order = [];
      for (const x of v) {
        const ik = String(key(x));
        order.push(ik);
        rows.set(rowId(k, ik), { p: k, k: ik, text: JSON.stringify(x) });
      }
      rows.set(rowId(ORDER, k), { p: ORDER, k, text: JSON.stringify(order) });
    } else {
      rows.set(rowId(TOP, k), { p: TOP, k, text: JSON.stringify(v) });
    }
  }
  return { keys, rows };
}

/** 列 → 整份資料的 JSON 文字（只接字串，不解析內容）。getText(p,k) 回該列文字或 undefined */
export function rowsToText(keys, getText) {
  const parts = [];
  for (const k of keys) {
    const order = getText(ORDER, k);
    let val;
    if (order !== undefined) {
      const items = [];
      for (const ik of JSON.parse(order)) {
        const t = getText(k, ik);
        if (t === undefined) throw new Error(`missing row ${k}/${ik}`);
        items.push(t);
      }
      val = '[' + items.join(',') + ']';
    } else {
      val = getText(TOP, k);
      if (val === undefined) continue;   // 欄位沒有值（原版 JSON.stringify 也會略過）
    }
    parts.push(JSON.stringify(k) + ':' + val);
  }
  return '{' + parts.join(',') + '}';
}

/**
 * 手機現在的資料跟「上次對過的版本」比：只列出變了的列。
 * mirror：{ keys, rows: Map(id → {p,k,text}) }；next：docToRows 的結果。
 * 回 { keys, put: [[p,k,text,舊指紋或null]], del: [[p,k,舊指紋]] }
 */
export function diffRows(mirror, next) {
  const put = [], del = [];
  for (const [id, r] of next.rows) {
    const old = mirror.rows.get(id);
    if (old && old.text === r.text) continue;
    put.push([r.p, r.k, r.text, old ? hashText(old.text) : null]);
  }
  for (const [id, r] of mirror.rows) if (!next.rows.has(id)) del.push([r.p, r.k, hashText(r.text)]);
  return { keys: next.keys, put, del };
}

/** 一列對原版 highestStamp 的貢獻（取絕對值的最大），伺服器存成欄位，用 SQL MAX 算整份 */
export function rowStamp(p, k, value) {
  let m = 0;
  const see = v => { const n = Math.abs(Number(v) || 0); if (n > m) m = n; };
  const entry = x => {
    if (!x || typeof x !== 'object') return;
    see(x._ts);
    if (isMap(x._f)) for (const v of Object.values(x._f)) see(v);
  };
  if (p === ORDER) return 0;
  if (p !== TOP) { if (ENTRY_SET.has(p)) entry(value); return m; }
  if (k === '_ts' || k === 'resetAt') see(value);
  else if (k === 'unitSet') see(value?.at);
  else if (k === 'edited') { if (isMap(value)) for (const v of Object.values(value)) see(v); }
  else if (k === 'deleted') { if (isMap(value)) for (const f of Object.values(value)) if (isMap(f)) for (const v of Object.values(f)) see(v); }
  else if (ENTRY_SET.has(k)) { if (Array.isArray(value)) for (const x of value) entry(x); }
  else if (STAMPED_SET.has(k)) { if (isMap(value)) for (const v of Object.values(value)) see(isMap(v) ? v._ts : 0); }
  return m;
}
