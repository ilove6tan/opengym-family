// 3D 訓練回放（家庭版 B06）的計算檢查：規則表在家庭健身專案 現況/B06_訓練回放.md
// 最重要的一條（B06-R10）：回放的總重量、組數要跟原版總結一模一樣，所以拿多份隨機訓練紀錄跟原版函式逐筆比。
import { describe, expect, it } from 'vitest'
import { buildReplay, shortName, modelWeights, primaryGroups, poseFor, pumpCount, timing, objectFor, PACE } from './replay.js'
import { sessionVolume, setsDone } from './history.js'
import { makeSideSet, syncSideAggregate } from './workout-model.js'

// 原版動作庫裡的真實動作：臥推（胸）、划船（上背）、深蹲（股四頭）、肩推（前三角）、引體向上（背闊肌）
const BENCH = 1254, ROW = 3899, SQUAT = 3948, PRESS = 1499, PULLUP = 3293
const T0 = Date.UTC(2026, 11, 7, 10, 0)
const at = min => T0 + min * 60000
const set = (w, r, min, extra = {}) => ({ w, r, done: true, at: at(min), ...extra })

// 標準答案：Charlie 看過的小樣v4 假資料
const SAMPLE = {
  id: 'w1', d: '2026-12-07', start: T0, end: at(52),
  entries: [
    { id: BENCH, sets: [set(60, 8, 4), set(60, 8, 7), set(62.5, 6, 10)] },
    { id: ROW, sets: [set(50, 10, 16), set(50, 10, 19), set(50, 10, 22)] },
    { id: SQUAT, sets: [set(80, 6, 30), set(80, 6, 34), set(80, 6, 38)] },
    { id: PRESS, sets: [set(20, 10, 44), set(20, 10, 47), set(20, 10, 50)] },
  ],
}
const S = { unit: 'kg', bodyweight: [] }

describe('標準答案（小樣v4）', () => {
  const r = buildReplay(SAMPLE, S)
  it('總重量 4,875 公斤、12 組，跟原版一樣', () => {
    expect(r.totalVol).toBe(4875)
    expect(r.totalVol).toBe(sessionVolume(SAMPLE, S))
    expect(r.setCount).toBe(12)
    expect(r.setCount).toBe(setsDone(SAMPLE))
    expect(r.minutes).toBe(52)
  })
  it('每個動作的重量和連續鼓起次數', () => {
    expect(r.entries.map(e => e.vol)).toEqual([1335, 1500, 1440, 600])
    expect(r.entries.map(e => e.pumps)).toEqual([2, 3, 2, 2])
  })
  it('主要肌群和姿勢', () => {
    expect(r.entries.map(e => e.primary)).toEqual([['chest'], ['upper-back'], ['quadriceps'], ['delts']])
    expect(r.entries.map(e => e.pose)).toEqual([
      { clip: 'lat_spread', face: 0 }, { clip: 'lat_spread', face: Math.PI }, { clip: 'abs_thigh', face: 0 }, { clip: 'most_muscular', face: 0 },
    ])
  })
  it('物體換算：1.2 頭亞洲象', () => {
    expect(r.object.name).toBe('亞洲象')
    expect(r.object.times).toBe('1.2')
  })
  it('加分數字標單位', () => {
    expect(r.beats[0].pop).toEqual({ n: '480', u: '公斤' })
    expect(r.beats[0].chip).toBe('60 公斤 × 8')
  })
  it('基本速度會到 17 秒，壓成 15 秒（D51）', () => {
    expect(r.TOTAL).toBeCloseTo(15, 2)
    expect(r.pace.beat).toBeLessThan(0.5)
    expect(buildReplay({ ...SAMPLE, entries: SAMPLE.entries.slice(0, 2) }, S).pace).toEqual({ trans: 1, beat: 0.5, pump: 0.38 })
  })
})

describe('規則', () => {
  it('B06-R4：三角肌三塊併成肩、髖屈肌算股四頭、脛前肌不畫', () => {
    expect(modelWeights({ 'front-delts': 1, 'side-delts': 0.4, 'hip-flexors': 0.4, tibialis: 1 })).toEqual({ delts: 1, quadriceps: 0.4 })
    expect(primaryGroups({ chest: 1, triceps: 0.85, delts: 0.4 })).toEqual(['chest', 'triceps'])
    expect(primaryGroups({})).toEqual([])
  })
  it('B06-R5：姿勢', () => {
    expect(poseFor(['biceps']).clip).toBe('double_biceps')
    expect(poseFor(['hamstring'])).toEqual({ clip: 'lat_spread', face: Math.PI })
    expect(poseFor(['triceps']).clip).toBe('most_muscular')
    expect(poseFor([]).clip).toBe('abs_thigh')
  })
  it('B06-R7：連續鼓起次數', () => {
    expect([499, 500, 1499, 1500, 2999, 3000].map(v => pumpCount(v, 3))).toEqual([1, 2, 2, 3, 3, 4])
    expect([0, 1, 3, 6].map(n => pumpCount(0, n))).toEqual([1, 1, 3, 4])
  })
  it('B06-R9：動作很多時壓在 15 秒，縮到最短還超過就照最短', () => {
    const big = Array.from({ length: 6 }, () => ({ sets: 3, pumps: 2 }))
    const p = timing(big)
    const len = s => PACE.INTRO + PACE.OUTRO + s.reduce((n, e) => n + PACE.GAP + p.trans + e.sets * p.beat + e.pumps * p.pump, 0)
    expect(len(big)).toBeCloseTo(15, 2)
    const huge = Array.from({ length: 20 }, () => ({ sets: 6, pumps: 4 }))
    expect(timing(huge)).toEqual({ trans: PACE.MIN_TRANS, beat: PACE.MIN_BEAT, pump: PACE.MIN_PUMP })
  })
  it('B06-R11：物體換算', () => {
    expect(objectFor(59)).toBeNull()
    expect(objectFor(60)).toMatchObject({ name: '臺灣黑熊', times: '1' })
    expect(objectFor(700)).toMatchObject({ name: '演奏用平台鋼琴', times: '1.4' })
    expect(objectFor(48500)).toMatchObject({ name: '台北市電動公車', times: '4' })
    expect(objectFor(130000)).toMatchObject({ name: '藍鯨', times: '1.3' })
  })
  it('磅：顯示「磅」，換算物體和鼓起前先換成公斤', () => {
    const r = buildReplay(SAMPLE, { ...S, unit: 'lb' })
    expect(r.U).toBe('磅')
    expect(r.beats[0].pop.u).toBe('磅')
    expect(r.object).toMatchObject({ name: '小休旅車', times: '2' }) // 4,875 磅 ≈ 2,211 公斤
    expect(r.entries[1].pumps).toBe(2) // 1,500 磅 ≈ 680 公斤
  })
  it('B06-R2：沒有勾任何一組不播', () => {
    expect(buildReplay({ ...SAMPLE, entries: [{ id: BENCH, sets: [{ w: 60, r: 8, done: false }] }] }, S)).toBeNull()
    expect(buildReplay(null, S)).toBeNull()
  })
  it('自重動作：跳次數、做幾組鼓幾下', () => {
    const w = { ...SAMPLE, entries: [{ id: PULLUP, sets: [set(0, 8, 3), set(0, 7, 6), set(0, 6, 9)] }] }
    const r = buildReplay(w, S)
    expect(r.beats.map(b => b.pop)).toEqual([{ n: '8', u: '下' }, { n: '7', u: '下' }, { n: '6', u: '下' }])
    expect(r.entries[0].pumps).toBe(3)
    expect(r.object).toBeNull()
  })
  it('B06-R8：沒有勾選時間的組平均分配、動作照第一次勾選排、時鐘不倒退', () => {
    const w = { ...SAMPLE, start: T0, end: at(40), entries: [
      { id: SQUAT, sets: [set(80, 5, 20), set(80, 5, 25)] },
      { id: BENCH, sets: [{ w: 60, r: 8, done: true }, { w: 60, r: 8, done: true }, { w: 60, r: 8, done: true }] },
    ] }
    const r = buildReplay(w, S)
    expect(r.entries.map(e => e.id)).toEqual([SQUAT, BENCH])
    expect(r.beats.map(b => Math.round(b.min))).toEqual([20, 25, 29, 33, 36])
    const mins = r.beats.map(b => b.min)
    expect(mins).toEqual([...mins].sort((a, b) => a - b))
  })
  it('動作卡名字拿掉括號裡的英文原名（只有中文名時）', () => {
    expect(shortName('槓鈴臥推 (Barbell Bench Press)')).toBe('槓鈴臥推')
    expect(shortName('槓鈴臥推(側面視角) (Barbell Bench Press (Side Pov))')).toBe('槓鈴臥推(側面視角)')
    expect(shortName('Barbell Bench Press (Wide)')).toBe('Barbell Bench Press (Wide)')
  })
  it('時間跟原版一樣無條件捨去（52 分 40 秒＝52 分鐘）', () => {
    expect(buildReplay({ ...SAMPLE, end: T0 + 52 * 60000 + 40000 }, S).minutes).toBe(52)
  })
  it('單邊組標籤只寫有勾的那邊', () => {
    const both = syncSideAggregate({ ...makeSideSet({ w: 10, r: 16 }), at: at(3) }); both.sides.L.done = true; both.sides.R.done = true
    const left = syncSideAggregate({ ...makeSideSet({ w: 10, r: 8 }), at: at(5) }); left.sides.L.done = true
    const r = buildReplay({ ...SAMPLE, entries: [{ id: PRESS, sets: [syncSideAggregate(both), left] }] }, S)
    expect(r.beats.map(b => b.chip)).toEqual(['10 公斤 × 8／8', '10 公斤 × 4（左）'])
  })
  it('女生模型沒有前鋸肌，算腹斜肌', () => {
    expect(modelWeights({ serratus: 1, chest: 0.4 }, { female: true })).toEqual({ obliques: 1, chest: 0.4 })
    expect(modelWeights({ serratus: 1 })).toEqual({ serratus: 1 })
  })
  it('沒有開始時間：用第一組勾選時間當起點，時鐘不超過總時長', () => {
    const w = { ...SAMPLE, start: undefined, end: undefined }
    const r = buildReplay(w, S)
    expect(r.beats[0].min).toBe(0)
    expect(Math.max(...r.beats.map(b => b.min))).toBeLessThanOrEqual(r.minutes + 1)
  })
  it('暖身組有算組數但不跳數字', () => {
    const w = { ...SAMPLE, entries: [{ id: BENCH, sets: [set(40, 10, 2, { phase: 'warmup' }), set(60, 8, 5)] }] }
    const r = buildReplay(w, S)
    expect(r.setCount).toBe(2)
    expect(r.beats[0].pop).toBeNull()
    expect(r.totalVol).toBe(480)
  })
})

// B06-R10：隨機訓練紀錄（單邊組、暖身、只勾一邊、磅、暖身算不算、自重算不算）跟原版函式逐筆比
describe('B06-R10：總重量和組數跟原版總結一樣', () => {
  let seed = 11
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  const pick = a => a[Math.floor(rnd() * a.length)]
  const randomSet = min => {
    const w = pick([0, 10, 12.5, 20, 42.5, 60, 100]), r = 1 + Math.floor(rnd() * 12)
    const kind = rnd()
    if (kind < 0.15) {
      const s = makeSideSet({ w, r: r * 2 })
      s.sides.L.done = rnd() < 0.8; s.sides.R.done = rnd() < 0.8
      if (rnd() < 0.5) s.sides.L.at = at(min)
      return syncSideAggregate(s)
    }
    const s = { w, r, done: rnd() < 0.85 }
    if (kind < 0.3) s.phase = 'warmup'
    if (rnd() < 0.8) s.at = at(min)
    return s
  }
  for (let n = 0; n < 200; n++) {
    let min = 0
    const w = { id: 'r' + n, d: '2026-12-07', start: T0, end: at(90), entries: Array.from({ length: 1 + Math.floor(rnd() * 9) }, () => ({
      id: pick([BENCH, ROW, SQUAT, PRESS, PULLUP]),
      sets: Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => randomSet((min += 1 + rnd() * 4))),
    })) }
    const st = { unit: pick(['kg', 'lb']), volumeWarmups: rnd() < 0.3, volumeBodyweight: rnd() < 0.3, bodyweight: [{ d: '2026-12-01', w: 72 }] }
    it(`第 ${n + 1} 份`, () => {
      const r = buildReplay(w, st)
      if (!setsDone(w)) { expect(r).toBeNull(); return }
      expect(r.totalVol).toBe(sessionVolume(w, st))
      expect(r.setCount).toBe(setsDone(w))
      expect(r.beats.reduce((a, b) => a + b.vol, 0)).toBeCloseTo(sessionVolume(w, st), 6)
      expect(r.beats.reduce((a, b) => a + b.units, 0)).toBe(setsDone(w))
      const atMin = r.pace.trans === PACE.MIN_TRANS && r.pace.beat === PACE.MIN_BEAT && r.pace.pump === PACE.MIN_PUMP
      if (!atMin) expect(r.TOTAL).toBeLessThanOrEqual(PACE.TARGET + 0.001)
    })
  }
})
