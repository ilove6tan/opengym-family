// 推播訂閱（原版 db.subs）、正在練（原版記憶體 presence，D28）的 D1 讀寫
const toSub = r => ({ ...JSON.parse(r.data), userId: r.user_id, endpoint: r.endpoint });

export async function subsOf(db, uid) {
  return (await db.prepare('SELECT * FROM push_subs WHERE user_id = ? ORDER BY rowid').bind(uid).all()).results.map(toSub);
}
export async function subByEndpoint(db, endpoint) {
  const r = await db.prepare('SELECT * FROM push_subs WHERE endpoint = ?').bind(endpoint).first();
  return r && toSub(r);
}
export const hasSubs = async (db, uid) => !!(await db.prepare('SELECT 1 FROM push_subs WHERE user_id = ? LIMIT 1').bind(uid).first());
/** 有訂閱的人（每分鐘巡一次只看這些人，原版 tick 也先跳過沒訂閱的） */
export async function usersWithSubs(db) {
  return new Set((await db.prepare('SELECT DISTINCT user_id FROM push_subs').all()).results.map(r => r.user_id));
}

/** 原版 subscribe 的寫入：同一個信箱地址先刪再加到最後（保留原本的 created）；超過上限刪掉這人最舊的 */
export function putSubStmts(db, uid, endpoint, rest, max) {
  return [
    db.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(endpoint),
    // 刪到只剩 max－1 筆，再加這一筆（原版 mine.slice(0, mine.length - MAX + 1)）
    db.prepare(`DELETE FROM push_subs WHERE user_id = ?1 AND rowid IN (
      SELECT rowid FROM push_subs WHERE user_id = ?1 ORDER BY rowid
      LIMIT MAX(0, (SELECT COUNT(*) FROM push_subs WHERE user_id = ?1) - ?2 + 1))`).bind(uid, max),
    db.prepare('INSERT INTO push_subs (endpoint, user_id, data) VALUES (?, ?, ?)').bind(endpoint, uid, JSON.stringify(rest)),
  ];
}
export const dropSubStmt = (db, endpoint) => db.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(endpoint);
export const dropUserSubStmt = (db, uid, endpoint) => db.prepare('DELETE FROM push_subs WHERE user_id = ? AND endpoint = ?').bind(uid, endpoint);
export const dropAllSubsStmt = (db, uid) => db.prepare('DELETE FROM push_subs WHERE user_id = ?').bind(uid);

// ---- 正在練（原版 server.js 1065～1089，數字照搬）----
export const PRESENCE_TTL = 70000;
export const PRESENCE_HIDDEN_GRACE = 45000;
const listed = (r, now) => now - r.updated < PRESENCE_TTL && (r.hidden_at == null || now - r.hidden_at < PRESENCE_HIDDEN_GRACE);

/** 原版 livePresence：還算正在練就回那一列（不含 hiddenAt），不算就回 null */
export async function livePresence(db, uid, now = Date.now()) {
  const r = await db.prepare('SELECT * FROM presence WHERE user_id = ?').bind(uid).first();
  return r && listed(r, now) ? { ...JSON.parse(r.data), updatedAt: r.updated } : null;
}
export async function allLive(db, now = Date.now()) {
  const m = new Map();
  for (const r of (await db.prepare('SELECT * FROM presence').all()).results) if (listed(r, now)) m.set(r.user_id, { ...JSON.parse(r.data), updatedAt: r.updated });
  return m;
}
/** 一列新的（也清掉收到背景的記號）；順便清掉早就不算的列（原版每 30 秒掃一次） */
export const presenceSetStmts = (db, uid, data, now = Date.now()) => [
  db.prepare('DELETE FROM presence WHERE updated < ?').bind(now - PRESENCE_TTL),
  db.prepare(`INSERT INTO presence (user_id, updated, hidden_at, data) VALUES (?1, ?2, NULL, ?3)
              ON CONFLICT(user_id) DO UPDATE SET updated = ?2, hidden_at = NULL, data = ?3`).bind(uid, now, JSON.stringify(data)),
];
/** 原版：第一次的記號算數，沒有新回報之前重複送不會延長 */
export const presenceHideStmt = (db, uid, now = Date.now()) =>
  db.prepare('UPDATE presence SET hidden_at = ? WHERE user_id = ? AND hidden_at IS NULL').bind(now, uid);
export const presenceDropStmt = (db, uid) => db.prepare('DELETE FROM presence WHERE user_id = ?').bind(uid);
