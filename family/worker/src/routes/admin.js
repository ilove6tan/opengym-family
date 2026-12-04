// 管理員：邀請碼（原版 server.js 3564～3599）、管帳號（3398～3561，第 3 段）
import crypto from 'node:crypto';
import { orgFor, afterAccountRemoved } from './trainer.js';
import { json, readBody, text } from '../http.js';
import { readSession } from '../session.js';
import { isAdmin, isOwner, ownerId, namesOf, getUser, listUsers, setFlagStmt, removeAccountStmts, notLastAdmin } from '../store/users.js';
import { usersWithStats, docStats } from '../store/docs.js';
import { recoveryUntil, createLinkStmts, dropLinksStmt, RECOVERY_TTL_MS } from '../store/device-links.js';
import { listInvites, findInvite, insertInvite, deleteUnusedInvite } from '../store/invites.js';
import { usersWithSubs, allLive, hasSubs, presenceDropStmt } from '../store/push.js';


async function requireAdmin(ctx) {
  const user = await readSession(ctx);
  if (!user) return { res: json(401, { error: 'not signed in' }) };
  if (!isAdmin(user)) return { res: json(403, { error: 'forbidden' }) };
  return { user };
}
async function requireOwner(ctx) {
  const a = await requireAdmin(ctx); if (a.res) return a;
  if (!await isOwner(ctx.db, a.user)) return { res: json(403, { error: 'only the owner can do this' }) };
  return a;
}
// 原版 issueRecovery（1952）：找回碼 1 天；產生時這個人所有裝置登出、舊的換機碼作廢
// 寫入條件：還沒被停用；不是擁有者發的就要對方還不是管理員（中間被升成管理員就不發）
// 回傳 null＝條件不符、沒寫
async function issueRecovery(ctx, target, by, byOwner) {
  const { db } = ctx;
  const when = { sql: `EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled = 0${byOwner ? '' : ' AND admin = 0'})`, binds: [target.id] };
  const made = createLinkStmts(db, target.id, Date.now(), RECOVERY_TTL_MS, { kind: 'recovery', by: by ? by.id : 'server' }, when);
  const bump = db.prepare(`UPDATE users SET data = json_set(data, '$.sv', COALESCE(json_extract(data, '$.sv'), 0) + 1) WHERE id = ? AND ${when.sql}`).bind(target.id, ...when.binds);
  // 原版也把他從「正在練」拿掉（寫入條件一樣，失敗就不拿）
  const res = await db.batch([bump, db.prepare(`DELETE FROM presence WHERE user_id = ? AND ${when.sql}`).bind(target.id, ...when.binds), ...made.stmts]);
  return res.at(-1).meta.changes === 1 ? made : null;
}
const bodyUser = async (ctx) => {
  const body = await readBody(ctx.req);
  return { body, u: await getUser(ctx.db, text(body.id)) };
};
const noSuchUser = () => json(404, { error: 'no such user' });

export const adminRoutes = {
  // 原版 3398：全家清單。原版要整份讀每人資料數訓練次數，這裡直接數列（B02 邊界）
  // 有沒有推播、正在練（第 5 段，D28）；管理員看訓練內容（ADMIN_DATA_VIEW）不開，正在練只給開始時間（原版 view 關的樣子）
  'GET /api/admin/users': async (ctx) => {
    const a = await requireAdmin(ctx); if (a.res) return a.res;
    const owner = await ownerId(ctx.db);
    const [subs, live] = await Promise.all([usersWithSubs(ctx.db), allLive(ctx.db)]);
    const users = (await usersWithStats(ctx.db)).map(({ row, workouts, lastSync }) => {
      const u = JSON.parse(row.data || '{}');
      return {
        id: row.id, name: row.name, created: row.created || null,
        disabled: !!row.disabled, admin: !!row.admin, owner: row.id === owner, invitedBy: u.invitedBy || null,
        workouts, lastSync, hasPush: subs.has(row.id), live: live.has(row.id) ? { startedAt: live.get(row.id).startedAt } : null,
      };
    });
    // password_login 永遠沒有（D14）
    return json(200, { users, invite_only: ctx.cfg.INVITE_ONLY, data_view: false, ...(ctx.cfg.TRAINERS ? { trainers: true } : {}), now: Date.now() });
  },

  // 原版 3427：單人頁，只給數字不給內容
  'GET /api/admin/user': async (ctx) => {
    const a = await requireAdmin(ctx); if (a.res) return a.res;
    const id = new URL(ctx.req.url).searchParams.get('id');
    const u = await getUser(ctx.db, id || '');
    if (!u) return noSuchUser();
    const st = await docStats(ctx.db, u.id);
    return json(200, {
      user: {
        id: u.id, name: u.name, created: u.created || null, disabled: !!u.disabled, admin: isAdmin(u), owner: await isOwner(ctx.db, u), invitedBy: u.invitedBy || null,
        recoveryUntil: await recoveryUntil(ctx.db, u.id),
      },
      unit: st.unit, lastSync: st.lastSync, hasPush: await hasSubs(ctx.db, u.id), bytes: st.bytes, counts: st.counts,
      data_view: false,
      // 原版 3447：教練身分、有幾條連線（第 4 段）
      ...(ctx.cfg.TRAINERS ? await (async () => { const org = await orgFor(ctx.db); return { roles: org.rolesOf(u.id), grants: org.get().grants.filter(g => g.memberId === u.id && g.status === 'active').length }; })() : {}),
    });
  },

  // 原版 3481：幫家人產生找回碼。管理員可以幫一般人，擁有者可以幫管理員；擁有者自己用伺服器指令（scripts/recover.mjs）
  'POST /api/admin/user/recovery': async (ctx) => {
    const a = await requireAdmin(ctx); if (a.res) return a.res;
    const { u } = await bodyUser(ctx);
    if (!u) return noSuchUser();
    if (u.id === a.user.id) return json(400, { error: 'you are signed in: add a passkey in Settings instead', code: 'self' });
    if (await isOwner(ctx.db, u)) return json(403, { error: 'the owner recovers with the server command (recover.js)', code: 'owner' });
    const byOwner = await isOwner(ctx.db, a.user);
    if (isAdmin(u) && !byOwner) return json(403, { error: 'only the owner can make a recovery code for an admin' });
    if (u.disabled) return json(400, { error: 'enable the account first', code: 'disabled' });
    const made = await issueRecovery(ctx, u, a.user, byOwner);
    if (!made) return json(409, { error: 'the account changed, reload and try again', code: 'changed' });
    return json(200, { ok: true, name: u.name, code: made.code, expires: made.link.exp });
  },

  // 原版 3494：停用／恢復；停用時還沒用的換機碼作廢（登入檢查本來就擋停用的人）
  'POST /api/admin/user/disable': async (ctx) => {
    const a = await requireAdmin(ctx); if (a.res) return a.res;
    const { body, u } = await bodyUser(ctx);
    if (!u) return noSuchUser();
    if (isAdmin(u)) return json(400, { error: 'cannot disable an admin' });
    const disabled = !!body.disabled;
    // 「不是管理員」寫進同一句，跟同時把他升成管理員的請求不會打架
    await ctx.db.batch([
      ctx.db.prepare('UPDATE users SET disabled = ? WHERE id = ? AND admin = 0').bind(disabled ? 1 : 0, u.id),
      ...(disabled ? [dropLinksStmt(ctx.db, u.id), presenceDropStmt(ctx.db, u.id)] : []),
    ]);
    return json(200, { ok: true, id: u.id, disabled });
  },

  // 原版 3515：刪帳號。不能刪自己、最後一個管理員、擁有者；管理員只有擁有者能刪
  'POST /api/admin/user/delete': async (ctx) => {
    const a = await requireAdmin(ctx); if (a.res) return a.res;
    const { u } = await bodyUser(ctx);
    if (!u) return noSuchUser();
    if (u.id === a.user.id) return json(400, { error: 'you cannot delete your own account' });
    if (isAdmin(u) && (await listUsers(ctx.db)).filter(isAdmin).length <= 1) return json(400, { error: 'cannot delete the last admin' });
    if (await isOwner(ctx.db, u)) return json(400, { error: 'the owner cannot be deleted; hand the role to another admin first' });
    if (isAdmin(u) && !await isOwner(ctx.db, a.user)) return json(403, { error: 'only the owner can delete an admin' });
    // 「刪了還有管理員」寫進同一批，跟同時拿掉別人管理員的請求不會打架
    const res = await ctx.db.batch(removeAccountStmts(ctx.db, u.id, notLastAdmin(u.id)));
    if (res.at(-1).meta.changes !== 1) return (await getUser(ctx.db, u.id)) ? json(400, { error: 'cannot delete the last admin' }) : noSuchUser();
    await afterAccountRemoved(ctx.db, u.id);
    return json(200, { ok: true, id: u.id });
  },

  // 原版 3534：指定／拿掉管理員，只有擁有者能做、不能改自己；停用中的人要先恢復
  'POST /api/admin/user/role': async (ctx) => {
    const o = await requireOwner(ctx); if (o.res) return o.res;
    const { body, u } = await bodyUser(ctx);
    if (!u) return noSuchUser();
    if (u.id === o.user.id) return json(400, { error: 'the owner stays an admin' });
    if (typeof body.admin !== 'boolean') return json(400, { error: 'admin must be true or false' });
    if (body.admin && u.disabled) return json(400, { error: 'enable the account first' });
    // 拿掉管理員時，條件「別人還有管理員」寫進同一句（擁有者同時在另一個分頁刪自己也不會變成沒有管理員）
    if (body.admin) await setFlagStmt(ctx.db, u.id, 'admin', true).run();
    else {
      const res = await ctx.db.batch([
        ctx.db.prepare('UPDATE users SET admin = 0, owner = 0 WHERE id = ?1 AND (SELECT COUNT(*) FROM users WHERE admin = 1 AND id <> ?1) > 0').bind(u.id),
      ]);
      if (res[0].meta.changes !== 1 && (await getUser(ctx.db, u.id))?.admin) return json(400, { error: 'cannot remove the last admin' });
    }
    return json(200, { ok: true, id: u.id, admin: body.admin });
  },

  // 原版 3550：把擁有者交給另一個管理員；原擁有者還是管理員
  'POST /api/admin/owner': async (ctx) => {
    const o = await requireOwner(ctx); if (o.res) return o.res;
    const { u } = await bodyUser(ctx);
    if (!u) return noSuchUser();
    if (u.id === o.user.id) return json(400, { error: 'you already are the owner' });
    if (!isAdmin(u) || u.disabled) return json(400, { error: 'make them an admin first' });
    await ctx.db.prepare('UPDATE users SET owner = (id = ?)').bind(u.id).run();
    return json(200, { ok: true, id: u.id });
  },

  'GET /api/admin/invites': async (ctx) => {
    const a = await requireAdmin(ctx); if (a.res) return a.res;
    const list = await listInvites(ctx.db);
    const names = await namesOf(ctx.db, list.filter(i => i.usedBy).map(i => i.usedBy));
    const invites = list.map(i => ({ ...i, usedByName: i.usedBy ? names[i.usedBy] || null : null }));
    return json(200, { invites, invite_only: ctx.cfg.INVITE_ONLY });
  },

  'POST /api/admin/invites/new': async (ctx) => {
    const a = await requireAdmin(ctx); if (a.res) return a.res;
    const body = await readBody(ctx.req);
    // 16 個十六進位字（64 位元），跟原版一樣
    for (;;) {
      const invite = { code: crypto.randomBytes(8).toString('hex').toUpperCase(), note: text(body.note).slice(0, 60), createdBy: a.user.id, created: new Date().toISOString() };
      if (await insertInvite(ctx.db, invite)) return json(200, { invite });
    }
  },

  'POST /api/admin/invites/revoke': async (ctx) => {
    const a = await requireAdmin(ctx); if (a.res) return a.res;
    const body = await readBody(ctx.req);
    const inv = await findInvite(ctx.db, text(body.code).toUpperCase());
    if (!inv) return json(404, { error: 'no such code' });
    if (inv.usedBy) return json(400, { error: 'already used, cannot revoke' });
    if (!await deleteUnusedInvite(ctx.db, inv.code)) return json(400, { error: 'already used, cannot revoke' });
    return json(200, { ok: true });
  },
};
