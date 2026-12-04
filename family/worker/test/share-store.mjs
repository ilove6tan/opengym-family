// 分享紀錄（第 4 段）：原版 api/share-log.js 當標準答案，D1 版（src/store/share.js）跑同一串隨機操作，每一步結果要一樣
// 守的規則：事件紀錄、「同一天同一人看同一類合成一筆」、收件匣、可復原的修改、保留期限（三個清單每次寫入一起清）、
//          分頁、教練刪帳號後名字拿掉
// 編號（l_、i_、u_）兩邊各自亂數，比對前照第一次出現的順序換成代號
// 抓不到什麼：真 D1（compare.mjs 走 wrangler dev）
// 用法：node test/share-store.mjs [回合數，預設 200] [亂數種子]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createShareLog } from '../../../api/share-log.js';
import { createShareStore } from '../src/store/share.js';
import { newD1 } from './d1-shim.mjs';
import { setSeed, rnd, pick, chance } from './gen.mjs';

const ROUNDS = Number(process.argv[2]) || 200;
setSeed(Number(process.argv[3]) || 1204);
const DAY = 86400000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'share-ref-'));

function normalize(v) {
  const map = new Map();
  const walk = x => {
    if (typeof x === 'string' && /^[liu]_[A-Za-z0-9_-]{6,}$/.test(x)) { if (!map.has(x)) map.set(x, x[0] + '#' + map.size); return map.get(x); }
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)]));
    return x;
  };
  return JSON.stringify(walk(v));
}

let steps = 0;
const fails = [];
for (let round = 0; round < ROUNDS && fails.length < 3; round++) {
  let clock = 1796000000000 + round * 1e9;
  const opts = { maxEntries: 5 + Math.floor(rnd() * 30), keepDays: pick([365, 30, 2, 0]), undoDays: pick([30, 3]), now: () => clock };
  const ref = createShareLog({ dir: path.join(tmp, 'r' + round), ...opts });
  const db = newD1();
  const mine = createShareStore(db, opts);
  const members = ['m1', 'm2'];
  const actors = [{ kind: 'trainer', id: 't1', name: '教練' }, { kind: 'lead', id: 't1', name: '教練' }, { kind: 'trainer', id: 't2', name: '另一位' }, { kind: 'self', id: 'm1', name: '爸' }];
  const n = 20 + Math.floor(rnd() * 60);
  // 兩邊的編號各自不同：用位置挑（第幾筆），不直接拿編號
  for (let i = 0; i < n; i++) {
    clock += pick([1000, 3600000, DAY, 3 * DAY, 40 * DAY, 400 * DAY]);
    const uid = pick(members), k = rnd();
    let a, b, what;
    try {
      if (k < 0.18) { what = 'append'; const e = { ev: pick(['grant.create', 'trainer.change', 'suggest.new']), actor: pick(actors), peer: chance(0.5) ? pick(actors) : undefined, cat: chance(0.5) ? 'plans' : undefined, grantId: chance(0.5) ? 'gr_1' : undefined, msg: chance(0.3) ? 'x'.repeat(Math.floor(rnd() * 300)) : undefined }; a = ref.append(uid, e); b = await mine.append(uid, e); }
      else if (k < 0.4) { what = 'noteAccess'; const act = pick(actors), cat = pick(['metrics', 'workouts']); const reps = 1 + Math.floor(rnd() * 3); for (let j = 0; j < reps; j++) { clock += pick([1000, 3600000]); ref.noteAccess(uid, act, cat); await mine.noteAccess(uid, act, cat); } }
      else if (k < 0.52) { what = 'addInbox'; const it = { kind: pick(['suggest', 'comment', 'notice', 'offer']), from: pick(actors), ...(chance(0.3) ? { expires: clock + pick([-DAY, DAY, 500 * DAY]) } : {}), ...(chance(0.2) ? { status: 'read', answeredAt: clock - pick([0, 400 * DAY]) } : {}) }; a = ref.addInbox(uid, it); b = await mine.addInbox(uid, it); }
      else if (k < 0.64) { what = 'updateInbox'; const st = pick(['open', 'read', 'expired']); const pos = Math.floor(rnd() * 5); const patch = chance(0.5) ? { status: pick(['accepted', 'declined', 'expired']), answeredAt: clock } : { seen: true };
        const mk = () => { let c = 0; return x => x.status === st && c++ === pos; };
        a = ref.updateInbox(uid, mk(), patch); b = await mine.updateInbox(uid, mk(), patch); }
      else if (k < 0.74) { what = 'addUndo'; const r = { by: pick(actors), cats: ['plans'], summary: [{ kind: 'routine.put', name: 'A' }], inverse: [], touched: [] }; a = ref.addUndo(uid, r); b = await mine.addUndo(uid, r); }
      else if (k < 0.8) { what = 'markUndone'; const ua = ref.undos(uid), ub = await mine.undos(uid); const p = Math.floor(rnd() * (ua.length + 1)); a = ref.markUndone(uid, ua[p]?.id || 'nope'); b = await mine.markUndone(uid, ub[p]?.id || 'nope'); }
      else if (k < 0.84) { what = 'anonymize'; ref.anonymize(members, 't1'); await mine.anonymize(members, 't1'); }
      else { what = 'list'; const lim = pick([1, 3, 100]); const all = ref.all(uid); const bf = chance(0.5) && all.length ? all[Math.floor(rnd() * all.length)].at : Infinity; a = ref.list(uid, { limit: lim, before: bf }); b = await mine.list(uid, { limit: lim, before: bf }); }
    } catch (e) { fails.push(`第 ${round} 回合第 ${i} 步 ${what} 出錯：${e.stack}`); break; }
    steps++;
    const sa = normalize({ a, all: members.map(m => [ref.all(m), ref.inbox(m), ref.undos(m)]) });
    const sb = normalize({ a: b, all: await Promise.all(members.map(async m => [await mine.all(m), await mine.inbox(m), await mine.undos(m)])) });
    if (sa !== sb) { fails.push(`第 ${round} 回合第 ${i} 步 ${what} 不同（保留 ${opts.keepDays} 天、最多 ${opts.maxEntries} 筆）\n原版 ${sa.slice(0, 600)}\n新版 ${sb.slice(0, 600)}`); break; }
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
if (fails.length) { console.log('不同：\n' + fails.join('\n\n')); process.exit(1); }
console.log(`通過  分享紀錄：${ROUNDS} 回合 ${steps} 步，D1 版跟原版 share-log.js 每一步結果都一樣（含保留期限、合併看過、分頁、刪教練名字）`);
