// 第 3 段劇本：Face ID 管理、刪自己帳號、換新手機、管理員管帳號
// 同一份劇本跑兩邊：對原版 v1.4.6 錄標準答案（record-c.mjs），對改寫版逐步比對（worker/test/compare.mjs）
// 防什麼：這些接口的回應、擋下的情況跟原版不一樣
// 抓不到什麼：真 iPhone 的 Face ID 行為、畫面
//
// 前提：全新的資料庫、邀請制關、密碼登入關、教練功能關
import { FakePasskey } from '../worker/test/fake-passkey.mjs';

/**
 * base：網站網址；rp：假 Face ID 用的 { rpId, origin }
 * pushState(call, who, state)：用這個目標自己的格式上傳一份資料（原版整份、改寫版逐筆）
 * 回傳每一步 { step, who, req: { method, path }, res: { status, body } }
 */
export async function scenarioC({ base, rp, pushState, state }) {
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
      const v = pair.slice(i + 1);
      if (v) jars[who] = pair; else if (jars[who]?.startsWith(pair.slice(0, i + 1))) delete jars[who];
    }
    let data = null;
    try { data = await res.json(); } catch {}
    return { status: res.status, body: data, cleared: res.headers.getSetCookie().some(c => c.split(';')[0].endsWith('=')) };
  }
  // 有標題的步驟才記下來比對
  async function step(label, who, method, p, body) {
    const r = await raw(who, method, p, body);
    log.push({ step: label, who, req: { method, path: p.replace(/id=[^&]+/, 'id=…') }, res: { status: r.status, body: r.body } });
    return r;
  }
  async function register(who, name, label) {
    keys[who] = new FakePasskey(rp);
    const o = await raw(who, 'POST', '/api/register/options', { name });
    const v = await raw(who, 'POST', '/api/register/verify', { cid: o.body.cid, credential: keys[who].register(o.body.options) });
    if (label) log.push({ step: label, who, req: { method: 'POST', path: '/api/register/verify' }, res: { status: v.status, body: v.body } });
    return v;
  }
  async function login(who, label, key = keys[who]) {
    const o = await raw(who, 'POST', '/api/login/options', {});
    const v = await raw(who, 'POST', '/api/login/verify', { cid: o.body.cid, credential: key.login(o.body.options) });
    if (label) log.push({ step: label, who, req: { method: 'POST', path: '/api/login/verify' }, res: { status: v.status, body: v.body } });
    return v;
  }
  // 再確認一次身分：做一次 Face ID 登入簽章，連同挑戰碼放進請求
  async function proof(who, key = keys[who]) {
    const o = await raw(who, 'POST', '/api/login/options', {});
    return { cid: o.body.cid, credential: key.login(o.body.options) };
  }
  const idOf = async (asWho, name) => (await raw(asWho, 'GET', '/api/admin/users')).body.users.find(u => u.name === name)?.id;

  // ---------- 準備：四個人 ----------
  await register('charlie', 'Charlie測試', 'C01 第一個帳號註冊（管理員兼擁有者）');
  await register('dad', '爸測試');
  await register('mom', '媽測試');
  await register('gf', '女朋友測試');
  await pushState(raw, 'dad', state);

  // ---------- 自己的 Face ID ----------
  const list1 = await step('C04 列出自己的 Face ID', 'charlie', 'GET', '/api/account/passkeys');
  const only = list1.body.passkeys[0].id;
  await step('C05 刪唯一一支 Face ID 要擋', 'charlie', 'DELETE', `/api/account/passkeys?id=${encodeURIComponent(only)}`, {});
  await step('C06 刪不存在的 Face ID', 'charlie', 'DELETE', '/api/account/passkeys?id=nope', {});
  await step('C07 加 Face ID 沒先確認身分要擋', 'charlie', 'POST', '/api/account/passkeys/options', {});
  await step('C08 拿別人的 Face ID 確認身分要擋', 'charlie', 'POST', '/api/account/passkeys/options', await proof('charlie', keys.mom));
  const add = await step('C09 確認身分後拿到新增選項', 'charlie', 'POST', '/api/account/passkeys/options', await proof('charlie'));
  keys.charlieIpad = new FakePasskey(rp);
  const cred2 = keys.charlieIpad.register(add.body.options);
  await step('C10 新增第二支 Face ID', 'charlie', 'POST', '/api/account/passkeys/verify', { cid: add.body.cid, credential: cred2, name: '  iPad\u0007 測試  ' });
  await step('C11 同一個挑戰碼不能再用', 'charlie', 'POST', '/api/account/passkeys/verify', { cid: add.body.cid, credential: cred2 });
  await step('C12 改名', 'charlie', 'POST', '/api/account/passkeys/rename', { id: keys.charlieIpad.id, name: '平板' });
  await step('C13 改不存在的', 'charlie', 'POST', '/api/account/passkeys/rename', { id: 'nope', name: 'x' });
  await step('C13b 別人的 Face ID 不能改', 'dad', 'POST', '/api/account/passkeys/rename', { id: keys.charlieIpad.id, name: 'x' });
  await step('C14 現在有兩支', 'charlie', 'GET', '/api/account/passkeys');
  await login('charlieIpad2', 'C14b 新加的那支可以登入', keys.charlieIpad);
  await step('C15 刪除沒確認身分要擋', 'charlie', 'DELETE', `/api/account/passkeys?id=${encodeURIComponent(keys.charlieIpad.id)}`, {});
  await step('C16 確認身分後刪掉第二支', 'charlie', 'DELETE', `/api/account/passkeys?id=${encodeURIComponent(keys.charlieIpad.id)}`, await proof('charlie'));
  await login('charlieIpad3', 'C16b 刪掉的那支不能登入', keys.charlieIpad);

  // ---------- 換新手機 ----------
  await step('C17 產生換機碼沒確認身分要擋', 'charlie', 'POST', '/api/account/device-link', {});
  const link = await step('C18 產生換機碼', 'charlie', 'POST', '/api/account/device-link', await proof('charlie'));
  await step('C19 新手機輸入錯的碼', 'charlie2', 'POST', '/api/device-link/options', { code: 'AAAA-BBBB-CCCC' });
  const lo = await step('C20 新手機輸入對的碼（小寫、沒破折號也行）', 'charlie2', 'POST', '/api/device-link/options', { code: link.body.code.toLowerCase().replace(/-/g, '') });
  keys.charlie2 = new FakePasskey(rp);
  const cred3 = keys.charlie2.register(lo.body.options);
  await step('C20b 挑戰碼對、碼錯要擋', 'charlie2', 'POST', '/api/device-link/verify', { code: 'AAAA-BBBB-CCCC', cid: lo.body.cid, credential: cred3 });
  const lo2 = await raw('charlie2', 'POST', '/api/device-link/options', { code: link.body.code });
  await step('C21 新手機完成，直接登入', 'charlie2', 'POST', '/api/device-link/verify', { code: link.body.code, cid: lo2.body.cid, credential: keys.charlie2.register(lo2.body.options), name: '新手機' });
  await step('C22 用過的碼不能再用', 'charlie3', 'POST', '/api/device-link/options', { code: link.body.code });
  await step('C23 新手機是同一個人', 'charlie2', 'GET', '/api/me');
  await login('charlie2b', 'C24 新手機的 Face ID 可以登入', keys.charlie2);
  await step('C24b 現在列出兩支', 'charlie', 'GET', '/api/account/passkeys');

  // ---------- 管理員 ----------
  await step('C25 全家清單', 'charlie', 'GET', '/api/admin/users');
  await step('C26 不是管理員看清單要擋', 'dad', 'GET', '/api/admin/users');
  const dadId = await idOf('charlie', '爸測試');
  const momId = await idOf('charlie', '媽測試');
  const charlieId = await idOf('charlie', 'Charlie測試');
  await step('C27 看爸的帳號', 'charlie', 'GET', `/api/admin/user?id=${dadId}`);
  await step('C28 看不存在的帳號', 'charlie', 'GET', '/api/admin/user?id=nope');
  await step('C29 幫自己產生找回碼要擋', 'charlie', 'POST', '/api/admin/user/recovery', { id: charlieId });
  await step('C29b 找回碼給不存在的人', 'charlie', 'POST', '/api/admin/user/recovery', { id: 'nope' });
  const rec = await step('C30 幫爸產生找回碼', 'charlie', 'POST', '/api/admin/user/recovery', { id: dadId });
  await step('C31 產生找回碼後爸原本的登入失效', 'dad', 'GET', '/api/me');
  await step('C32 爸的帳號顯示找回碼期限', 'charlie', 'GET', `/api/admin/user?id=${dadId}`);
  const ro = await step('C33 爸在新手機輸入找回碼', 'dad2', 'POST', '/api/device-link/options', { code: rec.body.code });
  keys.dad2 = new FakePasskey(rp);
  await step('C34 爸用找回碼登入', 'dad2', 'POST', '/api/device-link/verify', { code: rec.body.code, cid: ro.body.cid, credential: keys.dad2.register(ro.body.options) });
  await step('C35 停用爸', 'charlie', 'POST', '/api/admin/user/disable', { id: dadId, disabled: true });
  await login('dad', 'C36 停用後爸不能登入');
  await step('C37 停用後爸的登入失效', 'dad2', 'GET', '/api/me');
  await step('C37b 停用的人不能產生找回碼', 'charlie', 'POST', '/api/admin/user/recovery', { id: dadId });
  await step('C38 不能停用管理員', 'charlie', 'POST', '/api/admin/user/disable', { id: charlieId, disabled: true });
  await step('C39 恢復爸', 'charlie', 'POST', '/api/admin/user/disable', { id: dadId, disabled: false });
  await login('dad', 'C39b 恢復後爸可以登入');
  await step('C40 不是管理員不能指定管理員', 'dad', 'POST', '/api/admin/user/role', { id: momId, admin: true });
  await step('C41 指定媽當管理員', 'charlie', 'POST', '/api/admin/user/role', { id: momId, admin: true });
  await step('C42 擁有者不能改自己', 'charlie', 'POST', '/api/admin/user/role', { id: charlieId, admin: false });
  await step('C43 格式錯', 'charlie', 'POST', '/api/admin/user/role', { id: momId, admin: 'yes' });
  await step('C44 不是擁有者的管理員不能指定管理員', 'mom', 'POST', '/api/admin/user/role', { id: dadId, admin: true });
  await step('C45 不能幫擁有者產生找回碼', 'mom', 'POST', '/api/admin/user/recovery', { id: charlieId });
  await step('C46 擁有者不能交給不是管理員的人', 'charlie', 'POST', '/api/admin/owner', { id: dadId });
  await step('C46b 交給自己', 'charlie', 'POST', '/api/admin/owner', { id: charlieId });
  await step('C47 擁有者交給媽', 'charlie', 'POST', '/api/admin/owner', { id: momId });
  await step('C48 Charlie 還是管理員、不是擁有者', 'charlie', 'GET', '/api/me');
  await step('C49 媽是擁有者', 'mom', 'GET', '/api/me');
  await step('C49b 管理員不能幫另一個管理員產生找回碼（只有擁有者可以）', 'charlie', 'POST', '/api/admin/user/recovery', { id: momId });
  await step('C49c 擁有者可以幫管理員產生找回碼', 'mom', 'POST', '/api/admin/user/recovery', { id: charlieId });
  await login('charlie', 'C49d Charlie 重新登入');
  await step('C50 不能刪自己', 'charlie', 'POST', '/api/admin/user/delete', { id: charlieId });
  await step('C51 不能刪擁有者', 'charlie', 'POST', '/api/admin/user/delete', { id: momId });
  await step('C52 刪掉爸', 'charlie', 'POST', '/api/admin/user/delete', { id: dadId });
  await login('dad', 'C53 刪掉後爸的 Face ID 不能登入');
  await step('C53b 刪掉後清單剩三人', 'charlie', 'GET', '/api/admin/users');
  await step('C53c 看已刪的帳號', 'charlie', 'GET', `/api/admin/user?id=${dadId}`);

  // ---------- 刪自己的帳號 ----------
  await step('C54 名字打錯要擋', 'gf', 'POST', '/api/account/delete', { name: '女朋友' });
  await step('C55 沒確認身分要擋', 'gf', 'POST', '/api/account/delete', { name: '女朋友測試' });
  const del = await raw('gf', 'POST', '/api/account/delete', { name: ' 女朋友測試 ', ...(await proof('gf')) });
  log.push({ step: 'C56 刪除自己的帳號（登入 cookie 一起清掉）', who: 'gf', req: { method: 'POST', path: '/api/account/delete' }, res: { status: del.status, body: { ...del.body, cookieCleared: del.cleared } } });
  await login('gf', 'C57 刪掉後不能登入');

  // ---------- 所有裝置登出會讓換機碼失效 ----------
  const link2 = await raw('mom', 'POST', '/api/account/device-link', await proof('mom'));
  await raw('mom', 'POST', '/api/logout/all', {});
  await step('C59 所有裝置登出後換機碼失效', 'mom3', 'POST', '/api/device-link/options', { code: link2.body.code });
  await login('mom', 'C59b 媽重新登入');

  // ---------- 最後一個管理員不能離開 ----------
  await step('C60 擁有者拿掉 Charlie 的管理員', 'mom', 'POST', '/api/admin/user/role', { id: charlieId, admin: false });
  await step('C60b 現在媽是唯一管理員：列出 Face ID 時提醒不能刪帳號', 'mom', 'GET', '/api/account/passkeys');
  await step('C61 唯一管理員還有別人時不能刪自己', 'mom', 'POST', '/api/account/delete', { name: '媽測試', ...(await proof('mom')) });

  // ---------- 輸錯碼太多次暫停（同一個地址輸錯：前 20 次不算，第 21 次開始暫停 30 秒；前面已經錯 4 次：C19、C20b、C22、C59）----------
  for (let i = 0; i < 16; i++) await raw('x', 'POST', '/api/device-link/options', { code: 'ZZZZ-ZZZZ-ZZ' + String(i).padStart(2, '0').replace(/\d/g, d => 'ABCDEFGHJK'[d]) });
  await step('C62 第 21 次輸錯（開始暫停）', 'x', 'POST', '/api/device-link/options', { code: 'ZZZZ-ZZZZ-ZZZZ' });
  await step('C63 暫停中再輸入', 'x', 'POST', '/api/device-link/options', { code: 'ZZZZ-ZZZZ-ZZZY' });
  return log;
}
