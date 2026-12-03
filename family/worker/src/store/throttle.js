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
export async function takeBurst(db, addr, now = Date.now()) {
  const r = await db.prepare(
    `INSERT INTO strikes (k, n, start) VALUES (?1, 1, ?2)
     ON CONFLICT(k) DO UPDATE SET
       n = CASE WHEN ?2 - start >= ?3 THEN 1 ELSE n + 1 END,
       start = CASE WHEN ?2 - start >= ?3 THEN ?2 ELSE start END
     RETURNING n, start`).bind('burst|' + addr, now, BURST.windowMs).first();
  return r.n > BURST.max ? Math.max(1, Math.ceil((r.start + BURST.windowMs - now) / 1000)) : 0;
}

/** 原版 ADDR_FAILS.retryAfter：還要暫停幾秒，0 是可以試 */
export async function pausedFor(db, kind, addr, now = Date.now()) {
  const r = await db.prepare('SELECT until FROM strikes WHERE k = ?').bind(kind + '|' + addr).first();
  return r && r.until > now ? Math.ceil((r.until - now) / 1000) : 0;
}

/** 原版 ADDR_FAILS.fail：記一次輸錯；超過 20 次開始暫停，每多錯一次加倍 */
export async function strike(db, kind, addr, now = Date.now()) {
  const k = kind + '|' + addr;
  const prev = await db.prepare('SELECT n, start, until FROM strikes WHERE k = ?').bind(k).first();
  const fresh = prev && now - Math.max(prev.start, prev.until) <= BACKOFF.forgetMs;
  const n = (fresh ? prev.n : 0) + 1;
  let until = fresh ? prev.until : 0;
  if (n > BACKOFF.free) until = now + Math.min(BACKOFF.maxMs, BACKOFF.baseMs * 2 ** Math.min(30, n - BACKOFF.free - 1));
  await db.prepare('INSERT INTO strikes (k, n, start, until) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(k) DO UPDATE SET n = ?2, start = ?3, until = ?4')
    .bind(k, n, now, until).run();
}

export const tooMany = secs => json(429, { error: 'too many attempts, try again later', code: 'locked', retryAfter: secs }, { 'Retry-After': String(secs) });
