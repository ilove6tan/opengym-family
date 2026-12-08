// 3D 訓練回放的入口（家庭版 B06）：放在主程式裡，所以要小。
// 回放畫面和 three.js 只在第一次打開時才下載（B06-R14），平常開網站不多下載任何東西。
import { useEffect, useState } from 'react'
import { useReplayUI, finishReplay } from '../lib/replay-ui.js'

const DOWNLOAD_TIMEOUT = 8000 // 回放程式 8 秒還沒下載好（健身房網路卡住）就放棄，接原版總結
// 下載成功才記住；失敗不記，下次打開重新下載（網路恢復就能播）
let loaded = null
const loadReplay = () => (loaded ? Promise.resolve(loaded) : import('./WorkoutReplay.jsx').then(m => (loaded = m.default)))

export default function ReplayLayer() {
  const w = useReplayUI(s => s.w)
  const [View, setView] = useState(() => loaded)
  useEffect(() => {
    if (!w || View) return
    let alive = true
    const timer = setTimeout(() => { if (alive) finishReplay() }, DOWNLOAD_TIMEOUT)
    // 下載失敗：直接當作播完，接原版總結（B06-R2）
    loadReplay().then(C => { clearTimeout(timer); if (alive) setView(() => C) }, () => { clearTimeout(timer); if (alive) finishReplay() })
    return () => { alive = false; clearTimeout(timer) }
  }, [w, View])
  if (!w) return null
  // 下載中：黑底，右上也有「略過」可以直接看總結
  if (!View) return <div className="rp-wait" style={{ position: 'fixed', inset: 0, zIndex: 150, background: '#000' }}>
    <button type="button" onClick={finishReplay} style={{ position: 'absolute', top: 'calc(var(--sat, 0px) + 14px)', left: 20, font: 'inherit', fontSize: 17, color: 'rgba(235,235,245,.6)', background: 'rgba(118,118,128,.24)', border: 0, borderRadius: 99, padding: '7px 16px' }}>略過</button>
  </div>
  return <View key={w.id ?? w.start} w={w} onDone={finishReplay} />
}

// 設定頁最下面（原版版本號、授權那一區的下面）：3D 人體模型的授權（CC BY 4.0 要寫作者、授權、有修改；public/replay/LICENSE.md）
export function ReplayCredits() {
  return <div className="dim small sp-version">
    3D replay models (modified, <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener"><span>CC BY 4.0</span></a>):{' '}
    <a href="https://sketchfab.com/3d-models/bodybuilder-athletic-a-pose-1c0a1aafc8ca4c47991d27e8620e2375" target="_blank" rel="noopener"><span>Bodybuilder athletic A-pose</span></a> by <a href="https://sketchfab.com/3dUVpro" target="_blank" rel="noopener"><span>3dUVpro</span></a>;{' '}
    <a href="https://sketchfab.com/3d-models/urban-athlete-1db0086540104f5fb22183b1f696346c" target="_blank" rel="noopener"><span>Urban Athlete</span></a> by <a href="https://sketchfab.com/Grauwolf" target="_blank" rel="noopener"><span>Grauwolf</span></a>
  </div>
}
