// 3D 訓練回放（家庭版 B06）的計算：把一筆存好的訓練排成時間軸，決定每個動作的姿勢、
// 哪幾塊肌肉變紅、做完鼓幾下、整段多長、總重量換算成什麼物體。
// 規則表在家庭健身專案 現況/B06_訓練回放.md（B06-R4～R11），這裡照表寫；畫面在 components/WorkoutReplay.jsx。
// 數字一律用原版函式算（sessionVolume、setsDone），回放最後的總重量、組數才會跟原版總結一樣。
import { musclesOf, MUSCLES } from './muscles.js'
import { EXIDX } from './exercises.js'
import { exerciseNameText, fmtNum } from './format.js'
import { sessionVolume, setsDone, doneUnits } from './history.js'
import { isWarmupRow, isSideSet } from './workout-model.js'
import OBJECTS from './weight-objects.json'

// 模型上的 17 塊肌肉（跟模型材質名稱一樣）
export const MODEL_GROUPS = ['chest', 'lats', 'trapezius', 'upper-back', 'lower-back', 'delts', 'biceps', 'triceps', 'forearm',
  'abs', 'obliques', 'serratus', 'gluteal', 'quadriceps', 'hamstring', 'adductors', 'calves']
// 原版肌群 → 模型肌群（B06-R4）：三角肌三塊併成「肩」、髖屈肌算股四頭、脛前肌不畫
const TO_MODEL = { 'front-delts': 'delts', 'side-delts': 'delts', 'rear-delts': 'delts', 'hip-flexors': 'quadriceps', tibialis: null }
const LB = 0.45359237

/** 動作的肌群權重，換成模型的 17 塊（同一塊取最大的那個權重） */
export function modelWeights(raw, { female = false } = {}) {
  const out = {}
  for (const [slug, w] of Object.entries(raw || {})) {
    let g = slug in TO_MODEL ? TO_MODEL[slug] : slug
    // 女生模型沒有前鋸肌這塊（被衣服蓋住），算旁邊的腹斜肌
    if (female && g === 'serratus') g = 'obliques'
    if (!g || !MODEL_GROUPS.includes(g) || !(w > 0)) continue
    out[g] = Math.max(out[g] || 0, w)
  }
  return out
}

/** 主要肌群（B06-R4）：權重不低於最高者 0.8 倍的那幾塊，權重高的排前面 */
export function primaryGroups(weights) {
  const list = Object.entries(weights || {}).filter(([, w]) => w > 0)
  if (!list.length) return []
  const top = Math.max(...list.map(([, w]) => w))
  const order = g => MODEL_GROUPS.indexOf(g)
  return list.filter(([, w]) => w >= top * 0.8).sort((a, b) => b[1] - a[1] || order(a[0]) - order(b[0])).map(([g]) => g)
}

// 姿勢（B06-R5）：clip＝模型裡的姿勢名，face＝身體朝向（0 正面、π 背面）
const BACK = ['lats', 'upper-back', 'trapezius', 'lower-back', 'gluteal', 'hamstring']
const CRAB = ['delts', 'triceps', 'forearm']
export function poseFor(primary) {
  const g = (primary || [])[0]
  if (g === 'chest') return { clip: 'lat_spread', face: 0 }
  if (BACK.includes(g)) return { clip: 'lat_spread', face: Math.PI }
  if (CRAB.includes(g)) return { clip: 'most_muscular', face: 0 }
  if (g === 'biceps') return { clip: 'double_biceps', face: 0 }
  return { clip: 'abs_thigh', face: 0 }
}

/** 動作做完連續鼓幾下（B06-R7）：有重量看公斤數，整個動作都沒重量就做幾組鼓幾下，最多 4 下 */
export function pumpCount(volKg, sets) {
  if (!(volKg > 0)) return Math.max(1, Math.min(4, sets || 0))
  return volKg < 500 ? 1 : volKg < 1500 ? 2 : volKg < 3000 ? 3 : 4
}

// 長度（B06-R9）：基本值、最短值；整段超過 15 秒就等比例縮短
export const PACE = { INTRO: 0.4, OUTRO: 2.6, GAP: 0.15, TRANS: 1, BEAT: 0.5, PUMP: 0.38, MIN_TRANS: 0.6, MIN_BEAT: 0.18, MIN_PUMP: 0.25, TARGET: 15 }
const paceAt = k => ({ trans: Math.max(PACE.MIN_TRANS, PACE.TRANS * k), beat: Math.max(PACE.MIN_BEAT, PACE.BEAT * k), pump: Math.max(PACE.MIN_PUMP, PACE.PUMP * k) })
const lengthAt = (shape, k) => {
  const p = paceAt(k)
  return PACE.INTRO + PACE.OUTRO + shape.reduce((n, e) => n + PACE.GAP + p.trans + e.sets * p.beat + e.pumps * p.pump, 0)
}
/** shape：每個動作 { sets, pumps }；回傳換場、每組、每下鼓的秒數 */
export function timing(shape) {
  if (lengthAt(shape, 1) <= PACE.TARGET) return paceAt(1)
  if (lengthAt(shape, 0) >= PACE.TARGET) return paceAt(0)
  let lo = 0, hi = 1
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (lengthAt(shape, mid) > PACE.TARGET) hi = mid; else lo = mid }
  return paceAt(lo)
}

/** 物體換算（B06-R11）：重量不超過總重量裡最重的那一個；不到最輕那列回傳 null */
export function objectFor(totalKg) {
  const obj = OBJECTS.objects.filter(o => o.kg <= totalKg).at(-1)
  if (!obj) return null
  const times = totalKg / obj.kg
  const n = times >= 10 ? String(Math.round(times)) : times.toFixed(1).replace(/\.0$/, '')
  return { ...obj, times: n }
}

const unitWord = unit => (unit === 'lb' ? '磅' : '公斤')
const toKg = (v, unit) => (unit === 'lb' ? v * LB : v)
const atOf = s => {
  if (Number.isFinite(s?.at)) return s.at
  if (isSideSet(s)) {
    const a = [s.sides?.L?.at, s.sides?.R?.at].filter(Number.isFinite)
    if (a.length) return Math.max(...a)
  }
  return null
}
// 動作卡只有一行：中文名後面括號裡的英文原名拿掉（原版設定「顯示英文原名」會加），不然名字會被截掉
export function shortName(name) {
  const s = String(name || '').trim()
  if (!/[\u3400-\u9fff]/.test(s) || !s.endsWith(')')) return s
  // 從最後一個右括號往回找配對的左括號（英文名裡可能還有括號）
  let depth = 0
  for (let i = s.length - 1; i >= 0; i--) {
    if (s[i] === ')') depth++
    else if (s[i] === '(' && --depth === 0) {
      const inner = s.slice(i + 1, -1), head = s.slice(0, i).trim()
      return /[A-Za-z]/.test(inner) && !/[\u3400-\u9fff]/.test(inner) && /[\u3400-\u9fff]/.test(head) ? head : s
    }
  }
  return s
}
// 動作卡的小標籤：一般組「重量 × 次數」；單邊組只寫有勾的那邊，例如「10 公斤 × 8／8」「10 公斤 × 4（左）」
function chipOf(s, U) {
  const one = (wt, r) => (wt > 0 && r > 0 ? `${fmtNum(wt)} ${U} × ${r}` : r > 0 ? `${r} 下` : '完成')
  if (!isSideSet(s)) return one(Number(s.w) || 0, Number(s.r) || 0)
  const L = s.sides?.L || {}, R = s.sides?.R || {}
  const lw = Number(L.w) || 0, rw = Number(R.w) || 0, lr = Number(L.r) || 0, rr = Number(R.r) || 0
  if (L.done && R.done) {
    if (lw === rw) return lw > 0 ? `${fmtNum(lw)} ${U} × ${lr}／${rr}` : `${lr}／${rr} 下`
    return `${one(lw, lr)}／${one(rw, rr)}`
  }
  return L.done ? `${one(lw, lr)}（左）` : `${one(rw, rr)}（右）`
}
const nameOf = e => {
  const ex = EXIDX[e.id]
  return shortName(ex ? exerciseNameText(ex) : (e.exercise?.n || e.n || e.name || String(e.id ?? '')))
}

/**
 * 一筆存好的訓練 → 回放要的全部資料。S 是原版的整份設定（單位、總重量算法）。
 * 沒有勾任何一組回傳 null（B06-R2：不播，直接總結）。
 */
export function buildReplay(w, S) {
  if (!w || !Array.isArray(w.entries) || !(setsDone(w) > 0)) return null
  const unit = S?.unit === 'lb' ? 'lb' : 'kg'
  const U = unitWord(unit)
  // 開始時間無效（舊資料、匯入的）就用第一個有效勾選時間，時鐘才不會顯示幾千萬分鐘
  const ats = w.entries.flatMap(e => (Array.isArray(e?.sets) ? e.sets : []).map(atOf)).filter(Number.isFinite)
  const start = Number(w.start) > 0 ? Number(w.start) : (ats.length ? Math.min(...ats) : 0)
  const end = Math.max(start, Number(w.end) > 0 ? Number(w.end) : (ats.length ? Math.max(...ats) : start))
  // 每個動作：只留有勾的組；每組的重量用原版 sessionVolume 單獨算（總和＝整筆的 sessionVolume）
  let entries = w.entries.map((e, idx) => {
    const sets = (e.sets || []).map((s, si) => ({ s, si })).filter(({ s }) => s && doneUnits(s) > 0).map(({ s, si }) => {
      const vol = sessionVolume({ ...w, entries: [{ ...e, sets: [s] }] }, S)
      const wt = Number(s.w) || 0, r = Number(s.r) || 0
      const pop = vol > 0 ? { n: fmtNum(Math.round(vol)), u: U } : (!isWarmupRow(s) && r > 0 ? { n: String(r), u: '下' } : null)
      const chip = chipOf(s, U)
      return { si, vol, units: doneUnits(s), at: atOf(s), pop, chip }
    })
    if (!sets.length) return null
    const historical = e.exercise || e
    const source = historical?.muscleWeights ? historical : (EXIDX[e.id] || historical)
    const weights = modelWeights(musclesOf(source), { female: S?.body === 'female' })
    const primary = primaryGroups(weights)
    const vol = sets.reduce((n, x) => n + x.vol, 0)
    return { idx, id: e.id, name: nameOf(e), primary, pose: poseFor(primary), sets, vol, pumps: pumpCount(toKg(vol, unit), sets.length) }
  }).filter(Boolean)
  // 動作照第一次勾選的時間排（沒有時間的照原本順序）
  const first = e => Math.min(...e.sets.map(x => (x.at == null ? Infinity : x.at)))
  entries = entries.map((e, i) => ({ e, i })).sort((a, b) => (first(a.e) - first(b.e)) || (a.i - b.i)).map(x => x.e)
  // 沒有勾選時間的組：在前後有時間的組之間（或訓練開始、結束之間）平均分配（B06-R8）
  const flat = entries.flatMap(e => e.sets)
  for (let i = 0; i < flat.length; i++) {
    if (flat[i].at != null) continue
    let j = i; while (j < flat.length && flat[j].at == null) j++
    const a = i > 0 ? flat[i - 1].at : start, b = j < flat.length ? flat[j].at : end
    for (let k = i; k < j; k++) flat[k].at = a + (b - a) * (k - i + 1) / (j - i + 1)
    i = j
  }
  // 時鐘不倒退（超級組交錯勾選時）
  let last = start
  const span = Math.max(0, (end - start) / 60000)
  for (const x of flat) { x.min = Math.min(span, Math.max(0, (Math.max(last, x.at) - start) / 60000)); last = Math.max(last, x.at) }
  // 時間軸
  const pace = timing(entries.map(e => ({ sets: e.sets.length, pumps: e.pumps })))
  const beats = [], enters = [], pumps = []
  let t = PACE.INTRO
  entries.forEach((e, ei) => {
    t += pace.trans; enters[ei] = t
    e.sets.forEach((x, k) => { beats.push({ t, ei, k, ...x }); t += pace.beat })
    pumps[ei] = { t, n: e.pumps }; t += e.pumps * pace.pump + PACE.GAP
  })
  const totalVol = sessionVolume(w, S)
  const totalKg = toKg(totalVol, unit)
  return {
    entries, beats, enters, pumps, pace,
    END: t, TOTAL: t + PACE.OUTRO,
    unit, U,
    minutes: Math.max(0, Math.floor((end - start) / 60000)), // 跟原版 fmtDur 一樣無條件捨去
    totalVol, setCount: setsDone(w),
    object: objectFor(totalKg),
    trained: [...new Set(entries.flatMap(e => e.primary))].sort((a, b) => MODEL_GROUPS.indexOf(a) - MODEL_GROUPS.indexOf(b)),
    day: w.d || null, start,
  }
}

// 肌群中文（完成卡標籤）
export const GROUP_ZH = { chest: '胸', lats: '背闊肌', 'upper-back': '上背', 'lower-back': '下背', trapezius: '斜方肌', delts: '肩', biceps: '二頭', triceps: '三頭', forearm: '前臂', abs: '腹肌', obliques: '腹斜肌', serratus: '前鋸肌', gluteal: '臀', quadriceps: '股四頭', hamstring: '大腿後側', adductors: '內收肌', calves: '小腿' }
