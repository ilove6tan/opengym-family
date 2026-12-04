// 每分鐘巡一次的提醒（原版 server.js 580～700，原版每 10 秒巡一次）
// 四種：今天的課表提醒、晚上還沒練的催促、量體重／圍度／照片提醒、12 月 1 日年度回顧
// 判斷規則全部用原版檔（nudge.js、checkin-reminder.js、wrapped.js、queue.js、push-messages.js），這裡只負責：
//   1. 先只讀每人「提醒設定」那幾格（很小），沒有任何一種可能到時間的人直接跳過
//   2. 可能到時間的人，交給他自己的盒子（PushBox）讀資料、判斷、寄出；每人各算各的計算時間
//   3. 「今天寄過了」先寫再寄，而且只有寫成功的那一次才寄（兩次同時跑也只寄一封）
import { configOf } from '../config.js';
import { dayReminderPush, nudgePush } from '../../../../api/push-messages.js';
import { nudgeWindowOpen, nudgeFor, excusedOn, toneOf } from '../../../../api/nudge.js';
import { reminderOf as checkinReminderOf, dueKeys as checkinDueKeys, dueKind as checkinDueKind, checkinPush } from '../../../../api/checkin-reminder.js';
import { wrappedPushYear, wrappedSummary, wrappedPushOwed, wrappedPush } from '../../../../api/wrapped.js';
import { effectiveRoutineId } from '../../../../api/queue.js';
import { usersWithSubs, livePresence } from '../store/push.js';
import { topFields } from '../store/docs.js';
import { readForReminder } from '../trainer/member-doc.js';
import { sendPush } from './send.js';
// box.js 也 import 這支（盒子裡跑 userTick），這裡晚一點才拿，避免互相引用時還沒載好
const boxOfLazy = (env, uid) => ({ tick: async u => (await import('./box.js')).boxOf(env, uid).tick(u) });

export const REMINDER_WINDOW_MIN = 15;
const hhmmToMin = v => {
  const m = /^(\d{2}):(\d{2})$/.exec(v || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};
const minutesLate = (time, now) => hhmmToMin(now.hhmm) - hhmmToMin(time);
// 原版 userNow：用家人自己的時區算「現在」；時區壞掉就跳過這個人
export function userNow(tz) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(new Date(Date.now()));
    const g = t => parts.find(p => p.type === t)?.value;
    const date = `${g('year')}-${g('month')}-${g('day')}`;
    return { date, hhmm: `${g('hour')}:${g('minute')}`, weekday: new Date(date + 'T12:00:00Z').getUTCDay() };
  } catch { return null; }
}
// 提醒設定那幾格（原版 stateSummary 的 rem、chk、wrapped 從這些算）
const SETTINGS = ['reminder', 'checkinReminder', 'lang', 'wrapped', 'wrappedNotify', 'modules'];
const remOf = S => { const r = S?.reminder; return r && typeof r === 'object' ? { on: !!r.on, tz: r.tz, time: r.time, nudge: !!r.nudge } : { on: false }; };
const chkOf = S => { const c = checkinReminderOf(S); return { on: c.on && Object.keys(c.items).length > 0, tz: c.tz || S?.reminder?.tz, time: c.time }; };

/** 只看設定和「今天寄過了沒」，這個人這一分鐘有沒有任何一種可能要寄（不讀訓練紀錄） */
export function mightOwe(user, S, wrappedYear) {
  // 年度回顧：先用設定排除不用寄的（關掉、這支手機已經看過）；有沒有那年的紀錄要讀訓練紀錄，交給 userTick
  if (wrappedYear && user.wrappedPush !== wrappedYear) {
    const w = wrappedSummary({ ...S, workouts: [] });
    if (w.notify && w.phone !== wrappedYear) return true;
  }
  const chk = chkOf(S);
  if (chk.on) {
    const now = userNow(chk.tz || 'UTC');
    const late = now && minutesLate(chk.time, now);
    if (now && user.lastCheckin !== now.date && late >= 0 && late <= REMINDER_WINDOW_MIN) return true;
  }
  const rem = remOf(S);
  if (!rem.on) return false;
  const now = userNow(rem.tz || 'UTC');
  if (!now) return false;
  const late = minutesLate(rem.time, now);
  return (late >= 0 && late <= REMINDER_WINDOW_MIN && user.lastReminder !== now.date)
    || (rem.nudge && user.lastNudge !== now.date && nudgeWindowOpen(rem.time, now.hhmm));
}

// 「今天寄過了」：users.data 裡原版同名欄位，值不一樣才寫；寫成功（changes = 1）才寄
async function claim(db, uid, field, value) {
  const r = await db.prepare(`UPDATE users SET data = json_set(data, '$.${field}', ?2)
    WHERE id = ?1 AND disabled = 0 AND json_extract(data, '$.${field}') IS NOT ?2`).bind(uid, value).run();
  return r.meta.changes === 1;
}

/**
 * 一個人這一分鐘：照原版 tick 的順序（年度回顧 → 量體重提醒 → 催促 → 課表提醒）
 * 回傳寄出的推播清單（檢查用）；send 給檢查換成記錄
 */
export async function userTick(db, cfg, uid, { send = (u, p) => sendPush(db, cfg, u, p) } = {}) {
  const row = await db.prepare('SELECT id, disabled, data FROM users WHERE id = ?').bind(uid).first();
  if (!row || row.disabled) return [];
  const user = { ...JSON.parse(row.data || '{}'), id: row.id, disabled: !!row.disabled };
  const out = [];
  const fire = async (field, value, payload) => {
    if (!await claim(db, uid, field, value)) return;
    out.push({ field, value, payload });
    await send(uid, payload);
  };
  // 訓練紀錄只拿判斷要的幾格（A5：整份精簡內容在 Cloudflare 超過 10 毫秒）
  const S = await readForReminder(db, uid);
  if (!S) return out;
  try {
    // 年度回顧（原版 wrappedTick）
    const wrappedYear = wrappedPushYear(new Date(Date.now()));
    if (wrappedYear && user.wrappedPush !== wrappedYear) {
      const sum = wrappedSummary(S);
      if (wrappedPushOwed(user, sum, wrappedYear)) await fire('wrappedPush', wrappedYear, wrappedPush(sum.lang, wrappedYear));
    }
    // 量體重、圍度、照片提醒（原版 checkinTick）
    const chk = chkOf(S);
    if (chk.on) {
      const now = userNow(chk.tz || 'UTC');
      const late = now && minutesLate(chk.time, now);
      if (now && user.lastCheckin !== now.date && late >= 0 && late <= REMINDER_WINDOW_MIN) {
        const kind = checkinDueKind(checkinDueKeys(S, now.date));
        if (kind) await fire('lastCheckin', now.date, checkinPush(S?.lang, kind));
      }
    }
    const rem = remOf(S);
    if (!rem.on) return out;
    const now = userNow(rem.tz || 'UTC');
    if (!now) return out;
    const late = minutesLate(rem.time, now);
    const reminderOpen = late >= 0 && late <= REMINDER_WINDOW_MIN && user.lastReminder !== now.date;
    const nudgeOpen = rem.nudge && user.lastNudge !== now.date && nudgeWindowOpen(rem.time, now.hhmm);
    if (!reminderOpen && !nudgeOpen) return out;
    if (!S?.reminder?.on) return out;
    // 晚上催促（原版 nudgeTick）：正在練的人不催（D28）
    if (nudgeOpen && S.reminder.nudge && !await livePresence(db, uid)) {
      const rid = nudgeFor(S, now.date);
      if (rid) {
        const routine = (S.routines || []).find(r => r?.id === rid);
        await fire('lastNudge', now.date, nudgePush(S.lang, toneOf(S.reminder), routine, now.date));
      }
    }
    if (!reminderOpen) return out;
    // 今天的課表提醒：今天練過、請假、休息日都不寄
    if ((S.workouts || []).some(w => w?.d === now.date)) return out;
    if (excusedOn(S, now.date)) return out;
    const rid = effectiveRoutineId(S, now.date);
    if (!rid) return out;
    const routine = (S.routines || []).find(r => r?.id === rid);
    await fire('lastReminder', now.date, dayReminderPush(S.lang, routine));
  } catch (e) {
    // 一個人的資料壞了只影響他自己（原版也是記一行、跳過）
    console.error('reminder tick', uid, e);
  }
  return out;
}

/**
 * 定時排程每分鐘叫一次：先篩出可能要寄的人，再一人一個盒子去做
 * runUser 給檢查換成直接呼叫 userTick
 */
export async function runTick(env, { runUser = uid => boxOfLazy(env, uid).tick(uid) } = {}) {
  const db = env.DB;
  const subs = await usersWithSubs(db);
  if (!subs.size) return [];
  const wrappedYear = wrappedPushYear(new Date(Date.now()));
  const due = [];
  const rows = (await db.prepare('SELECT id, disabled, data FROM users').all()).results;
  for (const row of rows) {
    if (row.disabled || !subs.has(row.id)) continue;
    try {
      const user = JSON.parse(row.data || '{}');
      const S = await topFields(db, row.id, SETTINGS);
      if (mightOwe(user, S, wrappedYear)) due.push(row.id);
    } catch (e) { console.error('reminder tick', row.id, e); }
  }
  // 每人分開跑：一個人出錯不影響別人
  const results = await Promise.allSettled(due.map(uid => runUser(uid)));
  results.forEach((r, i) => { if (r.status === 'rejected') console.error('reminder tick', due[i], r.reason); });
  return due;
}

export const cfgOf = env => configOf(env);
