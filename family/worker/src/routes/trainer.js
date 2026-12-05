// 家人教練（第 4 段）：原版 api/trainers/routes.js（家人這邊、教練這邊）和 dashboard-routes.js（看進度、改資料、收件匣、復原）
// 搬法（改動單「怎麼搬」）：
//   教練關係：原版 org-store.js、權限 permissions.js 一行不改，資料每次從 D1 一列讀出來（store/org.js），有改才寫回
//   分享紀錄：store/share.js（原版 share-log.js 的 D1 版，每個函式要 await）
//   家人資料：trainer/member-doc.js（舊訓練紀錄只讀精簡內容；寫入走 commitDelta）
//   分享範圍、進度摘要、改資料白名單、同意書：原版 scopes.js、projections.js、ops.js、consent.js 直接用
// 刻意跟原版不同（改動單第 4 節、D22～D24）：
//   不做健身房、館長（/api/sharing/leave、/api/gym*、/api/trainer/leave-gym 都沒有）
//   同意書預設的課表等級是「直接改」（FAMILY_DEFAULTS，D24）
//   推播第 5 段接上（原版 notify.push）；活動紀錄（audit）第二批才有，這裡不記
//   照片（R2）還沒做：照片類別照原版保留，教練點照片一律「沒有這張」
// 每一段旁邊註明原版行號，對照組 baseline/scenario-d.mjs 逐步比回應
import { json, readBody } from '../http.js';
import { readSession } from '../session.js';
import { pushLang } from '../push/lang.js';
import { listUsers, isAdmin } from '../store/users.js';
import { loadOrg, OrgBusy } from '../store/org.js';
import { createShareStore } from '../store/share.js';
import { takeWindow, strikeKey, pausedKey, clearKey, addressOf } from '../store/throttle.js';
import { readFor, readDetail, writeAs } from '../trainer/member-doc.js';
import { OrgError, normalizeCode } from '../../../../api/trainers/org-store.js';
import { createPermissions } from '../../../../api/permissions.js';
import { cleanScopes, leadScopes, TRAINER_DEFAULTS, CATEGORY_IDS } from '../../../../api/trainers/scopes.js';
import { currentConsent, consentCurrent } from '../../../../api/consent.js';
import { summarize, project, customNames, progressPhotos } from '../../../../api/trainers/projections.js';
import { cleanOps, applyOps, applyRestores, fingerprintOf, OpError, OP_CATEGORY, customCopy, routineCopy } from '../../../../api/trainers/ops.js';
import { originFor } from '../../../../api/origin.js';
import { BUDGETS } from '../../../../api/budgets.js';
import { trainerPush } from '../../../../api/trainers/notify.js';
import { topFields } from '../store/docs.js';
import { sendPush } from '../push/send.js';

const DAY = 86400000;
const UNDO_DAYS = 30;
// D24：家人版同意書預設課表「直接改」，其他照原版
export const FAMILY_DEFAULTS = { ...TRAINER_DEFAULTS, plans: 'apply' };
// 原版 createCodeGuard：輸錯教練碼，每個地址、每個帳號各算，前 10 次不算，之後暫停 1 分鐘起、每次加倍、最多 1 小時，24 小時忘掉
const CODE_BACKOFF = { free: 10, baseMs: 60000, maxMs: 3600000, forgetMs: 24 * 3600000 };

const text = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, '').trim().slice(0, n) : '');
const idOf = v => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null);
const isISO = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + 'T00:00:00Z'));
const query = ctx => new URL(ctx.req.url).searchParams;
const summaryLine = sums => sums.map(s => `${s.kind}${s.name ? ' ' + s.name : ''}${s.d ? ' ' + s.d : ''}`).join(', ').slice(0, 200);
// 原版 dashboard-routes todayOf：手機說的日期跟伺服器差一天半以內就用手機的
const todayOf = ctx => {
  const q = query(ctx).get('today');
  const server = new Date().toISOString().slice(0, 10);
  return isISO(q) && Math.abs(Date.parse(q) - Date.parse(server)) <= 1.5 * DAY ? q : server;
};

/** 每個請求準備一次：全家帳號（原版 userById 是同步的）、教練關係、權限、分享紀錄 */
async function setup(ctx) {
  const users = await listUsers(ctx.db);
  const byId = new Map(users.map(u => [u.id, u]));
  const userById = id => byId.get(id) || null;
  const { org, save } = await loadOrg(ctx.db);
  const perms = createPermissions({ org, userById, isAdmin, flags: () => ({ trainers: ctx.cfg.TRAINERS }) });
  const log = createShareStore(ctx.db);
  const nameOf = uid => userById(uid)?.name || '';
  const person = uid => ({ id: uid, name: nameOf(uid) });
  // 原版 notify.push：用對方的語言寄一則推播；不等它寄完（推播服務慢或掛掉不拖住請求），失敗只記一行
  const push = (uid, kind, names = [], body = null) => ctx.waitUntil((async () => {
    try {
      const p = trainerPush(pushLang(await topFields(ctx.db, uid, ['lang', 'langAuto']), ctx.cfg) || 'en', kind, names, body);
      if (p) await sendPush(ctx.db, ctx.cfg, uid, p, undefined, ctx.pushOpts);
    } catch (e) { console.error('trainer push', e.message); }
  })());
  // 原版 notify.notice：收件匣加一行，再寄推播
  const notice = async (uid, kind, { from = null, names = [], grantId = null, extra = null } = {}) => {
    const row = await log.addInbox(uid, { kind: 'notice', notice: kind, names: names.map(n => String(n || '').slice(0, 60)), ...(from ? { from } : {}), ...(grantId ? { grantId } : {}), ...(extra || {}) });
    push(uid, kind, names);
    return row;
  };
  // 原版 pausedWhy：沒有健身房，只剩「教練身分被拿掉」這一種暫停
  const pausedWhy = g => (g.status === 'active' && g.kind === 'trainer' && !g.gymId && !org.isFreeTrainer(g.granteeId) ? 'not-trainer' : null);
  const lapseSuggestions = (memberId, grantIds) => log.updateInbox(memberId,
    i => i.status === 'open' && i.kind === 'suggest' && grantIds.includes(i.grantId), { status: 'expired', answeredAt: Date.now() });
  return { users, userById, org, save, perms, log, nameOf, person, push, notice, pausedWhy, lapseSuggestions };
}

// 原版 guard：教練功能開著、有登入、沒超過次數，再交給 fn；OrgError、OpError 照原版變成回應
function guard(budget, fn) {
  return async ctx => {
    if (!ctx.cfg.TRAINERS) return json(404, { error: 'trainers are off on this server', code: 'trainers-off' });
    const s = await readSession(ctx);
    if (!s) return json(401, { error: 'not signed in' });
    const wait = await takeWindow(ctx.db, `budget|${budget}|${s.id}`, BUDGETS[budget]);
    if (wait) return json(429, { error: 'slow down a little', code: 'rate-limited', retryAfter: wait }, { 'Retry-After': String(wait) });
    const t = await setup(ctx);
    const user = t.userById(s.id) || s;
    try { return await fn(ctx, t, user); }
    catch (e) {
      if (e instanceof OrgError || e instanceof OpError) return json(e.status, { error: e.message, code: e.code, ...(e.extra || {}) });
      if (e instanceof OrgBusy) return json(409, { error: 'something changed meanwhile, try again', code: 'busy' });
      throw e;
    }
  };
}
const adminGuard = (budget, fn) => guard(budget, (ctx, t, user) => (isAdmin(user) ? fn(ctx, t, user) : json(403, { error: 'forbidden' })));

const consentBody = (given, kind = 'trainer') => (consentCurrent(kind, given) ? null
  : json(409, { error: 'the consent text changed, please read it again', code: 'consent-outdated', consent: currentConsent(kind) }));

// 原版 lookupCode：輸錯算地址和帳號各一次；輸對清掉帳號的次數
async function lookupCode(ctx, t, user, typed) {
  const addrKey = 'code-addr|' + addressOf(ctx.req), acctKey = 'code-acct|' + user.id;
  const wait = Math.max(await pausedKey(ctx.db, addrKey), await pausedKey(ctx.db, acctKey));
  if (wait) return { res: json(429, { error: 'too many wrong codes, try again later', code: 'code-paused', retryAfter: wait }, { 'Retry-After': String(wait) }) };
  const c = normalizeCode(typed) ? t.org.findCode(typed) : null;
  const owner = c && t.userById(c.ownerId);
  const may = owner && t.perms.can(owner, 'trainer:invite', { gymId: c.gymId });
  if (!c || c.kind === 'gym' || !owner || owner.disabled || !may?.ok) {
    await strikeKey(ctx.db, addrKey, CODE_BACKOFF);
    await strikeKey(ctx.db, acctKey, CODE_BACKOFF);
    return { res: json(404, { error: 'that code is wrong, used up or expired', code: 'code-invalid' }) };
  }
  await clearKey(ctx.db, acctKey);
  return { c };
}

// 原版 dashboard-routes access：每一類看得到什麼程度、經過哪條連線
function access(t, actor, memberId) {
  const levels = {}, via = {};
  for (const c of CATEGORY_IDS) {
    const r = t.perms.can(actor, 'view', { memberId }, c);
    levels[c] = r.ok ? r.level : 'off';
    if (r.ok) via[c] = r.via;
  }
  return { levels, via, any: Object.values(levels).some(l => l !== 'off') };
}
const pendingFrom = async (t, memberId, trainerId) => (await t.log.inbox(memberId)).filter(i => i.kind === 'suggest' && i.status === 'open' && i.from?.id === trainerId).length;
async function lookedAt(t, memberId, actor, cats) {
  for (const c of cats) { try { await t.log.noteAccess(memberId, actor, c); } catch (e) { console.error('share log', e.message); } }
}
const label = user => ({ kind: 'trainer', id: user.id, name: user.name });
// 沒有健身房，看資料的一定是教練（原版 actorOf 會分館長）
const actorOf = user => label(user);
// 原版 refuse：陌生人 404；連過又斷掉的人 403
function refuse(t, user, memberId) {
  const was = !!memberId && t.org.get().grants.some(g => g.memberId === memberId && g.kind === 'trainer' && g.granteeId === user.id);
  return was ? json(403, { error: 'they do not share that with you any more', code: 'not-shared' })
    : json(404, { error: 'no such member', code: 'not-found' });
}
// 改哪幾筆訓練紀錄要讀完整內容（只有 workout.edit 會讀舊紀錄的每組細節）
const editKeys = ops => ops.filter(o => o.op === 'workout.edit').map(o => o.id);

/** 原版 applyFor：改家人資料（走 commitDelta），留下可復原的材料和紀錄 */
// 可復原紀錄、分享紀錄跟家人資料同一批寫（writeAs 的 extra）：資料改了就一定能復原（D24 直接改的前提），資料沒寫成兩樣也不留
async function applyFor(ctx, t, member, ops, by, { accepted = false, grantId = null } = {}) {
  const out = await writeAs(ctx.db, member.id, (S, ts) => {
    const r = applyOps(S, ops, { by, t: ts });
    const recs = r, cats = [...new Set(recs.map(x => x.cat))];
    const undo = t.log.undoOf({
      by, grantId, accepted, cats, summary: recs.map(x => x.summary),
      inverse: recs.flatMap(x => x.inverse), touched: recs.flatMap(x => x.touched), fp: fingerprintOf(S, recs.flatMap(x => x.touched)),
    });
    const entry = t.log.entryOf({ ev: accepted ? 'suggest.accept' : 'trainer.change', actor: accepted ? { kind: 'self', id: member.id, name: member.name } : by,
      ...(accepted ? { peer: by } : {}), cat: cats[0], msg: summaryLine(recs.map(x => x.summary)), undoId: undo.id });
    return { recs, undo, entry };
  }, { fullKeys: editKeys(ops), extra: (res, wid) => t.log.guardedStmts(member.id, wid, { undo: res.undo, entry: res.entry }) });
  return { undo: out.undo, recs: out.recs };
}
/** 原版 suggest：在複本上先套一次（現在就檢查得出錯），放進家人收件匣 */
async function suggest(ctx, t, member, ops, by, grantId, message) {
  const S = (await readFor(ctx.db, member.id, { fullKeys: editKeys(ops) })) || {};
  const preview = applyOps(JSON.parse(JSON.stringify(S)), ops, { by, t: Date.now() }).map(r => r.summary);
  const item = await t.log.addInbox(member.id, { kind: 'suggest', from: by, grantId, ops, summary: preview, cats: [...new Set(ops.map(o => OP_CATEGORY[o.op]))], ...(message ? { message } : {}) });
  await t.log.append(member.id, { ev: 'suggest.new', actor: by, cat: item.cats[0], msg: summaryLine(preview) });
  t.push(member.id, 'suggest', [by.name]);
  return item;
}
// 原版 triage：每個操作照這一類能做到哪裡分成直接改、建議、擋掉
function triage(t, user, memberId, ops) {
  const apply = [], sugg = [], refused = [];
  let via = null, status = 404;
  for (const o of ops) {
    const cat = OP_CATEGORY[o.op];
    const a = t.perms.can(user, 'apply', { memberId }, cat);
    if (a.ok) { apply.push(o); via = via || a.via; continue; }
    const s = t.perms.can(user, 'suggest', { memberId }, cat);
    if (s.ok) { sugg.push(o); via = via || s.via; continue; }
    refused.push(o);
    if (a.status === 403) status = 403;
  }
  return { apply, sugg, refused, via, status };
}
const prNames = (S, sum) => { const ids = sum.flags.find(f => f.kind === 'pr')?.ex || []; return ids.length ? customNames(S, ids) : []; };

export const trainerRoutes = {
  /* ---------- 家人這邊（原版 routes.js 140～250） ---------- */
  'GET /api/sharing': guard('sharing.read', async (ctx, t, user) => {
    const rec = t.org.memberRecord(user.id);
    const grants = rec.grants.filter(g => g.status !== 'ended');
    const connections = grants.filter(g => g.kind === 'trainer').map(g => ({
      id: g.id, status: g.status, paused: t.pausedWhy(g), scopes: g.scopes, since: g.created, updated: g.updated,
      trainer: t.person(g.granteeId), gym: null, lead: null,
    }));
    return json(200, { leadMode: t.org.leadMode, consent: currentConsent('trainer'), leadConsent: currentConsent('lead'), defaults: FAMILY_DEFAULTS, connections, leadOnly: [], gyms: [],
      nutrition: 'not-linked' });
  }),

  'POST /api/sharing/code': guard('sharing.write', async (ctx, t, user) => {
    const body = await readBody(ctx.req);
    const { c, res } = await lookupCode(ctx, t, user, body.code); if (res) return res;
    if (c.ownerId === user.id) return json(400, { error: 'that is your own code', code: 'self' });
    return json(200, { kind: 'trainer', trainer: t.person(c.ownerId), gym: null, leadMode: t.org.leadMode,
      defaults: FAMILY_DEFAULTS, leadDefaults: null, consent: currentConsent('trainer'), expires: c.expires });
  }),

  'POST /api/sharing/connect': guard('sharing.write', async (ctx, t, user) => {
    const body = await readBody(ctx.req);
    const bad = consentBody(body.consent); if (bad) return bad;
    const { c, res } = await lookupCode(ctx, t, user, body.code); if (res) return res;
    const { grant } = t.org.connect({ memberId: user.id, code: c, scopes: body.scopes, leadPicked: body.leadScopes, lang: body.lang });
    await t.save();
    await t.log.append(user.id, { ev: 'grant.create', actor: { kind: 'self', id: user.id, name: user.name }, grantId: grant.id, peer: { kind: 'trainer', ...t.person(c.ownerId) } });
    return json(200, { ok: true, id: grant.id, status: grant.status, leadId: null });
  }),

  // 「先不要」：什麼都不建，碼還能用；只在自己的紀錄寫一筆
  'POST /api/sharing/decline': guard('sharing.write', async (ctx, t, user) => {
    const body = await readBody(ctx.req);
    const c = normalizeCode(body.code) ? t.org.findCode(body.code) : null;
    if (c) await t.log.append(user.id, { ev: 'invite.decline', actor: { kind: 'self', id: user.id, name: user.name }, peer: { kind: 'trainer', ...t.person(c.ownerId) } });
    return json(200, { ok: true });
  }),

  'POST /api/sharing/update': guard('sharing.write', async (ctx, t, user) => {
    const body = await readBody(ctx.req);
    const bad = consentBody(body.consent); if (bad) return bad;
    const out = t.org.updateScopes(user.id, idOf(body.id), body.scopes, body.lang);
    await t.save();
    await t.log.append(user.id, { ev: 'grant.update', actor: { kind: 'self', id: user.id, name: user.name }, grantId: out.grant.id });
    await t.notice(user.id, 'scopes', { names: [t.nameOf(out.grant.granteeId)], grantId: out.grant.id });
    return json(200, { ok: true, scopes: out.grant.scopes, pairScopes: out.pair?.scopes || null });
  }),

  'POST /api/sharing/disconnect': guard('sharing.write', async (ctx, t, user) => {
    const body = await readBody(ctx.req);
    const g = t.org.grant(idOf(body.id));
    if (!g || g.memberId !== user.id || g.status === 'ended') return json(404, { error: 'no such connection', code: 'no-grant' });
    t.org.endGrant(g.id, 'member');
    await t.save();
    await t.lapseSuggestions(user.id, [g.id]);
    await t.log.updateInbox(user.id, i => i.kind === 'offer' && i.status === 'open' && i.grantId === g.id, { status: 'declined', answeredAt: Date.now() });
    await t.log.append(user.id, { ev: 'grant.end', actor: { kind: 'self', id: user.id, name: user.name }, grantId: g.id, peer: { kind: 'trainer', ...t.person(g.granteeId) } });
    return json(200, { ok: true });
  }),

  'GET /api/sharing/log': guard('sharing.read', async (ctx, t, user) => {
    const q = query(ctx);
    const before = Number(q.get('before')) || Infinity;
    const limit = Math.max(1, Math.min(200, Number(q.get('limit')) || 100));
    return json(200, await t.log.list(user.id, { before, limit }));
  }),

  'GET /api/sharing/export': guard('sharing.read', async (ctx, t, user) => {
    return json(200, { exported: Date.now(), server: ctx.cfg.ORIGIN, ...t.org.memberRecord(user.id), log: await t.log.all(user.id), inbox: await t.log.inbox(user.id), undo: await t.log.undos(user.id) },
      { 'Content-Disposition': 'attachment; filename="opengym-sharing.json"' });
  }),

  /* ---------- 教練這邊（原版 routes.js 252～300） ---------- */
  'GET /api/trainer': guard('trainer.list', async (ctx, t, user) => {
    const roles = t.org.rolesOf(user.id);
    const mine = t.org.get().grants.filter(g => g.kind === 'trainer' && g.granteeId === user.id && g.status !== 'ended');
    const requests = mine.filter(g => g.status === 'pending' && t.userById(g.memberId) && !t.userById(g.memberId).disabled)
      .map(g => ({ id: g.id, member: t.person(g.memberId), gym: null, scopes: g.scopes, created: g.created }));
    const members = mine.filter(g => g.status === 'active').map(g => {
      const levels = {};
      for (const cat of CATEGORY_IDS) { const r = t.perms.can(user, 'view', { memberId: g.memberId }, cat); levels[cat] = r.ok && r.via === g.id ? r.level : 'off'; }
      return { grantId: g.id, member: t.person(g.memberId), gym: null, scopes: g.scopes, levels, paused: t.pausedWhy(g), since: g.created };
    });
    return json(200, {
      canInviteFree: roles.freeTrainer, gyms: [],
      codes: t.org.codesOf(user.id).map(c => ({ id: c.id, gymId: c.gymId, uses: c.uses, maxUses: c.maxUses, expires: c.expires })),
      requests, members,
    });
  }),

  // 碼只在這裡出現一次；link 打開家人的分享頁並填好碼（QR 用）
  'POST /api/trainer/codes': guard('trainer.code', async (ctx, t, user) => {
    const body = await readBody(ctx.req);
    const may = t.perms.can(user, 'trainer:invite', { gymId: null });
    if (!may.ok) return json(403, { error: 'you cannot invite members here', code: may.reason });
    const { code, row } = t.org.createCode({ ownerId: user.id, gymId: null, maxUses: +body.maxUses || 1, days: +body.days || 7 });
    await t.save();
    return json(200, { id: row.id, code, link: `${ctx.cfg.ORIGIN}/#/settings/trainer?code=${encodeURIComponent(code)}`, expires: row.expires, maxUses: row.maxUses, gymId: null });
  }),

  'POST /api/trainer/codes/revoke': guard('trainer.answer', async (ctx, t, user) => {
    const body = await readBody(ctx.req);
    t.org.revokeCode(user.id, idOf(body.id));
    await t.save();
    return json(200, { ok: true });
  }),

  'POST /api/trainer/requests/answer': guard('trainer.answer', async (ctx, t, user) => {
    const body = await readBody(ctx.req);
    const g = t.org.answer(user.id, idOf(body.id), body.accept === true);
    await t.save();
    const actor = { kind: 'trainer', id: user.id, name: user.name };
    await t.log.append(g.memberId, { ev: body.accept === true ? 'grant.accept' : 'grant.decline', actor, grantId: g.id });
    if (body.accept === true) await t.notice(g.memberId, 'connected', { from: actor, names: [user.name], grantId: g.id });
    return json(200, { ok: true, status: g.status });
  }),

  'POST /api/trainer/disconnect': guard('trainer.answer', async (ctx, t, user) => {
    const body = await readBody(ctx.req);
    const g = t.org.grant(idOf(body.id));
    if (!g || g.kind !== 'trainer' || g.granteeId !== user.id || g.status === 'ended') return json(404, { error: 'no such member', code: 'no-grant' });
    t.org.endGrant(g.id, 'trainer');
    await t.save();
    await t.lapseSuggestions(g.memberId, [g.id]);
    await t.log.append(g.memberId, { ev: 'grant.end', actor: { kind: 'trainer', id: user.id, name: user.name }, grantId: g.id });
    return json(200, { ok: true });
  }),

  // 管理員把某人設成教練（沒有健身房的自由教練）；拿掉時他的家人連線立刻暫停（原版 routes.js 333）
  'POST /api/admin/user/trainer': adminGuard('admin.gyms', async (ctx, t) => {
    const body = await readBody(ctx.req);
    const target = t.userById(idOf(body.id));
    if (!target) return json(404, { error: 'no such user' });
    t.org.setFreeTrainer(target.id, body.free === true);
    await t.save();
    return json(200, { ok: true, free: body.free === true });
  }),

  /* ---------- 教練看進度（原版 dashboard-routes.js 140～194） ---------- */
  'GET /api/trainer/members': guard('trainer.list', async (ctx, t, user) => {
    const today = todayOf(ctx);
    const inactiveDays = Math.max(2, Math.min(60, Number(query(ctx).get('inactive')) || 7));
    const mine = t.org.get().grants.filter(g => g.kind === 'trainer' && g.granteeId === user.id && g.status === 'active');
    const members = [];
    for (const g of mine) {
      const m = t.userById(g.memberId);
      if (!m || m.disabled) continue;
      const paused = t.pausedWhy(g);
      const levels = {};
      for (const c of CATEGORY_IDS) { const r = t.perms.can(user, 'view', { memberId: m.id }, c); levels[c] = r.ok && r.via === g.id ? r.level : 'off'; }
      // 列表的摘要不用每組細節：訓練紀錄全部讀精簡內容（D25）
      const S = paused ? null : await readFor(ctx.db, m.id);
      const sum = summarize(S, levels, { today, inactiveDays, pending: await pendingFrom(t, m.id, user.id) });
      if (!paused && levels.metrics !== 'off') await lookedAt(t, m.id, label(user), ['metrics']);
      members.push({ grantId: g.id, member: t.person(m.id), gym: null, levels, paused, since: g.created, summary: sum, exNames: S ? prNames(S, sum) : [] });
    }
    const requests = t.org.get().grants.filter(g => g.kind === 'trainer' && g.granteeId === user.id && g.status === 'pending' && t.userById(g.memberId) && !t.userById(g.memberId).disabled).length;
    return json(200, { today, members, requests, leads: [] });
  }),

  'GET /api/trainer/member': guard('trainer.detail', async (ctx, t, user) => {
    const q = query(ctx);
    const member = t.userById(idOf(q.get('id')));
    const acc = member ? access(t, user, member.id) : null;
    if (!member || member.disabled) return json(404, { error: 'no such member', code: 'not-found' });
    if (!acc.any) return refuse(t, user, member.id);
    const today = todayOf(ctx);
    const before = isISO(q.get('before')) ? q.get('before') : null;
    const limit = Number(q.get('limit')) || 20;
    const S = await readDetail(ctx.db, member.id, { today, before, limit });
    const proj = project(S, acc.levels, { today, before, limit, nutrition: null });
    const inbox = await t.log.inbox(member.id);
    const comments = acc.levels.workouts !== 'off' ? inbox.filter(i => i.kind === 'comment' && i.from?.id === user.id)
      .map(i => ({ id: i.id, workoutId: i.workoutId, text: i.text, at: i.at, seen: !!i.seen })) : [];
    const suggestions = inbox.filter(i => i.kind === 'suggest' && i.from?.id === user.id).slice(-20)
      .map(i => ({ id: i.id, at: i.at, status: i.status, summary: i.summary, cats: i.cats }));
    const changes = (await t.log.undos(member.id)).filter(u => u.by?.id === user.id && !u.accepted).slice(-20)
      .map(u => ({ id: u.id, at: u.at, summary: u.summary, undoneAt: u.undoneAt || null }));
    const grants = t.org.get().grants.filter(g => g.memberId === member.id && g.status === 'active' && g.kind === 'trainer' && g.granteeId === user.id)
      .map(g => ({ id: g.id, kind: g.kind, gym: null, since: g.created, paused: t.pausedWhy(g) }));
    const shown = proj.shared.filter(c => c !== 'nutrition');
    for (const c of shown) await lookedAt(t, member.id, actorOf(user), [c]);
    const may = Object.fromEntries(CATEGORY_IDS.map(c => [c, acc.levels[c]]));
    return json(200, { member: t.person(member.id), today, levels: may, grants, ...proj, comments, suggestions, changes,
      pending: inbox.filter(i => i.kind === 'suggest' && i.status === 'open' && i.from?.id === user.id).length });
  }),

  // 進度照片：照片（R2）還沒做，檢查照原版做完之後一律「沒有這張」
  'GET /api/trainer/member/photo': guard('trainer.photo', async (ctx, t, user) => {
    const q = query(ctx);
    const member = t.userById(idOf(q.get('id')));
    if (!member || member.disabled) return json(404, { error: 'no such member', code: 'not-found' });
    const acc = access(t, user, member.id);
    if (!acc.any) return refuse(t, user, member.id);
    if (acc.levels.photos === 'off') return json(403, { error: 'they do not share their photos with you', code: 'level' });
    const hash = String(q.get('hash') || '');
    if (!/^[0-9a-f]{64}$/.test(hash)) return json(400, { error: 'hash must be a lowercase sha256', code: 'bad-request' });
    return json(404, { error: 'no such photo', code: 'media-missing' });
  }),

  /* ---------- 教練改資料（原版 dashboard-routes.js 196～292） ---------- */
  'POST /api/trainer/ops': guard('trainer.ops', async (ctx, t, user) => {
    const body = await readBody(ctx.req);
    const member = t.userById(idOf(body.memberId));
    if (!member || member.disabled) return json(404, { error: 'no such member', code: 'not-found' });
    const ops = cleanOps(body.ops);
    const tri = triage(t, user, member.id, ops);
    if (tri.refused.length === ops.length) {
      if (tri.status === 403) return json(403, { error: 'they did not let you change that', code: 'level' });
      return refuse(t, user, member.id);
    }
    const by = label(user);
    const message = text(body.message, 300);
    let undo = null, item = null;
    if (tri.apply.length) {
      undo = (await applyFor(ctx, t, member, tri.apply, by, { grantId: tri.via })).undo;
      t.push(member.id, 'change', [user.name]);
    }
    if (tri.sugg.length) item = await suggest(ctx, t, member, tri.sugg, by, tri.via, message);
    return json(200, { ok: true, applied: tri.apply.length, suggested: tri.sugg.length, refused: tri.refused.length, undoId: undo?.id || null, suggestionId: item?.id || null });
  }),

  'POST /api/trainer/assign': guard('trainer.list', async (ctx, t, user) => {
    const body = await readBody(ctx.req);
    const ids = (Array.isArray(body.memberIds) ? body.memberIds : []).map(idOf).filter(Boolean);
    if (!ids.length || ids.length > 50) return json(400, { error: 'one to 50 members', code: 'members' });
    const own = (await readFor(ctx.db, user.id)) || {};
    const src = (Array.isArray(own.routines) ? own.routines : []).find(r => r && String(r.id) === String(body.routineId));
    if (!src) return json(404, { error: 'no such routine of yours', code: 'no-routine' });
    const day = body.day == null || body.day === '' ? null : Number(body.day);
    if (day != null && !(Number.isInteger(day) && day >= 0 && day <= 6)) return json(400, { error: 'day is 0 (Sunday) to 6', code: 'day' });
    const routine = routineCopy(src);
    const need = new Set(routine.ex.map(e => String(e.id)));
    const customs = (Array.isArray(own.customEx) ? own.customEx : []).filter(c => c && need.has(String(c.id))).map(customCopy);
    const origin_ = originFor({ kind: 'trainer', id: user.id, sourceId: String(src.id), version: Number.isFinite(src._ts) ? 1 : undefined, by: user.name, server: ctx.cfg.ORIGIN });
    const ops = [...customs.map(exercise => ({ op: 'custom.put', exercise })), { op: 'routine.put', routine, origin: origin_ }, ...(day != null ? [{ op: 'week.add', day }] : [])];
    const message = text(body.message, 300);
    const by = label(user);
    const results = [];
    for (const mid of [...new Set(ids)]) {
      const member = t.userById(mid);
      const name = member && access(t, user, mid).any ? member.name : '';
      if (!member || member.disabled) { results.push({ memberId: mid, name: '', outcome: 'skipped', reason: 'not-shared' }); continue; }
      if (await takeWindow(ctx.db, `budget|trainer.ops|${user.id}`, BUDGETS['trainer.ops'])) { results.push({ memberId: mid, name, outcome: 'skipped', reason: 'rate-limited' }); continue; }
      const a = t.perms.can(user, 'apply', { memberId: mid }, 'plans');
      const s = a.ok ? a : t.perms.can(user, 'suggest', { memberId: mid }, 'plans');
      if (!s.ok) { results.push({ memberId: mid, name, outcome: 'skipped', reason: s.status === 403 ? 'level' : 'not-shared' }); continue; }
      try {
        if (a.ok) {
          await applyFor(ctx, t, member, ops, by, { grantId: a.via });
          if (message) await t.log.addInbox(mid, { kind: 'comment', from: by, grantId: a.via, text: message, about: routine.name });
          t.push(mid, 'change', [user.name]);
          results.push({ memberId: mid, name, outcome: 'applied' });
        } else {
          await suggest(ctx, t, member, ops, by, s.via, message);
          results.push({ memberId: mid, name, outcome: 'suggested' });
        }
      } catch (e) {
        if (!(e instanceof OpError || e instanceof OrgError)) throw e;
        results.push({ memberId: mid, name, outcome: 'skipped', reason: e.code });
      }
    }
    return json(200, { ok: true, results,
      applied: results.filter(r => r.outcome === 'applied').length, suggested: results.filter(r => r.outcome === 'suggested').length,
      skipped: results.filter(r => r.outcome === 'skipped').length });
  }),

  'POST /api/trainer/comment': guard('trainer.comment', async (ctx, t, user) => {
    const body = await readBody(ctx.req);
    const member = t.userById(idOf(body.memberId));
    const may = member ? t.perms.can(user, 'comment', { memberId: member.id }, 'workouts') : null;
    if (!member || member.disabled) return json(404, { error: 'no such member', code: 'not-found' });
    if (!may.ok) return may.status === 403 ? json(403, { error: 'they do not share workouts with you', code: may.reason }) : refuse(t, user, member.id);
    const msg = text(body.text, 1000);
    if (!msg) return json(400, { error: 'say something first', code: 'empty' });
    // 找那次訓練只要日期和名稱，精簡內容就夠
    const S = (await readFor(ctx.db, member.id)) || {};
    const w = (Array.isArray(S.workouts) ? S.workouts : []).find(x => x && String(x.id ?? `${x.d}|${x.start}`) === String(body.workoutId));
    if (!w) return json(404, { error: 'no such workout', code: 'no-workout' });
    const by = actorOf(user);
    const item = await t.log.addInbox(member.id, { kind: 'comment', from: by, grantId: may.via, workoutId: String(body.workoutId), workout: { d: w.d, name: String(w.name || '').slice(0, 80) }, text: msg });
    await t.log.append(member.id, { ev: 'trainer.comment', actor: by, cat: 'workouts' });
    t.push(member.id, 'comment', [user.name], msg);
    return json(200, { ok: true, id: item.id });
  }),

  /* ---------- 家人的收件匣、復原、預覽（原版 dashboard-routes.js 366～469） ---------- */
  'GET /api/sharing/inbox': guard('sharing.read', async (ctx, t, user) => {
    const now = Date.now();
    await t.log.updateInbox(user.id, i => i.status === 'open' && i.expires && i.expires <= now, { status: 'expired', answeredAt: now });
    const items = (await t.log.inbox(user.id)).reverse().slice(0, 100).map(i => { const { ops, ...rest } = i; return rest; });
    const undo = (await t.log.undos(user.id)).reverse().slice(0, 50).map(u => ({
      id: u.id, at: u.at, by: u.by, accepted: !!u.accepted, cats: u.cats, summary: u.summary, undoneAt: u.undoneAt || null,
      canUndo: !u.undoneAt && u.at > now - UNDO_DAYS * DAY,
    }));
    const unseen = items.filter(i => !i.seen && i.status === 'open').length;
    return json(200, { items, undo, unseen });
  }),

  'POST /api/sharing/inbox/seen': guard('sharing.write', async (ctx, t, user) => {
    const body = await readBody(ctx.req);
    const ids = Array.isArray(body.ids) ? new Set(body.ids.map(String)) : null;
    const hit = await t.log.updateInbox(user.id, i => !i.seen && (!ids || ids.has(i.id)), { seen: true });
    return json(200, { ok: true, seen: hit.length });
  }),

  'POST /api/sharing/inbox/answer': guard('sharing.write', async (ctx, t, user) => {
    const body = await readBody(ctx.req);
    const item = (await t.log.inbox(user.id)).find(i => i.id === String(body.id || ''));
    if (!item) return json(404, { error: 'nothing like that in your inbox', code: 'no-item' });
    const yes = body.accept === true;
    const done = status => t.log.updateInbox(user.id, i => i.id === item.id, { status, seen: true, answeredAt: Date.now() });
    if (item.kind === 'notice' || item.kind === 'comment') { await done('read'); return json(200, { ok: true, status: 'read' }); }
    if (item.status !== 'open') return json(410, { error: 'that one is not open any more', code: 'not-open', status: item.status });
    if (item.kind === 'suggest') {
      // 先搶下這則（還開著才改得動）再做事：兩支手機同時按接受，只有一個會套用（第二個 AI 挑錯 2026-12-04）
      const taken = () => json(410, { error: 'that one is not open any more', code: 'not-open', status: 'answered' });
      const claim = status => t.log.claimInbox(user.id, item.id, { status, seen: true, answeredAt: Date.now() });
      const g = t.org.grant(item.grantId);
      if (!g || g.status !== 'active' || t.pausedWhy(g)) { await claim('expired'); return json(410, { error: 'that connection ended, so the suggestion did too', code: 'expired' }); }
      if (!yes) {
        if (!await claim('declined')) return taken();
        await t.log.append(user.id, { ev: 'suggest.decline', actor: { kind: 'self', id: user.id, name: user.name }, peer: item.from });
        return json(200, { ok: true, status: 'declined' });
      }
      if (!await claim('accepted')) return taken();
      try {
        const { undo } = await applyFor(ctx, t, user, item.ops, item.from, { accepted: true, grantId: item.grantId });
        return json(200, { ok: true, status: 'accepted', undoId: undo.id });
      } catch (e) {
        // 套用失敗（例如那份課表已經被刪），放回「開著」讓家人可以再試或拒絕
        await t.log.unclaimInbox(user.id, item.id, item);
        throw e;
      }
    }
    // 「繼續私下連線」的邀請只在健身房有（D22 不做），不會出現
    return json(400, { error: 'cannot answer that', code: 'kind' });
  }),

  // 復原教練的一次修改，當成家人自己最新的修改；家人後來改過同一筆要先問（409 changed-since，再帶 force）
  'POST /api/sharing/undo': guard('sharing.write', async (ctx, t, user) => {
    const body = await readBody(ctx.req);
    const u = (await t.log.undos(user.id)).find(x => x.id === String(body.id || ''));
    if (!u) return json(404, { error: 'nothing to undo there', code: 'no-undo' });
    if (u.undoneAt) return json(409, { error: 'already undone', code: 'already-undone' });
    if (u.at < Date.now() - UNDO_DAYS * DAY) return json(410, { error: 'too old to undo', code: 'too-old' });
    const changed = await writeAs(ctx.db, user.id, (S, ts) => {
      const now = fingerprintOf(S, u.touched || []);
      const moved = Object.keys(u.fp || {}).some(k => now[k] !== u.fp[k]);
      if (moved && body.force !== true) return true;
      applyRestores(S, u.inverse || [], { t: ts });
      return false;
    }, { skipIf: v => v === true, fullKeys: (u.touched || []).filter(x => x.list === 'workouts').map(x => x.key) });
    if (changed) return json(409, { error: 'you changed it since; undo anyway?', code: 'changed-since' });
    await t.log.markUndone(user.id, u.id);
    await t.log.append(user.id, { ev: 'trainer.undo', actor: { kind: 'self', id: user.id, name: user.name }, peer: u.by, msg: summaryLine(u.summary || []) });
    return json(200, { ok: true });
  }),

  // 「教練看到的我」：跟那條連線看到的同一份
  'GET /api/sharing/preview': guard('sharing.read', async (ctx, t, user) => {
    const g = t.org.grant(idOf(query(ctx).get('grant')));
    if (!g || g.memberId !== user.id || g.status === 'ended') return json(404, { error: 'no such connection', code: 'no-grant' });
    const levels = cleanScopes(g.scopes, 'apply');
    for (const c of CATEGORY_IDS) if (levels[c] !== 'off') levels[c] = 'view';
    const today = todayOf(ctx);
    const nut = levels.nutrition !== 'off' ? { status: 'not-linked' } : null;
    const S = await readDetail(ctx.db, user.id, { today });
    return json(200, { member: t.person(user.id), today, levels: cleanScopes(g.scopes, 'apply'),
      ...project(S, levels, { today, nutrition: nut }), comments: [], suggestions: [], changes: [] });
  }),
};

/** 給 /api/config、管理員頁用：這個人有沒有教練身分（原版 server.js 2391 trainerRolesOf，沒有健身房） */
export async function trainerRolesOf(db, uid) {
  const { org } = await loadOrg(db);
  return { trainer: org.isFreeTrainer(uid), lead: false };
}
export async function orgFor(db) { return (await loadOrg(db)).org; }

/** 原版 server.js 1627：帳號刪掉之後，他的連線、同意書、教練身分、分享紀錄清掉；他當教練的話，名字從家人的紀錄裡拿掉
 *  原版包在 try 裡（失敗只記錄、不擋刪帳號），這裡一樣；教練關係同時被改就重讀再做，最多 4 次 */
export async function afterAccountRemoved(db, uid) {
  try {
    let members = [];
    for (let i = 0; ; i++) {
      const { org, save } = await loadOrg(db);
      members = org.removeUser(uid);
      try { await save(); break; } catch (e) { if (!(e instanceof OrgBusy) || i >= 3) throw e; }
    }
    const log = createShareStore(db);
    await db.batch(log.removeStmts(uid));
    await log.anonymize(members, uid);
  } catch (e) { console.error('org: could not remove', uid, e.message); }
}
