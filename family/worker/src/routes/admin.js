// 管理員：邀請碼（原版 server.js 3564～3599）
import crypto from 'node:crypto';
import { json, readBody, text } from '../http.js';
import { readSession } from '../session.js';
import { isAdmin, namesOf } from '../store/users.js';
import { listInvites, findInvite, insertInvite, deleteUnusedInvite } from '../store/invites.js';

async function requireAdmin(ctx) {
  const user = await readSession(ctx);
  if (!user) return { res: json(401, { error: 'not signed in' }) };
  if (!isAdmin(user)) return { res: json(403, { error: 'forbidden' }) };
  return { user };
}

export const adminRoutes = {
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
