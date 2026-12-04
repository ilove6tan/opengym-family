// 資料庫計數器：每一句查詢翻了幾列、寫了幾列（D1 免費方案每天讀 500 萬列、寫 10 萬列，全帳號共用）
// 只有設定 D1_METER 時才包（本機檢查 test/d1-budget.mjs 用）；正式站沒有這個設定，拿到的就是原本的資料庫
// 防什麼：某句查詢沒用到索引、每次把整張表翻一遍，本機資料少看不出來，上 Cloudflare 才把額度吃光（2026-12-04 推播臨時站一天讀 3,674 萬列）
// 抓不到什麼：Cloudflare 真的 D1 跟本機 SQLite 算列數的細微差異
const sink = [];

/** 拿走目前記到的紀錄（每句：sql、讀、寫） */
export function drainMeter() { return sink.splice(0); }

const note = (sql, meta) => {
  const r = meta?.rows_read ?? 0, w = meta?.rows_written ?? 0;
  sink.push({ sql, r, w });
  if (sink.length > 50000) sink.splice(0, 10000);
  // 本機 wrangler dev 時也印出來，從終端機看得到
  console.log('[d1]', JSON.stringify({ r, w, sql: sql.replace(/\s+/g, ' ').slice(0, 160) }));
};

class Stmt {
  constructor(real, sql) { this.real = real; this.sql = sql; }
  bind(...a) { return new Stmt(this.real.bind(...a), this.sql); }
  async all() { const out = await this.real.all(); note(this.sql, out.meta); return out; }
  async run() { const out = await this.real.run(); note(this.sql, out.meta); return out; }
  // first() 原本不回列數：改用 all() 拿第一列，結果一樣
  async first(col) {
    const out = await this.real.all(); note(this.sql, out.meta);
    const row = out.results?.[0] ?? null;
    return col === undefined ? row : (row ? row[col] ?? null : null);
  }
  async raw(opts) { return this.real.raw(opts); }
}

function wrap(db) {
  if (!db || db.__metered) return db;
  return {
    __metered: true,
    prepare: sql => new Stmt(db.prepare(sql), sql),
    async batch(stmts) {
      const out = await db.batch(stmts.map(s => s.real || s));
      out.forEach((o, i) => note(stmts[i].sql || '?', o.meta));
      return out;
    },
    exec: q => db.exec(q),
    dump: () => db.dump?.(),
  };
}

/** env 有 D1_METER 才換成計數版的資料庫，其他東西原封不動 */
export function meteredEnv(env) {
  if (!env?.D1_METER || !env.DB || env.DB.__metered) return env;
  return { ...env, DB: wrap(env.DB) };
}
