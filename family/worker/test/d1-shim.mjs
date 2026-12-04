// 測試用的 D1 替身：node:sqlite 記憶體資料庫，跑全部 migrations；只做程式用到的 prepare/bind/first/all/run/batch
// 抓不到什麼：真的 D1 跟 SQLite 的細微差異（compare.mjs 走 wrangler dev 的真 D1）
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MIG = path.join(path.dirname(fileURLToPath(import.meta.url)), '../migrations');
export function newD1() {
  const sqlite = new DatabaseSync(':memory:');
  for (const f of fs.readdirSync(MIG).filter(f => f.endsWith('.sql')).sort()) sqlite.exec(fs.readFileSync(path.join(MIG, f), 'utf8'));
  class Stmt {
    constructor(sql, args = []) { this.sql = sql; this.args = args; }
    bind(...a) { return new Stmt(this.sql, a); }
    async first() { return sqlite.prepare(this.sql).get(...this.args) ?? null; }
    async all() { return { results: sqlite.prepare(this.sql).all(...this.args) }; }
    async run() { return this._run(); }
    _run() {
      const st = sqlite.prepare(this.sql);
      if (st.columns().length) return { results: st.all(...this.args), meta: { changes: 0 } };
      const r = st.run(...this.args); return { results: [], meta: { changes: Number(r.changes) } };
    }
  }
  return {
    sqlite,
    prepare: sql => new Stmt(sql),
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try { const out = stmts.map(s => s._run()); sqlite.exec('COMMIT'); return out; }
      catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    },
  };
}
