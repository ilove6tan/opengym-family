// 訓練紀錄的日期和精簡內容（D25）一定跟完整內容對得上
// 守的規則：doc_rows 每一列訓練紀錄，d＝內容的 d 欄、lite＝內容去掉 entries；其他列兩欄都是空的
// 兩條路都驗：
//   一、寫入（store/docs.js writeDoc，唯一寫 doc_rows 的地方）：隨機改動一路寫下去，每回合全表檢查
//   二、舊資料補欄位（migrations/0004 的 SQL）：先用 0001～0003 寫好資料再跑 0004，結果要跟 JS 算的一樣
// 抓不到什麼：真的 D1 跟 node:sqlite 的 JSON 函式若有差異（compare.mjs 走 wrangler dev 時會再跑一次 0004）
// 用法：node test/row-lite.mjs [回合數，預設 200] [亂數種子]
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { docToRows, diffRows } from '../../shared/sync-rows.js';
import { writeDoc, liteOf } from '../src/store/docs.js';
import { setSeed, clone, base as base0, mutate, rnd, chance } from './gen.mjs';

const ROUNDS = Number(process.argv[2]) || 200;
setSeed(Number(process.argv[3]) || 2512);
// 起始資料先放 40 筆各種形狀的訓練紀錄：有 entries、沒有 entries、日期不是文字、沒有日期
const base = clone(base0);
{
  const w0 = base.workouts[0];
  for (let i = 0; i < 40; i++) {
    const w = { ...clone(w0), id: 'seed' + i, d: new Date(1790000000000 + i * 86400000).toISOString().slice(0, 10) };
    if (chance(0.15)) delete w.entries;
    if (chance(0.1)) w.d = Math.floor(rnd() * 1e6);
    if (chance(0.05)) delete w.d;
    base.workouts.push(w);
  }
}
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIG = path.join(HERE, '../migrations');
const files = fs.readdirSync(MIG).filter(f => f.endsWith('.sql')).sort();

function shim(sqlite) {
  class Stmt {
    constructor(sql, args = []) { this.sql = sql; this.args = args; }
    bind(...a) { return new Stmt(this.sql, a); }
    _run() { const r = sqlite.prepare(this.sql).run(...this.args); return { meta: { changes: Number(r.changes) } }; }
  }
  return {
    prepare: sql => new Stmt(sql),
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try { const out = stmts.map(s => s._run()); sqlite.exec('COMMIT'); return out; }
      catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    },
  };
}
function newDb(upto) {
  const sqlite = new DatabaseSync(':memory:');
  for (const f of files) { if (upto && f >= upto) break; sqlite.exec(fs.readFileSync(path.join(MIG, f), 'utf8')); }
  sqlite.prepare("INSERT INTO users (id, name, created) VALUES ('u1', 't', 0)").run();
  return sqlite;
}
// 一列應該長怎樣：跟 JS 的 liteOf 比（精簡內容比解析後的值，SQL 和 JS 的 JSON 排版可能不同）
function checkAll(sqlite, tag) {
  let n = 0;
  for (const r of sqlite.prepare('SELECT p, k, gone, data, d, lite FROM doc_rows').all()) {
    const [d, lite] = liteOf({ p: r.p, text: r.gone ? null : r.data });
    assert.equal(r.d, d, `${tag} ${r.p}/${r.k} 日期不對`);
    assert.deepEqual(r.lite === null ? null : JSON.parse(r.lite), lite === null ? null : JSON.parse(lite), `${tag} ${r.p}/${r.k} 精簡內容不對`);
    if (r.p === 'workouts' && !r.gone) n++;
  }
  return n;
}
// 隨機改動一路寫下去（不經合併，只驗寫入這一步）
async function play(sqlite, rounds) {
  const db = shim(sqlite);
  let S = clone(base), mirror = { keys: [], rows: new Map() }, meta = null, now = 1796000000000;
  for (let i = 0; i < rounds; i++) {
    now += 3600000;
    mutate(S, now, null);
    const next = docToRows(clone(S)), delta = diffRows(mirror, next);
    const rows = [...delta.put.map(([p, k, text]) => ({ p, k, text, h: null, stamp: 0 })), ...delta.del.map(([p, k]) => ({ p, k, text: null, h: null, stamp: 0 }))];
    const m = { rev: (meta?.rev || 0) + 1, wid: 'w' + i, keys: next.keys, sig: 0 };
    assert.ok(await writeDoc(db, 'u1', meta, { meta: m, rows }, now), '寫入失敗');
    meta = m; mirror = next;
    yield_(sqlite, i);
  }
}
let seen = 0;
const yield_ = (sqlite, i) => { seen = Math.max(seen, checkAll(sqlite, `寫入第 ${i} 回合`)); };

// 一、寫入
const a = newDb();
await play(a, ROUNDS);
console.log(`通過  寫入：${ROUNDS} 回合每回合全表檢查，最多同時 ${seen} 筆訓練紀錄`);

// 二、舊資料補欄位：0001～0003 先寫（那時還沒有 d、lite 欄），再跑 0004 之後的
const b = newDb('0004');
{
  const db = shim(b);
  let S = clone(base), mirror = { keys: [], rows: new Map() }, meta = null, now = 1796000000000;
  // 只寫起始那 40 多筆各種形狀：隨機改動可能造出重複編號，整個清單就存成一列（B02-R3）、沒有訓練紀錄列可驗；各種改法第一部分已經驗過
  for (let i = 0; i < 1; i++) {
    now += 3600000;
    const next = docToRows(clone(S)), delta = diffRows(mirror, next);
    const m = { rev: (meta?.rev || 0) + 1, wid: 'w' + i, keys: next.keys, sig: 0 };
    const st = [db.prepare(meta ? 'UPDATE docs SET rev = ?, wid = ? WHERE user_id = ?' : 'INSERT INTO docs (rev, wid, user_id, keys, updated) VALUES (?, ?, ?, \'[]\', 0)').bind(m.rev, m.wid, 'u1')];
    for (const [p, k, text] of delta.put) st.push(db.prepare('INSERT INTO doc_rows (user_id, p, k, rev, gone, data) VALUES (?, ?, ?, ?, 0, ?) ON CONFLICT(user_id, p, k) DO UPDATE SET gone = 0, data = excluded.data').bind('u1', p, k, m.rev, text));
    for (const [p, k] of delta.del) st.push(db.prepare('UPDATE doc_rows SET gone = 1, data = NULL WHERE user_id = ? AND p = ? AND k = ?').bind('u1', p, k));
    await db.batch(st); meta = m; mirror = next;
  }
}
// 壞資料也要補得對：不是物件、日期不是文字、不是 JSON
b.prepare("INSERT INTO doc_rows (user_id, p, k, rev, gone, data) VALUES ('u1', 'workouts', 'bad1', 1, 0, '[1,2]'), ('u1', 'workouts', 'bad2', 1, 0, '{\"d\":5,\"entries\":[]}'), ('u1', 'workouts', 'bad3', 1, 0, 'not json'), ('u1', 'routines', 'r9', 1, 0, '{\"d\":\"2026-01-01\"}')").run();
for (const f of files.filter(f => f >= '0004')) b.exec(fs.readFileSync(path.join(MIG, f), 'utf8'));
const nb = checkAll(b, '補欄位');
assert.ok(nb >= 30, '補欄位要驗的訓練紀錄太少：' + nb);
console.log(`通過  舊資料補欄位：${nb} 筆訓練紀錄加 4 筆壞資料，跟 JS 算的一樣`);
