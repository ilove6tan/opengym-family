// 推播提醒（第 5 段）的 7 個接口，加上正在練的回報（D28，原第二批）
// 原版：server.js 3264～3394；規則照原版逐行搬，資料改存 D1（store/push.js）
import { json, readBody, text } from '../http.js';
import { readSession } from '../session.js';
import { pushEndpointError, MAX_PUSH_ENDPOINT } from '../../../../api/net-guard.js';
import { testPush } from '../../../../api/push-messages.js';
import { subByEndpoint, putSubStmts, dropUserSubStmt, presenceSetStmts, presenceHideStmt, presenceDropStmt } from '../store/push.js';
import { topFields } from '../store/docs.js';
import { takeWindow } from '../store/throttle.js';
import { sendPush } from '../push/send.js';
import { boxOf } from '../push/box.js';
import { pushLang } from '../push/lang.js';

void MAX_PUSH_ENDPOINT;
const MAX_SUBS_PER_USER = 20;
const MAX_PUSH_KEY = 256;
const PUSH_KEY_RE = /^[A-Za-z0-9_\-+/]+={0,2}$/;
const pushKeyError = v => (typeof v !== 'string' || !v || v.length > MAX_PUSH_KEY || !PUSH_KEY_RE.test(v) ? 'invalid subscription keys' : null);
// 原版 deviceIdOf：瀏覽器自己編的短代號，其他當沒有
const deviceIdOf = v => (typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : undefined);
// 原版 PUSH_TESTS（10 分鐘 10 次）、REST_TIMER_SETS（1 分鐘 60 次），每個人各算
const PUSH_TESTS = { max: 10, windowMs: 600000 };
const REST_TIMER_SETS = { max: 60, windowMs: 60000 };
async function throttled(ctx, name, win, uid) {
  const wait = await takeWindow(ctx.db, `budget|${name}|${uid}`, win);
  return wait ? json(429, { error: 'too many requests, try again later', code: 'locked', retryAfter: wait }, { 'Retry-After': String(wait) }) : null;
}
// 沒選過語言的人用站上預設語言（push/lang.js，D39）
const langOf = async (ctx, uid) => pushLang(await topFields(ctx.db, uid, ['lang', 'langAuto']), ctx.cfg);
// 原版比對兩組鑰匙用 sha256 加等時比較；這裡兩邊都是使用者自己送的字串，結果一樣
const sameKeys = (a, b) => a?.p256dh === b?.p256dh && a?.auth === b?.auth;

export const pushRoutes = {
  'GET /api/push/public-key': async (ctx) => json(200, { key: ctx.cfg.VAPID?.publicKey }),

  'POST /api/push/subscribe': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const body = await readBody(ctx.req);
    const sub = body.subscription;
    if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return json(400, { error: 'invalid subscription' });
    const bad = pushEndpointError(sub.endpoint) || pushKeyError(sub.keys.p256dh) || pushKeyError(sub.keys.auth);
    if (bad) return json(400, { error: bad });
    const keys = { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) };
    const deviceId = deviceIdOf(body.deviceId);
    const prev = await subByEndpoint(ctx.db, sub.endpoint);
    // 原版：別的帳號的訂閱，只有帶著同一組鑰匙才能搬過來
    if (prev && prev.userId !== user.id && !sameKeys(prev.keys, keys)) return json(409, { error: 'this subscription belongs to another account' });
    const storedDevice = deviceId || prev?.deviceId;
    const rest = { keys, ...(storedDevice ? { deviceId: storedDevice } : {}), created: prev?.created || new Date().toISOString() };
    await ctx.db.batch(putSubStmts(ctx.db, user.id, sub.endpoint, rest, MAX_SUBS_PER_USER));
    return json(200, { ok: true });
  },

  'GET /api/push/status': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const endpoint = new URL(ctx.req.url).searchParams.get('endpoint') || '';
    const row = await subByEndpoint(ctx.db, endpoint);
    return json(200, row && row.userId === user.id ? { subscribed: true, deviceId: row.deviceId || null } : { subscribed: false });
  },

  'POST /api/push/unsubscribe': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const body = await readBody(ctx.req);
    await dropUserSubStmt(ctx.db, user.id, typeof body.endpoint === 'string' ? body.endpoint : '').run();
    return json(200, { ok: true });
  },

  'POST /api/push/test': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const t = await throttled(ctx, 'push.test', PUSH_TESTS, user.id); if (t) return t;
    await sendPush(ctx.db, ctx.cfg, user.id, testPush(await langOf(ctx, user.id)), undefined, ctx.pushOpts);
    return json(200, { ok: true });
  },

  'POST /api/push/rest-timer': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const t = await throttled(ctx, 'push.rest', REST_TIMER_SETS, user.id); if (t) return t;
    const body = await readBody(ctx.req);
    const raw = body.seconds;
    const n = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN;
    if (!(n >= 1)) return json(400, { error: 'seconds required' });
    const sec = Math.min(3600, Math.round(n));
    await boxOf(ctx.env, user.id).schedule(user.id, deviceIdOf(body.deviceId), sec, await langOf(ctx, user.id), typeof body.next === 'string' ? body.next : null);
    return json(200, { ok: true });
  },

  'POST /api/push/rest-timer/cancel': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const body = await readBody(ctx.req);
    await boxOf(ctx.env, user.id).cancel(deviceIdOf(body.deviceId));
    return json(200, { ok: true });
  },

  // 原版 3372：訓練畫面開著時每 20 秒回報；{ active:false } 收掉，原因是 hidden（畫面收到背景）只做記號
  'POST /api/activity': async (ctx) => {
    const user = await readSession(ctx);
    if (!user) return json(401, { error: 'not signed in' });
    const body = await readBody(ctx.req);
    const now = Date.now();
    if (body.active) {
      await ctx.db.batch(presenceSetStmts(ctx.db, user.id, {
        name: text(body.name).slice(0, 60),
        exIdx: +body.exIdx || 0, exTotal: +body.exTotal || 0,
        setsDone: +body.setsDone || 0, setsTotal: +body.setsTotal || 0,
        startedAt: +body.startedAt || now,
      }, now));
    } else if (body.reason === 'hidden') await presenceHideStmt(ctx.db, user.id, now).run();
    else await presenceDropStmt(ctx.db, user.id).run();
    return json(200, { ok: true });
  },
};
