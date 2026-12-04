// 教練寫入的共用材料：原版 writeStateAs 的複製品、隨機教練操作（member-doc.mjs、two-phones.mjs 共用）
import { stampPut, highestStamp } from '../../../api/sync-stamps.js';
import { WID_KEEP } from '../src/sync/commit.js';
import { rnd, pick, chance } from './gen.mjs';

export const DAY = 86400000;
export const iso = t => new Date(t).toISOString().slice(0, 10);

// ── 原版 writeStateAs（server.js 506～530，拿掉檔案、媒體、整合服務）──
export function refWriteAs(curText, fn, { wid, now, skipIf = null }) {
  const cur = JSON.parse(curText);
  const next = JSON.parse(JSON.stringify(cur));
  const t = Math.max(now, highestStamp(cur) + 1);
  const result = fn(next, t);
  if (skipIf && skipIf(result)) return { result, text: curText };
  stampPut(cur, next, { stamped: true, now: t });
  next._rev = (cur._rev || 0) + 1;
  next._ts = t;
  next._wids = [...(Array.isArray(cur._wids) ? cur._wids : []), ...(cur._wid ? [cur._wid] : [])].filter(x => typeof x === 'string').slice(-WID_KEEP);
  next._wid = wid;
  delete next.active;
  return { result, text: JSON.stringify(next) };
}

export function randomOps(S, today) {
  const rid = () => (chance(0.85) && S.routines?.length ? pick(S.routines).id : 'nope');
  const wk = () => { const ws = (S.workouts || []).filter(w => w && w.entries?.length && w.entries[0]?.sets?.length); return ws.length ? pick(ws) : null; };
  const out = [];
  const n = 1 + Math.floor(rnd() * 4);
  for (let i = 0; i < n; i++) {
    const k = rnd();
    if (k < 0.2) out.push({ op: 'routine.put', routine: { name: '教練課表' + i, ex: [{ id: '0043', sets: 3, reps: 8 }] } });
    else if (k < 0.32) out.push({ op: 'routine.put', id: rid(), routine: { name: '改名' + Math.floor(rnd() * 100), ex: [{ id: '0025', sets: 4, reps: 6 }] } });
    else if (k < 0.42) out.push({ op: 'routine.remove', id: rid() });
    else if (k < 0.55) out.push({ op: 'week.set', day: Math.floor(rnd() * 7), ids: chance(0.2) ? [] : [rid()] });
    else if (k < 0.65) out.push({ op: 'bodyweight.put', d: iso(Date.parse(today) - Math.floor(rnd() * 30) * DAY), w: 60 + Math.floor(rnd() * 200) / 10 });
    else if (k < 0.72) out.push({ op: 'measurement.put', d: today, values: { waist: 70 + Math.floor(rnd() * 20) } });
    else if (k < 0.82) out.push({ op: 'workout.add', workout: { d: today, name: '教練補記', entries: [{ id: '0043', sets: [{ w: 50, r: 5 }] }] } });
    else { const w = wk(); if (w) out.push({ op: 'workout.edit', id: String(w.id), name: chance(0.5) ? '改過的名字' : undefined, sets: [{ e: 0, s: 0, ex: w.entries[0].id, w: Math.floor(rnd() * 100), r: 8 }] }); }
  }
  return out;
}
// 兩邊用同一串「亂數」產生新編號
export function seqRand(seed) { let i = seed; return n => { const b = Buffer.alloc(n); for (let j = 0; j < n; j++) b[j] = (i * 31 + j * 7) & 255; i++; return b; }; }

