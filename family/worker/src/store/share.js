// 每個家人的分享紀錄（第 4 段）：原版 api/share-log.js 的 D1 版，介面一樣但每個函式都要 await
// 原版每人一個檔，每次寫入整份重寫；這裡三張表（share_log、share_inbox、share_undo）每筆一列，
// 只讀、只改用到的那幾筆。保留期限在每次寫入時三張表一起清，跟原版 write() 一樣
// 防什麼：每看一次家人資料就整份重寫（一年幾千筆會超過 10 毫秒）
// 抓不到什麼：原版規則本身；test/share-store.mjs 拿原版 share-log.js 跑同一串操作逐筆比對
import crypto from 'node:crypto';

const DAY = 86400000;
const INBOX_DAYS = 365;
const rid = (p, n) => p + crypto.randomBytes(n).toString('base64url');
const actorOf = a => (a ? { kind: a.kind, id: a.id, name: String(a.name || '').slice(0, 60) } : null);
const accessKey = (day, cat, a) => `${day}|${cat}|${a.kind}|${a.id}`;

export function createShareStore(db, { maxEntries = 5000, keepDays = 365, undoDays = 30, now = Date.now } = {}) {
  // 原版 write() 的保留規則：寫入後三個清單一起清
  function prune(uid, t) {
    const cut = keepDays > 0 ? t - keepDays * DAY : null;
    return [
      ...(cut !== null ? [db.prepare('DELETE FROM share_log WHERE member_id = ? AND at < ?').bind(uid, cut)] : []),
      db.prepare('DELETE FROM share_log WHERE member_id = ?1 AND seq NOT IN (SELECT seq FROM share_log WHERE member_id = ?1 ORDER BY seq DESC LIMIT ?2)').bind(uid, maxEntries),
      // 收件匣：還開著的等到過期再 365 天才清；回過的從回覆（沒有就從建立）算 365 天
      db.prepare(`DELETE FROM share_inbox WHERE member_id = ?1 AND (CASE WHEN json_extract(data, '$.status') = 'open'
          THEN COALESCE(json_extract(data, '$.expires'), 0) != 0 AND json_extract(data, '$.expires') < ?2
          ELSE COALESCE(NULLIF(json_extract(data, '$.answeredAt'), 0), json_extract(data, '$.at')) < ?2 END)`).bind(uid, t - INBOX_DAYS * DAY),
      db.prepare('DELETE FROM share_inbox WHERE member_id = ?1 AND seq NOT IN (SELECT seq FROM share_inbox WHERE member_id = ?1 ORDER BY seq DESC LIMIT 500)').bind(uid),
      db.prepare('DELETE FROM share_undo WHERE member_id = ? AND at < ?').bind(uid, t - undoDays * DAY),
      db.prepare('DELETE FROM share_undo WHERE member_id = ?1 AND seq NOT IN (SELECT seq FROM share_undo WHERE member_id = ?1 ORDER BY seq DESC LIMIT 300)').bind(uid),
    ];
  }
  const write = (uid, stmts, t) => db.batch([...stmts, ...prune(uid, t)]);
  const rowsOf = async (table, uid) => (await db.prepare(`SELECT seq, data FROM ${table} WHERE member_id = ? ORDER BY seq`).bind(uid).all()).results
    .map(r => ({ seq: r.seq, v: JSON.parse(r.data) }));

  return {
    /** 原版 append：加一筆事件 */
    async append(uid, { ev, actor, peer, cat, grantId, msg }) {
      const t = now();
      const entry = { id: rid('l_', 6), at: t, ev,
        ...(actor ? { actor: actorOf(actor) } : {}), ...(peer ? { peer: actorOf(peer) } : {}), ...(cat ? { cat } : {}), ...(grantId ? { grantId } : {}),
        ...(msg ? { msg: String(msg).slice(0, 200) } : {}) };
      await write(uid, [db.prepare('INSERT INTO share_log (member_id, at, data) VALUES (?, ?, ?)').bind(uid, t, JSON.stringify(entry))], t);
      return entry;
    },
    /** 原版 noteAccess：看了一類資料，算進「今天這個人看這一類」那一筆（找最後一筆，原版 findLast） */
    async noteAccess(uid, actor, cat) {
      const t = now();
      const day = new Date(t).toISOString().slice(0, 10);
      const key = accessKey(day, cat, actor);
      const hit = await db.prepare('SELECT seq, data FROM share_log WHERE member_id = ? AND access = ? ORDER BY seq DESC LIMIT 1').bind(uid, key).first();
      if (hit) {
        const e = JSON.parse(hit.data);
        e.n = (e.n || 1) + 1; e.last = t;
        await write(uid, [db.prepare('UPDATE share_log SET data = ? WHERE seq = ?').bind(JSON.stringify(e), hit.seq)], t);
      } else {
        const e = { id: rid('l_', 6), at: t, ev: 'access', day, cat, actor: actorOf(actor), n: 1 };
        await write(uid, [db.prepare('INSERT INTO share_log (member_id, at, access, data) VALUES (?, ?, ?, ?)').bind(uid, t, key, JSON.stringify(e))], t);
      }
    },
    /** 原版 list：新的在前，用 before（某筆的 at）分頁 */
    async list(uid, { limit = 100, before = Infinity } = {}) {
      const b = Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER;
      const [a, c] = await db.batch([
        db.prepare('SELECT data FROM share_log WHERE member_id = ? AND at < ? ORDER BY seq DESC LIMIT ?').bind(uid, b, limit),
        db.prepare('SELECT COUNT(*) AS n FROM share_log WHERE member_id = ? AND at < ?').bind(uid, b),
      ]);
      const rows = a.results.map(r => JSON.parse(r.data));
      return { log: rows, nextBefore: c.results[0].n > limit ? rows[rows.length - 1].at : null };
    },
    async all(uid) { return (await rowsOf('share_log', uid)).map(r => r.v); },

    async inbox(uid) { return (await rowsOf('share_inbox', uid)).map(r => r.v); },
    async addInbox(uid, item) {
      const t = now();
      const row = { id: rid('i_', 8), at: t, status: 'open', seen: false, ...item };
      await write(uid, [db.prepare('INSERT INTO share_inbox (member_id, data) VALUES (?, ?)').bind(uid, JSON.stringify(row))], t);
      return row;
    },
    /** 原版 updateInbox：match 挑中的項目套上 patch（物件或函式），回傳挑中的；有挑中才寫 */
    async updateInbox(uid, match, patch) {
      const rows = await rowsOf('share_inbox', uid);
      const hit = rows.filter(r => match(r.v));
      for (const r of hit) Object.assign(r.v, typeof patch === 'function' ? patch(r.v) : patch);
      if (hit.length) await write(uid, hit.map(r => db.prepare('UPDATE share_inbox SET data = ? WHERE seq = ?').bind(JSON.stringify(r.v), r.seq)), now());
      return hit.map(r => r.v);
    },
    async undos(uid) { return (await rowsOf('share_undo', uid)).map(r => r.v); },
    async addUndo(uid, rec) {
      const t = now();
      const row = { id: rid('u_', 8), at: t, ...rec };
      await write(uid, [db.prepare('INSERT INTO share_undo (member_id, at, data) VALUES (?, ?, ?)').bind(uid, t, JSON.stringify(row))], t);
      return row;
    },
    async markUndone(uid, id) {
      const rows = await rowsOf('share_undo', uid);
      const u = rows.find(r => r.v.id === id);
      if (!u) return null;
      u.v.undoneAt = now();
      await write(uid, [db.prepare('UPDATE share_undo SET data = ? WHERE seq = ?').bind(JSON.stringify(u.v), u.seq)], now());
      return u.v;
    },
    /** 帳號刪除：這個人自己的分享紀錄全刪 */
    removeStmts(uid) {
      return ['share_log', 'share_inbox', 'share_undo'].map(t => db.prepare(`DELETE FROM ${t} WHERE member_id = ?`).bind(uid));
    },
    /** 原版 anonymize：教練刪帳號，名字從每個家人的紀錄裡拿掉 */
    async anonymize(memberIds, actorId) {
      for (const uid of memberIds) {
        const stmts = [];
        for (const table of ['share_log', 'share_inbox', 'share_undo']) {
          for (const r of await rowsOf(table, uid)) {
            let changed = false;
            for (const k of ['actor', 'peer', 'from', 'by']) {
              if (r.v[k]?.id === actorId && r.v[k].kind !== 'self') { r.v[k] = { kind: r.v[k].kind, id: null, name: '' }; changed = true; }
            }
            if (changed) stmts.push(db.prepare(`UPDATE ${table} SET data = ?${table === 'share_log' ? ', access = NULL' : ''} WHERE seq = ?`).bind(JSON.stringify(r.v), r.seq));
          }
        }
        if (stmts.length) await write(uid, stmts, now());
      }
    },
  };
}
