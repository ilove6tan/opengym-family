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

// 原版 ownerId()：標了 owner 的管理員；沒有就最早的管理員（原版還有 ADMIN_UIDS，這裡不用）
export async function ownerId(db) {
  const r = await db.prepare(
    'SELECT id FROM users WHERE admin = 1 ORDER BY owner DESC, created ASC, rowid ASC LIMIT 1'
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

// 登出所有裝置：版本號加 1，所有舊 cookie 立刻失效
// 只改 sv 那一格，不把整包舊資料寫回去（同時有別的請求在改這個人的其他欄位也不會被蓋掉）
export async function bumpSessionVersion(db, u) {
  await db.prepare("UPDATE users SET data = json_set(data, '$.sv', COALESCE(json_extract(data, '$.sv'), 0) + 1) WHERE id = ?")
    .bind(u.id).run();
}
