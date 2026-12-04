// 第 4 段劇本：家人教練（設教練、發碼、連線、接受、看進度、改課表、建議、留言、收件匣、復原、斷開）
// 同一份劇本跑兩邊：對原版 v1.4.6 錄標準答案（record-d.mjs），對改寫版逐步比對（worker/test/compare.mjs）
// 防什麼：這些接口的回應、擋下的情況、家人資料被改成的樣子跟原版不一樣
// 抓不到什麼：畫面、推播（原版這段會推播，我們推播在別段）；健身房那套不測（D22 不做）
//
// 前提：全新的資料庫、邀請制關、密碼登入關、教練功能開
// 家人資料的日期一律從「今天」往回推，哪天錄、哪天比都一樣；但「本週練幾次、排幾次」跟星期幾有關，比對時另外處理
import { FakePasskey } from '../worker/test/fake-passkey.mjs';

const DAY = 86400000;
const isoOf = t => new Date(t).toISOString().slice(0, 10);

export async function scenarioD({ base, rp, pushState, state }) {
  const log = [];
  const jars = {}, keys = {};
  const today = isoOf(Date.now());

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
    log.push({ step: label, who, req: { method, path: p.replace(/([?&](id|grant)=)[^&]+/g, '$1…') }, res: { status: r.status, body: r.body } });
    return r;
  }
  async function register(who, name) {
    keys[who] = new FakePasskey(rp);
    const o = await raw(who, 'POST', '/api/register/options', { name });
    return raw(who, 'POST', '/api/register/verify', { cid: o.body.cid, credential: keys[who].register(o.body.options) });
  }

  // ---------- 準備：四個人，爸媽有資料（最近幾次訓練、體重），Charlie 自己有課表可以指派 ----------
  const ids = {};
  ids.charlie = (await register('charlie', 'Charlie測試')).body.user.id;
  ids.dad = (await register('dad', '爸測試')).body.user.id;
  ids.mom = (await register('mom', '媽測試')).body.user.id;
  ids.gf = (await register('gf', '女朋友測試')).body.user.id;
  const S = JSON.parse(JSON.stringify(state));
  const w0 = S.workouts[0];
  S.workouts = [3, 5, 9, 12].map((ago, i) => ({ ...JSON.parse(JSON.stringify(w0)), id: 'wk' + i, d: isoOf(Date.now() - ago * DAY), start: w0.start - ago * DAY, end: w0.end - ago * DAY }));
  S.bodyweight = [{ d: isoOf(Date.now() - 10 * DAY), w: 72.5, t: w0.start - 10 * DAY }, { d: isoOf(Date.now() - 2 * DAY), w: 71.8, t: w0.start - 2 * DAY }];
  await pushState(raw, 'dad', S);
  await pushState(raw, 'mom', S);
  await pushState(raw, 'charlie', state);
  const routine = state.routines[0];

  // ---------- 誰能當教練（D23：管理員打開） ----------
  await step('D01 還不是教練：自己的教練頁', 'charlie', 'GET', '/api/trainer');
  await step('D02 還不是教練：發碼要擋', 'charlie', 'POST', '/api/trainer/codes', { maxUses: 2, days: 7 });
  await step('D03 不是管理員不能設教練', 'dad', 'POST', '/api/admin/user/trainer', { id: ids.dad, free: true });
  await step('D04 設不存在的人', 'charlie', 'POST', '/api/admin/user/trainer', { id: 'nobody', free: true });
  await step('D05 管理員把自己設成教練', 'charlie', 'POST', '/api/admin/user/trainer', { id: ids.charlie, free: true });
  await step('D06 管理員頁看得到教練身分', 'charlie', 'GET', `/api/admin/user?id=${ids.charlie}`);

  // ---------- 發碼 ----------
  const code = await step('D07 發一組可用兩次、7 天的碼', 'charlie', 'POST', '/api/trainer/codes', { maxUses: 2, days: 7 });
  const code2 = await step('D08 再發一組（等一下撤銷）', 'charlie', 'POST', '/api/trainer/codes', {});
  await step('D09 教練頁看得到兩組碼', 'charlie', 'GET', '/api/trainer');
  await step('D10 撤銷別人的碼要擋', 'dad', 'POST', '/api/trainer/codes/revoke', { id: code2.body.id });
  await step('D11 撤銷第二組', 'charlie', 'POST', '/api/trainer/codes/revoke', { id: code2.body.id });
  await step('D12 撤銷掉的碼不能用', 'dad', 'POST', '/api/sharing/code', { code: code2.body.code });

  // ---------- 家人連線 ----------
  const share0 = await step('D13 爸的分享頁（還沒連任何人）', 'dad', 'GET', '/api/sharing');
  const consent = { v: share0.body.consent.v, hash: share0.body.consent.hash };
  await step('D14 輸錯碼', 'dad', 'POST', '/api/sharing/code', { code: 'TR-AAAAA-BBBBB' });
  await step('D15 輸自己的碼', 'charlie', 'POST', '/api/sharing/code', { code: code.body.code });
  await step('D16 輸對的碼（小寫、沒有橫線也行）', 'dad', 'POST', '/api/sharing/code', { code: code.body.code.toLowerCase().replace(/-/g, '') });
  await step('D17 同意書版本不對要擋', 'dad', 'POST', '/api/sharing/connect', { code: code.body.code, consent: { v: 0, hash: 'x' }, scopes: share0.body.defaults });
  await step('D18 什麼都不分享要擋', 'dad', 'POST', '/api/sharing/connect', { code: code.body.code, consent, scopes: {} });
  const scopesDad = { metrics: 'view', workouts: 'view', plans: 'apply', bodyweight: 'suggest', measurements: 'off', photos: 'view', notes: 'off', nutrition: 'off', junk: 'apply' };
  const conn = await step('D19 爸連線（課表直接改、體重提建議）', 'dad', 'POST', '/api/sharing/connect', { code: code.body.code, consent, scopes: scopesDad, lang: 'zh-TW' });
  await step('D20 爸再連一次要擋', 'dad', 'POST', '/api/sharing/connect', { code: code.body.code, consent, scopes: scopesDad });
  await step('D21 媽按「先不要」', 'mom', 'POST', '/api/sharing/decline', { code: code.body.code });
  await step('D22 待接受時教練看不到爸', 'charlie', 'GET', `/api/trainer/member?id=${ids.dad}`);
  const tr = await step('D23 教練頁有一筆待接受', 'charlie', 'GET', '/api/trainer');
  await step('D24 接受別人的請求要擋', 'gf', 'POST', '/api/trainer/requests/answer', { id: conn.body.id, accept: true });
  await step('D25 教練接受爸', 'charlie', 'POST', '/api/trainer/requests/answer', { id: tr.body.requests[0]?.id, accept: true });
  await step('D26 同一筆不能再接受', 'charlie', 'POST', '/api/trainer/requests/answer', { id: conn.body.id, accept: true });
  const connMom = await step('D27 媽用同一組碼連線（第二次用）', 'mom', 'POST', '/api/sharing/connect', { code: code.body.code, consent, scopes: share0.body.defaults, lang: 'zh-TW' });
  await step('D28 碼用完了，女朋友不能用', 'gf', 'POST', '/api/sharing/code', { code: code.body.code });
  await step('D29 教練拒絕媽', 'charlie', 'POST', '/api/trainer/requests/answer', { id: connMom.body.id, accept: false });
  await step('D30 媽的分享頁（被拒絕的不列）', 'mom', 'GET', '/api/sharing');

  // ---------- 教練看進度 ----------
  await step('D31 家人列表', 'charlie', 'GET', `/api/trainer/members?today=${today}`);
  const det = await step('D32 爸的詳細', 'charlie', 'GET', `/api/trainer/member?id=${ids.dad}&today=${today}`);
  await step('D33 查陌生人（女朋友沒連線）回查無此人', 'charlie', 'GET', `/api/trainer/member?id=${ids.gf}`);
  await step('D34 女朋友不是教練，查爸也一樣', 'gf', 'GET', `/api/trainer/member?id=${ids.dad}`);
  await step('D35 照片 hash 格式不對', 'charlie', 'GET', `/api/trainer/member/photo?id=${ids.dad}&hash=xyz`);
  await step('D36 照片不存在', 'charlie', 'GET', `/api/trainer/member/photo?id=${ids.dad}&hash=${'a'.repeat(64)}`);
  await step('D37 爸看「教練看到的我」', 'dad', 'GET', `/api/sharing/preview?grant=${conn.body.id}&today=${today}`);

  // ---------- 教練改資料 ----------
  const newRoutine = { name: '教練排的腿日', ex: [{ id: '0043', sets: 4, reps: 8 }, { id: '0025', sets: 3, reps: 10 }] };
  await step('D38 不認得的操作要擋', 'charlie', 'POST', '/api/trainer/ops', { memberId: ids.dad, ops: [{ op: 'custom.put', exercise: {} }] });
  await step('D39a 修改不存在的課表要擋', 'charlie', 'POST', '/api/trainer/ops', { memberId: ids.dad, ops: [{ op: 'routine.put', id: 'nope', routine: newRoutine }] });
  const ap = await step('D39 直接改：新增一份課表＋週二排 Full Body B', 'charlie', 'POST', '/api/trainer/ops', { memberId: ids.dad, ops: [{ op: 'routine.put', routine: newRoutine }, { op: 'week.set', day: 2, ids: [state.routines[1].id] }] });
  await step('D40 量身體數據沒分享要擋', 'charlie', 'POST', '/api/trainer/ops', { memberId: ids.dad, ops: [{ op: 'measurement.put', d: today, values: { waist: 80 } }] });
  const sg = await step('D41 體重只能提建議：進爸的收件匣', 'charlie', 'POST', '/api/trainer/ops', { memberId: ids.dad, ops: [{ op: 'bodyweight.put', d: today, w: 71.2 }], message: '今天量的' });
  await step('D42 混在一起：課表直接改、體重建議、身體數據擋掉', 'charlie', 'POST', '/api/trainer/ops', { memberId: ids.dad, ops: [{ op: 'routine.put', id: routine.id, routine: { ...newRoutine, name: '改過的 Full Body A' } }, { op: 'bodyweight.put', d: isoOf(Date.now() - DAY), w: 71.5 }, { op: 'measurement.put', d: today, values: { waist: 80 } }] });
  await step('D43 留言在一次訓練上', 'charlie', 'POST', '/api/trainer/comment', { memberId: ids.dad, workoutId: 'wk0', text: '深蹲很穩！' });
  await step('D44 留言不存在的訓練', 'charlie', 'POST', '/api/trainer/comment', { memberId: ids.dad, workoutId: 'nope', text: 'x' });
  await step('D45 空白留言', 'charlie', 'POST', '/api/trainer/comment', { memberId: ids.dad, workoutId: 'wk0', text: '   ' });
  await step('D46 指派自己的課表給爸（直接）和女朋友（沒連線，跳過）', 'charlie', 'POST', '/api/trainer/assign', { memberIds: [ids.dad, ids.gf], routineId: routine.id, day: 4, message: '週四練這個' });
  await step('D47 指派不存在的課表', 'charlie', 'POST', '/api/trainer/assign', { memberIds: [ids.dad], routineId: 'nope' });
  await step('D48 改完後爸的詳細', 'charlie', 'GET', `/api/trainer/member?id=${ids.dad}&today=${today}`);
  await step('D49 爸的資料（被教練改過）', 'dad', 'GET', '/api/data');

  // ---------- 爸的收件匣 ----------
  const inbox = await step('D50 爸的收件匣', 'dad', 'GET', '/api/sharing/inbox');
  await step('D51 標成看過', 'dad', 'POST', '/api/sharing/inbox/seen', {});
  const items = inbox.body.items || [];
  const sug = items.filter(i => i.kind === 'suggest');
  const cmt = items.find(i => i.kind === 'comment');
  await step('D52 接受第一個體重建議', 'dad', 'POST', '/api/sharing/inbox/answer', { id: sug.find(i => i.id === sg.body.suggestionId)?.id, accept: true });
  await step('D53 拒絕另一個', 'dad', 'POST', '/api/sharing/inbox/answer', { id: sug.find(i => i.id !== sg.body.suggestionId)?.id, accept: false });
  await step('D54 已經回過的不能再回', 'dad', 'POST', '/api/sharing/inbox/answer', { id: sg.body.suggestionId, accept: true });
  await step('D55 留言按已讀', 'dad', 'POST', '/api/sharing/inbox/answer', { id: cmt?.id });
  await step('D56 不存在的項目', 'dad', 'POST', '/api/sharing/inbox/answer', { id: 'nope' });

  // ---------- 復原 ----------
  const inbox2 = await step('D57 收件匣（含可復原的修改）', 'dad', 'GET', '/api/sharing/inbox');
  await step('D58 復原不存在的', 'dad', 'POST', '/api/sharing/undo', { id: 'nope' });
  await step('D59 復原教練新增課表那次', 'dad', 'POST', '/api/sharing/undo', { id: ap.body.undoId });
  await step('D60 同一次不能復原兩次', 'dad', 'POST', '/api/sharing/undo', { id: ap.body.undoId });
  // 爸自己改了教練改過的課表之後再復原：要先問
  const mine = (await raw('dad', 'GET', '/api/data')).body;
  const st = mine.state || mine;
  const d42 = (inbox2.body.undo || []).find(u => (u.summary || []).some(x => x.name === '改過的 Full Body A'));
  if (st && Array.isArray(st.routines)) {
    const next = JSON.parse(JSON.stringify(st));
    const r = next.routines.find(x => String(x.id) === String(routine.id));
    if (r) { r.name = '爸自己改的名字'; r._ts = Date.now() + 5; r._f = { ...(r._f || {}), name: Date.now() + 5 }; }
    await pushState(raw, 'dad', next, st._rev);
  }
  await step('D61 爸後來自己改過：復原要先問', 'dad', 'POST', '/api/sharing/undo', { id: d42?.id });
  await step('D62 確定要復原', 'dad', 'POST', '/api/sharing/undo', { id: d42?.id, force: true });
  await step('D63 復原後爸的資料', 'dad', 'GET', '/api/data');

  // ---------- 改分享範圍、紀錄、匯出 ----------
  await step('D64 改分享範圍同意書不對要擋', 'dad', 'POST', '/api/sharing/update', { id: conn.body.id, consent: { v: 9, hash: 'x' }, scopes: scopesDad });
  await step('D65 改成課表只能看', 'dad', 'POST', '/api/sharing/update', { id: conn.body.id, consent, scopes: { ...scopesDad, plans: 'view' }, lang: 'zh-TW' });
  await step('D66 改完教練不能直接改課表', 'charlie', 'POST', '/api/trainer/ops', { memberId: ids.dad, ops: [{ op: 'routine.remove', id: state.routines[2].id }] });
  await step('D67 改別人的連線要擋', 'mom', 'POST', '/api/sharing/update', { id: conn.body.id, consent, scopes: scopesDad });
  await step('D68 爸的分享頁', 'dad', 'GET', '/api/sharing');
  await step('D69 爸的分享紀錄', 'dad', 'GET', '/api/sharing/log?limit=200');
  await step('D70 爸的紀錄分頁', 'dad', 'GET', '/api/sharing/log?limit=3');
  await step('D71 爸匯出分享資料', 'dad', 'GET', '/api/sharing/export');

  // ---------- 斷開 ----------
  await step('D72 斷開別人的連線要擋', 'mom', 'POST', '/api/sharing/disconnect', { id: conn.body.id });
  await step('D73 爸斷開', 'dad', 'POST', '/api/sharing/disconnect', { id: conn.body.id });
  await step('D74 斷開後教練查爸回「不再分享」', 'charlie', 'GET', `/api/trainer/member?id=${ids.dad}`);
  await step('D75 斷開後改資料也擋', 'charlie', 'POST', '/api/trainer/ops', { memberId: ids.dad, ops: [{ op: 'routine.remove', id: state.routines[2].id }] });
  await step('D76 再斷一次', 'dad', 'POST', '/api/sharing/disconnect', { id: conn.body.id });
  // 女朋友連上再由教練斷開；管理員拿掉教練身分後連線暫停
  const c3 = await raw('charlie', 'POST', '/api/trainer/codes', {});
  const cg = await step('D77 女朋友連線', 'gf', 'POST', '/api/sharing/connect', { code: c3.body.code, consent, scopes: share0.body.defaults, lang: 'zh-TW' });
  await raw('charlie', 'POST', '/api/trainer/requests/answer', { id: cg.body.id, accept: true });
  await step('D78 管理員拿掉自己的教練身分', 'charlie', 'POST', '/api/admin/user/trainer', { id: ids.charlie, free: false });
  await step('D79 女朋友的分享頁顯示暫停', 'gf', 'GET', '/api/sharing');
  await step('D80 暫停中教練看不到', 'charlie', 'GET', `/api/trainer/member?id=${ids.gf}`);
  await raw('charlie', 'POST', '/api/admin/user/trainer', { id: ids.charlie, free: true });
  await step('D81 恢復教練身分後列表又有女朋友', 'charlie', 'GET', `/api/trainer/members?today=${today}`);
  await step('D82 教練斷開女朋友', 'charlie', 'POST', '/api/trainer/disconnect', { id: cg.body.id });
  await step('D83 教練斷開不存在的', 'charlie', 'POST', '/api/trainer/disconnect', { id: cg.body.id });
  await step('D84 健身房離開不做（D22），原版回應留作參考', 'gf', 'POST', '/api/sharing/leave', { gymId: 'g_none' });

  // 刪帳號：當成員的資料全清、當教練的連線結束
  return { log, ids, keys, raw, jars };
}
