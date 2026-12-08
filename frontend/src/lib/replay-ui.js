// 3D 訓練回放（家庭版 B06）：現在要播哪一筆訓練、播完要接什麼。不存檔。
// 開回放的人：結束訓練（sheets.jsx doFinishWorkout，播完接總結）、總結和歷史紀錄的「看回放」
import { create } from 'zustand'

export const useReplayUI = create(set => ({
  w: null,
  then: null,
  open: (w, then = null) => set({ w: w || null, then: typeof then === 'function' ? then : null }),
  close: () => set({ w: null, then: null }),
}))
export const openReplay = (w, then) => useReplayUI.getState().open(w, then)
// 播完或略過、播不了：先關掉回放，再做接下來的事（例如打開原版總結）
export function finishReplay() {
  const { then } = useReplayUI.getState()
  useReplayUI.getState().close()
  if (then) then()
}

// 這台裝置能不能畫 3D（WebGL）。不能就不播回放、不顯示「看回放」，直接用原版總結（B06-R2）。
let webgl = null
export function canReplay() {
  if (webgl !== null) return webgl
  try {
    const c = document.createElement('canvas')
    webgl = !!(c.getContext('webgl2') || c.getContext('webgl'))
  } catch (e) { webgl = false }
  return webgl
}
