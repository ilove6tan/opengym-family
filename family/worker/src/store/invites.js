// invites 表。原版撤銷是直接刪掉那筆，所以不需要 revoked 欄位
function rowToInvite(r) {
  const d = JSON.parse(r.data);
  return { code: r.code, note: d.note, createdBy: d.createdBy, created: r.created,
    ...(r.used_by ? { usedBy: r.used_by, usedAt: d.usedAt } : {}) };
}
export async function listInvites(db) {
  const { results } = await db.prepare('SELECT * FROM invites ORDER BY created ASC, rowid ASC').all();
  return results.map(rowToInvite);
}
export async function findInvite(db, code) {
  const r = await db.prepare('SELECT * FROM invites WHERE code = ?').bind(code).first();
  return r ? rowToInvite(r) : null;
}
export async function validInvite(db, code) {
  if (!code) return false;
  return !!(await db.prepare('SELECT 1 FROM invites WHERE code = ? AND used_by IS NULL').bind(code).first());
}
// 碼重複就回 false，讓呼叫的人重抽
export async function insertInvite(db, inv) {
  const r = await db.prepare('INSERT OR IGNORE INTO invites (code, used_by, created, data) VALUES (?, NULL, ?, ?)')
    .bind(inv.code, inv.created, JSON.stringify({ note: inv.note, createdBy: inv.createdBy })).run();
  return r.meta.changes === 1;
}
// 回傳有沒有真的刪到（查完到刪除之間被人用掉就刪不到）
export async function deleteUnusedInvite(db, code) {
  const r = await db.prepare('DELETE FROM invites WHERE code = ? AND used_by IS NULL').bind(code).run();
  return r.meta.changes === 1;
}
// 用掉一張碼（只有還沒被用過才會成功），放進註冊的同一批寫入
export function burnInviteStmt(db, code, uid, at) {
  return db.prepare("UPDATE invites SET used_by = ?, data = json_set(data, '$.usedAt', ?) WHERE code = ? AND used_by IS NULL")
    .bind(uid, at, code);
}
