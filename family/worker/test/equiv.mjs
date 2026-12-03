// 等價測試（改動單 A1）：同一批上傳，原版「整份合併」和新版「逐筆合併」存下的資料要逐字相同。
// 標準答案：原版 api/server.js 的 PUT /api/data → commitState，照抄成下面的 refPut（只走新版 App 那條路，D17）。
// 防什麼：逐筆合併漏掉某個情況（刪了又加回、重設、每月挑戰、壞資料過濾、欄位順序…）→ 存下的資料跟原版不同。
// 抓不到什麼：手機端怎麼產生差異（那是 two-phones 測試的事）。
// 用法：node test/equiv.mjs [回合數，預設 400] [亂數種子]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { docToRows, diffRows, rowsToText, rowId, hashText, TOP, ORDER } from '../../shared/sync-rows.js';
import { commitDelta, SyncError, WID_KEEP } from '../src/sync/commit.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
import { setSeed, rnd, chance, clone, refPut, MemStore, base, graveyard, mutate } from './gen.mjs';

const ROUNDS = Number(process.argv[2]) || 400;
setSeed(Number(process.argv[3]) || 20261203);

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
