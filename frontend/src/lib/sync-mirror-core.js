// 家庭版（D16）同步轉接器的核心：不碰瀏覽器專屬的東西，網頁和測試共用。說明見 sync-mirror.js
import { docToRows, diffRows, rowsToText, rowId, sigOf, TOP } from '../../../family/shared/sync-rows.js'

// ---------- 小工具 ----------
const empty = () => ({ rev: -1, wid: null, keys: [], rows: new Map() })
const docOf = m => (m.keys.length ? JSON.parse(rowsToText(m.keys, (p, k) => m.rows.get(rowId(p, k))?.text)) : null)
const widOf = rows => { try { return JSON.parse(rows.get(rowId(TOP, '_wid'))?.text ?? 'null') } catch { return null } }
const conflictError = m => {
  const e = new Error('conflict')
  e.status = 409
  e.data = { error: 'conflict', rev: m.rev, state: docOf(m), ...(m.wid ? { wid: m.wid } : {}) }
  return e
}

/** 連線方式（api）和儲存方式（storage）可以換：網頁用真的，測試用模擬的 */
export function createSync({ api, storage }) {
  const mem = new Map()   // 帳號 → { rev, wid, keys, rows: Map }

  async function load(uid) {
    if (mem.has(uid)) return mem.get(uid)
    const s = await storage.read(uid)
    const m = s ? { rev: s.rev, wid: s.wid, keys: s.keys, rows: new Map(s.rows.map(([p, k, text]) => [rowId(p, k), { p, k, text }])) } : empty()
    if (!mem.has(uid)) mem.set(uid, m)
    return mem.get(uid)
  }
  function keep(uid, m) {
    mem.set(uid, m)
    storage.write(uid, { rev: m.rev, wid: m.wid, keys: m.keys, rows: [...m.rows.values()].map(r => [r.p, r.k, r.text]) }).catch(() => {})
  }

  /** 把「上次對過的版本」補到伺服器最新：只拿之後改過的列，伺服器說要整份才整份 */
  async function refresh(uid, m, { full = false } = {}) {
    const cur = { rev: full ? -1 : m.rev, wid: full ? null : m.wid, keys: m.keys, rows: full ? new Map() : new Map(m.rows) }
    let verified = false
    for (let round = 0; round < 5 && !verified; round++) {
      let since = cur.rev > 0 ? cur.rev : 0
      let after = null, upto = null, head = null, lastRev = null, sig
      for (;;) {
        const q = `since=${since}` + (cur.wid ? `&wid=${encodeURIComponent(cur.wid)}` : '') +
          (upto != null ? `&upto=${upto}` : '') + (after ? `&after=${encodeURIComponent(JSON.stringify(after))}` : '')
        const r = await api('/api/data/changes?' + q)
        if (!head) {
          head = r
          upto = r.upto ?? r.rev
          if (r.full) { cur.rows = new Map(); since = 0 }   // 伺服器說整份：後面幾頁也照整份要
        }
        for (const [p, k, text] of r.rows || []) {
          if (text === null) cur.rows.delete(rowId(p, k))
          else cur.rows.set(rowId(p, k), { p, k, text })
        }
        if (!r.next) { cur.keys = r.keys || []; lastRev = r.rev; sig = r.sig; break }
        after = r.next
      }
      cur.rev = upto
      cur.wid = widOf(cur.rows)
      // 分頁途中別支手機又寫了：從這次拿到的版本再補一次
      if (lastRev !== upto) continue
      // 整份總指紋對不上＝手上那份壞了（例如上次存到一半），整份重抓；整份重抓還對不上就是伺服器的事，不再硬試
      if (sig === undefined || sigOf(cur.rows.values()) === sig) { verified = true; break }
      if (full) throw Object.assign(new Error('sync checksum mismatch'), { status: 0, code: 'sync-sig' })
      return refresh(uid, m, { full: true })
    }
    // 補了 5 輪每輪都撞上別人寫入，手上可能混了不同版本：沒核對過不收，整份重抓（整份也這樣就算這次失敗，下次再試）
    if (!verified) {
      if (full) throw Object.assign(new Error('sync kept changing'), { status: 0, code: 'sync-busy' })
      return refresh(uid, m, { full: true })
    }
    Object.assign(m, cur)
    keep(uid, m)
    return m
  }

  /** 取代原版對 /api/data 的呼叫。uid：目前登入的帳號（「上次對過的版本」是每個帳號一份） */
  async function syncApi(uid, path, opts = {}) {
    const method = (opts.method || 'GET').toUpperCase()
    if (path !== '/api/data' || !uid) return api(path, opts)
    const m = await load(uid)
    if (method === 'GET') {
      await refresh(uid, m)
      return { state: docOf(m), rev: m.rev }
    }
    if (method !== 'PUT') return api(path, opts)
    const body = JSON.parse(opts.body)
    let baseRev = body.baseRev, baseWid = body.baseWid
    // 原版不帶版本號的上傳（例如匯入備份）是直接蓋過、不會回衝突：這裡要照做，撞到別人寫入就補到最新再送，不交給合併
    const force = baseRev == null
    if (force) {
      // 原版不帶版本號＝直接蓋過（例如匯入備份）：先補到最新，再拿最新當基準
      await refresh(uid, m)
      baseRev = m.rev; baseWid = m.wid
    } else if (m.rev !== baseRev || (baseWid && m.wid !== baseWid)) {
      // 手機記的基準版本跟「上次對過的版本」不同（例如上次存到一半被關掉）：先補到最新再看
      await refresh(uid, m)
      if (m.rev !== baseRev || (baseWid && m.wid && m.wid !== baseWid)) throw conflictError(m)   // 原版這時也回衝突
    }
    const next = docToRows(body.state)
    const sendTo = mirror => api(path, { ...opts, body: JSON.stringify({ baseRev: Math.max(baseRev, 0), ...(baseWid ? { baseWid } : {}), stamped: body.stamped === true, ...diffRows(mirror, next) }) })
    let r
    for (let attempt = 0; ; attempt++) {
      try { r = await sendTo(m); break } catch (e) {
        if (e?.status !== 409) throw e
        const drift = e.data?.code === 'drift'
        // 衝突或對不上：補到最新（對不上就整份重抓）
        await refresh(uid, m, { full: drift })
        // 只是手上那份壞了、其實沒人改過：原版這時會直接收下，所以拿重抓的那份重算差異再送一次，不走合併
        // （走合併會把沒有時間戳的欄位當成兩邊同時改，可能蓋掉手機剛改的值）
        const untouched = force || (drift && m.rev === baseRev && (!baseWid || !m.wid || m.wid === baseWid))
        if (!untouched || attempt >= 2) throw conflictError(m)   // 真的有人改過（或一直撞）：交給原版合併再傳
        if (force) { baseRev = m.rev; baseWid = m.wid }
      }
    }
    // 伺服器整理過的列（版本號、寫入編號、合併後的刪除紀錄…）套上去，就是伺服器現在存的
    for (const [p, k, text] of r.sync?.rows || []) {
      if (text === null) next.rows.delete(rowId(p, k))
      else next.rows.set(rowId(p, k), { p, k, text })
    }
    const after = { rev: r.rev, wid: r.wid, keys: r.sync?.keys || next.keys, rows: next.rows }
    // 上傳成功後對不上：這份不能再當基準，丟掉，下次整份重抓（這次的結果伺服器已經收下）
    keep(uid, r.sync?.sig === undefined || sigOf(after.rows.values()) === r.sync.sig ? after : empty())
    const { sync, ...rest } = r
    return rest
  }

  /** 登出、換帳號時丟掉（下次整份重抓） */
  async function forget(uid) { mem.delete(uid); await storage.del(uid) }

  return { syncApi, forget, _mirror: uid => mem.get(uid) }
}

