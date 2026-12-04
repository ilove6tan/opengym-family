// 寄推播：照原版 web-push 3.6.7（aes128gcm 加密、VAPID 簽章）用 Cloudflare 內建加密功能重寫
// 原版套件要 Node 的 crypto.createECDH 和 https，Cloudflare 跑不了
// 標準：RFC 8291（推播內容加密）、RFC 8188（aes128gcm 格式）、RFC 8292（VAPID）
// 檢查：test/webpush.mjs 拿原版 http_ece 用同一把暫時鑰匙和鹽值加密，逐位元組比；簽章用標準驗證

const enc = new TextEncoder();
export const b64u = {
  enc: buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: s => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4)), c => c.charCodeAt(0)),
};
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0; for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};
// 原版 web-push：沒指定就 4 週；VAPID 簽章 12 小時有效
export const DEFAULT_TTL = 2419200;
const VAPID_EXPIRE_SEC = 12 * 60 * 60;
const RECORD_SIZE = 4096;

async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8));
}

/**
 * 加密一則推播內容（RFC 8291）。回傳要送出的整段位元組（表頭＋密文）。
 * 原版 web-push 的檢查照搬：手機鑰匙要 65 位元組、auth 至少 16 位元組，不對就丟錯（原版 sendPush 接住、只記一行）
 * test 參數：指定暫時鑰匙（{ publicKey: 65 位元組, privateKey: CryptoKey }）和鹽值，只給檢查用
 */
export async function encryptPayload(p256dh, auth, payload, test = {}) {
  if (typeof p256dh !== 'string' || b64u.dec(p256dh).length !== 65) throw new Error('The subscription p256dh value should be 65 bytes long.');
  if (typeof auth !== 'string' || b64u.dec(auth).length < 16) throw new Error('The subscription auth key should be at least 16 bytes long');
  const uaPublic = b64u.dec(p256dh), authSecret = b64u.dec(auth);
  const plain = typeof payload === 'string' ? enc.encode(payload) : new Uint8Array(payload);
  let asPrivate, asPublic;
  if (test.local) { asPrivate = test.local.privateKey; asPublic = test.local.publicKey; }
  else {
    const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    asPrivate = kp.privateKey; asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  }
  const salt = test.salt || crypto.getRandomValues(new Uint8Array(16));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asPrivate, 256));
  const ikm = await hkdf(authSecret, shared, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  // 單一紀錄：內容後面加一個 0x02（最後一筆的結尾記號），不補空白；跟 http_ece 預設一樣
  // 內容超過一筆紀錄（4096－17 位元組）原版會切多筆；推播內容都是一兩百字，這裡直接擋
  if (plain.length + 1 + 16 > RECORD_SIZE) throw new Error('payload too large for one record');
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(plain, new Uint8Array([2]))));
  const head = new Uint8Array(21 + asPublic.length);
  head.set(salt, 0);
  new DataView(head.buffer).setUint32(16, RECORD_SIZE);
  head[20] = asPublic.length;
  head.set(asPublic, 21);
  return concat(head, cipher);
}

// VAPID 私鑰（32 位元組）＋公鑰（65 位元組）轉成簽章用的鑰匙；同一次執行重複用
const keyCache = new Map();
async function vapidKey(publicKey, privateKey) {
  const id = publicKey + '|' + privateKey;
  if (!keyCache.has(id)) {
    const pub = b64u.dec(publicKey);
    keyCache.set(id, crypto.subtle.importKey('jwk', {
      kty: 'EC', crv: 'P-256', d: privateKey, x: b64u.enc(pub.slice(1, 33)), y: b64u.enc(pub.slice(33, 65)), ext: true,
    }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']));
  }
  return keyCache.get(id);
}

/** VAPID 簽章表頭（原版 vapid-helper getVapidHeaders，aes128gcm 那一支）。exp 給檢查用 */
export async function vapidAuthorization(audience, subject, publicKey, privateKey, exp = Math.floor(Date.now() / 1000) + VAPID_EXPIRE_SEC) {
  const part = o => b64u.enc(enc.encode(JSON.stringify(o)));
  const unsigned = part({ typ: 'JWT', alg: 'ES256' }) + '.' + part({ aud: audience, exp, sub: subject });
  // Cloudflare 的 ECDSA 簽章直接是 JWT 要的 r||s 64 位元組格式
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await vapidKey(publicKey, privateKey), enc.encode(unsigned));
  return 'vapid t=' + unsigned + '.' + b64u.enc(sig) + ', k=' + publicKey;
}

/**
 * 組出一則推播的請求（原版 webpush.sendNotification 的 requestDetails；urgency 原版一律 high、TTL 用預設）
 * 回傳 { url, init }，交給 fetch
 */
export async function buildPushRequest(sub, payload, vapid, { urgency = 'high', ttl = DEFAULT_TTL, test } = {}) {
  const body = await encryptPayload(sub.keys.p256dh, sub.keys.auth, payload, test);
  const u = new URL(sub.endpoint);
  return {
    url: sub.endpoint,
    init: {
      method: 'POST',
      headers: {
        TTL: String(ttl),
        'Content-Length': String(body.length),
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'aes128gcm',
        Authorization: await vapidAuthorization(u.protocol + '//' + u.host, vapid.subject, vapid.publicKey, vapid.privateKey, test?.exp),
        Urgency: urgency,
      },
      body,
    },
  };
}
