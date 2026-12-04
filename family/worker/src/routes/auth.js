// 帳號：註冊、登入、登出（只有 Face ID；密碼登入不做，D14）
// 每個處理函式對應原版 api/server.js 同名的那一條，行號寫在旁邊方便對照
import crypto from 'node:crypto';
import { trainerRolesOf } from './trainer.js';
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { json, readBody, text } from '../http.js';
import { sessionOf, readSession, makeSession, sessionCookie, clearCookie } from '../session.js';
import { putChallenge, takeChallenge } from '../store/challenges.js';
import { getUser, countUsers, publicUser, bumpSessionStmt, dataOf } from '../store/users.js';
import { dropLinksStmt } from '../store/device-links.js';
import { getCred, credInsert, touchCred, transportsOf } from '../store/passkeys.js';
import { validInvite, burnInviteStmt } from '../store/invites.js';
import { verifyError, isMisconfigured } from '../verify-error.js';
import { dropAllSubsStmt } from '../store/push.js';
import { tokensOf } from '../store/tokens.js';
import { logToken } from './tokens.js';
import { revokeTokens } from '../../../../api/tokens.js';


const verifyAnswer = (cfg, e) => ({
  error: verifyError(e, { rpId: cfg.RP_ID, origin: cfg.ORIGIN }),
  ...(isMisconfigured(e) ? { code: 'origin-mismatch', expected: cfg.ORIGIN } : {}),
});
const expired = () => json(400, { error: 'challenge expired, try again', code: 'challenge-expired' });

export const authRoutes = {
  // 原版 2572
  'GET /api/health': async ({ db }) => json(200, { ok: true, users: await countUsers(db), writable: true }),

  // 原版 2581。沒做的功能（AI 教練、個人金鑰、上傳）不回，前端就不顯示；之後的段落做了再加
  'GET /api/config': async (ctx) => {
    const { cfg } = ctx;
    const user = await readSession(ctx);
    return json(200, {
      invite_only: cfg.INVITE_ONLY, allow_guest: cfg.ALLOW_GUEST,
      signed_in: !!user,
      ...(user ? { gzip_body: true } : {}),
      // 原版 2611：有登入才說有個人金鑰、/mcp 開著（設定頁靠這個決定顯不顯示）
      ...(cfg.API_TOKENS && user ? { api_tokens: true, ...(cfg.MCP ? { mcp: true } : {}) } : {}),
      ...(cfg.DEFAULT_LANG ? { default_lang: cfg.DEFAULT_LANG } : {}),
      ...(user ? { coach: null } : {}),
      // 原版 2628：教練功能開著、有登入才給；roles 決定手機顯不顯示教練頁（每個接口還會再檢查）
      ...(cfg.TRAINERS && user ? { trainers: { on: true, leadAccess: 'row', roles: await trainerRolesOf(ctx.db, user.id) } } : {}),
    });
  },

  // 原版 2639
  'GET /api/me': async (ctx) => {
    const s = await sessionOf(ctx);
    if (!s) return json(401, { error: 'not signed in' });
    const { cfg, db } = ctx;
    const renew = s.bearer && s.kind !== 'c' && s.exp - Date.now() < cfg.SESSION_DAYS * 86400000 / 2;
    return json(200, { user: await publicUser(db, s.user), ...(renew ? { token: makeSession(cfg, s.user) } : {}) });
  },

  // 原版 2647
  'POST /api/register/options': async ({ cfg, db, req }) => {
    const body = await readBody(req);
    const name = text(body.name).trim().slice(0, 40);
    if (!name) return json(400, { error: 'name required' });
    const code = text(body.code).trim().toUpperCase();
    if (cfg.INVITE_ONLY && !await validInvite(db, code)) {
      return json(403, { error: 'a valid invite code is required', code: 'invite' });
    }
    const uid = crypto.randomBytes(12).toString('base64url');
    const options = await generateRegistrationOptions({
      rpName: cfg.RP_NAME, rpID: cfg.RP_ID,
      userID: new TextEncoder().encode(uid), userName: name, userDisplayName: name,
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
      excludeCredentials: [],
    });
    const cid = await putChallenge(db, { kind: 'register', challenge: options.challenge, name, uid, code });
    return json(200, { cid, options });
  },

  // 原版 2669
  'POST /api/register/verify': async ({ cfg, db, req }) => {
    const body = await readBody(req);
    const c = await takeChallenge(db, body.cid);
    if (!c || c.kind !== 'register' || !c.uid) return expired();
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: body.credential, expectedChallenge: c.challenge,
        expectedOrigin: cfg.ORIGIN, expectedRPID: cfg.RP_ID, requireUserVerification: false,
      });
    } catch (e) { return json(400, verifyAnswer(cfg, e)); }
    if (!verification.verified) return json(400, { error: 'not verified' });
    const { credential } = verification.registrationInfo;
    if (await getCred(db, credential.id)) return json(409, { error: 'credential already registered' });

    const created = new Date().toISOString();
    const extra = cfg.INVITE_ONLY ? { invitedBy: c.code } : {};
    const stmts = [];
    // 邀請碼：只有「還沒被用過」才會用掉；帳號只在這張碼確實是這個人用掉時才建立（同一批寫入，不會兩個人搶到同一張）
    if (cfg.INVITE_ONLY) stmts.push(burnInviteStmt(db, c.code, c.uid, created));
    // 第一個帳號自動是管理員兼擁有者（原版 claimFirstAdmin）；用同一句 SQL 判斷，不會兩個人同時當第一個
    const first = cfg.FIRST_USER_ADMIN ? '(SELECT COUNT(*) = 0 FROM users)' : '0';
    stmts.push(db.prepare(
      `INSERT INTO users (id, name, admin, owner, disabled, created, data)
       SELECT ?1, ?2, ${first}, ${first}, 0, ?3, ?4
       WHERE ${cfg.INVITE_ONLY ? 'EXISTS (SELECT 1 FROM invites WHERE code = ?5 AND used_by = ?1)' : '1'}`
    ).bind(c.uid, c.name, created, dataOf(extra), ...(cfg.INVITE_ONLY ? [c.code] : [])));
    stmts.push(credInsert(db, {
      id: credential.id, userId: c.uid,
      publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      counter: credential.counter || 0,
      transports: transportsOf(body.credential?.response?.transports),
      created, lastUsed: created,
    }));
    let results;
    try { results = await db.batch(stmts); }
    catch (e) {
      // 先查沒有、寫入時才撞到同一個憑證：整批不寫，回原版的 409
      if (/UNIQUE constraint failed: passkeys\.id/.test(String(e?.message))) return json(409, { error: 'credential already registered' });
      throw e;
    }
    const userInsert = results[cfg.INVITE_ONLY ? 1 : 0];
    if (userInsert.meta.changes !== 1) {
      return json(403, { error: 'invite code is no longer valid, ask for a new one', code: 'invite' });
    }
    const user = await getUser(db, c.uid);
    return json(200, { user: await publicUser(db, user) }, { 'Set-Cookie': sessionCookie(cfg, user) });
  },

  // 原版 2725
  'POST /api/login/options': async ({ cfg, db }) => {
    const options = await generateAuthenticationOptions({ rpID: cfg.RP_ID, userVerification: 'preferred', allowCredentials: [] });
    const cid = await putChallenge(db, { kind: 'login', challenge: options.challenge });
    return json(200, { cid, options });
  },

  // 原版 2733
  'POST /api/login/verify': async ({ cfg, db, req }) => {
    const body = await readBody(req);
    const c = await takeChallenge(db, body.cid);
    if (c?.kind !== 'login') return expired();
    const cred = await getCred(db, body.credential?.id);
    if (!cred) return json(404, { error: 'unknown passkey, create a profile first', code: 'unknown-credential' });
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response: body.credential, expectedChallenge: c.challenge,
        expectedOrigin: cfg.ORIGIN, expectedRPID: cfg.RP_ID, requireUserVerification: false,
        credential: { id: cred.id, publicKey: Buffer.from(cred.publicKey, 'base64url'), counter: cred.counter, transports: cred.transports },
      });
    } catch (e) { return json(400, verifyAnswer(cfg, e)); }
    if (!verification.verified) return json(400, { error: 'not verified' });
    await touchCred(db, cred, verification.authenticationInfo.newCounter, new Date().toISOString());
    const user = await getUser(db, cred.userId);
    if (!user) return json(500, { error: 'user missing' });
    if (user.disabled) return json(403, { error: 'this account has been disabled', code: 'disabled' });
    return json(200, { user: await publicUser(db, user) }, { 'Set-Cookie': sessionCookie(cfg, user) });
  },

  // 原版 2790
  'POST /api/logout': async ({ cfg }) => json(200, { ok: true }, { 'Set-Cookie': clearCookie(cfg) }),

  // 原版 2802。原版同時清掉配對碼、換機碼、個人金鑰、推播訂閱；換機碼第 3 段、推播訂閱第 5 段補上，
  // 個人金鑰第 6 段才有，做那段時要回來這裡補（現況已知問題）
  'POST /api/logout/all': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    // 第 6 段：個人金鑰全部收回（原版 2813：版本號換了本來就不能用，連紀錄一起收掉）
    const t = await tokensOf(ctx.db, user.id);
    const gone = revokeTokens(t.box, user.id);
    await ctx.db.batch([bumpSessionStmt(ctx.db, user.id), dropLinksStmt(ctx.db, user.id), dropAllSubsStmt(ctx.db, user.id), ...t.stmts()]);
    for (const r of gone) await logToken(ctx.db, user.id, 'token.end', r);
    return json(200, { ok: true }, { 'Set-Cookie': clearCookie(ctx.cfg) });
  },
};
