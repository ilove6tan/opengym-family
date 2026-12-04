// 教練讀寫家人資料（第 4 段 A2、D25）：原版整份讀寫當標準答案，逐筆做法跑同一批隨機資料和操作，結果要逐字相同
// 守的規則：
//   讀：舊訓練紀錄只讀精簡內容，算出的家人列表摘要（summarize）、詳細頁（project）跟整份讀一樣
//   寫：教練改資料（原版 ops.js applyOps）、家人復原（applyRestores）走 commitDelta，存下的資料跟原版 writeStateAs 一樣
// 標準答案：原版 api/server.js writeStateAs（照抄成下面的 refWriteAs）、原版 projections.js
// 防什麼：精簡內容被當完整寫回、刪掉的舊紀錄漏送、差異算錯、詳細頁那頁的紀錄沒讀完整
// 抓不到什麼：D1 的 SQL（loadRows 的挑選規則在這裡用 JS 模仿，compare.mjs 走真的 D1）
// 用法：node test/member-doc.mjs [回合數，預設 300] [亂數種子]
import { stampPut, highestStamp } from '../../../api/sync-stamps.js';
import { summarize, project } from '../../../api/trainers/projections.js';
import { cleanOps, applyOps, applyRestores, fingerprintOf, OpError } from '../../../api/trainers/ops.js';
import { docToRows, rowsToText, rowId, TOP, ORDER, hashText } from '../../shared/sync-rows.js';
import { commitDelta, WID_KEEP } from '../src/sync/commit.js';
import { liteOf } from '../src/store/docs.js';
import { buildState, deltaOf, highestOf, fullSinceOf, missingKeys, stampAsServer, LiteReplaced } from '../src/trainer/member-doc.js';
import { setSeed, rnd, pick, chance, clone, MemStore, base, graveyard, mutate } from './gen.mjs';
import { refWriteAs, randomOps, seqRand, DAY, iso } from './trainer-ref.mjs';
import { newD1 } from './d1-shim.mjs';
import { writeDoc } from '../src/store/docs.js';
import { readFor, readDetail, writeAs } from '../src/trainer/member-doc.js';

const ROUNDS = Number(process.argv[2]) || 300;
setSeed(Number(process.argv[3]) || 20261204);

// ── 新版：從記憶體資料庫照 loadRows 的規則挑列（D1 版在 store 裡用 SQL 做同一件事）──
function memRows(mem, { fullSince = null, fullKeys = [] } = {}) {
  const keys = new Set(fullKeys.map(String));
  return [...mem.rows_.values()].map(r => {
    const [d, lite] = liteOf({ p: r.p, text: r.text });
    const full = !(r.p === 'workouts' && lite !== null && !(fullSince !== null && d !== null && d >= fullSince) && !keys.has(r.k));
    return { p: r.p, k: r.k, h: r.h, stamp: r.stamp, lite, data: full ? r.text : null };
  });
}
let retried = 0;
async function newWriteAs(mem, fn, opts) {
  for (let keys = opts.fullKeys || [], i = 0; ; i++) {
    try { return await newWriteOnce(mem, fn, { ...opts, fullKeys: keys }); }
    catch (e) { if (!(e instanceof LiteReplaced) || i > 2) throw e; keys = [...keys, ...e.keys]; retried++; }
  }
}
async function newWriteOnce(mem, fn, { wid, now, skipIf = null, fullKeys = [] }) {
  const rows = memRows(mem, { fullSince: null, fullKeys });
  const meta = await mem.meta();
  const { S, orig, lites } = buildState(meta, rows);
  const t = Math.max(now, highestOf(rows) + 1);
  const result = fn(S, t);
  if (skipIf && skipIf(result)) return { result };
  stampAsServer(S, t);
  const delta = deltaOf(S, orig, lites);
  const r = await commitDelta(mem, { baseRev: meta.rev, stamped: true, ...delta }, { now: t, newWid: wid });
  mem.apply(r.writes);
  return { result };
}
// 新版讀：列表全部精簡；詳細頁先讀最近 70 天，再補這一頁的紀錄
function newList(mem) { return buildState(mem.meta_, memRows(mem)).S; }
function newDetail(mem, today, before, limit) {
  const fullSince = fullSinceOf(today);
  const first = buildState(mem.meta_, memRows(mem, { fullSince })).S;
  const miss = missingKeys(first, { before, limit });
  if (!miss.length) { firstOnly++; return first; }
  return buildState(mem.meta_, memRows(mem, { fullSince, fullKeys: miss })).S;
}

// ── 隨機資料：起始資料加上兩年份的訓練紀錄，再讓手機隨機改幾次 ──
function makeState(now) {
  const S = clone(base);
  const w0 = S.workouts[0];
  const n = 20 + Math.floor(rnd() * 120);
  for (let i = 0; i < n; i++) {
    const ago = Math.floor(rnd() * 730);
    const t = now - ago * DAY - Math.floor(rnd() * DAY);
    const w = { ...clone(w0), id: 'h' + i + 'x' + Math.floor(rnd() * 1e5), d: iso(t), start: t, end: t + 3600000, _ts: t };
    w.entries = [0, 1, 2].slice(0, 1 + Math.floor(rnd() * 3)).map(j => ({ id: pick(['0043', '0025', '2330']), sets: [0, 1, 2].map(k => ({ w: 20 + Math.floor(rnd() * 80), r: 5 + Math.floor(rnd() * 8), done: chance(0.9) })) }));
    if (chance(0.2)) w.prs = [pick(['0043', '0025'])];
    if (chance(0.3)) w.routineIds = [pick(S.routines).id];
    if (chance(0.05)) w.d = 12345;   // 壞日期
    S.workouts.push(w);
  }
  if (chance(0.5)) S.bodyweight = [0, 1, 2, 3].map(i => ({ d: iso(now - (20 - i * 5) * DAY), w: 70 + rnd() * 5, t: now - (20 - i * 5) * DAY }));
  return S;
}
function firstDiff(a, b, path = '') {
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { const d = firstDiff(a[k], b[k], path + '.' + k); if (d) return d; }
  }
  return `${path}：原版 ${JSON.stringify(a)?.slice(0, 200)}，新版 ${JSON.stringify(b)?.slice(0, 200)}`;
}

let d1Reads = 0, firstOnly = 0, removes = 0, crashes = 0, skipped = 0, rounds = 0, writes = 0, undos = 0, reads = 0, liteHits = 0;
const fails = [];
const by = { kind: 'trainer', id: 'coachX', name: '教練' };
for (let round = 0; round < ROUNDS && fails.length < 5; round++) {
  graveyard.length = 0;
  let now = 1796000000000 + round * 1e8;
  const S0 = makeState(now);
  for (let i = 0; i < 3; i++) { now += 3600000; mutate(S0, now, null); }
  // 起始資料放進兩邊
  const mem = new MemStore();
  const first = docToRows(clone(S0));
  const put = [...first.rows.values()].map(r => [r.p, r.k, r.text]);
  let r0;
  // 隨機改動偶爾造出原版也不收的資料（例如 workouts 不是陣列），這種起始資料跳過
  try { r0 = await commitDelta(mem, { baseRev: 0, stamped: true, keys: first.keys, put, del: [] }, { now, newWid: 'w0' }); }
  catch (e) { if (e.status === 400) { skipped++; continue; } throw e; }
  mem.apply(r0.writes);
  // 第三份：記憶體 SQLite 跑真的 loadRows、readFor、readDetail、writeAs（SQL 挑精簡內容、兩次讀、重試、版本檢查）
  const d1 = newD1();
  d1.sqlite.prepare("INSERT INTO users (id, name, created) VALUES ('u', '家人', '2026-01-01')").run();
  await writeDoc(d1, 'u', null, r0.writes, now);
  const realNow = Date.now;
  // 真的 writeAs 用 Date.now() 當時間、亂數當寫入編號：時間換成這一步的 now；寫入編號比對時拿掉
  const d1Write = async (fn, opts) => { Date.now = () => now; try { return await writeAs(d1, 'u', fn, opts); } finally { Date.now = realNow; } };
  let refText = mem.text();
  const undoList = [];
  const steps = 3 + Math.floor(rnd() * 8);
  for (let step = 0; step < steps; step++) {
    now += 1000 + Math.floor(rnd() * 5e6);
    const today = iso(now);
    const wid = 'w' + round + '_' + step;
    const tag = `第 ${round} 回合第 ${step} 步`;
    // 讀：列表摘要、詳細頁（隨機 before、limit）
    const full = JSON.parse(refText);
    const levels = { metrics: 'view', workouts: 'view', plans: 'apply', bodyweight: 'view', measurements: 'view', photos: 'view', notes: 'view', nutrition: 'off' };
    const a1 = JSON.stringify(summarize(full, levels, { today, inactiveDays: 7, pending: 0 }));
    const listS = newList(mem);
    liteHits += (listS.workouts || []).length;
    const b1 = JSON.stringify(summarize(listS, levels, { today, inactiveDays: 7, pending: 0 }));
    if (a1 !== b1) fails.push(`${tag} 列表摘要不同\n原版 ${a1}\n新版 ${b1}`);
    const before = chance(0.4) ? iso(now - Math.floor(rnd() * 600) * DAY) : null;
    const limit = pick([20, 20, 5, 100, 1]);
    const a2 = JSON.stringify(project(full, levels, { today, before, limit }));
    const b2 = JSON.stringify(project(newDetail(mem, today, before, limit), levels, { today, before, limit }));
    if (a2 !== b2) fails.push(`${tag} 詳細頁不同（before ${before}，limit ${limit}）：${firstDiff(JSON.parse(a2), JSON.parse(b2))}`);
    const c1 = JSON.stringify(summarize(await readFor(d1, 'u'), levels, { today, inactiveDays: 7, pending: 0 }));
    if (a1 !== c1) fails.push(`${tag} 列表摘要（真的 SQL）不同\n原版 ${a1}\n新版 ${c1}`);
    const c2 = JSON.stringify(project(await readDetail(d1, 'u', { today, before, limit }), levels, { today, before, limit }));
    if (a2 !== c2) fails.push(`${tag} 詳細頁（真的 SQL）不同（before ${before}，limit ${limit}）：${firstDiff(JSON.parse(a2), JSON.parse(c2))}`);
    d1Reads++;
    reads++;
    // 寫：教練改資料，或家人復原一次
    try {
      if (chance(0.12)) {
        // 原版教練操作沒有刪訓練紀錄，但之後的功能（AI 連接器）可能有：刪一筆舊紀錄（只讀了精簡內容的那種），刪除也要送到
        const cur = JSON.parse(refText);
        const olds = (Array.isArray(cur.workouts) ? cur.workouts : []).filter(w => w && typeof w.d === 'string' && w.d < fullSinceOf(today));
        if (!olds.length) continue;
        const key = String(pick(olds).id);
        const fn = (S, t) => {
          const i = S.workouts.findIndex(w => w && String(w.id) === key);
          if (i < 0) return;
          S.workouts.splice(i, 1);
          if (!S.deleted || typeof S.deleted !== 'object') S.deleted = {};
          S.deleted.workouts = { ...(S.deleted.workouts || {}), [key]: t };
        };
        refText = refWriteAs(refText, fn, { wid, now }).text;
        await newWriteAs(mem, fn, { wid, now });
        await d1Write(fn, {});
        removes++;
      } else if (undoList.length && chance(0.3)) {
        const u = undoList.splice(Math.floor(rnd() * undoList.length), 1)[0];
        const force = chance(0.5);
        const fn = (S, t) => {
          const fp = fingerprintOf(S, u.touched);
          if (Object.keys(u.fp).some(k => fp[k] !== u.fp[k]) && !force) return true;
          applyRestores(S, u.inverse, { t });
          return false;
        };
        const fullKeys = u.touched.filter(x => x.list === 'workouts').map(x => x.key);
        const ref = refWriteAs(refText, fn, { wid, now, skipIf: v => v === true });
        const mine = await newWriteAs(mem, fn, { wid, now, skipIf: v => v === true, fullKeys });
        const real = await d1Write(fn, { skipIf: v => v === true, fullKeys });
        if (real !== ref.result) fails.push(`${tag} 復原判斷（真的 writeAs）不同：原版 ${ref.result}，新版 ${real}`);
        if (ref.result !== mine.result) fails.push(`${tag} 復原判斷不同：原版 ${ref.result}，新版 ${mine.result}`);
        refText = ref.text; undos++;
      } else {
        let ops;
        try { ops = cleanOps(randomOps(JSON.parse(refText), today)); } catch (e) { if (e instanceof OpError) continue; throw e; }
        const fullKeys = ops.filter(o => o.op === 'workout.edit').map(o => o.id);
        let rec = null;
        const mk = () => (S, t) => { const r = applyOps(S, ops, { by, t, rand: seqRand(round * 1000 + step) }); rec = r; return { fp: fingerprintOf(S, r.flatMap(x => x.touched)) }; };
        let refErr = null, newErr = null, ref = null;
        // 原版遇到壞資料會直接當掉（例如體重清單裡有 null，排序時讀不到日期，伺服器回 500）：兩邊要當在同一個地方
        const errOf = e => (e instanceof OpError ? e.code : e instanceof LiteReplaced ? null : 'crash:' + e.message);
        try { ref = refWriteAs(refText, mk(), { wid, now }); } catch (e) { refErr = errOf(e); if (!refErr) throw e; }
        let fpNew = null;
        try { fpNew = (await newWriteAs(mem, mk(), { wid, now, fullKeys })).result.fp; } catch (e) { newErr = errOf(e); if (!newErr) throw e; }
        let realErr = null;
        try { await d1Write(mk(), { fullKeys }); } catch (e) { realErr = errOf(e); if (!realErr) throw e; }
        if (realErr !== refErr) { fails.push(`${tag} 擋不擋（真的 writeAs）不同：原版 ${refErr}，新版 ${realErr}`); continue; }
        if (refErr?.startsWith('crash:')) crashes++;
        if (refErr !== newErr) { fails.push(`${tag} 擋不擋不同：原版 ${refErr}，新版 ${newErr}`); continue; }
        if (refErr) continue;
        if (JSON.stringify(ref.result.fp) !== JSON.stringify(fpNew)) fails.push(`${tag} 指紋不同`);
        refText = ref.text; writes++;
        undoList.push({ inverse: rec.flatMap(x => x.inverse), touched: rec.flatMap(x => x.touched), fp: ref.result.fp });
      }
    } catch (e) {
      fails.push(`${tag} 出錯：${e.stack}`);
      break;
    }
    const strip = t => { const { _prior, _unstamped, ...x } = JSON.parse(t); return x; };   // B02-R1：原版存、我們不存的兩個欄位
    {
      const noWid = o => { const { _prior, _unstamped, _wid, _wids, ...x } = o; return x; };
      // 直接從表裡拼回整份（不經過 loadRows），看真的存了什麼
      const meta = d1.sqlite.prepare('SELECT keys FROM docs WHERE user_id = ?').get('u');
      const live = new Map(d1.sqlite.prepare('SELECT p, k, data FROM doc_rows WHERE user_id = ? AND gone = 0').all('u').map(r => [rowId(r.p, r.k), r.data]));
      const stored = rowsToText(JSON.parse(meta.keys), (p, k) => live.get(rowId(p, k)));
      const a = JSON.stringify(noWid(JSON.parse(refText))), b = JSON.stringify(noWid(JSON.parse(stored)));
      if (a !== b) { fails.push(`${tag} 存下的資料（真的 writeAs）不同：${firstDiff(JSON.parse(a), JSON.parse(b))}`); break; }
      const c = JSON.stringify(noWid(await readFor(d1, 'u', { fullSince: '' })));
      if (c !== b) { fails.push(`${tag} 「全部完整」讀法跟表裡存的不同：${firstDiff(JSON.parse(b), JSON.parse(c))}`); break; }
    }
    if (JSON.stringify(strip(mem.text())) !== JSON.stringify(strip(refText))) {
      const a = strip(refText), b = strip(mem.text());
      const diff = Object.keys({ ...a, ...b }).filter(k => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
      fails.push(`${tag} 存下的資料不同，欄位：${diff.join('、')}\n原版 ${diff.map(k => k + '=' + JSON.stringify(a[k])?.slice(0, 300)).join('\n')}\n新版 ${diff.map(k => k + '=' + JSON.stringify(b[k])?.slice(0, 300)).join('\n')}`);
      break;
    }
  }
  rounds++;
}
if (fails.length) { console.log('不同：\n' + fails.join('\n\n')); process.exit(1); }
console.log(`通過  教練讀寫家人資料：${rounds} 回合、讀 ${reads} 次（列表＋詳細）、教練改 ${writes} 次、復原 ${undos} 次、刪舊紀錄 ${removes} 次（詳細頁只讀一次就夠的 ${firstOnly} 次；真的 SQL 讀寫同步跑 ${d1Reads} 步），跟原版整份讀寫逐字相同（列表平均每次 ${Math.round(liteHits / Math.max(1, reads))} 筆訓練紀錄；起始資料原版也不收、跳過 ${skipped} 回合；精簡紀錄被換掉改讀完整重做 ${retried} 次；原版遇到壞資料當掉、新版當在同處 ${crashes} 次）`);
