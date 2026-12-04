// 個人金鑰、連接器 client、等同意中的請求（第 6 段）
// 原版 tokens.js、oauth.js 是對 db.json 的陣列（apiTokens、oauthClients）和兩個記憶體 Map（pending、codes）做事的純函式。
// 這裡不改原版函式：把這次會用到的那幾筆從 D1 讀成原版的樣子交給它，跑完再把有變的寫回
// （跟第 4 段教練關係整份讀給 org-store.js 同一個做法）
// 防什麼：照抄原版規則時抄錯（金鑰幾張、到期、換卡、範圍）→ 直接用原版函式
// 抓不到什麼：兩個請求同時改同一個人的金鑰（後寫的蓋掉先寫的那幾筆；全家 4 人、金鑰很少，見 B04 已知問題）
import crypto from 'node:crypto';

/** 原版 tokens.js 的 sha（沒匯出，照抄）：金鑰只存這個雜湊。抄錯的話 compare-f 用金鑰讀資料全部會 401 */
export const tokenHash = v => crypto.createHash('sha256').update('opengym-token:' + v).digest('hex');

// 讀出來的時候記下原本的文字，寫回時只寫有變的
function tracked(rows) {
  const list = rows.map(r => JSON.parse(r.data));
  const was = new Map(list.map(x => [x.id, JSON.stringify(x)]));
  return { list, was };
}

/** 個人金鑰：讀 where 條件那幾筆，回 { box: 原版 db 的樣子, stmts(): 寫回用的語句 } */
export async function loadTokens(db, where, ...binds) {
  const { results } = await db.prepare(`SELECT data FROM api_tokens WHERE ${where}`).bind(...binds).all();
  const { list, was } = tracked(results);
  const box = { apiTokens: list };
  return {
    box,
    stmts() {
      const now = new Map((box.apiTokens || []).filter(Boolean).map(x => [x.id, x]));
      const out = [];
      for (const id of was.keys()) if (!now.has(id)) out.push(db.prepare('DELETE FROM api_tokens WHERE id = ?').bind(id));
      for (const [id, x] of now) {
        const text = JSON.stringify(x);
        if (was.get(id) === text) continue;
        // 讀的時候就在的：只更新，不新增。中間被別人收回（刪掉）就讓它維持刪掉，不會被換新卡寫回來「復活」
        // （原版一次只處理一個請求不會撞；第二個 AI 挑錯 12-04 抓到）
        out.push(was.has(id)
          ? db.prepare('UPDATE api_tokens SET user_id = ?2, hash = ?3, exp = ?4, data = ?5 WHERE id = ?1').bind(id, x.userId, x.h, x.exp || null, text)
          : db.prepare('INSERT INTO api_tokens (id, user_id, hash, exp, data) VALUES (?1, ?2, ?3, ?4, ?5)').bind(id, x.userId, x.h, x.exp || null, text));
      }
      return out;
    },
  };
}
/** 一個人的全部金鑰（設定頁、發新的、收回） */
export const tokensOf = (db, uid) => loadTokens(db, 'user_id = ?', uid);
/** 一把金鑰對應的那一筆（原版 findToken 是全部比一次；用雜湊直接找，結果一樣） */
export const tokenByValue = (db, value) => loadTokens(db, 'hash = ?', tokenHash(String(value)));
/** 連接器發的（換新卡、收回時用原版函式找 refresh token） */
export const connectorTokens = db => loadTokens(db, "json_extract(data, '$.connector') IS NOT NULL");

/** 連接器 client：全部讀出來（原版註冊時會清掉 90 天沒用的、超過 300 個刪最舊的） */
export async function loadClients(db, id = null) {
  const { results } = id
    ? await db.prepare('SELECT data FROM oauth_clients WHERE id = ?').bind(id).all()
    : await db.prepare('SELECT data FROM oauth_clients').all();
  const { list, was } = tracked(results);
  const box = { oauthClients: list };
  return {
    box,
    stmts() {
      const now = new Map((box.oauthClients || []).filter(Boolean).map(x => [x.id, x]));
      const out = [];
      // 只讀一筆的時候不刪別人（box 裡只有那一筆）
      if (!id) for (const k of was.keys()) if (!now.has(k)) out.push(db.prepare('DELETE FROM oauth_clients WHERE id = ?').bind(k));
      for (const [k, x] of now) {
        const text = JSON.stringify(x);
        if (was.get(k) === text) continue;
        out.push(db.prepare('INSERT INTO oauth_clients (id, used, data) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET used = excluded.used, data = excluded.data')
          .bind(k, x.used || x.created || 0, text));
      }
      return out;
    },
  };
}

/**
 * 原版放記憶體的 pending（等同意中的請求）、codes（一次性代碼）：kind 'r' 或 'c'，ids 是這次要找的那幾個。
 * 回 { map: 原版函式要的 Map, stmts(): 寫回 }。過期的（10 分鐘）在讀的時候一起刪（原版是函式自己掃一遍）
 */
export async function loadParked(db, kind, ids = [], now = Date.now(), ttl = 10 * 60000) {
  const keys = ids.filter(x => typeof x === 'string' && x).map(x => kind + ':' + x);
  const [, got] = await db.batch([
    db.prepare('DELETE FROM oauth_parked WHERE at < ?').bind(now - ttl),
    db.prepare(`SELECT k, data FROM oauth_parked WHERE k IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(keys)),
  ]);
  const map = new Map(got.results.map(r => [r.k.slice(kind.length + 1), JSON.parse(r.data)]));
  const was = new Map([...map].map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    map,
    stmts() {
      const out = [];
      for (const k of was.keys()) if (!map.has(k)) out.push(db.prepare('DELETE FROM oauth_parked WHERE k = ?').bind(kind + ':' + k));
      for (const [k, v] of map) {
        const text = JSON.stringify(v);
        if (was.get(k) === text) continue;
        out.push(db.prepare('INSERT INTO oauth_parked (k, at, data) VALUES (?1, ?2, ?3) ON CONFLICT(k) DO UPDATE SET at = excluded.at, data = excluded.data')
          .bind(kind + ':' + k, Number(v.at) || now, text));
      }
      return out;
    },
  };
}

/** 刪帳號時一起清（原版 removeAccount 的 revokeTokens） */
export const dropTokensStmt = (db, uid) => db.prepare('DELETE FROM api_tokens WHERE user_id = ?').bind(uid);
