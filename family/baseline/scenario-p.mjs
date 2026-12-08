// 手機 App 配對劇本（改動單 2026-12-08_手機App配對接AppleWatch，驗收 A1、A2）
// 同一份劇本跑兩邊：對原版 v1.4.6 錄標準答案（record-p.mjs），對改寫版逐步比對（worker/test/compare-p.mjs）
// 防什麼：配對碼的產生和兌換、擋下的情況、配對後手機憑證能不能讀寫、App 網址的跨網域回應，跟原版不一樣
// 抓不到什麼：真的 iPhone App 和 Apple Watch（上線後實測 A4、A5）；5 分鐘過期（要等）；別的網址的跨網域（改寫版刻意不同，compare-p.mjs 另外驗）
//
// 前提：全新的資料庫、邀請制關、密碼登入關
import { FakePasskey } from '../worker/test/fake-passkey.mjs';

export const APP = 'capacitor://localhost';

export async function scenarioP({ base, rp }) {
  const log = [];
  const jars = {}, keys = {};

  async function raw(who, method, p, body, headers = {}) {
    const h = { ...(headers.origin ? { 'sec-fetch-site': 'cross-site' } : { 'sec-fetch-site': 'same-origin' }), ...headers };
    if (body !== undefined) h['content-type'] = 'application/json';
    if (jars[who] && !headers.authorization) h.cookie = jars[who];
    const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      if (pair.slice(i + 1)) jars[who] = pair; else delete jars[who];
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text ? { text: text.slice(0, 300) } : null; }
    const out = { status: res.status, body: data };
    // 跨網域：只記 App 會看的那幾個標頭
    const acao = res.headers.get('access-control-allow-origin');
    if (acao) out.allowOrigin = acao;
    if (method === 'OPTIONS') {
      out.allowMethods = res.headers.get('access-control-allow-methods');
      out.allowHeaders = res.headers.get('access-control-allow-headers');
    }
    if (res.headers.get('access-control-allow-credentials')) out.allowCredentials = res.headers.get('access-control-allow-credentials');
    return out;
  }
  const step = async (label, who, method, p, body, headers) => {
    const r = await raw(who, method, p, body, headers);
    log.push({ step: label, who, req: { method, path: p }, res: r });
    return r;
  };
  async function register(who, name) {
    keys[who] = new FakePasskey(rp);
    const o = await raw(who, 'POST', '/api/register/options', { name });
    return raw(who, 'POST', '/api/register/verify', { cid: o.body.cid, credential: keys[who].register(o.body.options) });
  }
  // 設定頁按「Pair the mobile app」前的 Face ID 確認（signer：用誰的 Face ID 簽）
  async function proof(signer) {
    const o = await raw('anon', 'POST', '/api/login/options', {});
    return { cid: o.body.cid, credential: keys[signer].login(o.body.options) };
  }
  const create = async (label, who, signer = who) => step(label, who, 'POST', '/api/pair/create', await proof(signer));
  const redeem = (label, code, extra = {}) => step(label, 'app', 'POST', '/api/pair/redeem', { code }, { origin: APP, ...extra });
  const bearer = tok => ({ authorization: 'Bearer ' + tok, origin: APP });

  const ids = {};
  ids.charlie = (await register('charlie', 'Charlie測試')).body.user.id;
  ids.dad = (await register('dad', '爸測試')).body.user.id;

  // 產生配對碼
  await step('P01 沒登入產生配對碼', 'anon', 'POST', '/api/pair/create', {});
  await step('P02 有登入但沒 Face ID 確認', 'charlie', 'POST', '/api/pair/create', {});
  await create('P03 用別人的 Face ID 確認', 'charlie', 'dad');
  const c1 = await create('P04 Face ID 確認後產生配對碼', 'charlie');

  // 兌換
  await redeem('P05 輸錯配對碼', 'ZZZZ2222');
  await redeem('P06 沒給配對碼', '');
  const ok = await redeem('P07 小寫、前後空白也認', '  ' + c1.body.code.toLowerCase() + ' ');
  await redeem('P08 同一組用第二次', c1.body.code);
  const tok = ok.body?.token;

  // 配對後：App 用手機憑證從自己的網址呼叫
  await step('P09 App 預檢', 'app', 'OPTIONS', '/api/me', undefined, { origin: APP, 'access-control-request-method': 'PUT', 'access-control-request-headers': 'authorization, content-type, content-encoding' });
  await step('P10 App 讀自己的帳號', 'app', 'GET', '/api/me', undefined, bearer(tok));
  const d0 = await step('P11 App 讀資料', 'app', 'GET', '/api/data', undefined, bearer(tok));
  await step('P12 App 讀設定', 'app', 'GET', '/api/config', undefined, { origin: APP });
  await step('P13 App 沒帶憑證寫資料（被擋）', 'app', 'PUT', '/api/data', { state: {}, baseRev: d0.body?.rev ?? 0 }, { origin: APP });
  await step('P14 App 帶壞掉的憑證', 'app', 'GET', '/api/me', undefined, bearer('x' + tok));

  // 一人同時只有一組：新的蓋掉舊的
  const a = await create('P15 產生第一組', 'dad');
  const b = await create('P16 再產生一組', 'dad');
  await redeem('P17 舊的那組不能用了', a.body.code);
  await redeem('P18 新的那組可以', b.body.code);

  // 所有裝置登出：還沒用的配對碼一起失效，手機憑證也失效；登出後新產生的可以
  const s = await create('P19 登出前產生', 'charlie');
  await step('P20 所有裝置登出', 'charlie', 'POST', '/api/logout/all');
  await redeem('P21 登出前的配對碼不能用', s.body.code);
  await step('P22 登出前配對的手機憑證不能用', 'app', 'GET', '/api/me', undefined, bearer(tok));
  await raw('charlie', 'POST', '/api/login/options', {}).then(async o => raw('charlie', 'POST', '/api/login/verify', { cid: o.body.cid, credential: keys.charlie.login(o.body.options) }));
  const s2 = await create('P23 重新登入後產生', 'charlie');
  const ok2 = await redeem('P24 登出後產生的可以用', s2.body.code);
  await step('P25 新的手機憑證可以用', 'app', 'GET', '/api/me', undefined, bearer(ok2.body?.token));

  // 被停用的人：配對碼不能用
  const d = await create('P26 爸產生配對碼', 'dad');
  await step('P27 管理員停用爸', 'charlie', 'POST', '/api/admin/user/disable', { id: ids.dad, disabled: true });
  await redeem('P28 停用後配對碼不能用', d.body.code);

  // 配對後 App 存資料（原版整份上傳，D53）：用 P24 換到的手機憑證（Charlie）
  const app = bearer(ok2.body?.token);
  const W = (id, d, ts) => ({ id, d, name: '測試訓練', start: ts, end: ts + 3600000, _ts: ts, entries: [] });
  const T = 1796000000000;
  const d0s = { routines: [], workouts: [W('w1', '2026-12-01', T)], bodyweight: [{ t: T, kg: 70 }], settings: { unit: 'kg' } };
  const dp1 = await step('P29 App 第一次存（整份上傳）', 'app', 'PUT', '/api/data', { state: d0s, baseRev: 0, stamped: true }, app);
  const dg1 = await step('P30 App 讀回來', 'app', 'GET', '/api/data', undefined, app);
  const d1s = { ...dg1.body.state, workouts: [...dg1.body.state.workouts, W('w2', '2026-12-02', T + 86400000)] };
  await step('P31 App 再存一筆（帶讀到的版本）', 'app', 'PUT', '/api/data', { state: d1s, baseRev: dg1.body.rev, stamped: true }, app);
  const d2s = { ...dg1.body.state, bodyweight: [...dg1.body.state.bodyweight, { t: T + 2 * 86400000, kg: 69.5 }] };
  await step('P32 另一台拿舊版本存（衝突，附整份）', 'app', 'PUT', '/api/data', { state: d2s, baseRev: dg1.body.rev, stamped: true }, app);
  const dg2 = await step('P33 讀最新', 'app', 'GET', '/api/data', undefined, app);
  const d3s = { ...dg2.body.state, workouts: dg2.body.state.workouts.filter(w => w.id !== 'w1'), deleted: { ...(dg2.body.state.deleted || {}), workouts: { w1: T + 3 * 86400000 } } };
  await step('P34 App 刪掉一筆訓練', 'app', 'PUT', '/api/data', { state: d3s, baseRev: dg2.body.rev, stamped: true }, app);
  await step('P35 讀回來（刪掉的不見）', 'app', 'GET', '/api/data', undefined, app);
  const dg3 = await raw('app', 'GET', '/api/data', undefined, app);
  await step('P36 不帶版本號直接蓋過（匯入備份）', 'app', 'PUT', '/api/data', { state: { ...dg3.body.state, settings: { unit: 'lb' } }, stamped: true }, app);
  await step('P37 讀回來', 'app', 'GET', '/api/data', undefined, app);
  await step('P38 整份是空的（被擋）', 'app', 'PUT', '/api/data', { state: { _rev: 3 }, baseRev: 0, stamped: true }, app);
  await step('P39 workouts 不是清單（被擋）', 'app', 'PUT', '/api/data', { state: { workouts: 5 }, baseRev: 0, stamped: true }, app);
  void dp1;

  return { log, ids, keys, raw, create, redeem };
}
