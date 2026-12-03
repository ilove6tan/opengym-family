// 家庭版（D16）：手機記住「上次跟伺服器對過的版本」，上傳只送差異、下載只拿差異。
//
// 原版同步程式（store/useStore.js）一行邏輯都不改：它照舊呼叫 GET /api/data、PUT /api/data，
// 這裡的 syncApi 在中間轉換：
//   - GET /api/data：用 GET /api/data/changes 把「上次對過的版本」補到最新，拼回整份交給原版
//   - PUT /api/data：原版要送整份，這裡改成跟「上次對過的版本」比，只送有變的列
//   - 衝突（409）：補到最新後，照原版格式（error、rev、state 整份）丟給原版，原版自己合併再傳
// 「上次對過的版本」存在 IndexedDB（瀏覽器內建資料庫，沒有 localStorage 的 5 MB 上限），每個帳號一份。
//
// 防什麼：手機的「上次對過的版本」跟伺服器不一樣 → 每列附舊版指紋，伺服器對不上就回 drift，這裡整份重抓。
// 抓不到什麼：原版合併規則對不對（照搬原版，等價測試管）。
import { api as realApi } from './api.js'
import { createSync } from './sync-mirror-core.js'

// ---------- IndexedDB（失敗就只放記憶體：下次從伺服器整份重抓，不會錯只是慢） ----------
const DB_NAME = 'opengym-sync'
const STORE = 'mirrors'
let dbp = null
function idb() {
  if (dbp) return dbp
  dbp = new Promise(resolve => {
    try {
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => req.result.createObjectStore(STORE)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch { resolve(null) }
  })
  return dbp
}
const idbStorage = {
  async read(uid) {
    const db = await idb()
    if (!db) return null
    return new Promise(resolve => {
      try {
        const r = db.transaction(STORE).objectStore(STORE).get(uid)
        r.onsuccess = () => resolve(r.result || null)
        r.onerror = () => resolve(null)
      } catch { resolve(null) }
    })
  },
  async write(uid, v) {
    const db = await idb()
    if (!db) return
    await new Promise(resolve => {
      try {
        const tx = db.transaction(STORE, 'readwrite')
        tx.objectStore(STORE).put(v, uid)
        tx.oncomplete = tx.onerror = tx.onabort = () => resolve()
      } catch { resolve() }
    })
  },
  async del(uid) {
    const db = await idb()
    if (!db) return
    try { db.transaction(STORE, 'readwrite').objectStore(STORE).delete(uid) } catch { /* 下次整份重抓 */ }
  },
}

const shared = createSync({ api: (...a) => realApi(...a), storage: idbStorage })
export const syncApi = shared.syncApi
export const forgetMirror = shared.forget
