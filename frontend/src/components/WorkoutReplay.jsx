// 3D 訓練回放（家庭版 B06）：全螢幕播一次剛練完（或歷史裡）的訓練，約 15 秒。
// 規則表：家庭健身專案 現況/B06_訓練回放.md；長相照 改動/2026-12-07_3D訓練回放/小樣v4（Charlie 2026-12-08 確認）。
// 這個檔和 three.js 只在回放打開時才下載（components/ReplayLayer.jsx 用 lazy 載入）。
// 播不了（模型載不到、手機不支援 3D、播放出錯、沒有勾任何一組）就直接呼叫 onDone，不卡住（B06-R2）。
import { useEffect, useMemo, useRef } from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { useStore } from '../store/useStore.js'
import { buildReplay, GROUP_ZH } from '../lib/replay.js'
import { fmtNum } from '../lib/format.js'
import './WorkoutReplay.css'

const RELAX = 0.45          // 換場前段：放鬆回站姿；後段：擺新姿勢
const LOAD_TIMEOUT = 12000  // 模型 12 秒還沒載好就放棄，直接接總結
const HOLD = 2500           // 完成畫面播完再停 2.5 秒才自動接總結（點畫面可以提早）
const GREY = new THREE.Color('#a4a9b4'), RED = new THREE.Color('#f2505c') // 珊瑚紅：照 GYMWORK 影片取的色

// 模型授權（CC BY 4.0 要寫作者、授權、有修改；出處見 public/replay/LICENSE.md）
const CREDIT = {
  male: '3D 人體改自 <a href="https://sketchfab.com/3d-models/bodybuilder-athletic-a-pose-1c0a1aafc8ca4c47991d27e8620e2375" target="_blank" rel="noopener">Bodybuilder athletic A-pose</a>，作者 <a href="https://sketchfab.com/3dUVpro" target="_blank" rel="noopener">3dUVpro</a>，<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener">CC BY 4.0</a>，已修改',
  female: '3D 人體改自 <a href="https://sketchfab.com/3d-models/urban-athlete-1db0086540104f5fb22183b1f696346c" target="_blank" rel="noopener">Urban Athlete</a>，作者 <a href="https://sketchfab.com/Grauwolf" target="_blank" rel="noopener">Grauwolf</a>，<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener">CC BY 4.0</a>，已修改',
}
const WEEK = ['日', '一', '二', '三', '四', '五', '六']
function dateText(day, start) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day || '')
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(start || Date.now())
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日 星期${WEEK[d.getDay()]}`
}
const clockText = min => {
  const h = Math.floor(min / 60), m = Math.floor(min % 60)
  return h ? `${h}:${String(m).padStart(2, '0')}:00` : `${m}:00`
}
const clamp = x => Math.min(1, Math.max(0, x))
const sm = x => x * x * (3 - 2 * x)
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

export default function WorkoutReplay({ w, onDone }) {
  const S = useStore(s => s.S)
  const data = useMemo(() => { try { return buildReplay(w, S) } catch (e) { return null } }, [w]) // eslint-disable-line react-hooks/exhaustive-deps
  const female = S.body === 'female'
  const root = useRef(null)
  const done = useRef(false)
  const finish = () => { if (done.current) return; done.current = true; onDone() }

  useEffect(() => {
    if (!data) { finish(); return }
    const $ = sel => root.current.querySelector(sel)
    const stage = $('.rp-stage'), canvas = $('.rp-gl'), fx = $('.rp-fx'), popsEl = $('.rp-pops')
    let renderer
    try { renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true }) } catch (e) { finish(); return }
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    let W = 390, H = 844, raf = 0, holdTimer = 0, alive = true
    const fctx = fx.getContext('2d')
    const cam = new THREE.PerspectiveCamera(28, W / H, 0.01, 50)
    const resize = () => {
      const r = stage.getBoundingClientRect(); W = Math.max(1, r.width); H = Math.max(1, r.height)
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2)); renderer.setSize(W, H, false)
      fx.width = W * 2; fx.height = H * 2
      cam.aspect = W / H; cam.updateProjectionMatrix()
    }
    resize()
    window.addEventListener('resize', resize)
    // Esc 只關回放：在擷取階段先接住，不讓原版彈窗也收到（不然會一起關掉底下的紀錄視窗）
    const onKey = e => { if (e.key === 'Escape') { e.stopImmediatePropagation(); e.preventDefault(); finish() } }
    window.addEventListener('keydown', onKey, true)

    const scene = new THREE.Scene()
    scene.add(new THREE.HemisphereLight('#ffffff', '#223', 1.4))
    const key = new THREE.DirectionalLight('#ffffff', 2.4); key.position.set(1.5, 2.5, 3); scene.add(key)
    const rim = new THREE.DirectionalLight('#b8a0ff', 1.4); rim.position.set(-2, 1, -3); scene.add(rim)
    const pivot = new THREE.Group(); scene.add(pivot)
    const mats = {}, inflate = {}
    const PUFF = female ? 0.6 : 1 // 女生模型小一號，鼓起幅度打六折
    let mixer = null, actions = {}, BODY = 1

    // ---- 時間軸（lib/replay.js 算好的）----
    const { entries, beats, enters, pumps, pace, END, TOTAL, U } = data
    const minutes = Math.max(data.minutes, beats.at(-1)?.min || 0, 1)
    const KICK = Math.min(0.5, pace.beat + 0.15)
    // 每個動作身體朝向（累加）：跟上一個同一面也轉一整圈
    const FACE = []
    entries.forEach((e, i) => {
      if (!i) { FACE.push(e.pose.face); return }
      let d = ((e.pose.face - FACE[i - 1]) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI)
      if (d < 1) d += 2 * Math.PI
      FACE.push(FACE[i - 1] + d)
    })
    const entryAt = tt => { let e = 0; for (let i = 0; i < enters.length; i++) if (tt >= enters[i] - pace.trans) e = i; return e }

    // ---- 完成卡（固定內容）----
    $('.rp-ddate').textContent = dateText(data.day, data.start)
    $('.rp-dt').innerHTML = `${data.minutes}<small> 分鐘</small>`
    $('.rp-dv').innerHTML = `${esc(fmtNum(data.totalVol))}<small> ${U}</small>` // 跟原版 fmtVol 一樣留一位小數
    $('.rp-ds').innerHTML = `${esc(fmtNum(data.setCount))}<small> 組</small>`
    if (data.object) $('.rp-dobj').innerHTML = `今天舉起的總重量，<br>差不多是 <b>${esc(data.object.times)} ${esc(data.object.unit)}${esc(data.object.name)}</b>`
    $('.rp-dtags').innerHTML = data.trained.map(g => `<span class="rp-tag">${esc(GROUP_ZH[g] || g)}</span>`).join('')
    $('.rp-vu').textContent = U

    // ---- 彩帶 ----
    let seed = 7
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    const confetti = Array.from({ length: 120 }, () => ({ x: rand(), vy: 500 + rand() * 700, vx: (rand() - 0.5) * 300, rot: rand() * 6, vr: (rand() - 0.5) * 12, c: ['#30d158', '#ff453a', '#0a84ff', '#ff9f0a', '#fff'][Math.floor(rand() * 5)], w: 10 + rand() * 10, d: rand() * 0.4 }))

    const toScreen = p => { const q = p.clone().project(cam); return [(q.x + 1) / 2 * W, (1 - q.y) / 2 * H] }
    let cardKey = ''
    const setCard = (ei, upTo) => {
      const k = ei + ':' + upTo
      if (k === cardKey) return
      cardKey = k
      const e = entries[ei]
      $('.rp-card .n').textContent = `${ei + 1}/${entries.length}`
      $('.rp-card .name').textContent = e.name
      $('.rp-sets').innerHTML = e.sets.map((x, i) => `<span class="rp-set${i <= upTo ? ' on' : ''}">${esc(x.chip)}</span>`).join('')
    }
    const totalVol = data.totalVol || 1

    // ---- 依時間畫一格 ----
    function renderAt(time) {
      let k = -1
      for (let i = 0; i < beats.length; i++) if (beats[i].t <= time) k = i
      // 肌肉顏色：主要肌群每組 +1/3，畫的時候乘 2（第一組 2/3、第二組起全紅，B06-R6）
      const heat = {}
      for (let i = 0; i <= k; i++) entries[beats[i].ei].primary.forEach(g => { heat[g] = (heat[g] || 0) + 1 / 3 })
      const ei = entryAt(time), E = entries[ei]
      const u = clamp((time - (enters[ei] - pace.trans)) / pace.trans)
      // 剛記的那一組：彈一下
      const a0 = k >= 0 ? time - beats[k].t : 9
      const kick = k >= 0 && beats[k].ei === ei && a0 < KICK ? Math.sin(Math.PI * a0 / KICK) * (1 - a0 / KICK * 0.3) : 0
      // 動作做完的連續鼓起
      const pm = pumps[ei], pt = time - pm.t
      const pump = pt >= 0 && pt < pm.n * pace.pump ? Math.sin(Math.PI * ((pt / pace.pump) % 1)) ** 2 : 0
      for (const [g, m] of Object.entries(mats)) {
        const h = Math.min(1, heat[g] || 0)
        m.color.copy(GREY).lerp(RED, Math.min(1, h * 2))
        const main = E.primary.includes(g) && time < END
        const f = main ? Math.max(kick, pump) : 0
        m.emissive.setRGB(1, 0.3, 0.32).multiplyScalar(0.22 * f)
        inflate[g].value = PUFF * (0.01 * h + (main ? 0.01 * kick + 0.015 * pump : 0))
      }
      // 轉身：換場時轉到下一面；結尾轉成斜側面
      const rotAt = tt => {
        const e2 = entryAt(tt)
        const uu = clamp((tt - (enters[e2] - pace.trans)) / pace.trans)
        const tg = FACE[e2], pf = e2 > 0 ? FACE[e2 - 1] : FACE[0]
        if (tt >= END) return FACE.at(-1) - 0.5 * sm(clamp((tt - END) / 0.8))
        return pf + (tg - pf) * sm(clamp((uu - 0.15) / 0.5)) + Math.sin(tt * 0.9) * 0.06
      }
      pivot.rotation.y = rotAt(time)
      const spd = Math.abs(rotAt(time) - rotAt(time - 1 / 30)) * 30
      canvas.style.filter = spd > 0.6 ? `blur(${Math.min(9, (spd - 0.6) * 2.2).toFixed(1)}px)` : 'none'
      // 姿勢：放鬆回站姿 → 擺出新姿勢
      const poseNow = E.pose.clip, posePrev = ei > 0 ? entries[ei - 1].pose.clip : 'rest'
      const wt = {}
      for (const n of Object.keys(actions)) wt[n] = 0
      const add = (n, v) => { if (n in wt) wt[n] += v }
      if (u < RELAX) { const a = sm(u / RELAX); add(posePrev, 1 - a); add('rest', a) }
      else { const b = sm((u - RELAX) / (1 - RELAX)); add('rest', 1 - b); add(poseNow, b) }
      for (const [n, act] of Object.entries(actions)) act.setEffectiveWeight(wt[n])
      mixer.update(0)
      // 鏡頭：近拍頭到大腿中段，每個動作慢慢往前推；結尾退到全身、人移到右邊
      const exEnd = pm.t + pm.n * pace.pump, prog = clamp((time - enters[ei]) / Math.max(0.1, exEnd - enters[ei]))
      const tanH = Math.tan(THREE.MathUtils.degToRad(14))
      const yTop = BODY * 0.515, yCut = -BODY * 0.16, fspan = (yTop - yCut) / 0.52
      let dist = fspan / (2 * tanH) * (1 - 0.03 * sm(prog)), lookY = yTop + 0.10 * fspan - fspan / 2
      const o = clamp((time - END) / 0.8), oe = 1 - (1 - o) ** 3
      dist += (BODY * 2.9 - dist) * oe; lookY += (-BODY * 0.02 - lookY) * oe
      cam.position.set(0, lookY, dist); cam.lookAt(0, lookY, 0)
      pivot.position.set(oe * 0.25, 0, 0); pivot.scale.setScalar(1 - oe * 0.34)
      pivot.updateMatrixWorld(true)
      renderer.render(scene, cam)
      $('.rp-glow').style.opacity = time < END ? (0.25 + 0.45 * Math.max(kick, pump)).toFixed(2) : (0.25 * (1 - oe)).toFixed(2)
      // 時鐘：照真實勾選時間內插
      const prevMin = k >= 0 ? beats[k].min : 0, next = beats[k + 1]
      const nextMin = next ? next.min : data.minutes, span = next ? next.t - (k >= 0 ? beats[k].t : 0) : 0.5
      const clockMin = time >= END ? data.minutes : prevMin + (nextMin - prevMin) * Math.min(1, (time - (k >= 0 ? beats[k].t : 0)) / span)
      $('.rp-clock').textContent = clockText(Math.max(0, clockMin))
      // 總重量：跳到這一組時往上滾
      let acc = 0
      for (let i = 0; i < k; i++) acc += beats[i].vol
      if (k >= 0) acc += beats[k].vol * Math.min(1, (time - beats[k].t) / 0.3)
      $('.rp-vv').textContent = fmtNum(k === beats.length - 1 && time - beats[k].t >= 0.3 ? data.totalVol : Math.round(acc))
      let run = 0
      const pts = [[0, 70]]
      for (const b of beats) { if (b.t > time) break; run += b.vol; pts.push([b.min / minutes * 190, 70 - run / totalVol * 64]) }
      $('.rp-curve').setAttribute('d', 'M' + pts.map(p => p.map(n => n.toFixed(1)).join(' ')).join(' L'))
      const lp = pts.at(-1); $('.rp-dot').setAttribute('cx', lp[0]); $('.rp-dot').setAttribute('cy', lp[1])
      setCard(ei, k >= 0 && beats[k].ei === ei ? beats[k].k : -1)
      const showUi = time < END + 0.3 ? 1 : Math.max(0, 1 - (time - END - 0.3) / 0.3)
      $('.rp-card').style.opacity = showUi; $('.rp-vol').style.opacity = showUi
      // 記組的「+重量 單位」：從頭旁邊冒出，左右交錯往上飄再淡掉
      popsEl.textContent = ''
      for (let i = 0; i <= k; i++) {
        const a = time - beats[i].t
        if (a > 1.0 || beats[i].ei !== ei || !beats[i].pop) continue
        const [ax, ay] = toScreen(new THREE.Vector3(0, BODY * 0.40, 0))
        const dir = i % 2 ? 1 : -1
        const el = document.createElement('div'); el.className = 'rp-pop'
        el.innerHTML = `+${esc(beats[i].pop.n)}<small> ${esc(beats[i].pop.u)}</small>`
        const sc = a < 0.15 ? 0.6 + a / 0.15 * 0.4 : 1
        el.style.cssText = `left:${(ax + dir * 62).toFixed(1)}px;top:${(ay - a * 50).toFixed(1)}px;opacity:${a < 0.7 ? 1 : (1 - (a - 0.7) / 0.3).toFixed(2)};transform:translate(-50%,-50%) scale(${sc.toFixed(2)})`
        popsEl.appendChild(el)
      }
      // 完成卡、授權、彩帶
      const d = clamp((time - END - 0.45) / 0.4)
      const doneEl = $('.rp-done'), credit = $('.rp-credit')
      doneEl.style.opacity = d; doneEl.style.transform = `translateX(${(d - 1) * 30}px)`
      credit.style.opacity = d; credit.classList.toggle('on', d > 0.5)
      fctx.clearRect(0, 0, fx.width, fx.height)
      const ct = time - END - 0.55
      if (ct > 0) for (const p of confetti) {
        const tt = ct - p.d
        if (tt < 0) continue
        const y = -40 + p.vy * tt + 300 * tt * tt, x = p.x * fx.width + p.vx * tt
        fctx.save(); fctx.translate(x, y); fctx.rotate(p.rot + p.vr * tt); fctx.fillStyle = p.c; fctx.fillRect(-p.w / 2, -p.w / 4, p.w, p.w / 2); fctx.restore()
      }
    }

    // ---- 載模型，載好才開始播 ----
    const timeout = setTimeout(() => { if (!mixer) finish() }, LOAD_TIMEOUT)
    const url = new URL(female ? 'replay/body_female.glb' : 'replay/body.glb', document.baseURI).href
    // 模型存成整數格式（KHR_mesh_quantization）、不用 meshopt：網站安全設定不准 WebAssembly，解壓工具跑不起來
    new GLTFLoader().load(url, g => {
      clearTimeout(timeout)
      if (!alive) return
      try {
        const body = g.scene
        body.traverse(o => {
          if (!o.isMesh) return
          const grp = o.material.name || 'other'
          if (!mats[grp]) {
            const m = new THREE.MeshStandardMaterial({ color: GREY.clone(), roughness: 0.5, metalness: 0.05, emissive: new THREE.Color(0) })
            inflate[grp] = { value: 0 }
            // 鼓起：骨架動完之後，把這個肌群的每個點沿表面方向往外推；color 第一格是鼓起權重（交界 0、中間 1）
            m.onBeforeCompile = sh => {
              sh.uniforms.inflate = inflate[grp]
              sh.uniforms.grey = { value: GREY }
              sh.vertexShader = 'uniform float inflate;\nattribute vec4 color;\nvarying float vW;\n' + sh.vertexShader.replace('#include <skinning_vertex>', '#include <skinning_vertex>\n  transformed += normalize(objectNormal) * inflate * color.r;\n  vW = color.r;')
              // 顏色在交界處淡回灰色，分區邊緣才不會是鋸齒
              sh.fragmentShader = 'uniform vec3 grey;\nvarying float vW;\n' + sh.fragmentShader
                .replace('#include <color_fragment>', '#include <color_fragment>\n  diffuseColor.rgb = mix(grey, diffuseColor.rgb, smoothstep(0.0, 0.4, vW));\n  float edgeK = smoothstep(0.0, 0.4, vW);')
                .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n  totalEmissiveRadiance *= edgeK;')
            }
            mats[grp] = m
          }
          o.material = mats[grp]; o.frustumCulled = false
        })
        mixer = new THREE.AnimationMixer(body)
        for (const clip of g.animations) { const a = mixer.clipAction(clip); a.play(); a.setEffectiveWeight(0); actions[clip.name] = a }
        const box = new THREE.Box3().setFromObject(body), c = box.getCenter(new THREE.Vector3()), s = box.getSize(new THREE.Vector3())
        body.position.sub(c); pivot.add(body)
        BODY = s.y
        const t0 = performance.now()
        const loop = () => {
          if (!alive) return
          const sec = (performance.now() - t0) / 1000
          try { renderAt(Math.min(sec, TOTAL)) } catch (e) { finish(); return }
          if (sec < TOTAL) raf = requestAnimationFrame(loop)
          else holdTimer = setTimeout(finish, HOLD)
        }
        loop()
      } catch (e) { finish() }
    }, undefined, () => { clearTimeout(timeout); finish() })

    return () => {
      alive = false
      clearTimeout(timeout); clearTimeout(holdTimer); cancelAnimationFrame(raf)
      window.removeEventListener('resize', resize)
      window.removeEventListener('keydown', onKey, true)
      document.body.style.overflow = prevOverflow
      Object.values(mats).forEach(m => m.dispose())
      pivot.traverse(o => { if (o.isMesh) o.geometry.dispose() })
      renderer.dispose()
      // 真正還掉 3D 繪圖資源，連看很多次 iPhone Safari 才不會累積到上限
      renderer.forceContextLoss()
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  if (!data) return null
  return <div className="rp" ref={root} role="dialog" aria-modal="true" aria-label="訓練回放">
    <div className="rp-stage" onClick={e => { if (e.target.closest('a, button')) return; if (root.current.querySelector('.rp-credit.on')) finish() }}>
      <div className="rp-glow" />
      <canvas className="rp-gl" />
      <div className="rp-top"><button type="button" className="rp-skip" onClick={finish}>略過</button><div className="rp-clock">0:00</div></div>
      <div className="rp-card"><div className="n" /><div className="name" /><div className="rp-sets" /></div>
      <div className="rp-vol"><div className="l">總重量</div><div className="v"><span className="rp-vv">0</span><small className="rp-vu" /></div>
        <svg viewBox="0 0 190 70"><path className="rp-curve" d="" fill="none" stroke="#30d158" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" /><circle className="rp-dot" r="5" fill="#30d158" /></svg></div>
      <div className="rp-pops" />
      <div className="rp-done">
        <h2>訓練完成<div className="date rp-ddate" /></h2>
        <div className="rp-tiles">
          <div className="rp-tile"><div className="l">時間</div><div className="v rp-dt" /></div>
          <div className="rp-tile"><div className="l">總重量</div><div className="v rp-dv" /></div>
          <div className="rp-tile"><div className="l">組數</div><div className="v rp-ds" /></div>
        </div>
        <div className="rp-obj rp-dobj" />
        <div className="rp-tags rp-dtags" />
      </div>
      <div className="rp-credit" dangerouslySetInnerHTML={{ __html: female ? CREDIT.female : CREDIT.male }} />
      <canvas className="rp-fx" />
    </div>
  </div>
}
