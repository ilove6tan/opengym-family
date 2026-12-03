// Face ID 挑戰碼：原版放記憶體，這裡放 D1。用一次就刪、5 分鐘過期
import crypto from 'node:crypto';
const TTL = 5 * 60000;

export async function putChallenge(db, data) {
  const cid = crypto.randomBytes(16).toString('base64url');
  const now = Date.now();
  await db.batch([
    // 順手清掉過期的，表不會越長越大
    db.prepare('DELETE FROM challenges WHERE exp < ?').bind(now),
    db.prepare('INSERT INTO challenges (cid, exp, data) VALUES (?, ?, ?)').bind(cid, now + TTL, JSON.stringify(data)),
  ]);
  return cid;
}
// 拿出來的同時刪掉；過期或不存在回 null
export async function takeChallenge(db, cid) {
  if (typeof cid !== 'string' || !cid) return null;
  const r = await db.prepare('DELETE FROM challenges WHERE cid = ? RETURNING exp, data').bind(cid).first();
  if (!r || r.exp < Date.now()) return null;
  return JSON.parse(r.data);
}
