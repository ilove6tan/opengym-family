// 次數限制（原版 rate-limit.js 的 createWindow、createBackoff，參數照 server.js 1225～1226）
// 原版放記憶體，這裡放 D1 的 strikes 表；只在帳號類接口用到，平常記訓練不會經過
import { json } from '../http.js';
const BURST = { max: 60, windowMs: 60000 };
const BACKOFF = { free: 20, baseMs: 30000, maxMs: 15 * 60000, forgetMs: 3600000 };

/** 原版 limitAddress：Cloudflare 給的真實地址；IPv6 算到 /64（一戶人家拿到的一整段） */
export function addressOf(req) {
  let raw = (req.headers.get('cf-connecting-ip') || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (raw.includes(':')) {
    const m = raw.match(/^::ffff:(\d{1,3}(\.\d{1,3}){3})$/);
    if (m) return m[1];
    const [head, tail = ''] = raw.split('::');
    const a = head ? head.split(':') : [], b = tail ? tail.split(':') : [];
    const g = [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
    if (g.length !== 8 || g.some(x => !/^[0-9a-f]{1,4}$/.test(x))) return 'unknown';
    return g.slice(0, 4).map(x => parseInt(x, 16).toString(16)).join(':') + '::/64';
  }
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(raw) ? raw : 'unknown';
}

/** 原版 AUTH_BURST.take：算這一次；沒超過回 0，超過回要等幾秒 */
export const takeBurst = (db, addr, now = Date.now()) => takeWindow(db, 'burst|' + addr, BURST, now);

/** 原版 createWindow.take（固定視窗）：k 這個鍵在視窗內第幾次；超過 max 回要等幾秒，沒超過回 0 */
export async function takeWindow(db, k, { max, windowMs }, now = Date.now()) {
  const r = await db.prepare(
    `INSERT INTO strikes (k, n, start) VALUES (?1, 1, ?2)
     ON CONFLICT(k) DO UPDATE SET
       n = CASE WHEN ?2 - start >= ?3 THEN 1 ELSE n + 1 END,
       start = CASE WHEN ?2 - start >= ?3 THEN ?2 ELSE start END
     RETURNING n, start`).bind(k, now, windowMs).first();
  return r.n > max ? Math.max(1, Math.ceil((r.start + windowMs - now) / 1000)) : 0;
}

/** 原版 ADDR_FAILS.retryAfter：還要暫停幾秒，0 是可以試 */
export const pausedFor = (db, kind, addr, now = Date.now()) => pausedKey(db, kind + '|' + addr, now);
export async function pausedKey(db, k, now = Date.now()) {
  const r = await db.prepare('SELECT until FROM strikes WHERE k = ?').bind(k).first();
  return r && r.until > now ? Math.ceil((r.until - now) / 1000) : 0;
}

/** 原版 ADDR_FAILS.fail：記一次輸錯；超過 20 次開始暫停，每多錯一次加倍 */
// 讀舊值、算新值、寫回在同一句（兩個輸錯同時進來不會互相蓋掉次數）。SET 右邊用的都是舊值
// 暫停秒數：第 21 次 30 秒，之後每次加倍（30000 << 次數），最多 15 分鐘
export const strike = (db, kind, addr, now = Date.now()) => strikeKey(db, kind + '|' + addr, BACKOFF, now);
/** 原版 createBackoff.fail，參數可換（教練碼：前 10 次不算、暫停 1 分鐘起、最多 1 小時、24 小時忘掉） */
export async function strikeKey(db, k, BACKOFF, now = Date.now()) {
  const fresh = '(?2 - MAX(start, until) <= ?3)';
  const n1 = `(CASE WHEN ${fresh} THEN n + 1 ELSE 1 END)`;
  await db.batch([
    // 只清同一種（鍵在第一個 | 之前那段相同）：各種的「多久忘掉」不同，輸錯換機碼 1 小時、輸錯教練碼 24 小時
    db.prepare("DELETE FROM strikes WHERE substr(k, 1, instr(k, '|')) = ? AND MAX(start, until) < ?").bind(k.slice(0, k.indexOf('|') + 1), now - BACKOFF.forgetMs),
    db.prepare(
      `INSERT INTO strikes (k, n, start, until) VALUES (?1, 1, ?2, 0)
       ON CONFLICT(k) DO UPDATE SET
         until = CASE WHEN ${n1} > ?4 THEN ?2 + MIN(?6, ?5 << MIN(30, ${n1} - ?4 - 1))
                      WHEN ${fresh} THEN until ELSE 0 END,
         n = ${n1},
         start = ?2`).bind(k, now, BACKOFF.forgetMs, BACKOFF.free, BACKOFF.baseMs, BACKOFF.maxMs),
  ]);
}

/** 原版 createBackoff.clear：輸對了，重新算 */
export const clearKey = (db, k) => db.prepare('DELETE FROM strikes WHERE k = ?').bind(k).run();

export const tooMany = secs => json(429, { error: 'too many attempts, try again later', code: 'locked', retryAfter: secs }, { 'Retry-After': String(secs) });
