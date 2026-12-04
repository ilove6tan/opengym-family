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
import crypto from 'node:crypto';
import { OrgError } from '../../../../api/trainers/org-store.js';
import { docStore, writeDoc } from '../store/docs.js';
import { commitDelta, SyncError } from '../sync/commit.js';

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
         CASE WHEN p = 'workouts' AND lite IS NOT NULL AND NOT (?2 IS NOT NULL AND (?2 = '' OR (d IS NOT NULL AND d >= ?2)))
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

/** 詳細頁這一頁要列的紀錄裡，還是精簡內容的那幾筆（空的就不用讀第二次） */
export function missingKeys(S, opts) {
  const want = new Set(pageKeys(S, opts));
  return (Array.isArray(S.workouts) ? S.workouts : []).filter(w => isLite(w) && want.has(String(DEL_LISTS.workouts(w)))).map(w => String(DEL_LISTS.workouts(w)));
}

/* ---------- D1 版的讀寫入口（接口用；上面的純函式在 test/member-doc.mjs 跟原版比過） ---------- */

/** 原版 state.read：沒有資料回 null。fullSince、fullKeys 見 loadRows */
export async function readFor(db, uid, opts = {}) {
  const { meta, rows } = await loadRows(db, uid, opts);
  return buildState(meta, rows).S;
}
/**
 * 每分鐘巡提醒用（第 5 段 A5）：訓練紀錄只拿 fields 這幾格，資料庫挑好再給程式
 * 原版提醒判斷（nudge、queue、checkin-reminder、wrapped）只讀 d、start、routineId、routineIds、name、media；
 * 整份精簡內容讀進來在 Cloudflare 要 13～29 毫秒（5 年份），只拿這幾格省掉大部分解析
 * 讀到的訓練紀錄缺欄位，鎖成唯讀；只能拿來判斷，不能寫回（這支只給 ticks.js 用）
 * test/ticks.mjs 拿原版用完整資料算的結果比，少挑一格就會不同
 */
export const REMINDER_FIELDS = ['d', 'start', 'routineId', 'routineIds', 'name', 'media'];
export async function readForReminder(db, uid, fields = REMINDER_FIELDS) {
  // 每一格照原本的型別放回去（json_each 的 true／false 會變 1／0，物件、陣列要再包 json()）
  const pick = `(SELECT json_group_object(key, CASE type WHEN 'true' THEN json('true') WHEN 'false' THEN json('false') WHEN 'null' THEN json('null')
                  WHEN 'object' THEN json(value) WHEN 'array' THEN json(value) ELSE value END)
                FROM json_each(r.lite) WHERE key IN (SELECT value FROM json_each(?2)))`;
  const [m, rs, ws] = await db.batch([
    db.prepare('SELECT keys FROM docs WHERE user_id = ?').bind(uid),
    // 訓練紀錄以外的列照常讀；同步記帳的 edited、deleted 不讀（每筆紀錄一項、會一直變大，原版判斷程式完全沒用到）
    // 「p < 或 p >」不寫「p <>」：前者兩段直接跳過全部訓練列，後者把訓練列也翻過再丟（5 年份每次多翻 780 列）；+gone 同 docs.js indexQ
    db.prepare(`SELECT p, k, h, NULL AS lite, data FROM doc_rows WHERE user_id = ?1 AND +gone = 0 AND (p < 'workouts' OR p > 'workouts') AND NOT (p = '${ORDER}' AND k = 'workouts')
                  AND NOT (p = '${TOP}' AND k IN ('edited', 'deleted'))`).bind(uid),
    // 訓練紀錄：照順序列的順序，在資料庫裡串成一整串（程式只解析一次，不用一筆一筆拼）
    // CROSS JOIN：強制照順序逐筆用主鍵拿。寫逗號或 JOIN 時 D1 沒資料統計，每一筆都把全部訓練翻一遍（12-04 實測 5 年份一次 61.8 萬列）
    db.prepare(
      `SELECT json_group_array(json(CASE WHEN r.lite IS NOT NULL THEN ${pick} ELSE r.data END)) AS list, COUNT(*) AS n,
              (SELECT json_array_length(data) FROM doc_rows WHERE user_id = ?1 AND p = '${ORDER}' AND k = 'workouts' AND gone = 0) AS want
         FROM (SELECT r.lite, r.data FROM doc_rows o0 CROSS JOIN json_each(o0.data) o
                 CROSS JOIN doc_rows r ON r.user_id = ?1 AND r.p = 'workouts' AND r.k = o.value AND r.gone = 0
                WHERE o0.user_id = ?1 AND o0.p = '${ORDER}' AND o0.k = 'workouts' AND o0.gone = 0
                ORDER BY o.key) r`).bind(uid, JSON.stringify(fields)),
  ]);
  if (!m.results[0]) return null;
  const keys = JSON.parse(m.results[0].keys);
  const w = ws.results[0];
  // 訓練紀錄沒辦法一筆一列存（有兩筆編號相同、或混了不是物件的項目，sync-rows.js splittable）時，
  // 整份放在最上層那一列（上面那句已經讀到）：沒有順序列就照一般欄位拼回去
  const whole = w.want === null;
  const S = buildState({ keys: keys.filter(k => (whole || k !== 'workouts') && k !== 'edited' && k !== 'deleted') }, rs.results).S;
  if (keys.includes('workouts') && !whole) {
    // 順序列裡有、資料列找不到：原版拼的時候會丟錯（這個人這一分鐘跳過），這裡一樣
    if (w.want !== null && w.n !== w.want) throw new Error(`missing row workouts (${w.n}/${w.want})`);
    S.workouts = JSON.parse(w.list);
    if (Array.isArray(S.workouts)) for (const x of S.workouts) freeze(x);
  }
  return S;
}
/** 家人詳細頁：先讀最近 245 天，再補這一頁會列出的紀錄 */
export async function readDetail(db, uid, { today, before = null, limit = 20 } = {}) {
  const fullSince = fullSinceOf(today);
  const first = await readFor(db, uid, { fullSince });
  if (!first) return null;
  // 這一頁的紀錄第一次就讀到完整內容（通常是最近的，都在 245 天內）就不用再讀一次
  const keys = missingKeys(first, { before, limit });
  return keys.length ? readFor(db, uid, { fullSince, fullKeys: keys }) : first;
}

/**
 * 原版 writeStateAs：替別人改資料。fn(S, t) 改 S；skipIf(結果) 為真就不寫。
 * 改完算差異交給 commitDelta（跟手機上傳同一條合併），再用第 2 段的 writeDoc 寫（讀到的版本還在才寫）。
 * 這幾種情況整個重來（最多 4 次）：精簡內容的紀錄被換掉（改讀完整）、中間有手機上傳（衝突）
 */
// extra(result, wid)：跟家人資料同一批寫的句子（教練改資料的可復原紀錄、分享紀錄），資料沒寫成它們也不寫
export async function writeAs(db, uid, fn, { skipIf = null, fullKeys = [], extra = null } = {}) {
  let keys = fullKeys.map(String);
  for (let i = 0; ; i++) {
    const last = i >= 3;
    const { meta, rows } = await loadRows(db, uid, { fullSince: null, fullKeys: keys });
    if (!meta) throw new OrgError(409, 'not-synced', 'they have not synced this profile with the server yet');
    const { S, orig, lites } = buildState(meta, rows);
    const t = Math.max(Date.now(), highestOf(rows) + 1);
    const result = fn(S, t);
    if (skipIf && skipIf(result)) return result;
    stampAsServer(S, t);
    let delta;
    try { delta = deltaOf(S, orig, lites); }
    catch (e) { if (e instanceof LiteReplaced && !last) { keys = [...keys, ...e.keys]; continue; } throw e; }
    let r;
    try { r = await commitDelta(docStore(db, uid), { baseRev: meta.rev, baseWid: meta.wid, stamped: true, ...delta }, { now: t, newWid: crypto.randomBytes(8).toString('hex') }); }
    catch (e) { if (e instanceof SyncError && e.status === 409 && !last) continue; throw e; }
    if (await writeDoc(db, uid, r.base, r.writes, Date.now(), extra && (wid => extra(result, wid)))) return result;
    if (last) throw new OrgError(409, 'busy', 'their profile changed meanwhile, try again');
  }
}
