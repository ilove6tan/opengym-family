// 管理員：邀請碼（原版 server.js 3564～3599）、管帳號（3398～3561，第 3 段）
import crypto from 'node:crypto';
import { json, readBody, text } from '../http.js';
import { readSession } from '../session.js';
import { isAdmin, isOwner, ownerId, namesOf, getUser, listUsers, setFlagStmt, removeAccountStmts, bumpSessionStmt } from '../store/users.js';
import { usersWithStats, docStats } from '../store/docs.js';
import { recoveryUntil, createLinkStmts, dropLinksStmt, RECOVERY_TTL_MS } from '../store/device-links.js';
import { listInvites, findInvite, insertInvite, deleteUnusedInvite } from '../store/invites.js';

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
async function issueRecovery(ctx, target, by) {
  const { db } = ctx;
  const made = createLinkStmts(db, target.id, Date.now(), RECOVERY_TTL_MS, { kind: 'recovery', by: by ? by.id : 'server' });
  await db.batch([bumpSessionStmt(db, target.id), ...made.stmts]);
  return made;
}
const bodyUser = async (ctx) => {
  const body = await readBody(ctx.req);
  return { body, u: await getUser(ctx.db, text(body.id)) };
};
const noSuchUser = () => json(404, { error: 'no such user' });

export const adminRoutes = {
  // 原版 3398：全家清單。原版要整份讀每人資料數訓練次數，這裡直接數列（B02 邊界）
  // 「正在練」是第二批、推播是第 5 段，先固定回沒有；管理員看訓練內容（ADMIN_DATA_VIEW）不開
  'GET /api/admin/users': async (ctx) => {
    const a = await requireAdmin(ctx); if (a.res) return a.res;
    const owner = await ownerId(ctx.db);
    const users = (await usersWithStats(ctx.db)).map(({ row, workouts, lastSync }) => {
      const u = JSON.parse(row.data || '{}');
      return {
        id: row.id, name: row.name, created: row.created || null,
        disabled: !!row.disabled, admin: !!row.admin, owner: row.id === owner, invitedBy: u.invitedBy || null,
        workouts, lastSync, hasPush: false, live: null,
      };
    });
    // trainers 在第 4 段教練功能做好後才回；password_login 永遠沒有（D14）
    return json(200, { users, invite_only: ctx.cfg.INVITE_ONLY, data_view: false, now: Date.now() });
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
      unit: st.unit, lastSync: st.lastSync, hasPush: false, bytes: st.bytes, counts: st.counts,
      data_view: false,
    });
  },

  // 原版 3481：幫家人產生找回碼。管理員可以幫一般人，擁有者可以幫管理員；擁有者自己用伺服器指令（scripts/recover.mjs）
  'POST /api/admin/user/recovery': async (ctx) => {
    const a = await requireAdmin(ctx); if (a.res) return a.res;
    const { u } = await bodyUser(ctx);
    if (!u) return noSuchUser();
    if (u.id === a.user.id) return json(400, { error: 'you are signed in: add a passkey in Settings instead', code: 'self' });
    if (await isOwner(ctx.db, u)) return json(403, { error: 'the owner recovers with the server command (recover.js)', code: 'owner' });
    if (isAdmin(u) && !await isOwner(ctx.db, a.user)) return json(403, { error: 'only the owner can make a recovery code for an admin' });
    if (u.disabled) return json(400, { error: 'enable the account first', code: 'disabled' });
    const { code, link } = await issueRecovery(ctx, u, a.user);
    return json(200, { ok: true, name: u.name, code, expires: link.exp });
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
      ...(disabled ? [dropLinksStmt(ctx.db, u.id)] : []),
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
    await ctx.db.batch(removeAccountStmts(ctx.db, u.id));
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
    await ctx.db.batch(body.admin ? [setFlagStmt(ctx.db, u.id, 'admin', true)] : [setFlagStmt(ctx.db, u.id, 'admin', false), setFlagStmt(ctx.db, u.id, 'owner', false)]);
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
