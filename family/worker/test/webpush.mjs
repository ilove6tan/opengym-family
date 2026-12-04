// 寄推播的加密和簽章（第 5 段 A2）
// 做法：原版 web-push 3.6.7 用的 http_ece 跟我們用同一把暫時鑰匙、同一個鹽值加密，逐位元組比；我們的密文再用手機那把鑰匙拆開；
//       VAPID 簽章用標準方法驗證，表頭、內容跟原版 getVapidHeaders 比；整個請求的表頭跟原版 generateRequestDetails 比
// 防什麼：推播送到 Apple／Google 被拒（簽章不對）或手機拆不開（加密不對），而我們這邊看起來都送成功
// 抓不到什麼：Apple 推播服務真的收不收（要真 iPhone，正式上線那天試，D28）
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { encryptPayload, vapidAuthorization, buildPushRequest, b64u } from '../src/push/webpush.js';

const require = createRequire(import.meta.url);
const ece = require('http_ece');
const webpush = require('web-push');

let seed = Number(process.argv[3]) || 7;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const ROUNDS = Number(process.argv[2]) || 200;
const fails = [];
const toWebKey = async curve => {
  const pub = curve.getPublicKey();
  return {
    publicKey: new Uint8Array(pub),
    privateKey: await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', d: curve.getPrivateKey().toString('base64url'), x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url'), ext: true }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']),
  };
};
const text = n => Array.from({ length: n }, () => (rnd() < 0.3 ? '練腿日 💪' : String.fromCharCode(32 + Math.floor(rnd() * 90)))).join('').slice(0, n);

let same = 0, opened = 0;
for (let i = 0; i < ROUNDS; i++) {
  const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
  const authLen = rnd() < 0.8 ? 16 : 16 + Math.floor(rnd() * 16);
  const auth = crypto.randomBytes(authLen).toString('base64url');
  const p256dh = ua.getPublicKey().toString('base64url');
  const local = crypto.createECDH('prime256v1'); local.generateKeys();
  const salt = crypto.randomBytes(16);
  const payload = JSON.stringify({ title: text(1 + Math.floor(rnd() * 40)), body: text(Math.floor(rnd() * (rnd() < 0.1 ? 1500 : 200))), tag: 'r' + i, url: '#/plan' });
  const theirs = ece.encrypt(Buffer.from(payload), { version: 'aes128gcm', dh: p256dh, privateKey: local, salt: salt.toString('base64url'), authSecret: auth });
  const ours = await encryptPayload(p256dh, auth, payload, { local: await toWebKey(local), salt: new Uint8Array(salt) });
  if (Buffer.compare(theirs, Buffer.from(ours)) !== 0) fails.push(`第 ${i} 則加密結果跟原版不同（長度 原版 ${theirs.length}、我們 ${ours.length}）`);
  else same++;
  // 不指定鑰匙和鹽值（正式寄出時的樣子），手機拆得開
  const real = await encryptPayload(p256dh, auth, payload);
  const back = ece.decrypt(Buffer.from(real), { version: 'aes128gcm', privateKey: ua, authSecret: auth }).toString();
  if (back !== payload) fails.push(`第 ${i} 則手機拆不開或內容不同`); else opened++;
}
console.log(`加密：${ROUNDS} 則，跟原版 http_ece 逐位元組相同 ${same} 則，隨機鑰匙手機拆開相同 ${opened} 則`);

// 原版擋下的壞鑰匙，我們也擋（訊息相同）
for (const [p, a, want] of [['AAAA', crypto.randomBytes(16).toString('base64url'), 'p256dh'], [crypto.createECDH('prime256v1').generateKeys().toString('base64url'), 'AAAA', 'auth']]) {
  let theirs = '', ours = '';
  try { require('web-push/src/encryption-helper.js').encrypt(p, a, 'x', 'aes128gcm'); } catch (e) { theirs = e.message; }
  try { await encryptPayload(p, a, 'x'); } catch (e) { ours = e.message; }
  if (!theirs || theirs !== ours) fails.push(`壞的 ${want}：原版「${theirs}」，我們「${ours}」`);
}

// VAPID：表頭、內容跟原版一樣，簽章兩邊都驗得過
const vk = webpush.generateVAPIDKeys();
const subject = 'https://gym.example.workers.dev';
let vapidOk = 0;
for (const aud of ['https://web.push.apple.com', 'https://fcm.googleapis.com', 'https://updates.push.services.mozilla.com']) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const ours = await vapidAuthorization(aud, subject, vk.publicKey, vk.privateKey, exp);
  const theirs = require('web-push/src/vapid-helper.js').getVapidHeaders(aud, subject, vk.publicKey, vk.privateKey, 'aes128gcm', exp).Authorization;
  const parse = h => { const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h); return m && { head: m[1], body: m[2], sig: m[3], k: m[4] }; };
  const a = parse(ours), b = parse(theirs);
  const pubKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u.enc(b64u.dec(vk.publicKey).slice(1, 33)), y: b64u.enc(b64u.dec(vk.publicKey).slice(33)) }, format: 'jwk' });
  const verify = p => crypto.verify('sha256', Buffer.from(p.head + '.' + p.body), { key: pubKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(p.sig, 'base64url'));
  const decode = s => JSON.stringify(JSON.parse(Buffer.from(s, 'base64url').toString()));
  if (!a || !b) { fails.push(`VAPID ${aud} 格式不對：${ours}`); continue; }
  if (decode(a.head) !== decode(b.head) || decode(a.body) !== decode(b.body) || a.k !== b.k) fails.push(`VAPID ${aud} 內容不同：我們 ${decode(a.head)} ${decode(a.body)}，原版 ${decode(b.head)} ${decode(b.body)}`);
  else if (!verify(a)) fails.push(`VAPID ${aud} 我們的簽章驗不過`);
  else if (!verify(b)) fails.push(`VAPID ${aud} 原版簽章驗不過（檢查本身有問題）`);
  else vapidOk++;
}
console.log(`VAPID 簽章：3 個推播服務，內容相同且簽章驗得過 ${vapidOk} 個`);

// 整個請求的表頭：跟原版 generateRequestDetails（urgency high、TTL 預設）一樣
{
  const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
  const sub = { endpoint: 'https://web.push.apple.com/QGx1c3Q', keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
  const payload = JSON.stringify({ title: '測試', body: '推播通了' });
  const theirs = webpush.generateRequestDetails(sub, payload, { vapidDetails: { subject, publicKey: vk.publicKey, privateKey: vk.privateKey }, urgency: 'high' });
  const ours = await buildPushRequest(sub, payload, { subject, publicKey: vk.publicKey, privateKey: vk.privateKey });
  const norm = h => Object.fromEntries(Object.entries(h).filter(([k]) => k !== 'Authorization').map(([k, v]) => [k, String(v)]));
  const a = JSON.stringify(norm(ours.init.headers)), b = JSON.stringify(norm(theirs.headers));
  if (a !== b || ours.init.method !== theirs.method || ours.url !== theirs.endpoint) fails.push(`請求表頭不同：\n我們 ${a}\n原版 ${b}`);
  else console.log('請求表頭：跟原版相同（簽章另外驗過）');
}

if (fails.length) { console.log('不同：\n' + fails.slice(0, 10).join('\n')); process.exit(1); }
console.log('通過  寄推播的加密和簽章跟原版 web-push 一致');
