// 寄推播和休息倒數（第 5 段 A2 後半、A6 前置）：用假的推播服務和假的盒子儲存空間
// 防什麼：寄給錯的裝置、寄失敗沒清掉死訂閱（或清掉不該清的）、手機拆不開、倒數超過 5 個沒刪最舊、鬧鐘重試寄兩次
// 抓不到什麼：Cloudflare 真的鬧鐘準不準（臨時網站試，A5）、Apple 推播服務收不收（上線那天真 iPhone）
// 規則照原版 server.js sendPush（349～390）、scheduleRestTimer／cancelRestTimer（399～428），對照寫在每項後面
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { sendPush } from '../src/push/send.js';
import { PushBox } from '../src/push/box.js';
import { putSubStmts, subsOf } from '../src/store/push.js';
import { restTimerPush } from '../../../api/push-messages.js';
import { newD1 } from './d1-shim.mjs';

const require = createRequire(import.meta.url);
const ece = require('http_ece');
const vk = require('web-push').generateVAPIDKeys();
const cfg = { VAPID: { ...vk, subject: 'mailto:admin@localhost' }, ORIGIN: 'http://localhost', RP_ID: 'localhost', SESSION_SECRET: 'x'.repeat(64) };
let pass = 0, fail = 0;
const check = (name, ok, why = '') => { ok ? pass++ : fail++; if (!ok || process.env.VERBOSE) console.log(`${ok ? '通過' : '失敗'}  ${name}${ok ? '' : '\n      ' + why}`); };

// 一台假手機：真的鑰匙，拆得開
const phone = () => { const ua = crypto.createECDH('prime256v1'); ua.generateKeys(); const auth = crypto.randomBytes(16).toString('base64url'); return { ua, auth, keys: { p256dh: ua.getPublicKey().toString('base64url'), auth } }; };
const db = newD1();
db.sqlite.prepare("INSERT INTO users (id, name, disabled, created, data) VALUES ('u1', 'u1', 0, '2026-01-01', '{}'), ('u2', 'u2', 0, '2026-01-01', '{}')").run();
const P = {};
async function sub(uid, endpoint, deviceId) {
  P[endpoint] = phone();
  await db.batch(putSubStmts(db, uid, endpoint, { keys: P[endpoint].keys, ...(deviceId ? { deviceId } : {}), created: new Date().toISOString() }, 20));
}
// 假推播服務：照網址回狀態碼，記下收到的
const got = [];
const service = status => async (url, init) => { got.push({ url, init }); return new Response('', { status: status[url] ?? 201 }); };

// ── 寄送 ──
await sub('u1', 'https://web.push.apple.com/old', null);          // 沒存裝置代號的舊訂閱
await sub('u1', 'https://web.push.apple.com/phone', 'phone-0001');
await sub('u1', 'https://fcm.googleapis.com/pc', 'pc-000001');
await sub('u1', 'https://fcm.googleapis.com/gone', 'gone-0001');
await sub('u2', 'https://web.push.apple.com/u2', 'phone-0001');   // 別人的同代號
// 資料庫裡混進一筆內網位址（原版：寄之前再檢查一次，不寄、直接刪）
db.sqlite.prepare("INSERT INTO push_subs (endpoint, user_id, data) VALUES ('https://10.0.0.5/x', 'u1', ?)").run(JSON.stringify({ keys: phone().keys }));

const payload = { title: '休息結束', body: '下一組：深蹲', tag: 'rest' };
got.length = 0;
let r = await sendPush(db, cfg, 'u1', payload, 'phone-0001', { fetchFn: service({}) });
check('只寄給指定裝置＋沒存代號的舊訂閱（原版 sendPush 的 deviceId 篩選）', JSON.stringify(got.map(g => g.url).sort()) === JSON.stringify(['https://web.push.apple.com/old', 'https://web.push.apple.com/phone']), got.map(g => g.url).join(','));
check('內網位址那筆不寄、刪掉（原版 pushEndpointError → 刪）', r.dropped === 1 && !(await subsOf(db, 'u1')).some(s => s.endpoint.includes('10.0.0.5')), JSON.stringify(r));
const opened = got.every(g => {
  const p = P[g.url];
  return ece.decrypt(Buffer.from(g.init.body), { version: 'aes128gcm', privateKey: p.ua, authSecret: p.auth }).toString() === JSON.stringify(payload);
});
check('每台手機都拆得開，內容就是推播', opened);
check('表頭：Urgency high、TTL 4 週、VAPID 簽章', got.every(g => g.init.headers.Urgency === 'high' && g.init.headers.TTL === '2419200' && g.init.headers.Authorization.startsWith('vapid t=') && g.init.headers.Authorization.endsWith('k=' + vk.publicKey)));

got.length = 0;
r = await sendPush(db, cfg, 'u1', payload, undefined, { fetchFn: service({ 'https://fcm.googleapis.com/gone': 410, 'https://web.push.apple.com/old': 404, 'https://fcm.googleapis.com/pc': 500 }) });
const left = (await subsOf(db, 'u1')).map(s => s.endpoint).sort();
check('沒給裝置：這個人全部寄（4 封）', got.length === 4, String(got.length));
check('404、410 刪掉；500 留著（原版只刪 404／410／403）', JSON.stringify(left) === JSON.stringify(['https://fcm.googleapis.com/pc', 'https://web.push.apple.com/phone']), left.join(','));
r = await sendPush(db, cfg, 'u1', payload, undefined, { fetchFn: service({ 'https://fcm.googleapis.com/pc': 403 }) });
check('403（不認我們的簽章）也刪', !(await subsOf(db, 'u1')).some(s => s.endpoint.includes('/pc')));
check('別人的訂閱沒被動到', (await subsOf(db, 'u2')).length === 1);
// 轉址：原版不跟著轉（算失敗、訂閱留著）；我們要叫 fetch 不要跟
const seen = [];
r = await sendPush(db, cfg, 'u1', payload, undefined, { fetchFn: async (url, init) => { seen.push(init.redirect); return new Response('', { status: 307, headers: { location: 'https://10.0.0.9/x' } }); } });
check('推播服務回轉址：不跟著轉、不算寄出、訂閱留著（原版 https.request 一樣）', seen.every(x => x === 'manual') && seen.length > 0 && r.sent === 0 && (await subsOf(db, 'u1')).length === 1, JSON.stringify(seen));
r = await sendPush(db, cfg, 'u1', payload, undefined, { fetchFn: async () => { throw new Error('連不上'); } });
check('連不上：不丟錯、訂閱留著（原版只記一行）', r.sent === 0 && (await subsOf(db, 'u1')).length === 1);
got.length = 0;
r = await sendPush(db, { ...cfg, VAPID: null }, 'u1', payload, undefined, { fetchFn: service({}) });
check('沒設 VAPID 鑰匙：不寄、不刪', got.length === 0 && (await subsOf(db, 'u1')).length === 1);

// ── 休息倒數盒子 ──
let clock = Date.UTC(2026, 11, 4, 10, 0, 0);
const realNow = Date.now; Date.now = () => clock;
const store = new Map(); let alarmAt = null;
const state = { storage: {
  get: async k => structuredClone(store.get(k)), put: async (k, v) => { store.set(k, structuredClone(v)); },
  setAlarm: async t => { alarmAt = t; }, deleteAlarm: async () => { alarmAt = null; },
} };
const sent = [];
const env = { DB: db, VAPID_PUBLIC: vk.publicKey, VAPID_PRIVATE: vk.privateKey, ORIGIN: 'http://localhost', RP_ID: 'localhost', SESSION_SECRET: 'x'.repeat(64) };
const box = new PushBox(state, env);
// 盒子寄出去走 sendPush；這裡看它被叫成什麼樣子（換掉 fetch）
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => { sent.push(url); return new Response('', { status: 201 }); };
await sub('u1', 'https://fcm.googleapis.com/tablet', 'tab-00001');
const ks = async () => (await box.pending()).map(t => t.k);
for (const [i, d] of ['d1-aaaaaaa', 'd2-aaaaaaa', 'd3-aaaaaaa', 'd4-aaaaaaa', 'd5-aaaaaaa'].entries()) await box.schedule('u1', d, 60 + i * 10, 'zh-TW', null);
await box.schedule('u1', 'd6-aaaaaaa', 30, 'zh-TW', null);
check('第 6 台：最舊的那台被擠掉（原版上限 5）', JSON.stringify(await ks()) === JSON.stringify(['d2-aaaaaaa', 'd3-aaaaaaa', 'd4-aaaaaaa', 'd5-aaaaaaa', 'd6-aaaaaaa']), (await ks()).join(','));
check('鬧鐘設在最早到期那個（30 秒後）', alarmAt === clock + 30000, String(alarmAt - clock));
await box.schedule('u1', 'd3-aaaaaaa', 90, 'zh-TW', null);
check('同一台重設：搬到最後（原版 delete 再 set）', (await ks()).at(-1) === 'd3-aaaaaaa' && (await ks()).length === 5);
await box.cancel('d6-aaaaaaa');
check('取消一台：只取消那台，鬧鐘改到下一個', !(await ks()).includes('d6-aaaaaaa') && alarmAt === clock + 70000, String(alarmAt - clock));
await box.cancel(null);
check('不帶代號取消：全部取消、鬧鐘拿掉（原版舊版手機的做法）', (await ks()).length === 0 && alarmAt === null);
// 到期寄出
await box.schedule('u1', 'tab-00001', 60, 'en', 'Squat');
await box.schedule('u1', 'phone-0001', 120, 'en', null);
await box.schedule('u1', null, 600, 'en', null);
clock += 61000; sent.length = 0;
await box.alarm();
check('時間到：只寄到期那台（平板＋沒代號的訂閱，這裡只有平板和手機）', JSON.stringify(sent) === JSON.stringify(['https://fcm.googleapis.com/tablet']), sent.join(','));
check('寄完：剩兩個、鬧鐘改到下一個', (await ks()).length === 2 && alarmAt === clock - 61000 + 120000);
sent.length = 0; await box.alarm();
check('鬧鐘重試（同一時間又叫一次）：不會再寄', sent.length === 0);
clock += 600000; sent.length = 0; await box.alarm();
// 這時手機那個（120 秒）也到期：手機一封＋沒代號那個寄給手機和平板
check('沒代號的倒數：寄給這個人全部裝置（原版 deviceId 沒給）', JSON.stringify(sent.sort()) === JSON.stringify(['https://fcm.googleapis.com/tablet', 'https://web.push.apple.com/phone', 'https://web.push.apple.com/phone']) && (await ks()).length === 0 && alarmAt === null, sent.join(','));
check('推播內容用原版文字', JSON.stringify(restTimerPush('en', 'Squat')).includes('Squat'));
// D29：三則原版沒有繁中的推播，家人（zh-TW）收到繁中
const { testPush, dayReminderPush } = await import('../../../api/push-messages.js');
check('繁中：休息結束、測試通知、今天的課表提醒（D29）', restTimerPush('zh-TW').title.startsWith('休息結束') && testPush('zh-TW').body.startsWith('測試通知') && dayReminderPush('zh-TW', null).title === '今天有排訓練' && restTimerPush('en').title === 'Rest over 💪');
globalThis.fetch = realFetch; Date.now = realNow;

console.log(`寄推播和休息倒數 ${pass + fail} 項，通過 ${pass}，失敗 ${fail}`);
process.exit(fail ? 1 : 0);
