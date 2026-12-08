// 3D 訓練回放的入口（家庭版 B06）：放在主程式裡，所以要小。
// 回放畫面和 three.js 只在第一次打開時才下載（B06-R14），平常開網站不多下載任何東西。
import { Suspense, lazy } from 'react'
import { useReplayUI, finishReplay } from '../lib/replay-ui.js'

const WorkoutReplay = lazy(() => import('./WorkoutReplay.jsx').catch(() => ({ default: Fallback })))
// 回放程式下載失敗（斷網、更新到一半）：直接當作播完，接原版總結（B06-R2）
function Fallback({ onDone }) {
  queueMicrotask(onDone)
  return null
}

export default function ReplayLayer() {
  const w = useReplayUI(s => s.w)
  if (!w) return null
  return <Suspense fallback={<div style={{ position: 'fixed', inset: 0, zIndex: 150, background: '#000' }} />}>
    <WorkoutReplay key={w.id ?? w.start} w={w} onDone={finishReplay} />
  </Suspense>
}

// 設定頁最下面（原版版本號、授權那一區的下面）：3D 人體模型的授權（CC BY 4.0 要寫作者、授權、有修改；public/replay/LICENSE.md）
export function ReplayCredits() {
  return <div className="dim small sp-version">
    3D replay models (modified, <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener"><span>CC BY 4.0</span></a>):{' '}
    <a href="https://sketchfab.com/3d-models/bodybuilder-athletic-a-pose-1c0a1aafc8ca4c47991d27e8620e2375" target="_blank" rel="noopener"><span>Bodybuilder athletic A-pose</span></a> by <a href="https://sketchfab.com/3dUVpro" target="_blank" rel="noopener"><span>3dUVpro</span></a>;{' '}
    <a href="https://sketchfab.com/3d-models/urban-athlete-1db0086540104f5fb22183b1f696346c" target="_blank" rel="noopener"><span>Urban Athlete</span></a> by <a href="https://sketchfab.com/Grauwolf" target="_blank" rel="noopener"><span>Grauwolf</span></a>
  </div>
}
