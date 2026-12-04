// 兩支手機測試（改動單 A2、A7）：同一串操作（兩支手機輪流改、離線改、上傳、下載、衝突合併），
// 同時跑「原版：整份上傳整份合併」和「新版：手機轉接器（sync-mirror-core）＋逐筆伺服器」，
// 每一步比對伺服器存的資料、兩支手機手上的資料，要逐字相同。手機合併用原版前端的 mergeStates。
// 另外故意製造：手機存到一半被關掉（上次對過的版本是舊的）、下載分頁途中另一支手機上傳、
// 手機的上次對過的版本被弄壞（A7：要被伺服器擋下、整份重抓，最後資料不錯）。
// 防什麼：轉接器把差異算錯、補到最新時漏列、衝突時交給原版的資料跟原版伺服器回的不一樣。
// 抓不到什麼：D1 的 SQL（compare.mjs 用真的 wrangler dev 測）、瀏覽器 IndexedDB。
// 用法：node test/two-phones.mjs [回合數，預設 120] [亂數種子]
import { mergeStates } from '../../../frontend/src/lib/sync-merge.js';
import { createSync } from '../../../frontend/src/lib/sync-mirror-core.js';
import { rowsToText, rowId, TOP, ORDER } from '../../shared/sync-rows.js';
import { commitDelta, SyncError } from '../src/sync/commit.js';
import { setSeed, rnd, pick, chance, clone, refPut, base, graveyard, mutate } from './gen.mjs';
import { applyOps, OpError } from '../../../api/trainers/ops.js';
import { liteOf } from '../src/store/docs.js';
import { buildState, deltaOf, highestOf, stampAsServer, LiteReplaced } from '../src/trainer/member-doc.js';
import { refWriteAs, randomOps, seqRand, iso } from './trainer-ref.mjs';

const ROUNDS = Number(process.argv[2]) || 120;
setSeed(Number(process.argv[3]) || 4242);
const PAGE = 7;   // 分頁故意設小，逼出多頁的情況

let clock = 1796000000000;
const realNow = Date.now;
Date.now = () => clock;   // 原版合併程式可能看時間，兩套用同一個鐘

// ── 新版伺服器（記憶體版，留著每列的版本和刪除紀錄，照 routes/data.js 的邏輯）──
class RevStore {
  constructor() { this.m = null; this.rows = new Map(); }
  live(id) { const r = this.rows.get(id); return r && !r.gone ? r : null; }
  async load(ids) { return { meta: await this.meta(), index: await this.index(), rows: await this.rowsOf(ids) }; }
  async meta() { return this.m && { ...this.m, keys: [...this.m.keys] }; }
  async index() { return new Set([...this.rows].filter(([, r]) => !r.gone && (r.p === TOP || r.p === ORDER)).map(([id]) => id)); }
  async rowsOf(ids) { const out = new Map(); for (const id of ids) { const r = this.live(id); if (r) out.set(id, { text: r.text, h: r.h, stamp: r.stamp }); } return out; }
  async listKeys(f) { return [...this.rows.values()].filter(r => !r.gone && r.p === f).map(r => r.k); }
  async maxStamp(ex) { let x = 0; for (const [id, r] of this.rows) if (!r.gone && !ex.has(id) && r.stamp > x) x = r.stamp; return x; }
  apply(w) {
    this.m = { ...w.meta };
    for (const r of w.rows) this.rows.set(rowId(r.p, r.k), { p: r.p, k: r.k, rev: w.meta.rev, gone: r.text === null, text: r.text, h: r.h, stamp: r.stamp });
  }
  text() { return this.m ? rowsToText(this.m.keys, (p, k) => this.live(rowId(p, k))?.text) : null; }
}
const storeApi = store => ({ ...store, rows: ids => store.rowsOf(ids), load: ids => store.load(ids), meta: () => store.meta(), index: () => store.index(), listKeys: f => store.listKeys(f), maxStamp: ex => store.maxStamp(ex) });
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const httpError = (status, data) => Object.assign(new Error(data.error || 'HTTP ' + status), { status, data });

function makeServer() {
  const store = new RevStore();
  let wids = 0, midPage = null, beforePut = null;
  return {
    store,
    setMidPage(fn) { midPage = fn; },
    setBeforePut(fn) { beforePut = fn; },
    async api(path, opts = {}) {
      const [p, qs] = path.split('?');
      const q = new URLSearchParams(qs || '');
      const method = (opts.method || 'GET').toUpperCase();
      if (method === 'GET' && p === '/api/data/rev') return { rev: store.m?.rev || 0, ...(store.m?.wid ? { wid: store.m.wid } : {}) };
      if (method === 'GET' && p === '/api/data/changes') {
        if (q.get('after') && midPage) { const f = midPage; midPage = null; await f(); }
        const m = store.m;
        if (!m) return { rev: 0, full: true, keys: [], rows: [] };
        let since = Number(q.get('since') || 0);
        const wid = q.get('wid') || '';
        if (since > m.rev) since = 0;
        if (since > 0 && wid !== m.wid) {
          const w = store.live(rowId(TOP, '_wids'));
          if (!(w && JSON.parse(w.text).includes(wid))) since = 0;
        }
        const upto = Math.min(q.get('upto') != null ? Number(q.get('upto')) : m.rev, m.rev);
        const after = q.get('after') ? JSON.parse(q.get('after')) : [since, '', ''];
        const sel = [...store.rows.values()].filter(r => r.rev > since && r.rev <= upto && (since > 0 || !r.gone))
          .filter(r => (cmp(r.rev, after[0]) || cmp(r.p, after[1]) || cmp(r.k, after[2])) > 0)   // 同 SQL 的 (rev, p, k) > after
          .sort((a, b) => cmp(a.rev, b.rev) || cmp(a.p, b.p) || cmp(a.k, b.k));
        const page = sel.slice(0, PAGE), more = sel.length > PAGE;
        return { rev: m.rev, wid: m.wid, sig: m.sig, since, upto, ...(since === 0 ? { full: true } : {}), keys: [...m.keys], ...(more ? { next: [page.at(-1).rev, page.at(-1).p, page.at(-1).k] } : {}), rows: page.map(r => [r.p, r.k, r.gone ? null : r.text]) };
      }
      if (method === 'PUT' && p === '/api/data') {
        if (beforePut) { const f = beforePut; beforePut = null; await f(); }
        const body = JSON.parse(opts.body);
        try {
          const r = await commitDelta(storeApi(store), body, { now: clock, newWid: 'wid' + (wids + 1) });
          store.apply(r.writes);
          wids++;   // 跟原版一樣只有寫入成功才用掉一個編號
          return JSON.parse(JSON.stringify(r.body));
        } catch (e) {
          if (e instanceof SyncError) throw httpError(e.status, e.body);
          throw e;
        }
      }
      throw new Error('test router: ' + method + ' ' + path);
    },
    // 第 4 段 A3：伺服器替家人寫入教練的修改（照 member-doc.js writeAs：訓練紀錄只讀精簡，要改的那幾筆讀完整）
    async writeAs(fn, fullKeys = []) {
      for (let keys = fullKeys.map(String), i = 0; ; i++) {
        const meta = await store.meta();
        const rows = [...store.rows.values()].filter(r => !r.gone).map(r => {
          const [, lite] = liteOf({ p: r.p, text: r.text });
          return { p: r.p, k: r.k, h: r.h, stamp: r.stamp, lite, data: r.p === 'workouts' && lite !== null && !keys.includes(r.k) ? null : r.text };
        });
        const { S, orig, lites } = buildState(meta, rows);
        const t = Math.max(clock, highestOf(rows) + 1);
        fn(S, t);
        stampAsServer(S, t);
        let delta;
        try { delta = deltaOf(S, orig, lites); } catch (e) { if (e instanceof LiteReplaced && i < 3) { keys = [...keys, ...e.keys]; continue; } throw e; }
        const r = await commitDelta(storeApi(store), { baseRev: meta.rev, baseWid: meta.wid, stamped: true, ...delta }, { now: t, newWid: 'wid' + (wids + 1) });
        store.apply(r.writes);
        wids++;
        return;
      }
    },
  };
}

// ── 原版伺服器（記憶體版）──
function makeRefServer() {
  let stored = null, wids = 0;
  return {
    text: () => (stored ? JSON.stringify((({ _unstamped, _prior, ...c }) => c)(JSON.parse(stored))) : null),
    async api(path, opts = {}) {
      const method = (opts.method || 'GET').toUpperCase();
      if (method === 'GET' && path === '/api/data') {
        if (!stored) return { state: null, rev: 0 };
        const { _unstamped, _prior, ...c } = JSON.parse(stored);
        return { state: c, rev: c._rev || 0 };
      }
      if (method === 'PUT' && path === '/api/data') {
        const body = JSON.parse(opts.body);
        const r = refPut(stored, body, { wid: 'wid' + (wids + 1), now: clock });
        if (r.status === 409) {
          const { _unstamped, _prior, ...c } = JSON.parse(stored);
          throw httpError(409, { error: 'conflict', rev: c._rev || 0, state: c });
        }
        if (r.status !== 200) throw httpError(r.status, r.body);
        wids++;
        stored = r.stored;
        return r.body;
      }
      throw new Error('ref router: ' + path);
    },
    // 原版 writeStateAs
    state: () => (stored ? JSON.parse(stored) : null),
    writeAs(fn) { stored = refWriteAs(stored, fn, { wid: 'wid' + (wids + 1), now: clock }).text; wids++; },
  };
}

// 壞項目（null、非物件）是給伺服器過濾測的；App 手上不會有，跟原版 records() 一樣只留物件
const objs = v => (Array.isArray(v) ? v.filter(x => x && typeof x === 'object' && !Array.isArray(x)) : []);
const appShape = S => ({ ...S, workouts: objs(S.workouts), ...(S.routines !== undefined ? { routines: objs(S.routines) } : {}) });

// ── 手機（照原版 useStore 的上傳、下載、衝突步驟，簡化：不管畫面、帳號切換）──
class Phone {
  constructor(name, transport) { this.name = name; this.t = transport; this.S = null; this.base = null; this.dirty = false; }
  // App 手上的資料一定套過預設值（useStore 的 DEF），訓練清單一定是陣列；隨機改動可能拿掉它，這裡照 App 補回
  edit() { this.S = appShape(mutate(clone(this.S || { ...clone(base), workouts: base.workouts.slice(0, 2) }), clock, null)); this.dirty = true; }
  async push(attempt = 0) {
    if (!this.S) return 'nothing';
    const body = { state: clone(this.S), stamped: true, ...(this.base ? { baseRev: this.base.rev, ...(this.base.wid ? { baseWid: this.base.wid } : {}) } : {}) };
    try {
      const r = await this.t('/api/data', { method: 'PUT', body: JSON.stringify(body) });
      this.base = { rev: r.rev, wid: r.wid };
      this.dirty = false;
      return 'ok';
    } catch (e) {
      if (e.status === 409 && e.data && attempt < 2) {
        this.S = mergeStates(this.S, e.data.state);
        this.base = { rev: e.data.rev || 0, wid: e.data.state?._wid };
        return this.push(attempt + 1);
      }
      return 'fail ' + e.status + ' ' + (e.data?.error || e.message);
    }
  }
  // 匯入備份：原版 replaceState 後不帶版本號上傳，伺服器直接蓋過
  async importPush() {
    const body = { state: clone(this.S), stamped: true };
    try { const r = await this.t('/api/data', { method: 'PUT', body: JSON.stringify(body) }); this.base = { rev: r.rev, wid: r.wid }; this.dirty = false; return 'ok'; }
    catch (e) { return 'fail ' + e.status + ' ' + (e.data?.error || e.message); }
  }
  async pull() {
    const { state, rev } = await this.t('/api/data');
    if (this.base && rev === this.base.rev && (!state?._wid || state._wid === this.base.wid)) return this.dirty ? this.push() : 'same';
    if (!state) return this.S ? this.push() : 'empty';
    if (this.dirty && this.S) { this.S = mergeStates(this.S, state); this.base = { rev, wid: state._wid }; return this.push(); }
    this.S = clone(state); this.base = { rev, wid: state._wid };
    return 'adopted';
  }
}

// 記憶體版的「瀏覽器資料庫」：可以故意讓最後一次存檔沒存到（模擬存到一半被關掉）
function memStorage() {
  const d = new Map();
  let dropNext = false;
  return {
    read: async uid => (d.has(uid) ? clone(d.get(uid)) : null),
    write: async (uid, v) => { if (dropNext) { dropNext = false; return; } d.set(uid, clone(v)); },
    del: async uid => { d.delete(uid); },
    dropNextWrite() { dropNext = true; },
  };
}

// ── 主迴圈 ──
const t0 = realNow();
let trainerEdits = 0, trainerMid = 0, imports = 0, steps = 0, drifts = 0, staleRestarts = 0, midPages = 0, pagedFull = 0;
const fails = [];
for (let round = 0; round < ROUNDS && !fails.length; round++) {
  graveyard.length = 0;
  const ref = makeRefServer(), ours = makeServer();
  const st = { A: memStorage(), B: memStorage() };
  const sync = { A: createSync({ api: ours.api, storage: st.A }), B: createSync({ api: ours.api, storage: st.B }) };
  const uid = 'u1';
  const phones = {
    ref: { A: new Phone('A', ref.api), B: new Phone('B', ref.api) },
    ours: { A: new Phone('A', (p, o) => sync.A.syncApi(uid, p, o)), B: new Phone('B', (p, o) => sync.B.syncApi(uid, p, o)) },
  };
  const n = 10 + Math.floor(rnd() * 25);
  let skipFinal = false;
  for (let i = 0; i < n; i++) {
    clock += 1000 + Math.floor(rnd() * 5e5);
    const who = chance(0.5) ? 'A' : 'B', other = who === 'A' ? 'B' : 'A';
    const act = pick(['edit', 'edit', 'push', 'push', 'pull', 'pull', 'editpush', 'editpush', 'stale', 'midpage', 'import', 'trainer', i > 6 && chance(0.3) ? 'corrupt' : 'pull']);
    let resRef, resOurs;
    if (act === 'edit' || act === 'editpush') {
      // 同一個改動套到兩套的手機（先在原版產生，再把結果複製給新版，確保改動一樣）
      phones.ref[who].edit();
      phones.ours[who].S = clone(phones.ref[who].S); phones.ours[who].dirty = true;
    }
    if (act === 'push' || act === 'editpush') { resRef = await phones.ref[who].push(); resOurs = await phones.ours[who].push(); }
    if (act === 'pull') { resRef = await phones.ref[who].pull(); resOurs = await phones.ours[who].pull(); }
    if (act === 'stale') {
      // 新版：手機下一次存「上次對過的版本」沒存到，接著重開（從儲存讀回舊的）
      if (!phones.ref[who].S) continue;
      phones.ref[who].edit(); phones.ours[who].S = clone(phones.ref[who].S); phones.ours[who].dirty = true;
      resRef = await phones.ref[who].push();
      st[who].dropNextWrite();
      resOurs = await phones.ours[who].push();
      sync[who] = createSync({ api: ours.api, storage: st[who] });
      phones.ours[who].t = (p, o) => sync[who].syncApi(uid, p, o);
      staleRestarts++;
    }
    if (act === 'midpage') {
      // 新版：這支手機整份下載到一半，另一支手機剛好上傳；原版等同另一支先上傳、這支再下載
      if (!phones.ref[other].S) continue;
      phones.ref[other].edit(); phones.ours[other].S = clone(phones.ref[other].S); phones.ours[other].dirty = true;
      await phones.ref[other].push();
      resRef = await phones.ref[who].pull();
      const liveRows = [...ours.store.rows.values()].filter(r => !r.gone).length;
      await sync[who].forget(uid);   // 逼它整份下載
      if (liveRows <= PAGE + 2) {
        // 資料太少不會分頁：照原版順序（另一支先上傳、這支再下載）
        await phones.ours[other].push();
        resOurs = await phones.ours[who].pull();
      } else {
        let otherRes;
        ours.setMidPage(async () => { otherRes = await phones.ours[other].push(); midPages++; });
        resOurs = await phones.ours[who].pull();
        ours.setMidPage(null);
        if (otherRes === undefined) { fails.push(`回合 ${round} 第 ${i} 步：應該分頁卻沒分頁`); break; }
        pagedFull++;
      }
    }
    if (act === 'trainer') {
      // 第 4 段 A3：這支手機下載到一半，伺服器替家人寫入教練的修改；原版等同教練先改、這支手機再下載
      const S0 = ref.state();
      if (!S0 || !phones.ref[who].S) continue;
      const ops = randomOps(S0, iso(clock));
      if (!ops.length) continue;
      const seed = round * 1000 + i;
      const by = { kind: 'trainer', id: 'coachX', name: '教練' };
      const fn = (S, t) => { applyOps(S, ops, { by, t, rand: seqRand(seed) }); };
      const editKeys = ops.filter(o => o.op === 'workout.edit').map(o => o.id);
      let refErr = null;
      try { ref.writeAs(fn); } catch (e) { if (!(e instanceof OpError)) throw e; refErr = e.code; }
      resRef = await phones.ref[who].pull();
      await sync[who].forget(uid);   // 逼它整份下載，才會分頁
      const liveRows = [...ours.store.rows.values()].filter(r => !r.gone).length;
      let oursErr = null;
      const write = async () => { try { await ours.writeAs(fn, editKeys); } catch (e) { if (!(e instanceof OpError)) throw e; oursErr = e.code; } };
      if (liveRows <= PAGE + 2) { await write(); resOurs = await phones.ours[who].pull(); }
      else {
        let done = false;
        ours.setMidPage(async () => { await write(); done = true; trainerMid++; });
        resOurs = await phones.ours[who].pull();
        ours.setMidPage(null);
        if (!done) { fails.push(`回合 ${round} 第 ${i} 步：應該分頁卻沒分頁`); break; }
      }
      if (refErr !== oursErr) { fails.push(`回合 ${round} 第 ${i} 步：教練修改的錯誤不同 原版 ${refErr}／新版 ${oursErr}`); break; }
      trainerEdits++;
    }
    if (act === 'import') {
      // 這支手機匯入備份（改一筆後不帶版本號蓋過），送出前一刻另一支手機剛好上傳；原版：另一支先寫、這支再蓋過
      if (!phones.ref[who].S || !phones.ref[other].S) continue;
      phones.ref[who].edit(); phones.ours[who].S = clone(phones.ref[who].S);
      phones.ref[other].edit(); phones.ours[other].S = clone(phones.ref[other].S); phones.ours[other].dirty = true;
      await phones.ref[other].push();
      resRef = await phones.ref[who].importPush();
      ours.setBeforePut(async () => { await phones.ours[other].push(); });
      resOurs = await phones.ours[who].importPush();
      ours.setBeforePut(null);
      imports++;
    }
    if (act === 'corrupt') {
      // A7：新版手機的「上次對過的版本」被改壞，上傳要被擋下、整份重抓；原版不受影響
      const mir = sync[who]._mirror(uid);
      if (!mir || !phones.ref[who].S || !mir.rows.size) continue;
      const ids = [...mir.rows.keys()].filter(id => !id.startsWith(TOP + '\u0000_'));
      if (!ids.length) continue;
      const id = pick(ids);
      mir.rows.set(id, { ...mir.rows.get(id), text: JSON.stringify({ broken: true }) });
      // 這支手機改一筆、上傳：兩套最後存下的資料要一樣（新版多一次衝突合併，合併的是同一份所以不影響）
      phones.ref[who].edit(); phones.ours[who].S = clone(phones.ref[who].S); phones.ours[who].dirty = true;
      resRef = await phones.ref[who].push();
      resOurs = await phones.ours[who].push();
      drifts++;
      // 新版多做了一次衝突合併（原版合併會重排欄位順序），所以這一步比「內容」不比順序，比完結束這一回合
      const canon = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(kk => [kk, x[kk]])) : x));
      const strip = t => { const o = JSON.parse(t); delete o._rev; delete o._wid; delete o._wids; return canon(o); };
      const okA7 = resRef === resOurs && strip(ref.text()) === strip(ours.store.text());
      const mirA = sync[who]._mirror(uid);
      const mirOk = mirA && mirA.rev === ours.store.m.rev && rowsToText(mirA.keys, (pp, kk) => mirA.rows.get(rowId(pp, kk))?.text) === ours.store.text();
      if (!okA7) {
        const x = strip(ref.text()), y = strip(ours.store.text()); let q = 0; while (x[q] === y[q]) q++;
        fails.push(`回合 ${round} 第 ${i} 步（${who} corrupt）：弄壞後上傳，內容跟原版不同（${resRef}／${resOurs}）\n  原版 …${x.slice(Math.max(0, q - 120), q + 120)}\n  新版 …${y.slice(Math.max(0, q - 120), q + 120)}`);
      }
      else if (!mirOk) {
        const mt = mirA ? rowsToText(mirA.keys, (pp, kk) => mirA.rows.get(rowId(pp, kk))?.text) : '';
        const st2 = ours.store.text(); let q = 0; while (mt[q] === st2[q]) q++;
        fails.push(`回合 ${round} 第 ${i} 步（${who} corrupt）：重抓後上次對過的版本還是不對（手機 rev ${mirA?.rev}、伺服器 ${ours.store.m.rev}、結果 ${resOurs}）\n  手機 …${mt.slice(Math.max(0, q - 80), q + 80)}\n  伺服器 …${st2.slice(Math.max(0, q - 80), q + 80)}`);
      }
      steps++;
      skipFinal = true;
      break;
    }
    steps++;
    const where = `回合 ${round} 第 ${i} 步（${who} ${act}）`;
    if (resRef !== resOurs) { fails.push(`${where}：結果不同 原版 ${resRef}／新版 ${resOurs}`); break; }
    const a = ref.text(), b = ours.store.text();
    if (a !== b) {
      let k = 0; while (a?.[k] === b?.[k]) k++;
      fails.push(`${where}：伺服器資料不同，第 ${k} 字\n  原版 …${a?.slice(Math.max(0, k - 100), k + 100)}\n  新版 …${b?.slice(Math.max(0, k - 100), k + 100)}`);
      break;
    }
    for (const p of ['A', 'B']) {
      if (act === 'corrupt' && p === who) continue;
      if (JSON.stringify(phones.ref[p].S) !== JSON.stringify(phones.ours[p].S)) { fails.push(`${where}：手機 ${p} 的資料不同`); break; }
      if (JSON.stringify(phones.ref[p].base) !== JSON.stringify(phones.ours[p].base)) { fails.push(`${where}：手機 ${p} 記的版本不同 ${JSON.stringify(phones.ref[p].base)} / ${JSON.stringify(phones.ours[p].base)}`); break; }
    }
    if (fails.length) break;
    // 新版手機「上次對過的版本」如果跟伺服器同版本，內容要一模一樣
    for (const p of ['A', 'B']) {
      const mir = sync[p]._mirror(uid);
      if (mir && ours.store.m && mir.rev === ours.store.m.rev && act !== 'corrupt') {
        const t = rowsToText(mir.keys, (pp, kk) => mir.rows.get(rowId(pp, kk))?.text);
        if (t !== b) { fails.push(`${where}：手機 ${p} 的上次對過的版本跟伺服器同版本卻內容不同`); break; }
      }
    }
  }
  // 收尾：兩支手機都同步到最新，兩套結果要一樣、兩支手機要一致（S2）
  if (!fails.length && !skipFinal) {
    for (const p of ['A', 'B', 'A', 'B']) { clock += 1000; await phones.ref[p].pull(); await phones.ours[p].pull(); }
    if (ref.text() !== ours.store.text()) fails.push(`回合 ${round} 收尾：伺服器資料不同`);
    else if (JSON.stringify(phones.ours.A.S) !== JSON.stringify(phones.ref.A.S) || JSON.stringify(phones.ours.B.S) !== JSON.stringify(phones.ref.B.S)) fails.push(`回合 ${round} 收尾：手機資料不同`);
  }
}
Date.now = realNow;
console.log(`兩支手機測試：${ROUNDS} 回合、${steps} 步；教練改資料 ${trainerEdits} 次（其中手機下載到一半 ${trainerMid} 次）、下載途中另一支上傳 ${midPages} 次（有分頁 ${pagedFull} 次）、存檔沒存到再重開 ${staleRestarts} 次、上次對過的版本被弄壞 ${drifts} 次、匯入備份撞上別支寫入 ${imports} 次；${((realNow() - t0) / 1000).toFixed(1)} 秒`);
if (fails.length) { console.log('不同：\n' + fails.join('\n')); process.exit(1); }
console.log('兩套每一步都一樣');
