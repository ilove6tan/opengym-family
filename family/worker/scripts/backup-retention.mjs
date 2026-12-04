// 每日備份留哪幾份（D37）：最近 30 天每天都留；更早的每個月只留那個月最早的一份，留 1 年；其他的丟 Notion 垃圾桶（30 天內還撿得回來）
// 只做判斷、不碰 Notion，方便單獨檢查（test/backup-retention.mjs）
export const KEEP_DAILY_DAYS = 30;
export const KEEP_MONTHLY_DAYS = 365;

/**
 * @param {{id: string, date: string}[]} rows  每份備份（date 是 YYYY-MM-DD，台北日期）
 * @param {string} today  今天（YYYY-MM-DD，台北日期）
 * @returns {{keep: string[], trash: string[]}}  留下、丟掉的 id
 */
export function retention(rows, today) {
  const day = d => Date.parse(d + 'T00:00:00Z') / 86400000;
  const t = day(today);
  // 每個月最早的那一份（同一天有兩份取 id 小的，結果固定）
  const firstOfMonth = new Map();
  for (const r of [...rows].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))) {
    const m = r.date.slice(0, 7);
    if (!firstOfMonth.has(m)) firstOfMonth.set(m, r.id);
  }
  const keep = [], trash = [];
  for (const r of rows) {
    const age = t - day(r.date);
    const ok = age < KEEP_DAILY_DAYS || (age < KEEP_MONTHLY_DAYS && firstOfMonth.get(r.date.slice(0, 7)) === r.id);
    (ok ? keep : trash).push(r.id);
  }
  return { keep, trash };
}
