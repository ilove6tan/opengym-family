// 等價測試（改動單 A1）：同一批上傳，原版「整份合併」和新版「逐筆合併」存下的資料要逐字相同。
// 標準答案：原版 api/server.js 的 PUT /api/data → commitState，照抄成下面的 refPut（只走新版 App 那條路，D17）。
// 防什麼：逐筆合併漏掉某個情況（刪了又加回、重設、每月挑戰、壞資料過濾、欄位順序…）→ 存下的資料跟原版不同。
// 抓不到什麼：手機端怎麼產生差異（那是 two-phones 測試的事）。
// 用法：node test/equiv.mjs [回合數，預設 400] [亂數種子]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stampPut } from '../../../api/sync-stamps.js';
import { docToRows, diffRows, rowsToText, rowId, hashText, TOP, ORDER } from '../../shared/sync-rows.js';
import { commitDelta, SyncError, WID_KEEP } from '../src/sync/commit.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUNDS = Number(process.argv[2]) || 400;
let seed = Number(process.argv[3]) || 20261203;
const rnd = () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = a => a[Math.floor(rnd() * a.length)];
const chance = p => rnd() < p;
const clone = v => JSON.parse(JSON.stringify(v));

// ── 原版（照抄 server.js，只留 stamped 那條路）──
const record = x => !!x && typeof x === 'object' && !Array.isArray(x);
const records = v => (Array.isArray(v) ? v.filter(record) : []);
function refPut(curText, body, { wid, now }) {
  if (!body.state || typeof body.state !== 'object') return { status: 400, body: { error: 'state required' } };
  if (!Array.isArray(body.state) && !Object.keys(body.state).some(k => k !== '_rev' && k !== '_ts')) return { status: 400, body: { error: 'state required' } };
  const list = v => v == null || Array.isArray(v);
  if (Array.isArray(body.state) || !list(body.state.workouts) || !list(body.state.routines)) return { status: 400, body: { error: 'invalid state' } };
  for (const k of ['workouts', 'routines']) if (Array.isArray(body.state[k])) body.state[k] = records(body.state[k]);
  const cur = curText ? JSON.parse(curText) : null;
  const curRev = cur?._rev || 0;
  if ((body.baseRev != null && body.baseRev !== curRev) || (body.baseRev != null && typeof body.baseWid === 'string' && cur?._wid && body.baseWid !== cur._wid)) {
    return { status: 409, body: { error: 'conflict', rev: curRev } };
  }
  // commitState
  const state = body.state;
  delete state.active;
  const storedReset = Number(cur?.resetAt) || 0;
  if (storedReset > (Number(state.resetAt) || 0)) {
    state.resetAt = cur.resetAt;
    if (cur.resetIds && typeof cur.resetIds === 'object') state.resetIds = cur.resetIds;
    else delete state.resetIds;
  }
  stampPut(cur, state, { overRead: body.baseRev != null && body.baseRev === curRev, stamped: true, now, report: {} });
  state._rev = curRev + 1;
  state._wids = [...(Array.isArray(cur?._wids) ? cur._wids : []), ...(cur?._wid ? [cur._wid] : [])].filter(x => typeof x === 'string').slice(-WID_KEEP);
  state._wid = wid;
  // 原版 forClient：_unstamped、_prior 不回給手機
  const { _unstamped, _prior, ...client } = state;
  return { status: 200, body: { ok: true, ts: state._ts || null, rev: curRev + 1, wid }, stored: JSON.stringify(state), text: JSON.stringify(client) };
}

// ── 新版用的記憶體資料庫（介面同 D1 版）──
class MemStore {
  constructor() { this.meta_ = null; this.rows_ = new Map(); }
  async meta() { return this.meta_ && { ...this.meta_ }; }
  async load(ids) { return { meta: await this.meta(), index: await this.index(), rows: await this.rows(ids) }; }
  async index() { return new Set([...this.rows_.values()].filter(r => r.p === TOP || r.p === ORDER).map(r => rowId(r.p, r.k))); }
  async rows(ids) { const m = new Map(); for (const id of ids) { const r = this.rows_.get(id); if (r) m.set(id, { text: r.text, h: r.h, stamp: r.stamp }); } return m; }
  async listKeys(f) { return [...this.rows_.values()].filter(r => r.p === f).map(r => r.k); }
  async maxStamp(ex) { let m = 0; for (const [id, r] of this.rows_) if (!ex.has(id) && r.stamp > m) m = r.stamp; return m; }
  apply(w) {
    this.meta_ = { ...w.meta };
    for (const r of w.rows) { const id = rowId(r.p, r.k); if (r.text === null) this.rows_.delete(id); else this.rows_.set(id, { p: r.p, k: r.k, text: r.text, h: r.h, stamp: r.stamp }); }
  }
  text() { return this.meta_ ? rowsToText(this.meta_.keys, (p, k) => this.rows_.get(rowId(p, k))?.text) : null; }
  mirror() { return { keys: this.meta_ ? [...this.meta_.keys] : [], rows: new Map([...this.rows_].map(([id, r]) => [id, { p: r.p, k: r.k, text: r.text }])) }; }
}

// ── 隨機的手機改動（模仿 App 會做的事，也故意放一些怪資料）──
const base = JSON.parse(fs.readFileSync(path.join(HERE, '../../baseline/fixtures/charlie_after_first_workout.json'), 'utf8')).state;
let uid = 0;
const newId = p => p + (++uid).toString(36) + Math.floor(rnd() * 1e6).toString(36);
const LISTS = ['workouts', 'routines', 'customEx', 'bodyweight', 'favEx', 'gymCards', 'equipProfiles', 'measurements'];
const keyOf = (f, x) => (f === 'workouts' ? (x?.id != null ? x.id : `${x?.d}|${x?.start}`) : f === 'bodyweight' || f === 'measurements' ? x?.d : f === 'favEx' ? x : x?.id);
const timeOf = (f, x) => (f === 'workouts' ? (Number(x?._ts) || Number(x?.end) || Number(x?.start) || 0) : f === 'bodyweight' || f === 'measurements' ? (Number(x?.t) || 0) : (Number(x?._ts) || 0));
const graveyard = [];   // 刪掉的項目（之後拿來「加回來」）
function newEntry(f, now) {
  const d = `2026-${String(1 + Math.floor(rnd() * 12)).padStart(2, '0')}-${String(1 + Math.floor(rnd() * 28)).padStart(2, '0')}`;
  if (f === 'workouts') {
    const w0 = base.workouts[0];
    const w = { ...clone(w0), id: newId('w'), d, start: now - 3600000, end: now };
    if (chance(0.5)) w._ts = now;
    if (chance(0.1)) delete w.id;
    return w;
  }
  if (f === 'bodyweight' || f === 'measurements') return { d, w: 60 + Math.floor(rnd() * 20), t: now - Math.floor(rnd() * 1e6) };
  if (f === 'favEx') return pick(['0043', '0025', '2330', '0586', '0101', String(Math.floor(rnd() * 3000))]);
  return { id: newId(f[0]), name: 'x' + Math.floor(rnd() * 100), _ts: now, ...(chance(0.3) ? { _f: { name: now } } : {}) };
}
function mutate(S, now, server) {
  const ops = 1 + Math.floor(rnd() * 4);
  for (let i = 0; i < ops; i++) {
    const op = Math.floor(rnd() * 26);
    const f = pick(LISTS);
    const L = Array.isArray(S[f]) ? S[f] : null;
    S.deleted = record(S.deleted) ? S.deleted : {};
    S.edited = record(S.edited) ? S.edited : {};
    switch (op) {
      case 0: case 1: { // 新增一筆
        const x = newEntry(f, now);
        S[f] = [...(L || []), x];
        if (chance(0.5)) S.edited[`${f}:${keyOf(f, x)}`] = now;
        break; }
      case 2: case 3: { // 改一筆
        if (!L?.length) break;
        const j = Math.floor(rnd() * L.length), x = L[j];
        if (!record(x)) break;
        const y = clone(x);
        if (f === 'workouts' && y.entries?.[0]?.sets?.[0]) y.entries[0].sets[0].w = Math.floor(rnd() * 100);
        else y.name = 'n' + Math.floor(rnd() * 1e4);
        if (chance(0.7)) { y._ts = now; y._f = { ...(record(y._f) ? y._f : {}), [f === 'workouts' ? 'entries' : 'name']: now }; }
        L[j] = y;
        break; }
      case 4: case 5: { // 刪一筆（大多會記刪除時間）
        if (!L?.length) break;
        const j = Math.floor(rnd() * L.length), x = L[j];
        L.splice(j, 1);
        if (x != null) { graveyard.push([f, clone(x)]); if (chance(0.85)) { S.deleted[f] = { ...(record(S.deleted[f]) ? S.deleted[f] : {}), [String(keyOf(f, x))]: chance(0.8) ? now : timeOf(f, x) - 5 }; } }
        break; }
      case 6: { // 把刪掉的加回來（刪除紀錄還在：要被標成「加回來」）
        if (!graveyard.length) break;
        const [g, x] = pick(graveyard);
        S[g] = [...(Array.isArray(S[g]) ? S[g] : []), clone(x)];
        break; }
      case 7: { // 只加刪除紀錄、項目還在（刪除紀錄有變、項目沒變的情況）
        if (!L?.length) break;
        const x = pick(L);
        if (x == null) break;
        S.deleted[f] = { ...(record(S.deleted[f]) ? S.deleted[f] : {}), [String(keyOf(f, x))]: pick([now, timeOf(f, x), timeOf(f, x) + 1, timeOf(f, x) - 1, -now]) };
        break; }
      case 8: { // 改設定
        const k = pick(['theme', 'unit', 'sound', 'gifSize', 'newSetting' + Math.floor(rnd() * 5), 'week', 'hints']);
        S[k] = pick([true, false, 'dark', 3, { a: Math.floor(rnd() * 9) }, null]);
        if (chance(0.7)) S.edited[k] = now;
        break; }
      case 9: { // 拿掉一個欄位
        const k = pick(Object.keys(S));
        if (k !== '_rev' && k !== '_wid') delete S[k];
        break; }
      case 10: { // 排序
        if (L && L.length > 1) { const a = L.splice(Math.floor(rnd() * L.length), 1)[0]; L.splice(Math.floor(rnd() * L.length), 0, a); if (f === 'routines' && chance(0.5)) S.edited.routineOrder = now; }
        break; }
      case 11: { // 每月挑戰
        const m = `2026-${pick(['10', '11', '12'])}`;
        S.challenges = record(S.challenges) ? S.challenges : {};
        S.challenges[m] = { picked: [{ id: pick(['squat-100', 'run-5k', 'pushups']), n: 100 }, { id: 'plank-10', n: 10 }].slice(0, 1 + Math.floor(rnd() * 2)), done: chance(0.5) ? ['plank-10'] : [], at: chance(0.5) ? now : now - 1e6 };
        break; }
      case 12: { // 重設（清空、resetAt 往後）
        if (!chance(0.25)) break;
        for (const g of LISTS) if (Array.isArray(S[g])) S[g] = [];
        S.resetAt = now; S.resetIds = chance(0.5) ? { workouts: ['a', 'b'] } : null;
        S.deleted = {}; S.edited = {};
        break; }
      case 13: { // 手機帶的重設時間比伺服器舊（或沒帶）
        if (chance(0.5)) delete S.resetAt; else S.resetAt = 5;
        if (chance(0.5)) delete S.resetIds;
        break; }
      case 14: { // 手機沒拿到伺服器合併過的刪除、修改紀錄（原版手機上傳後不讀回）
        for (const g of Object.keys(S.deleted)) if (record(S.deleted[g])) for (const k of Object.keys(S.deleted[g])) if (chance(0.3)) delete S.deleted[g][k];
        for (const k of Object.keys(S.edited)) if (chance(0.3)) delete S.edited[k];
        if (chance(0.2)) S.edited._wid = 'x';
        if (chance(0.2)) S.edited._wids = 'y';
        break; }
      case 15: S.active = { started: now, entries: [] }; break;
      case 16: S._unstamped = { fp: 'x' }; S._prior = { a: ['1'] }; break;
      case 17: { // 壞項目（null、數字）→ 原版過濾掉，也讓清單沒辦法拆
        const g = pick(['workouts', 'routines', 'bodyweight', 'favEx']);
        S[g] = [...(Array.isArray(S[g]) ? S[g] : []), pick([null, 5, 'x', [1]])];
        break; }
      case 18: { // 未來的時間戳（影響 t）
        if (!L?.length) break;
        const x = L[Math.floor(rnd() * L.length)];
        if (record(x)) { x._ts = now + 1e9; x._f = { name: now + 2e9 }; }
        break; }
      case 19: S.unitSet = { at: now + Math.floor(rnd() * 1e9), convert: chance(0.5) }; break;
      case 20: S.coach = { chat: [{ id: newId('c'), at: now }], log: [] }; break;
      case 21: { // 重複的鍵（同一天兩筆體重、同一個收藏）
        const g = pick(['bodyweight', 'favEx', 'workouts']);
        const M = Array.isArray(S[g]) ? S[g] : [];
        if (M.length) S[g] = [...M, clone(M[Math.floor(rnd() * M.length)])];
        break; }
      case 22: { // 整個清單拿掉或變空
        if (chance(0.5)) delete S[f]; else S[f] = [];
        break; }
      case 23: { if (chance(0.3)) S.workouts = pick([5, 'x', { a: 1 }]); break; }   // 原版回 invalid state
      case 24: { // 刪除紀錄裡「加回來」的負數、跟項目同時間
        if (!L?.length) break;
        const x = pick(L);
        if (x == null) break;
        S.deleted[f] = { ...(record(S.deleted[f]) ? S.deleted[f] : {}), [String(keyOf(f, x))]: -timeOf(f, x) };
        break; }
      case 25: S._ts = chance(0.9) ? now : undefined; break;
    }
  }
  if (chance(0.95)) S._ts = now;
  return S;
}

// ── 主迴圈 ──
let ok = 0, statusSame = 0, writesTotal = 0, held = 0;
const fails = [];
const t0 = Date.now();
for (let round = 0; round < ROUNDS; round++) {
  graveyard.length = 0;
  let refText = null;
  const mem = new MemStore();
  let now = 1796000000000 + round * 1e7;
  const steps = 6 + Math.floor(rnd() * 12);
  for (let step = 0; step < steps; step++) {
    now += 1000 + Math.floor(rnd() * 1e6);
    if (chance(0.03)) now -= 5e6;   // 時鐘往回跳
    const serverDoc = refText ? JSON.parse(mem.text()) : clone({ ...base, workouts: base.workouts.slice(0, 3) });
    const next = mutate(clone(serverDoc), now, serverDoc);
    const wid = 'w' + round + '_' + step;
    const meta = await mem.meta();
    const baseRev = meta?.rev || 0;
    const ref = refPut(refText, { state: clone(next), baseRev, baseWid: meta?.wid, stamped: true }, { wid, now });
    // 新版：手機拿現在的資料跟「上次對過的版本」比
    const mirror = mem.mirror();
    const nextRows = docToRows(clone(next));
    const delta = diffRows(mirror, nextRows);
    let mine;
    try {
      mine = await commitDelta(mem, { baseRev, baseWid: meta?.wid, stamped: true, ...delta }, { now, newWid: wid });
    } catch (e) {
      if (!(e instanceof SyncError)) throw e;
      mine = { status: e.status, body: e.body };
    }
    const where = `回合 ${round} 第 ${step} 步`;
    const myStatus = mine.status || 200;
    if (myStatus !== ref.status || (ref.status !== 200 && mine.body.error !== ref.body.error)) {
      fails.push(`${where}：狀態不同 原版 ${ref.status} ${ref.body.error || ''}／新版 ${myStatus} ${mine.body.error || ''} ${mine.body.code || ''}`);
      break;
    }
    statusSame++;
    if (ref.status !== 200) continue;
    mem.apply(mine.writes);
    writesTotal += mine.writes.rows.length;
    const { sync, ...myBody } = mine.body;
    const myText = mem.text();
    if (myText !== ref.text) {
      let i = 0; while (myText[i] === ref.text[i]) i++;
      if (process.env.DEBUG) { const pick2 = t => { const o = t ? JSON.parse(t) : {}; return JSON.stringify({ favEx: o.favEx, del: o.deleted, resetAt: o.resetAt }); }; console.log('前', pick2(refText), '\n手機', JSON.stringify({ favEx: next.favEx, del: next.deleted, resetAt: next.resetAt }), '\n原版後', pick2(ref.stored)); }
      fails.push(`${where}：存下的資料不同，第 ${i} 字\n  原版 …${ref.text.slice(Math.max(0, i - 80), i + 80)}\n  新版 …${myText.slice(Math.max(0, i - 80), i + 80)}`);
      break;
    }
    if (JSON.stringify(myBody) !== JSON.stringify(ref.body)) { fails.push(`${where}：回應不同 ${JSON.stringify(ref.body)} / ${JSON.stringify(myBody)}`); break; }
    // 手機套上伺服器回的修正後，「上次對過的版本」要跟伺服器存的一模一樣
    const after = { keys: sync.keys || nextRows.keys, rows: new Map(nextRows.rows) };
    for (const [p, k, text] of sync.rows) { if (text === null) after.rows.delete(rowId(p, k)); else after.rows.set(rowId(p, k), { p, k, text }); }
    const srv = mem.mirror();
    const same = after.keys.join('\u0001') === srv.keys.join('\u0001') && after.rows.size === srv.rows.size && [...srv.rows].every(([id, r]) => after.rows.get(id)?.text === r.text);
    if (!same) { fails.push(`${where}：手機的「上次對過的版本」跟伺服器對不上`); break; }
    if (/"workouts":\{[^}]*":-/.test(ref.text)) held++;
    refText = ref.stored;
    ok++;
  }
  if (fails.length) break;
}
console.log(`等價測試：${ROUNDS} 回合、${statusSame} 次上傳（成功寫入 ${ok} 次、擋下 ${statusSame - ok} 次），平均每次寫 ${(writesTotal / Math.max(ok, 1)).toFixed(1)} 列，${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
if (fails.length) { console.log('不同：\n' + fails.join('\n')); process.exit(1); }
console.log('全部逐字相同');
