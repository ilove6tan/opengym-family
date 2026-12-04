// 每日備份留哪幾份（D37）：最近 30 天每天留、更早每月留最早一份 1 年、其他丟垃圾桶
// 防什麼：清理把該留的刪掉（最近的、每月第一份），或該清的沒清讓列表無限長
// 抓不到什麼：Notion 那邊真的移到垃圾桶（備份程式跑完會印出移了幾份，第一次上線看一次）
import { retention } from '../scripts/backup-retention.mjs';

let pass = 0, fail = 0;
const check = (name, ok, why = '') => { ok ? pass++ : fail++; if (!ok || process.env.VERBOSE) console.log(`${ok ? '通過' : '失敗'}  ${name}${ok ? '' : '\n      ' + why}`); };
const iso = n => new Date(Date.UTC(2026, 0, 1) + n * 86400000).toISOString().slice(0, 10);

// 連續兩年每天一份，今天是第 730 天
const rows = Array.from({ length: 730 }, (_, i) => ({ id: 'b' + String(i).padStart(4, '0'), date: iso(i) }));
const today = iso(729);
const { keep, trash } = retention(rows, today);
const kept = new Set(keep);
check('留下的加丟掉的＝全部，沒有漏、沒有重複', keep.length + trash.length === rows.length && new Set([...keep, ...trash]).size === rows.length);
check('最近 30 天每天都留', rows.slice(-30).every(r => kept.has(r.id)));
check('第 31 天前那份（不是月初）丟掉', !kept.has(rows[729 - 30].id) || rows[729 - 30].date.endsWith('-01'));
const monthly = rows.filter(r => r.date.endsWith('-01') && Date.parse(today) - Date.parse(r.date) < 365 * 86400000);
check('一年內每個月 1 號那份都留', monthly.every(r => kept.has(r.id)), monthly.filter(r => !kept.has(r.id)).map(r => r.date).join('、'));
check('超過一年的全部丟掉', rows.filter(r => Date.parse(today) - Date.parse(r.date) >= 365 * 86400000).every(r => !kept.has(r.id)));
check('總共留下約 30＋12 份', keep.length >= 40 && keep.length <= 44, `留 ${keep.length} 份`);
// 某個月月初那天沒備份（Mac 沒開）：那個月最早的一份當代表
const gap = rows.filter(r => r.date !== iso(729 - 100 - ((new Date(iso(729 - 100)).getUTCDate()) - 1)));
const g = retention(gap, today);
const month = iso(729 - 100).slice(0, 7);
const firstLeft = gap.filter(r => r.date.startsWith(month)).sort((a, b) => a.date.localeCompare(b.date))[0];
check('月初沒備份：那個月最早的一份留下', g.keep.includes(firstLeft.id), firstLeft.date);
// 同一天跑了兩次
const twice = [...rows.slice(-3), { id: 'z-again', date: today }];
check('同一天兩份都在 30 天內：都留', retention(twice, today).keep.length === 4);
check('空的清單不出錯', retention([], today).keep.length === 0);

console.log(`備份保留規則 ${pass + fail} 項，通過 ${pass}，失敗 ${fail}`);
process.exit(fail ? 1 : 0);
