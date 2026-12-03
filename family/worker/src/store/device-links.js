// 換機碼、找回碼（原版 db.deviceLinks）。產碼和雜湊規則直接用原版 api/device-link.js，不抄不改
import { makeLinkCode, hashLinkCode, DEVICE_LINK_TTL_MS, RECOVERY_TTL_MS } from '../../../../api/device-link.js';
export { DEVICE_LINK_TTL_MS, RECOVERY_TTL_MS };

const LENGTH = 12;
const clean = code => (typeof code === 'string' ? code : '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const toLink = r => r && { ...JSON.parse(r.data), h: r.h, userId: r.user_id, exp: r.exp };

/** 刪掉這個人還沒用的碼（原版 dropDeviceLinks）；回傳一句 SQL，給呼叫的人放進同一批 */
export const dropLinksStmt = (db, uid) => db.prepare('DELETE FROM device_links WHERE user_id = ?').bind(uid);

/** 原版 createDeviceLink：同一人只留最新一張；回傳 { code, link, stmts }，stmts 由呼叫的人一起送
 *  when：寫入條件（{ sql, binds }）；不符合時舊碼不刪、新碼不寫。最後一句是寫入，看它的 changes 判斷有沒有成功 */
export function createLinkStmts(db, uid, now = Date.now(), ttlMs = DEVICE_LINK_TTL_MS, extra = {}, when = null) {
  const code = makeLinkCode();
  const link = { h: hashLinkCode(code), userId: uid, exp: now + ttlMs, created: now, ...(extra.kind === 'recovery' ? { kind: 'recovery', by: String(extra.by || 'server') } : {}) };
  const { h, userId, exp, ...rest } = link;
  return {
    code, link,
    stmts: [
      db.prepare('DELETE FROM device_links WHERE exp <= ?').bind(now),
      when ? db.prepare(`DELETE FROM device_links WHERE user_id = ? AND ${when.sql}`).bind(uid, ...when.binds) : dropLinksStmt(db, uid),
      db.prepare(`INSERT INTO device_links (h, user_id, exp, data) SELECT ?, ?, ?, ?${when ? ` WHERE ${when.sql}` : ''}`).bind(h, userId, exp, JSON.stringify(rest), ...(when ? when.binds : [])),
    ],
  };
}

/** 原版 findDeviceLink：長度不對直接當錯；過期的不算 */
export async function findLink(db, code, now = Date.now()) {
  if (clean(code).length !== LENGTH) return null;
  return toLink(await db.prepare('SELECT * FROM device_links WHERE h = ? AND exp > ?').bind(hashLinkCode(code), now).first());
}

/** 原版 recoveryLinkOf：這個人還有效的找回碼 */
export async function recoveryUntil(db, uid, now = Date.now()) {
  const r = await db.prepare("SELECT exp FROM device_links WHERE user_id = ? AND exp > ? AND json_extract(data, '$.kind') = 'recovery' LIMIT 1").bind(uid, now).first();
  return r ? r.exp : null;
}
