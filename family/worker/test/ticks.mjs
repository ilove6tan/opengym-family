// 每分鐘巡一次的提醒（第 5 段 A3、A4）：原版每 10 秒巡一次當標準答案，一天下來寄出的提醒要一樣
// 做法：同一批隨機家人資料、同一串事件（練完一次、改提醒時間、請假、正在練／畫面收到背景／停止回報），
//       原版照抄 server.js 660～700 的巡法（整份資料、記憶體裡的「今天寄過了」和正在練）每 10 秒跑一次；
//       新版用記憶體 SQLite 跑真的 runTick → userTick（只讀設定篩人、精簡訓練紀錄、D1 寫「寄過了」）每 60 秒跑一次
//       比「誰、哪一種、哪一天、推播內容」，時間只差在同一分鐘內
// 防什麼：精簡紀錄少了判斷要的欄位、篩人時漏掉該寄的人、寄兩次、時區或補寄 15 分鐘算錯、正在練還被催
// 抓不到什麼：真的推播服務（webpush.mjs 驗加密簽章，真 iPhone 上線那天試）；Cloudflare 定時排程本身準不準
// 用法：node test/ticks.mjs [回合數，預設 40] [亂數種子]
process.env.TZ = 'UTC';   // 原版年度回顧看「伺服器時間」；Cloudflare 是 UTC，原版 Docker 也是
const { dayReminderPush, nudgePush } = await import('../../../api/push-messages.js');
const { nudgeWindowOpen, nudgeFor, excusedOn, toneOf } = await import('../../../api/nudge.js');
const { reminderOf: checkinReminderOf, dueKeys: checkinDueKeys, dueKind: checkinDueKind, checkinPush } = await import('../../../api/checkin-reminder.js');
const { wrappedPushYear, wrappedSummary, wrappedPushOwed, wrappedPush } = await import('../../../api/wrapped.js');
const { effectiveRoutineId } = await import('../../../api/queue.js');
const { docToRows } = await import('../../shared/sync-rows.js');
const { commitDelta } = await import('../src/sync/commit.js');
const { writeDoc } = await import('../src/store/docs.js');
const { writeAs } = await import('../src/trainer/member-doc.js');
const { presenceSetStmts, presenceHideStmt, presenceDropStmt } = await import('../src/store/push.js');
const { runTick, userTick, userNow, REMINDER_WINDOW_MIN } = await import('../src/push/ticks.js');
const { setSeed, rnd, pick, chance, clone, MemStore, base } = await import('./gen.mjs');
const { newD1 } = await import('./d1-shim.mjs');

const ROUNDS = Number(process.argv[2]) || 40;
setSeed(Number(process.argv[3]) || 20261205);
const MIN = 60000, DAY = 86400000;
const iso = t => new Date(t).toISOString().slice(0, 10);
const realNow = Date.now;
let clock = 0;
Date.now = () => clock;

// ── 原版巡法（server.js 580～700 照抄；stateSummary 的快取只是省力，結果相同，這裡每次重算）──
const hhmmToMin = v => { const m = /^(\d{2}):(\d{2})$/.exec(v || ''); return m ? Number(m[1]) * 60 + Number(m[2]) : NaN; };
const minutesLate = (time, now) => hhmmToMin(now.hhmm) - hhmmToMin(time);
const PRESENCE_TTL = 70000, PRESENCE_HIDDEN_GRACE = 45000;
const liveSkips = new Set();   // 原版因為正在練而沒催的（人＋日），看這條有沒有被走到
function refTick(users, states, subs, presence, sent) {
  const live = uid => { const p = presence.get(uid); if (!p) return null; const n = Date.now(); if (!(n - p.updatedAt < PRESENCE_TTL && (p.hiddenAt === undefined || n - p.hiddenAt < PRESENCE_HIDDEN_GRACE))) { presence.delete(uid); return null; } return p; };
  const fire = (user, field, value, payload) => { user[field] = value; sent.push({ uid: user.id, field, value, payload, at: Date.now() }); };
  const wrappedYear = wrappedPushYear(new Date(Date.now()));
  for (const user of users) {
    if (user.disabled) continue;
    if (!subs.has(user.id)) continue;
    try {
      const S = states.get(user.id);
      const r = S?.reminder;
      const sum = {
        rem: r && typeof r === 'object' ? { on: !!r.on, tz: r.tz, time: r.time, nudge: !!r.nudge } : { on: false },
        wrapped: wrappedSummary(S),
        chk: (() => { const c = checkinReminderOf(S); return { on: c.on && Object.keys(c.items).length > 0, tz: c.tz || r?.tz, time: c.time }; })(),
      };
      if (wrappedYear && user.wrappedPush !== wrappedYear && wrappedPushOwed(user, sum.wrapped, wrappedYear)) fire(user, 'wrappedPush', wrappedYear, wrappedPush(sum.wrapped.lang, wrappedYear));
      if (sum.chk.on) {
        const now = userNow(sum.chk.tz || 'UTC');
        if (now && user.lastCheckin !== now.date) {
          const late = minutesLate(sum.chk.time, now);
          if (late >= 0 && late <= REMINDER_WINDOW_MIN) {
            const kind = checkinDueKind(checkinDueKeys(S, now.date));
            if (kind) fire(user, 'lastCheckin', now.date, checkinPush(S?.lang, kind));
          }
        }
      }
      if (!sum.rem.on) continue;
      const now = userNow(sum.rem.tz || 'UTC');
      if (!now) continue;
      const late = minutesLate(sum.rem.time, now);
      const reminderOpen = late >= 0 && late <= REMINDER_WINDOW_MIN && user.lastReminder !== now.date;
      const nudgeOpen = sum.rem.nudge && user.lastNudge !== now.date && nudgeWindowOpen(sum.rem.time, now.hhmm);
      if (!reminderOpen && !nudgeOpen) continue;
      if (!S?.reminder?.on) continue;
      if (nudgeOpen && S.reminder.nudge && live(user.id) && nudgeFor(S, now.date)) liveSkips.add(user.id + now.date);
      if (nudgeOpen && S.reminder.nudge && user.lastNudge !== now.date && nudgeWindowOpen(S.reminder.time, now.hhmm) && !live(user.id)) {
        const rid = nudgeFor(S, now.date);
        if (rid) fire(user, 'lastNudge', now.date, nudgePush(S.lang, toneOf(S.reminder), (S.routines || []).find(x => x?.id === rid), now.date));
      }
      if (!reminderOpen) continue;
      if ((S.workouts || []).some(w => w?.d === now.date)) continue;
      if (excusedOn(S, now.date)) continue;
      const rid = effectiveRoutineId(S, now.date);
      if (!rid) continue;
      fire(user, 'lastReminder', now.date, dayReminderPush(S.lang, (S.routines || []).find(x => x?.id === rid)));
    } catch (e) { /* 原版記一行、跳過 */ }
  }
}

// 課表編號的三種存法：只有單個（舊版手機）、多個跟單個一致、合併練兩個課表
// 合併練兩個課表時名稱照前端寫成「A + B」（輪替課表照名稱算已完成）
const idsOf = (rid, ids, routines) => {
  const r = rnd();
  if (r < 0.3) return { routineIds: undefined };
  if (r < 0.65) return { routineIds: [rid] };
  const other = pick(ids.filter(x => x !== rid)) || rid;
  const nm = id => routines.find(x => x.id === id).name;
  return { routineIds: [rid, other], name: nm(rid) + ' + ' + nm(other) };
};
const strip = w => { if (w.routineIds === undefined) delete w.routineIds; return w; };
// ── 隨機家人 ──
const friendly = new WeakSet();   // 「昨天剛練過、開了催促」的人：白天不安排其他事件
const friendlyIds = new Set();
const TZS = ['Asia/Taipei', 'Asia/Taipei', 'UTC', 'America/New_York', 'Europe/London', 'Not/AZone', null, undefined];
const hhmm = () => (chance(0.05) ? pick(['8:00', '', '25:00', null]) : `${String(Math.floor(rnd() * 24)).padStart(2, '0')}:${String(Math.floor(rnd() * 60)).padStart(2, '0')}`);
function makePerson(start) {
  const S = clone(base);
  const tz = pick(TZS);
  S.lang = pick(['zh-TW', 'zh-TW', 'en', 'de-CH', 'pt-BR', 'xx']);
  S.reminder = { on: chance(0.85), time: chance(0.5) ? pick(['07:30', '08:00', '18:00', '19:45']) : hhmm(), tz, nudge: chance(0.6), tone: pick(['friendly', 'guilt', 'drill', 'odd']) };
  if (chance(0.6)) S.checkinReminder = { on: chance(0.8), time: chance(0.5) ? '07:30' : hhmm(), ...(chance(0.3) ? { tz: pick(TZS) } : {}), items: Object.fromEntries(['weight', 'waist', 'photos'].filter(() => chance(0.6)).map(k => [k, { every: 1 + Math.floor(rnd() * 8), ...(chance(0.2) ? { since: iso(start - Math.floor(rnd() * 20) * DAY) } : {}) }])) };
  // 週計畫、指定某天、休息、請假
  const ids = S.routines.map(r => r.id);
  S.week = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].filter(() => chance(0.75)).map(d => [d, [pick(ids)]]));
  S.dayPlan = {};
  for (let i = -3; i < 4; i++) if (chance(0.2)) S.dayPlan[iso(start + i * DAY)] = chance(0.4) ? 'rest' : pick(ids);
  S.dayNotes = {};
  for (let i = -5; i < 4; i++) if (chance(0.12)) S.dayNotes[iso(start + i * DAY)] = chance(0.5) ? { tag: pick(['sick', 'travel', 'party']) } : { text: pick(['出差', '  ', '']) };
  if (chance(0.45)) S.queue = { ids: [...ids].sort(() => rnd() - 0.5), startsOn: iso(start - Math.floor(rnd() * 10) * DAY), ...(chance(0.5) ? { since: start - 5 * DAY, strict: chance(0.5) } : {}) };
  // 過去 30 天的訓練、體重、圍度（有的帶照片）
  const w0 = base.workouts[0];
  S.workouts = [];
  for (let i = 30; i >= 1; i--) if (chance(0.35)) {
    const t = start - i * DAY + Math.floor(rnd() * DAY), rid = pick(ids);
    S.workouts.push(strip({ ...clone(w0), id: 'w' + i + Math.floor(rnd() * 1e6), d: iso(t), start: t, end: t + 3600000, routineId: rid, name: S.routines.find(r => r.id === rid).name, ...idsOf(rid, ids, S.routines), ...(chance(0.1) ? { media: [{ kind: 'image', hash: 'h' + i, mime: 'image/jpeg' }] } : {}) }));
  }
  S.bodyweight = Array.from({ length: Math.floor(rnd() * 6) }, (_, i) => ({ d: iso(start - (1 + Math.floor(rnd() * 20)) * DAY), w: 70 + i, t: start - i }));
  S.measurements = Array.from({ length: Math.floor(rnd() * 3) }, () => ({ d: iso(start - (1 + Math.floor(rnd() * 20)) * DAY), waist: 80 }));
  // 四成的人是「昨天剛練過、每天都排課、開了催促」：催促和正在練那兩條才走得到
  if (chance(0.4)) {
    friendly.add(S);
    S.reminder = { ...S.reminder, on: true, nudge: true, tz: pick(['Asia/Taipei', 'UTC']), time: pick(['07:30', '18:00', '19:30']) };
    S.week = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(d => [d, [pick(ids)]]));
    S.dayPlan = {}; S.dayNotes = {}; delete S.queue;
    const t = start - 10 * 3600000, rid = pick(ids);
    S.workouts.push(strip({ ...clone(w0), id: 'y' + Math.floor(rnd() * 1e6), d: iso(t), start: t, end: t + 3600000, routineId: rid, name: S.routines.find(r => r.id === rid).name, ...idsOf(rid, ids, S.routines) }));
  }
  // 一成的人有兩筆編號相同的紀錄（匯入、舊版）：訓練紀錄整份存在一列，不是一筆一列（第二個 AI 挑出的情況）
  if (chance(0.1) && S.workouts.length) { const dupe = clone(pick(S.workouts)); dupe.d = iso(start - DAY); S.workouts.push(dupe); }
  if (chance(0.3)) S.wrapped = { phone: pick([2026, 2025]) };
  if (chance(0.15)) S.wrappedNotify = false;
  if (chance(0.1)) S.modules = { motivation: false };
  return S;
}

// 事件：一律落在某分鐘的第 5 秒（原版下一個 10 秒、新版下一分鐘都看到同一份資料）
function makeEvents(people, start, end, states) {
  const ev = [];
  for (const p of people) {
    // 刻意安排：開了催促的人，在他當地晚上 19:30～20:10 之間開始練一段（「正在練就不催」這條要走得到）
    const S = states.get(p.id), tz = S.reminder?.tz;
    const off = { 'Asia/Taipei': 8, UTC: 0, 'Europe/London': 0 }[tz];
    if (friendlyIds.has(p.id)) {
      if (off === undefined) continue;
      const day = Math.floor((start + 2 * 3600000) / DAY) * DAY;
      if (chance(0.3)) { ev.push({ t: day + (20 - off) * 3600000 + Math.floor(rnd() * 90) * MIN + 5000, uid: p.id, kind: 'train' }); continue; }
      if (chance(0.25)) continue;   // 什麼都不做：會被催
    }
    if (S.reminder?.nudge && off !== undefined && chance(0.7)) {
      const day = Math.floor((start + 2 * 3600000) / DAY) * DAY;
      // 多數在 20:00 前就開始練（催促 20:00 開始），練 10～80 分鐘：結束後才催、或練到 21:30 之後就不催
      const t = day + (20 - off) * 3600000 + (Math.floor(rnd() * 40) - 30) * MIN;
      const len = 10 + Math.floor(rnd() * 70);
      for (let m = 0; m < len; m++) ev.push({ t: t + m * MIN + 5000, uid: p.id, kind: 'beat' });
      ev.push({ t: t + len * MIN + 5000, uid: p.id, kind: pick(['drop', 'hide', 'stop']) });
    }
    if (friendlyIds.has(p.id)) continue;
    let t = start + Math.floor(rnd() * 600) * MIN;
    while (t < end) {
      const kind = pick(['train', 'train', 'settings', 'excuse', 'session', 'session']);
      if (kind === 'session') {
        // 正在練：每 20 秒回報（取整到第 5 秒那格），練 10～80 分鐘，最後收掉、收到背景或直接停
        const len = 10 + Math.floor(rnd() * 70);
        for (let m = 0; m < len; m++) ev.push({ t: t + m * MIN + 5000, uid: p.id, kind: 'beat' });
        ev.push({ t: t + len * MIN + 5000, uid: p.id, kind: pick(['drop', 'hide', 'stop']) });
        t += (len + 3) * MIN;
      } else ev.push({ t: t + 5000, uid: p.id, kind });
      t += (20 + Math.floor(rnd() * 400)) * MIN;
    }
  }
  return ev.sort((a, b) => a.t - b.t);
}
function applyEvent(S, e, now) {
  if (e.kind === 'train') {
    const ids = S.routines.map(r => r.id), rid = pick(ids);
    const tz = typeof S.reminder?.tz === 'string' ? S.reminder.tz : 'UTC';
    let d; try { d = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(now)); } catch { d = iso(now); }
    S.workouts.push(strip({ ...clone(base.workouts[0]), id: 'n' + now, d, start: now - 3600000, end: now, routineId: rid, name: S.routines.find(r => r.id === rid).name, ...idsOf(rid, ids, S.routines) }));
  } else if (e.kind === 'settings') {
    S.reminder = { ...S.reminder, ...(chance(0.5) ? { time: pick(['07:30', '18:00', '20:30', hhmm()]) } : { on: !S.reminder.on }), ...(chance(0.3) ? { nudge: !S.reminder.nudge } : {}) };
    if (S.checkinReminder && chance(0.4)) S.checkinReminder = { ...S.checkinReminder, time: hhmm() };
  } else if (e.kind === 'excuse') {
    S.dayNotes = { ...(S.dayNotes || {}), [iso(now + pick([0, DAY]))]: { tag: 'sick' } };
  }
}

const fails = [];
let totalRef = 0, totalOurs = 0, kinds = {}, nudgeBlocked = 0, boxCalls = 0;
for (let round = 0; round < ROUNDS && fails.length < 5; round++) {
  // 一半從隨機日開始，一半從 12 月 1 日開始（年度回顧）
  const day0 = chance(0.5) ? Date.UTC(2026, 11, 1) : Date.UTC(2026, Math.floor(rnd() * 11), 1 + Math.floor(rnd() * 27));
  const start = day0 - 2 * 3600000, end = start + 30 * 3600000;
  clock = start;
  const db = newD1();
  const n = 2 + Math.floor(rnd() * 4);
  const people = [], refUsers = [], states = new Map(), subs = new Set();
  for (let i = 0; i < n; i++) {
    const id = 'u' + round + '_' + i;
    const S = makePerson(start);
    const disabled = chance(0.1), hasSub = chance(0.85);
    const pre = chance(0.2) ? { lastReminder: iso(start), lastNudge: iso(start - DAY) } : {};
    db.sqlite.prepare('INSERT INTO users (id, name, disabled, created, data) VALUES (?, ?, ?, ?, ?)').run(id, id, disabled ? 1 : 0, '2026-01-01', JSON.stringify(pre));
    if (hasSub) { db.sqlite.prepare('INSERT INTO push_subs (endpoint, user_id, data) VALUES (?, ?, ?)').run('https://web.push.apple.com/' + id, id, '{}'); subs.add(id); }
    // 起始資料用真的同步寫入
    const first = docToRows(clone(S));
    const mem = new MemStore();
    const r0 = await commitDelta(mem, { baseRev: 0, stamped: true, keys: first.keys, put: [...first.rows.values()].map(r => [r.p, r.k, r.text]), del: [] }, { now: start, newWid: 'w0' });
    await writeDoc(db, id, null, r0.writes, start);
    if (friendly.has(S)) friendlyIds.add(id);
    people.push({ id });
    refUsers.push({ id, disabled, ...clone(pre) });
    states.set(id, clone(S));
  }
  const events = makeEvents(people, start, end, states);
  const presence = new Map();
  const refSent = [], ourSent = [];
  const cfg = {};
  let ei = 0;
  for (clock = start; clock < end; clock += 10000) {
    // 這一刻之前的事件，兩邊都套用
    while (ei < events.length && events[ei].t <= clock) {
      const e = events[ei++];
      if (e.kind === 'beat') {
        presence.set(e.uid, { updatedAt: e.t });
        await db.batch(presenceSetStmts(db, e.uid, { name: 'x' }, e.t));
      } else if (e.kind === 'hide') {
        const p = presence.get(e.uid); if (p && p.hiddenAt === undefined) p.hiddenAt = e.t;
        await presenceHideStmt(db, e.uid, e.t).run();
      } else if (e.kind === 'drop') {
        presence.delete(e.uid); await presenceDropStmt(db, e.uid).run();
      } else if (e.kind === 'stop') { /* 不再回報，等它自己過期 */ } else {
        const saved = clock; clock = e.t;
        const fn = S => { applyEvent(S, e, e.t); };
        const seed0 = rnd();
        setSeed(Math.floor(seed0 * 1e9)); fn(states.get(e.uid));
        setSeed(Math.floor(seed0 * 1e9)); await writeAs(db, e.uid, S => { fn(S); });
        setSeed(Math.floor(seed0 * 1e9) + 1);
        clock = saved;
      }
    }
    refTick(refUsers, states, subs, presence, refSent);
    if (clock % MIN === 0) {
      // 每分鐘同時跑兩次（排程重試剛好跟下一次撞在一起）：兩次都先讀到「還沒寄」，只能靠寫入那一步擋下第二封（A4）
      // runUser 照正式環境回傳判斷結果（盒子回寄出幾則），排程才會記「不用寄」的記號、下一分鐘跳過（D31）
      // 不回傳的話跳過那條路完全沒被測到（12-04 第二個 AI 挑錯後發現）
      const once = () => runTick({ DB: db }, { runUser: async uid => { boxCalls++; const out = await userTick(db, cfg, uid, { send: () => {} }); for (const s of out) ourSent.push({ uid, ...s, at: clock }); return out.failed ? -1 : out.length; } });
      await Promise.all([once(), once()]);
    }
  }
  // 比對
  const key = s => `${s.uid}|${s.field}|${s.value}|${JSON.stringify(s.payload)}`;
  const a = refSent.map(key).sort(), b = ourSent.map(key).sort();
  totalRef += a.length; totalOurs += b.length;
  for (const s of refSent) kinds[s.field] = (kinds[s.field] || 0) + 1;
  const onlyRef = a.filter(x => !b.includes(x)), onlyOurs = b.filter(x => !a.includes(x));
  // 連次數一起比：同一則寄兩次也算不同
  const dup = b.filter((x, i) => b.indexOf(x) !== i);
  if (dup.length) fails.push(`第 ${round} 回合 新版同一則寄了兩次：${dup.join('\n  ')}`);
  if (onlyRef.length || onlyOurs.length || a.length !== b.length) fails.push(`第 ${round} 回合（從 ${new Date(start).toISOString()}）\n原版有、新版沒有：${onlyRef.join('\n  ')}\n新版有、原版沒有：${onlyOurs.join('\n  ')}`);
  // 時間：新版寄出的時刻，跟原版同一則差不到 60 秒
  for (const s of ourSent) {
    const r = refSent.find(x => key(x) === key(s));
    if (r && !(s.at - r.at >= 0 && s.at - r.at < MIN)) fails.push(`第 ${round} 回合 ${key(s)} 時間差 ${(s.at - r.at) / 1000} 秒`);
  }
  // 重跑同一分鐘不會再寄（A4）：迴圈結束時時鐘已經走到下一分鐘，退回最後跑過的那一分鐘
  clock = end - MIN;
  const again = [];
  await runTick({ DB: db }, { runUser: async uid => { for (const s of await userTick(db, cfg, uid, { send: () => {} })) again.push(s); } });
  if (again.length) fails.push(`第 ${round} 回合 結束後重跑同一分鐘又寄了 ${again.length} 則`);
  nudgeBlocked += events.filter(e => e.kind === 'beat').length ? 1 : 0;
}
Date.now = realNow;
if (fails.length) { console.log('不同：\n' + fails.slice(0, 5).join('\n\n')); process.exit(1); }
console.log(`通過  每分鐘巡一次的提醒：${ROUNDS} 回合各 30 小時，原版每 10 秒寄出 ${totalRef} 則、新版每分鐘寄出 ${totalOurs} 則，誰、哪種、哪天、內容全部相同，時間都在同一分鐘內（${Object.entries(kinds).map(([k, v]) => `${k} ${v}`).join('、')}；叫盒子 ${boxCalls} 次；有正在練的回合 ${nudgeBlocked}、因為正在練而延後或沒催 ${liveSkips.size} 次）`);
