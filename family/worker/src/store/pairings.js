// 手機 App 配對碼（原版 server.js 943～956 行 pairings）。原版放記憶體，這裡放 D1 的 challenges 表：
// Cloudflare 每次請求可能在不同機器，記憶體不共用（跟換機碼、挑戰碼同一個理由，D21）。
// 表裡只存碼的雜湊，不存碼本身。
import crypto from 'node:crypto';

const TTL = 5 * 60000;
// 原版 PAIR_CODE_ALPHABET：沒有 0／O／1／I，從螢幕上抄不會看錯；256 剛好是 32 的倍數，每個字機率一樣
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const makeCode = () => Array.from(crypto.randomBytes(8)).map(b => ALPHABET[b % ALPHABET.length]).join('');
const keyOf = code => 'pair:' + crypto.createHash('sha256').update(code).digest('base64url');
const OWN = "cid LIKE 'pair:%' AND json_extract(data, '$.uid') = ?";

/** 原版 pair/create：一人同時只有一組（新的蓋掉舊的）。
 *  記下產碼當時的登入版本 sv：之後「所有裝置登出」、管理員發找回碼都會讓版本 +1，舊碼自動失效
 *  （原版是在那幾個地方各刪一次，這裡改成用的時候比版本，以後新增會換版本的地方也不會漏） */
export async function createPairing(db, user, sv, now = Date.now()) {
  // 原版產碼時避開已經在用的碼（makePairCode 的 while）：這裡撞到就不寫，換一組再試
  for (let i = 0; i < 5; i++) {
    const code = makeCode();
    const res = await db.batch([
      db.prepare('DELETE FROM challenges WHERE exp < ?').bind(now),
      db.prepare(`DELETE FROM challenges WHERE ${OWN}`).bind(user.id),
      db.prepare('INSERT INTO challenges (cid, exp, data) VALUES (?, ?, ?) ON CONFLICT (cid) DO NOTHING').bind(keyOf(code), now + TTL, JSON.stringify({ kind: 'pair', uid: user.id, sv })),
    ]);
    if (res.at(-1).meta.changes === 1) return code;
  }
  throw new Error('pairing code collided five times');
}

/** 原版 pair/redeem：拿出來的同時刪掉（只能用一次）；過期、沒有這組回 null */
export async function takePairing(db, code, now = Date.now()) {
  if (!code) return null;
  const r = await db.prepare("DELETE FROM challenges WHERE cid = ? RETURNING exp, data").bind(keyOf(code)).first();
  if (!r || r.exp < now) return null;
  const d = JSON.parse(r.data);
  return d.kind === 'pair' ? d : null;
}
