// users 表的讀寫。拿出來的物件長得跟原版 db.users 裡的一筆一樣
const COLS = ['id', 'name', 'admin', 'owner', 'disabled', 'created'];

export function rowToUser(r) {
  if (!r) return null;
  const u = { ...JSON.parse(r.data || '{}'), id: r.id, name: r.name, created: r.created };
  if (r.admin) u.admin = true;
  if (r.owner) u.owner = true;
  if (r.disabled) u.disabled = true;
  return u;
}
// 其餘欄位（不是拉出來的那幾個）放回 data
export function dataOf(u) {
  const d = { ...u };
  for (const k of COLS) delete d[k];
  return JSON.stringify(d);
}

export async function getUser(db, id) {
  return rowToUser(await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first());
}
export async function countUsers(db) {
  return (await db.prepare('SELECT COUNT(*) AS n FROM users').first()).n;
}
export async function namesOf(db, ids) {
  if (!ids.length) return {};
  const { results } = await db.prepare(`SELECT id, name FROM users WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
  return Object.fromEntries(results.map(r => [r.id, r.name]));
}

// 原版 ownerId()：標了 owner 的管理員；沒有就最早註冊的管理員（原版陣列順序＝這裡的 rowid；原版還有 ADMIN_UIDS，這裡不用）
export async function ownerId(db) {
  const r = await db.prepare(
    'SELECT id FROM users WHERE admin = 1 ORDER BY owner DESC, rowid ASC LIMIT 1'
  ).first();
  return r ? r.id : null;
}

export const isAdmin = u => !!u && u.admin === true;
export async function isOwner(db, u) {
  return isAdmin(u) && u.id === await ownerId(db);
}
// 原版 publicUser：給前端看的帳號欄位
export async function publicUser(db, u) {
  return { id: u.id, name: u.name, admin: isAdmin(u), ...(await isOwner(db, u) ? { owner: true } : {}) };
}


// ---------- 第 3 段：管理員管帳號 ----------
/** 全部帳號，照註冊順序（原版 db.users 的順序） */
export async function listUsers(db) {
  const { results } = await db.prepare('SELECT * FROM users ORDER BY rowid').all();
  return results.map(rowToUser);
}
/** 原版 lastAdminLeaving：還有別人時，唯一的管理員不能離開 */
export async function lastAdminLeaving(db, u) {
  if (!isAdmin(u)) return false;
  const r = await db.prepare('SELECT COUNT(*) AS n, SUM(admin) AS a FROM users').first();
  return r.n > 1 && r.a <= 1;
}
/** 改一個拉出來的欄位（admin、owner、disabled） */
export const setFlagStmt = (db, uid, col, on) => {
  if (!['admin', 'owner', 'disabled'].includes(col)) throw new Error('bad column');
  return db.prepare(`UPDATE users SET ${col} = ? WHERE id = ?`).bind(on ? 1 : 0, uid);
};
/** 寫入條件：這個人還在、沒被停用、登入版本還是 sv（中間有人按「所有裝置登出」、停用、發找回碼就不寫）
 *  回傳 { sql, binds }，放進 INSERT／DELETE 的 WHERE，檢查和寫入在同一句，不會被別的請求插隊 */
export const stillLive = (uid, sv) => ({
  sql: "EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled = 0 AND COALESCE(json_extract(data, '$.sv'), 0) = ?)",
  binds: [uid, sv],
});
/** 寫入條件：刪掉 uid 之後還有管理員（原版 lastAdminLeaving 的反面：不是管理員、或還有別的管理員、或只剩他一個人） */
export const notLastAdmin = uid => ({
  sql: `(NOT EXISTS (SELECT 1 FROM users WHERE id = ? AND admin = 1)
        OR (SELECT COUNT(*) FROM users WHERE admin = 1 AND id <> ?) > 0
        OR (SELECT COUNT(*) FROM users WHERE id <> ?) = 0)`,
  binds: [uid, uid, uid],
});
/** 原版 removeAccount：帳號、Face ID、換機碼、每人資料、推播訂閱、正在練一批刪掉；用掉的邀請碼留著（原版也留）
 *  when：每一句都加的條件（例如「不是最後一個管理員」）；條件在同一批裡判斷，兩個人同時刪也不會刪光管理員
 *  最後一句刪 users，看它的 changes 就知道有沒有刪成 */
export const removeAccountStmts = (db, uid, when = null) => {
  const w = when ? ` AND ${when.sql}` : '';
  const b = when ? when.binds : [];
  return [
    db.prepare(`DELETE FROM passkeys WHERE user_id = ?${w}`).bind(uid, ...b),
    db.prepare(`DELETE FROM device_links WHERE user_id = ?${w}`).bind(uid, ...b),
    db.prepare(`DELETE FROM doc_rows WHERE user_id = ?${w}`).bind(uid, ...b),
    db.prepare(`DELETE FROM docs WHERE user_id = ?${w}`).bind(uid, ...b),
    // 第 5 段：推播訂閱、正在練（原版 removeAccount 一起清）；休息倒數不用清，時間到找不到訂閱就不寄
    db.prepare(`DELETE FROM push_subs WHERE user_id = ?${w}`).bind(uid, ...b),
    db.prepare(`DELETE FROM presence WHERE user_id = ?${w}`).bind(uid, ...b),
    // 第 6 段：個人金鑰（原版 removeAccount 的 revokeTokens）
    db.prepare(`DELETE FROM api_tokens WHERE user_id = ?${w}`).bind(uid, ...b),
    db.prepare(`DELETE FROM users WHERE id = ?${w}`).bind(uid, ...b),
  ];
};
/** 登出所有裝置：版本號加 1，所有舊 cookie 立刻失效。只改 sv 那一格，不把整包舊資料寫回去（同時有別的請求在改這個人的其他欄位也不會被蓋掉） */
export const bumpSessionStmt = (db, uid) =>
  db.prepare("UPDATE users SET data = json_set(data, '$.sv', COALESCE(json_extract(data, '$.sv'), 0) + 1) WHERE id = ?").bind(uid);
