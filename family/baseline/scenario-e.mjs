// 第 5 段劇本：推播提醒 7 個接口＋正在練回報（訂閱、查狀態、搬帳號、上限、取消、測試推播、休息倒數、次數限制、管理頁）
// 同一份劇本跑兩邊：對原版 v1.4.6 錄標準答案（record-e.mjs），對改寫版逐步比對（worker/test/compare-e.mjs）
// 防什麼：這些接口的回應、擋下的情況、管理頁「有沒有推播」「正在練」跟原版不一樣
// 抓不到什麼：真的寄出去（劇本裡沒有任何一步會寄到推播服務：測試推播只給沒訂閱的人按；
//            加密簽章在 test/webpush.mjs、什麼時候寄在 test/ticks.mjs、寄送失敗清訂閱在 test/push-send.mjs）
//
// 前提：全新的資料庫、邀請制關、密碼登入關、教練功能開
import { FakePasskey } from '../worker/test/fake-passkey.mjs';

// 格式對、但不是真的手機鑰匙（訂閱只檢查格式，劇本不寄）
const key = (c, n) => c.repeat(n);
const sub = (endpoint, k = 'A') => ({ endpoint, keys: { p256dh: 'B' + key(k, 86), auth: key(k, 22) } });

export async function scenarioE({ base, rp }) {
  const log = [];
  const jars = {}, keys = {};

  async function raw(who, method, p, body, headers = {}) {
    const h = { 'sec-fetch-site': 'same-origin', ...headers };
    if (body !== undefined) h['content-type'] = 'application/json';
    if (jars[who]) h.cookie = jars[who];
    const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      if (pair.slice(i + 1)) jars[who] = pair; else delete jars[who];
    }
    let data = null;
    try { data = await res.json(); } catch {}
    return { status: res.status, body: data };
  }
  async function step(label, who, method, p, body) {
    const r = await raw(who, method, p, body);
    log.push({ step: label, who, req: { method, path: p.replace(/([?&](id|endpoint)=)[^&]+/g, '$1…') }, res: { status: r.status, body: r.body } });
    return r;
  }
  async function register(who, name) {
    keys[who] = new FakePasskey(rp);
    const o = await raw(who, 'POST', '/api/register/options', { name });
    return raw(who, 'POST', '/api/register/verify', { cid: o.body.cid, credential: keys[who].register(o.body.options) });
  }
  const ids = {};
  ids.charlie = (await register('charlie', 'Charlie測試')).body.user.id;
  ids.dad = (await register('dad', '爸測試')).body.user.id;
  ids.mom = (await register('mom', '媽測試')).body.user.id;
  ids.gf = (await register('gf', '女朋友測試')).body.user.id;
  const A = 'https://web.push.apple.com/QGx1c3Q-charlie-phone';
  const st = ep => '/api/push/status?endpoint=' + encodeURIComponent(ep);

  // ---------- 公鑰、訂閱擋下的情況 ----------
  const pk = await raw('anon', 'GET', '/api/push/public-key');
  log.push({ step: 'E01 公鑰（沒登入也拿得到）', who: 'anon', req: { method: 'GET', path: '/api/push/public-key' }, res: { status: pk.status, body: { keyShape: typeof pk.body?.key === 'string' && /^[A-Za-z0-9_-]{87}$/.test(pk.body.key) } } });
  await step('E02 沒登入不能訂閱', 'anon', 'POST', '/api/push/subscribe', { subscription: sub(A) });
  await step('E03 少了鑰匙', 'charlie', 'POST', '/api/push/subscribe', { subscription: { endpoint: A, keys: { p256dh: 'x' } } });
  await step('E04 不是 https', 'charlie', 'POST', '/api/push/subscribe', { subscription: sub('http://web.push.apple.com/x') });
  await step('E05 內網位址', 'charlie', 'POST', '/api/push/subscribe', { subscription: sub('https://192.168.1.10/x') });
  await step('E06 localhost（原版訂閱時不擋，寄的時候才擋）', 'charlie', 'POST', '/api/push/subscribe', { subscription: sub('https://localhost/x') });
  await step('E07 網址太長', 'charlie', 'POST', '/api/push/subscribe', { subscription: sub('https://web.push.apple.com/' + 'x'.repeat(2100)) });
  await step('E08 鑰匙有怪字', 'charlie', 'POST', '/api/push/subscribe', { subscription: { endpoint: A, keys: { p256dh: 'ab$cd', auth: 'abcd' } } });
  await step('E09 鑰匙太長', 'charlie', 'POST', '/api/push/subscribe', { subscription: { endpoint: A, keys: { p256dh: 'a'.repeat(257), auth: 'abcd' } } });

  // ---------- 訂閱、狀態、裝置代號 ----------
  await step('E10 Charlie 手機訂閱（帶裝置代號）', 'charlie', 'POST', '/api/push/subscribe', { subscription: sub(A), deviceId: 'phone-charlie-1' });
  await step('E11 查狀態：有、裝置代號', 'charlie', 'GET', st(A));
  await step('E12 查別的網址：沒有', 'charlie', 'GET', st(A + 'x'));
  await step('E13 沒登入查狀態', 'anon', 'GET', st(A));
  await step('E14 爸用同一個網址、不同鑰匙：擋', 'dad', 'POST', '/api/push/subscribe', { subscription: sub(A, 'C') });
  await step('E15 爸看不到 Charlie 的訂閱', 'dad', 'GET', st(A));
  await step('E16 再送一次不帶代號（開機重送）', 'charlie', 'POST', '/api/push/subscribe', { subscription: sub(A), deviceId: 'bad id!' });
  await step('E17 代號還在', 'charlie', 'GET', st(A));
  await step('E18 爸用同一組鑰匙（同一台手機換帳號）：搬過去', 'dad', 'POST', '/api/push/subscribe', { subscription: sub(A) });
  await step('E19 Charlie 那邊沒了', 'charlie', 'GET', st(A));
  await step('E20 爸這邊有、代號跟著搬', 'dad', 'GET', st(A));
  await step('E21 Charlie 取消爸的訂閱：不算數', 'charlie', 'POST', '/api/push/unsubscribe', { endpoint: A });
  await step('E22 爸的還在', 'dad', 'GET', st(A));
  await step('E23 Charlie 重新訂閱自己的電腦', 'charlie', 'POST', '/api/push/subscribe', { subscription: sub('https://fcm.googleapis.com/fcm/send/charlie-pc', 'D'), deviceId: 'pc-charlie-01' });

  // ---------- 一人最多 20 個 ----------
  const M = i => `https://updates.push.services.mozilla.com/wpush/v2/mom-${i}`;
  for (let i = 0; i < 21; i++) await raw('mom', 'POST', '/api/push/subscribe', { subscription: sub(M(i), 'E') });
  await step('E24 媽訂了 21 個：最舊的被擠掉', 'mom', 'GET', st(M(0)));
  await step('E25 第 2 個還在', 'mom', 'GET', st(M(1)));
  await step('E26 第 21 個在', 'mom', 'GET', st(M(20)));
  await step('E27 媽取消第 21 個', 'mom', 'POST', '/api/push/unsubscribe', { endpoint: M(20) });
  await step('E28 第 21 個沒了', 'mom', 'GET', st(M(20)));
  await step('E29 取消時不帶網址', 'mom', 'POST', '/api/push/unsubscribe', {});

  // ---------- 正在練 ----------
  await step('E30 沒登入回報', 'anon', 'POST', '/api/activity', { active: true });
  await step('E31 爸開始練', 'dad', 'POST', '/api/activity', { active: true, name: '腿日', exIdx: 1, exTotal: 5, setsDone: 3, setsTotal: 15, startedAt: Date.now() - 600000 });
  await step('E32 媽開始練（名字超長、數字亂給）', 'mom', 'POST', '/api/activity', { active: true, name: '練'.repeat(80), exIdx: 'x', setsDone: null });
  await step('E33 管理頁：誰有推播、誰在練（只有開始時間）', 'charlie', 'GET', '/api/admin/users');
  await step('E34 爸畫面收到背景', 'dad', 'POST', '/api/activity', { active: false, reason: 'hidden' });
  await step('E35 媽離開訓練畫面', 'mom', 'POST', '/api/activity', { active: false, reason: 'navigated' });
  await step('E36 管理頁：爸還在（45 秒內）、媽不在', 'charlie', 'GET', '/api/admin/users');
  await step('E37 管理頁單人：有推播', 'charlie', 'GET', `/api/admin/user?id=${ids.dad}`);
  await step('E38 管理頁單人：沒推播', 'charlie', 'GET', `/api/admin/user?id=${ids.gf}`);

  // ---------- 休息倒數 ----------
  await step('E39 沒登入設倒數', 'anon', 'POST', '/api/push/rest-timer', { seconds: 90 });
  await step('E40 沒給秒數', 'charlie', 'POST', '/api/push/rest-timer', {});
  await step('E41 秒數是 0', 'charlie', 'POST', '/api/push/rest-timer', { seconds: 0 });
  await step('E42 秒數是物件', 'charlie', 'POST', '/api/push/rest-timer', { seconds: { a: 1 } });
  await step('E43 設 90 秒（字串也行）', 'charlie', 'POST', '/api/push/rest-timer', { seconds: '90', deviceId: 'pc-charlie-01', next: '深蹲' });
  await step('E44 設超過一小時', 'charlie', 'POST', '/api/push/rest-timer', { seconds: 99999 });
  await step('E45 取消這台', 'charlie', 'POST', '/api/push/rest-timer/cancel', { deviceId: 'pc-charlie-01' });
  await step('E46 全部取消', 'charlie', 'POST', '/api/push/rest-timer/cancel', {});
  await step('E47 沒登入取消', 'anon', 'POST', '/api/push/rest-timer/cancel', {});
  // 一分鐘 60 次：上面 Charlie 已經用了 5 次（擋下的也算）
  let r;
  for (let i = 0; i < 55; i++) r = await raw('charlie', 'POST', '/api/push/rest-timer', { seconds: 600 });
  log.push({ step: 'E48 第 60 次還可以', who: 'charlie', req: { method: 'POST', path: '/api/push/rest-timer' }, res: { status: r.status, body: r.body } });
  await step('E49 第 61 次擋下', 'charlie', 'POST', '/api/push/rest-timer', { seconds: 600 });
  await raw('charlie', 'POST', '/api/push/rest-timer/cancel', {});

  // ---------- 測試推播（女朋友沒訂閱，不會真的寄） ----------
  await step('E50 沒登入', 'anon', 'POST', '/api/push/test', {});
  for (let i = 0; i < 9; i++) await raw('gf', 'POST', '/api/push/test', {});
  await step('E51 第 10 次還可以', 'gf', 'POST', '/api/push/test', {});
  await step('E52 第 11 次擋下', 'gf', 'POST', '/api/push/test', {});

  // ---------- 停用、登出所有裝置 ----------
  // 爸收到背景超過 45 秒就自己消失，看執行快慢；這裡先收掉，後面幾步不受時間影響
  await raw('dad', 'POST', '/api/activity', { active: false });
  await raw('mom', 'POST', '/api/activity', { active: true, name: '背日' });
  await step('E53 停用媽', 'charlie', 'POST', '/api/admin/user/disable', { id: ids.mom, disabled: true });
  await step('E54 管理頁：媽不在練了、推播還在', 'charlie', 'GET', '/api/admin/users');
  await step('E55 爸登出所有裝置', 'dad', 'POST', '/api/logout/all', {});
  await step('E56 管理頁：爸的推播沒了', 'charlie', 'GET', '/api/admin/users');

  return { log, ids, keys, raw, jars };
}
