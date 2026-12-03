// passkeys 表（原版 db.creds）
export function rowToCred(r) {
  if (!r) return null;
  return { ...JSON.parse(r.data), id: r.id, userId: r.user_id, created: r.created, lastUsed: r.last_used };
}
export function credInsert(db, c) {
  const { id, userId, created, lastUsed, ...rest } = c;
  return db.prepare('INSERT INTO passkeys (id, user_id, created, last_used, data) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)')
    .bind(id, userId, created, lastUsed, JSON.stringify(rest), userId);
}
export async function getCred(db, id) {
  if (typeof id !== 'string' || !id) return null;
  return rowToCred(await db.prepare('SELECT * FROM passkeys WHERE id = ?').bind(id).first());
}
export async function touchCred(db, c, counter, at) {
  const { id, userId, created, lastUsed, ...rest } = c;
  await db.prepare('UPDATE passkeys SET last_used = ?, data = ? WHERE id = ?')
    .bind(at, JSON.stringify({ ...rest, counter }), id).run();
}
// 原版 passkeys-store.js transportsOf
export const transportsOf = v => (Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.length <= 16).slice(0, 8) : []);

// ---------- 第 3 段：自己的 Face ID 管理 ----------
/** 這個人的 Face ID，照建立順序（原版 db.creds 的順序） */
export async function listCreds(db, uid) {
  const { results } = await db.prepare('SELECT * FROM passkeys WHERE user_id = ? ORDER BY rowid').bind(uid).all();
  return results.map(rowToCred);
}
/** 改名：只改 data 裡的 name（空的就拿掉）；回傳有沒有改到 */
export async function renameCred(db, uid, id, name) {
  const r = await db.prepare(
    `UPDATE passkeys SET data = CASE WHEN ?3 = '' THEN json_remove(data, '$.name') ELSE json_set(data, '$.name', ?3) END
     WHERE id = ?1 AND user_id = ?2`).bind(id, uid, name).run();
  return r.meta.changes === 1;
}
/** 刪一支；同一句 SQL 確認刪完還剩至少一支（兩個請求同時刪也不會刪光） */
export const deleteCredStmt = (db, uid, id) => db.prepare(
  'DELETE FROM passkeys WHERE id = ?1 AND user_id = ?2 AND (SELECT COUNT(*) FROM passkeys WHERE user_id = ?2) > 1').bind(id, uid);
