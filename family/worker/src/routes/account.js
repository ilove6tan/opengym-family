// 帳號設定：自己的 Face ID 管理、刪自己的帳號、換新手機（第 3 段）
// 每個處理函式對應原版 api/server.js 同名的那一條，行號寫在旁邊方便對照
// Face ID 清單、改名、「最後一支不能刪」的規則直接用原版 api/passkeys-store.js，不抄不改
import { generateRegistrationOptions, verifyRegistrationResponse, verifyAuthenticationResponse } from '@simplewebauthn/server';
import { afterAccountRemoved } from './trainer.js';
import { listPasskeys, passkeyName, passkeyRemovalRefused, MAX_PASSKEYS } from '../../../../api/passkeys-store.js';
import { json, readBody, text } from '../http.js';
import { sessionOf, readSession, sessionVersion, sessionCookie, clearCookie, makeSession } from '../session.js';
import { putChallenge, takeChallenge } from '../store/challenges.js';
import { getUser, publicUser, lastAdminLeaving, removeAccountStmts, stillLive, notLastAdmin } from '../store/users.js';
import { getCred, touchCred, transportsOf, credInsert, listCreds, renameCred, deleteCredStmt } from '../store/passkeys.js';
import { createLinkStmts, findLink } from '../store/device-links.js';
import { createPairing, takePairing } from '../store/pairings.js';
import { addressOf, strike } from '../store/throttle.js';
import { verifyError, isMisconfigured } from '../verify-error.js';

const LIMIT = { error: `a profile can have at most ${MAX_PASSKEYS} passkeys`, code: 'passkey-limit' };
const LINK_INVALID = { error: 'that code is wrong, used or expired', code: 'link-invalid' };
const notSignedIn = () => json(401, { error: 'not signed in' });
const expired = () => json(400, { error: 'challenge expired, try again', code: 'challenge-expired' });
const verifyAnswer = (cfg, e) => ({
  error: verifyError(e, { rpId: cfg.RP_ID, origin: cfg.ORIGIN }),
  ...(isMisconfigured(e) ? { code: 'origin-mismatch', expected: cfg.ORIGIN } : {}),
});

// 原版 passkeyState（1963）：沒有密碼登入，所以 password 永遠 false、其他登入方式 0 種
async function passkeyState(db, u) {
  const passkeys = listPasskeys({ creds: await listCreds(db, u.id) }, u.id);
  return { passkeys, password: false, lastWayIn: passkeys.length <= 1 };
}

// 原版 proveOwner（1554）＋passkeyStepUp（1484）：改登入方式前，再做一次 Face ID 證明是本人
// （登入的 cookie 可能被別人拿走，光有 cookie 不能加 Face ID、產生換機碼、刪帳號）
// 回傳 null＝通過；否則是要直接回的錯誤
async function proveOwner(ctx, user, body) {
  const { cfg, db } = ctx;
  if (!body.credential) return json(403, { error: 'confirm with your passkey first', code: 'passkey-required' });
  const fail = () => json(403, { error: 'the passkey could not be verified', code: 'passkey' });
  const c = await takeChallenge(db, text(body.cid));
  const cred = c?.kind === 'login' && await getCred(db, body.credential?.id);
  if (!cred || cred.userId !== user.id) return fail();
  try {
    const v = await verifyAuthenticationResponse({
      response: body.credential, expectedChallenge: c.challenge, expectedOrigin: cfg.ORIGIN, expectedRPID: cfg.RP_ID,
      requireUserVerification: false,
      credential: { id: cred.id, publicKey: Buffer.from(cred.publicKey, 'base64url'), counter: cred.counter, transports: cred.transports },
    });
    if (!v.verified) return fail();
    await touchCred(db, cred, v.authenticationInfo.newCounter, new Date().toISOString());
    return null;
  } catch { return fail(); }
}

// 上面都有等待：中間可能有人按了「所有裝置登出」、被停用、被刪。重讀一次，還是同一個登入版本才算數
async function stillSignedIn(ctx, user) {
  const now = await getUser(ctx.db, user.id);
  return !!now && !now.disabled && sessionVersion(now) === sessionVersion(user) ? now : null;
}

// 原版 moreOptions（1977）：同一個帳號再加一支；已經有的排除，手機有那支就會說已經有了
async function moreOptions(ctx, user) {
  const creds = await listCreds(ctx.db, user.id);
  return generateRegistrationOptions({
    rpName: ctx.cfg.RP_NAME, rpID: ctx.cfg.RP_ID,
    userID: new TextEncoder().encode(user.id), userName: user.name, userDisplayName: user.name,
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
    excludeCredentials: creds.map(c => ({ id: c.id, transports: c.transports || [] })),
  });
}

// 原版 newPasskey（1987）：驗證新 Face ID，回傳要存的那筆；失敗回錯誤
async function newPasskey(ctx, c, body) {
  const { cfg } = ctx;
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: body.credential, expectedChallenge: c.challenge, expectedOrigin: cfg.ORIGIN, expectedRPID: cfg.RP_ID,
      requireUserVerification: false,
    });
  } catch (e) { return { res: json(400, verifyAnswer(cfg, e)) }; }
  if (!verification.verified) return { res: json(400, { error: 'not verified' }) };
  const { credential } = verification.registrationInfo;
  return {
    cred: {
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      counter: credential.counter || 0,
      transports: transportsOf(body.credential?.response?.transports),
      name: body.name,
    },
  };
}

// 原版 addPasskeyRecord（passkeys-store.js）的 D1 版：已經有這支、或滿 20 支（room＝這批會先讓出幾支）就擋
// 回傳 { row } 是要存的那筆（名字照原版規則整理過）；{ error, code } 是擋下
async function credRow(db, userId, cred, { created = new Date().toISOString(), lastUsed = null, room = 0 } = {}) {
  if (await getCred(db, cred.id)) return { error: 'credential already registered', code: 'credential-exists' };
  if ((await listCreds(db, userId)).length - room >= MAX_PASSKEYS) return LIMIT;
  const name = passkeyName(cred.name);
  const { name: _n, ...rest } = cred;
  return { row: { ...rest, ...(name ? { name } : {}), userId, created, lastUsed } };
}
const credExists = e => /UNIQUE constraint failed: passkeys\.id/.test(String(e?.message));

export const accountRoutes = {
  // 原版 2016
  'GET /api/account/passkeys': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return notSignedIn();
    return json(200, { ...await passkeyState(ctx.db, user), ...(await lastAdminLeaving(ctx.db, user) ? { deleteBlocked: 'last-admin' } : {}) });
  },

  // 原版 2027：加一支，第一步。先證明是本人，再給選項；挑戰碼記下這次的登入版本
  'POST /api/account/passkeys/options': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return notSignedIn();
    const body = await readBody(ctx.req);
    if ((await listCreds(ctx.db, user.id)).length >= MAX_PASSKEYS) return json(409, LIMIT);
    const refused = await proveOwner(ctx, user, body);
    if (refused) return refused;
    if (!await stillSignedIn(ctx, user)) return notSignedIn();
    const options = await moreOptions(ctx, user);
    const cid = await putChallenge(ctx.db, { challenge: options.challenge, uid: user.id, kind: 'add', sv: sessionVersion(user) });
    return json(200, { cid, options });
  },

  // 原版 2042
  'POST /api/account/passkeys/verify': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return notSignedIn();
    const body = await readBody(ctx.req);
    const c = await takeChallenge(ctx.db, text(body.cid));
    if (!c || c.kind !== 'add' || c.uid !== user.id) return expired();
    const made = await newPasskey(ctx, c, body);
    if (made.res) return made.res;
    const now = await stillSignedIn(ctx, user);
    if (!now || sessionVersion(now) !== c.sv) return notSignedIn();
    const added = await credRow(ctx.db, user.id, made.cred);
    if (added.error) return json(409, { error: added.error, code: added.code });
    // 寫入那一句再確認一次「還是同一個登入版本、沒被停用」：中間有人按所有裝置登出，這支就不加（原版同步執行沒有空檔）
    let ins;
    try { ins = await credInsert(ctx.db, added.row, stillLive(user.id, c.sv)).run(); }
    catch (e) { if (credExists(e)) return json(409, { error: 'credential already registered', code: 'credential-exists' }); throw e; }
    if (ins.meta.changes !== 1) return notSignedIn();
    return json(200, { ok: true, ...await passkeyState(ctx.db, user) });
  },

  // 原版 2064
  'POST /api/account/passkeys/rename': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return notSignedIn();
    const body = await readBody(ctx.req);
    if (!await renameCred(ctx.db, user.id, text(body.id), passkeyName(body.name))) return json(404, { error: 'passkey not found', code: 'not-found' });
    return json(200, { ok: true, ...await passkeyState(ctx.db, user) });
  },

  // 原版 2081：最後一支不刪；擋下的情況在要 Face ID 證明之前就先回（不用白按一次）
  // 刪掉一支時，還沒用的換機碼一起作廢（那支可能是弄丟的手機產生的）
  'DELETE /api/account/passkeys': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return notSignedIn();
    const id = new URL(ctx.req.url).searchParams.get('id') || '';
    const body = await readBody(ctx.req);
    const refuse = r => json(r.code === 'last-way-in' ? 409 : 404, { error: r.error, code: r.code });
    const refusedFor = async () => passkeyRemovalRefused({ creds: await listCreds(ctx.db, user.id) }, user.id, id, 0);
    let r = await refusedFor();
    if (r) return refuse(r);
    const refused = await proveOwner(ctx, user, body);
    if (refused) return refused;
    if (!await stillSignedIn(ctx, user)) return notSignedIn();
    // 換機碼只在那支真的刪掉時才作廢（刪不成、例如同時另一支被刪而變成最後一支，就不動）
    const [del] = await ctx.db.batch([
      deleteCredStmt(ctx.db, user.id, id),
      ctx.db.prepare('DELETE FROM device_links WHERE user_id = ?1 AND NOT EXISTS (SELECT 1 FROM passkeys WHERE id = ?2)').bind(user.id, id),
    ]);
    if (del.meta.changes !== 1) { r = await refusedFor(); return refuse(r || { error: 'passkey not found', code: 'not-found' }); }
    return json(200, { ok: true, ...await passkeyState(ctx.db, user) });
  },

  // 原版 2868：已登入的網頁產生手機 App 配對碼（5 分鐘、用一次）。配對碼會變成一把會一直續期的手機登入憑證，
  // 所以跟換機碼一樣要先 Face ID 證明是本人（光有 cookie 可能是被拿走的）
  'POST /api/pair/create': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return notSignedIn();
    const body = await readBody(ctx.req);
    const refused = await proveOwner(ctx, user, body);
    if (refused) return refused;
    const now = await stillSignedIn(ctx, user);
    if (!now) return notSignedIn();
    return json(200, { code: await createPairing(ctx.db, now, sessionVersion(now)) });
  },

  // 原版 2888：手機 App 自己呼叫，不用登入，配對碼就是憑證。碼錯、過期、用過、帳號停用或刪掉都回同一句
  'POST /api/pair/redeem': async (ctx) => {
    const body = await readBody(ctx.req);
    const p = await takePairing(ctx.db, text(body.code).trim().toUpperCase());
    const user = p && await getUser(ctx.db, p.uid);
    if (!user || user.disabled || sessionVersion(user) !== p.sv) {
      return json(400, { error: 'invalid or expired code', code: 'pair-invalid' });
    }
    return json(200, { token: makeSession(ctx.cfg, user), user: await publicUser(ctx.db, user) });
  },

  // 原版 2103：舊手機產生換機碼（10 分鐘），新手機輸入
  'POST /api/account/device-link': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return notSignedIn();
    const body = await readBody(ctx.req);
    if ((await listCreds(ctx.db, user.id)).length >= MAX_PASSKEYS) return json(409, LIMIT);
    const refused = await proveOwner(ctx, user, body);
    if (refused) return refused;
    if (!await stillSignedIn(ctx, user)) return notSignedIn();
    // 寫入條件同上：中間被登出、停用、管理員發了找回碼，就不寫新碼、也不刪掉管理員剛發的找回碼
    const { code, link, stmts } = createLinkStmts(ctx.db, user.id, Date.now(), undefined, {}, stillLive(user.id, sessionVersion(user)));
    const res = await ctx.db.batch(stmts);
    if (res.at(-1).meta.changes !== 1) return notSignedIn();
    return json(200, { code, expires: link.exp });
  },

  // 原版 2126：新手機（還沒登入）輸入碼，拿到新增 Face ID 的選項。碼不在這裡用掉（Face ID 視窗不小心關掉可以再試）
  'POST /api/device-link/options': async (ctx) => {
    const { db } = ctx;
    const body = await readBody(ctx.req);
    const link = await findLink(db, text(body.code));
    if (!link) { await strike(db, 'link', addressOf(ctx.req)); return json(400, LINK_INVALID); }
    const user = await getUser(db, link.userId);
    if (!user || user.disabled) return json(400, LINK_INVALID);
    // 找回碼在 Face ID 滿了的帳號也能用：最久沒用的那支會讓位（verify）
    if (link.kind !== 'recovery' && (await listCreds(db, user.id)).length >= MAX_PASSKEYS) return json(409, LIMIT);
    const options = await moreOptions(ctx, user);
    const cid = await putChallenge(db, { challenge: options.challenge, uid: user.id, kind: 'link', lh: link.h });
    return json(200, { cid, options, id: user.id, name: user.name, ...(link.kind === 'recovery' ? { recovery: true } : {}) });
  },

  // 原版 2151：存新 Face ID、碼作廢、這支手機直接登入。兩個請求同時用同一張碼，只有先完成的那個成功
  'POST /api/device-link/verify': async (ctx) => {
    const { db } = ctx;
    const body = await readBody(ctx.req);
    const code = text(body.code);
    const c = await takeChallenge(db, text(body.cid));
    const link = await findLink(db, code);
    if (!link) { await strike(db, 'link', addressOf(ctx.req)); return json(400, LINK_INVALID); }
    if (!c || c.kind !== 'link' || c.lh !== link.h || c.uid !== link.userId) return expired();
    const made = await newPasskey(ctx, c, body);
    if (made.res) return made.res;
    const user = await getUser(db, link.userId);
    if (!user || user.disabled) return json(400, LINK_INVALID);
    const recovery = link.kind === 'recovery';
    const stmts = [];
    // 找回碼、Face ID 滿了：最久沒用的那支讓位
    const creds = await listCreds(db, user.id);
    if (recovery && creds.length >= MAX_PASSKEYS) {
      const oldest = listPasskeys({ creds }, user.id).slice().sort((a, b) => String(a.lastUsed || a.created || '').localeCompare(String(b.lastUsed || b.created || '')))[0];
      // 碼還在才讓位（碼被別人先用掉時，這支不能被白刪）
      // 條件跟下面新增那句相同（碼還在、帳號沒停用），不會刪了舊的卻加不進新的
      if (oldest) stmts.push(db.prepare(
        `DELETE FROM passkeys WHERE id = ?1 AND user_id = ?2
           AND EXISTS (SELECT 1 FROM users WHERE id = ?2 AND disabled = 0)
           AND EXISTS (SELECT 1 FROM device_links WHERE h = ?3 AND user_id = ?2 AND exp > ?4)`).bind(oldest.id, user.id, link.h, Date.now()));
    }
    const created = new Date().toISOString();
    const added = await credRow(db, user.id, made.cred, { created, lastUsed: created, room: stmts.length });
    if (added.error) return json(409, { error: added.error, code: added.code });
    // 碼還在（沒過期、沒被別人先用）、帳號沒被停用才加這支 Face ID，然後碼作廢；同一批是同一個交易，兩個請求搶同一張碼只有一個加得進去
    const now = Date.now();
    const { id, userId, created: c0, lastUsed, ...rest } = added.row;
    let res;
    try {
      res = await db.batch([
        ...stmts,
        db.prepare(
          `INSERT INTO passkeys (id, user_id, created, last_used, data)
           SELECT ?1, ?2, ?3, ?4, ?5
           WHERE EXISTS (SELECT 1 FROM users WHERE id = ?2 AND disabled = 0)
             AND EXISTS (SELECT 1 FROM device_links WHERE h = ?6 AND user_id = ?2 AND exp > ?7)`
        ).bind(id, userId, c0, lastUsed, JSON.stringify(rest), link.h, now),
        db.prepare('DELETE FROM device_links WHERE h = ?').bind(link.h),
      ]);
    } catch (e) {
      if (credExists(e)) return json(409, { error: 'credential already registered', code: 'credential-exists' });
      throw e;
    }
    if (res[stmts.length].meta.changes !== 1) return json(400, LINK_INVALID);
    return json(200, { user: await publicUser(db, user) }, { 'Set-Cookie': sessionCookie(ctx.cfg, user) });
  },

  // 原版 2835：刪自己的帳號。要打一次自己的名字，再做一次 Face ID 證明
  // 原版的手機 App 配對可以免 Face ID（'device'），我們沒有手機 App 配對，一律要 Face ID
  'POST /api/account/delete': async (ctx) => {
    const s = await sessionOf(ctx);
    if (!s) return notSignedIn();
    const { user } = s;
    const body = await readBody(ctx.req);
    if (typeof body.name !== 'string' || body.name.trim() !== user.name) {
      return json(400, { error: 'type the account name to confirm', code: 'confirm-name' });
    }
    const refuseLastAdmin = () => json(409, { error: 'the last admin cannot leave while other profiles remain', code: 'last-admin' });
    if (await lastAdminLeaving(ctx.db, user)) return refuseLastAdmin();
    const refused = await proveOwner(ctx, user, body);
    if (refused) return refused;
    if (!await stillSignedIn(ctx, user)) return notSignedIn();
    if (await lastAdminLeaving(ctx.db, user)) return refuseLastAdmin();
    // 「不是最後一個管理員」寫進每一句刪除：兩個管理員同時刪自己，後到的那批會被擋
    const res = await ctx.db.batch(removeAccountStmts(ctx.db, user.id, notLastAdmin(user.id)));
    if (res.at(-1).meta.changes !== 1) return (await getUser(ctx.db, user.id)) ? refuseLastAdmin() : notSignedIn();
    await afterAccountRemoved(ctx.db, user.id);
    return json(200, { ok: true }, { 'Set-Cookie': clearCookie(ctx.cfg) });
  },
};
