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
