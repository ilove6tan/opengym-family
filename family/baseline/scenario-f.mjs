// 第 6 段劇本：AI 助理連接器（個人金鑰、金鑰讀寫資料、OAuth 授權、/mcp 的 16 個工具）
// 同一份劇本跑兩邊：對原版 v1.4.6（含 mcp 容器）錄標準答案（record-f.mjs），對改寫版逐步比對（worker/test/compare-f.mjs）
// 防什麼：金鑰和授權接口的回應、擋下的情況、AI 工具回答的內容、AI 寫入後的資料跟原版不一樣
// 抓不到什麼：真的 Claude 連不連得上（臨時站實測，A6）；用網址當 client_id 的註冊（CIMD，原版要連外網抓文件，劇本不跑，另外單元檢查）；
//            換卡重送的 60 秒寬限（要等一分鐘）；每分鐘 120 次的次數限制
//
// 前提：全新的資料庫、邀請制關、密碼登入關、教練功能開、MCP 開
import crypto from 'node:crypto';
import { FakePasskey } from '../worker/test/fake-passkey.mjs';

const DAY = 86400000;
const isoOf = t => new Date(t).toISOString().slice(0, 10);
const b64sha = v => crypto.createHash('sha256').update(v).digest('base64url');
const CLAUDE_CB = 'https://claude.ai/api/mcp/auth_callback';

export async function scenarioF({ base, rp, pushState, state }) {
  const log = [];
  const jars = {}, keys = {};

  async function raw(who, method, p, body, headers = {}, { form = false } = {}) {
    const h = { 'sec-fetch-site': 'same-origin', ...headers };
    if (body !== undefined && !h['content-type']) h['content-type'] = form ? 'application/x-www-form-urlencoded' : 'application/json';
    if (jars[who] && !headers.authorization) h.cookie = jars[who];
    const res = await fetch(base + p, { method, headers: h, redirect: 'manual', body: body === undefined ? undefined : form ? new URLSearchParams(body).toString() : typeof body === 'string' ? body : JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      if (pair.slice(i + 1)) jars[who] = pair; else delete jars[who];
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text ? { text: text.slice(0, 300) } : null; }
    const out = { status: res.status, body: data };
    const loc = res.headers.get('location');
    if (loc) out.location = loc;
    const www = res.headers.get('www-authenticate');
    if (www) out.www = www;
    return out;
  }
  const record = (label, who, method, p, r) => {
    log.push({ step: label, who, req: { method, path: p.replace(/([?&](id|client_id|code_challenge|state)=)[^&]+/g, '$1…') }, res: r });
    return r;
  };
  async function step(label, who, method, p, body, headers, opts) {
    return record(label, who, method, p, await raw(who, method, p, body, headers, opts));
  }
  async function register(who, name) {
    keys[who] = new FakePasskey(rp);
    const o = await raw(who, 'POST', '/api/register/options', { name });
    return raw(who, 'POST', '/api/register/verify', { cid: o.body.cid, credential: keys[who].register(o.body.options) });
  }
  const bearer = tok => ({ authorization: 'Bearer ' + tok });
  // MCP 一次呼叫（JSON-RPC）：回應的工具結果是 JSON 文字，記錄時拆開，比對才看得到裡面
  let rpcId = 0;
  async function mcp(label, tok, method, params, extra = {}) {
    const r = await raw('anon', 'POST', '/mcp', { jsonrpc: '2.0', id: ++rpcId, method, params }, { ...(tok ? bearer(tok) : {}), accept: 'application/json, text/event-stream', ...extra });
    const c = r.body?.result?.content?.[0];
    if (c?.type === 'text') { try { r.body.result.content[0] = { type: 'text', json: JSON.parse(c.text) }; } catch { /* 錯誤訊息是一般文字 */ } }
    return record(label, 'mcp', 'POST', `/mcp ${method}${params?.name ? ' ' + params.name : ''}`, r);
  }
  const call = (label, tok, name, args = {}) => mcp(label, tok, 'tools/call', { name, arguments: args });

  // ---------- 準備：爸有最近 4 次訓練、體重；Charlie 有課表 ----------
  const ids = {};
  ids.charlie = (await register('charlie', 'Charlie測試')).body.user.id;
  ids.dad = (await register('dad', '爸測試')).body.user.id;
  ids.mom = (await register('mom', '媽測試')).body.user.id;
  const S = JSON.parse(JSON.stringify(state));
  const w0 = S.workouts[0];
  S.workouts = [3, 5, 9, 12].map((ago, i) => ({ ...JSON.parse(JSON.stringify(w0)), id: 'wk' + i, d: isoOf(Date.now() - ago * DAY), start: w0.start - ago * DAY, end: w0.end - ago * DAY }));
  S.bodyweight = [{ d: isoOf(Date.now() - 10 * DAY), w: 72.5, t: w0.start - 10 * DAY }, { d: isoOf(Date.now() - 2 * DAY), w: 71.8, t: w0.start - 2 * DAY }];
  S.dayNotes = { [isoOf(Date.now() - 3 * DAY)]: '膝蓋有點緊' };
  await pushState(raw, 'dad', S);
  await pushState(raw, 'charlie', state);
  const routineId = state.routines[0].id;

  // ---------- 個人金鑰（設定頁） ----------
  await step('F01 沒登入看金鑰', 'anon', 'GET', '/api/tokens');
  await step('F02 金鑰清單（空的）', 'dad', 'GET', '/api/tokens');
  await step('F03 什麼都沒勾', 'dad', 'POST', '/api/tokens', { name: 'x', scopes: { workouts: 'off' } });
  await step('F04 天數不對', 'dad', 'POST', '/api/tokens', { name: 'x', scopes: { workouts: 'view' }, days: 5 });
  const made = await step('F05 爸做一張：看訓練、改課表、看筆記（筆記要改也只給看）', 'dad', 'POST', '/api/tokens', { name: '規劃程式‮', scopes: { workouts: 'view', plans: 'apply', notes: 'apply', bogus: 'apply' }, days: 30 });
  const T1 = made.body.token;
  await step('F06 金鑰清單（有一張）', 'dad', 'GET', '/api/tokens');

  // ---------- 金鑰讀寫資料 ----------
  await step('F07 沒帶金鑰', 'anon', 'GET', '/api/token/me');
  await step('F08 金鑰是亂打的', 'anon', 'GET', '/api/token/me', undefined, bearer('ogt_' + 'A'.repeat(43)));
  await step('F09 金鑰：是誰、能做什麼', 'anon', 'GET', '/api/token/me', undefined, bearer(T1));
  const d1 = await step('F10 金鑰讀資料：只有勾的那幾類（沒有體重、照片）', 'anon', 'GET', '/api/token/data', undefined, bearer(T1));
  await step('F11 金鑰讀版本', 'anon', 'GET', '/api/token/data/rev', undefined, bearer(T1));
  await step('F12 金鑰不能當登入用', 'anon', 'GET', '/api/data', undefined, bearer(T1));
  await step('F13 寫入沒帶版本', 'anon', 'PUT', '/api/token/data', { state: d1.body.state }, bearer(T1));
  await step('F14 寫入版本舊了', 'anon', 'PUT', '/api/token/data', { state: d1.body.state, baseRev: d1.body.rev - 1 }, bearer(T1));
  await step('F15 寫入沒改東西', 'anon', 'PUT', '/api/token/data', { state: d1.body.state, baseRev: d1.body.rev }, bearer(T1));
  await step('F16 改了只能看的訓練紀錄：擋', 'anon', 'PUT', '/api/token/data', { state: { ...d1.body.state, workouts: d1.body.state.workouts.slice(1) }, baseRev: d1.body.rev }, bearer(T1));
  await step('F17 寫了看不到的體重：擋', 'anon', 'PUT', '/api/token/data', { state: { ...d1.body.state, bodyweight: [] }, baseRev: d1.body.rev }, bearer(T1));
  const S2 = JSON.parse(JSON.stringify(d1.body.state));
  S2.routines = [...S2.routines, { ...JSON.parse(JSON.stringify(S2.routines[0])), id: 'rt_token1', name: '金鑰加的課表' }];
  await step('F18 加一份課表', 'anon', 'PUT', '/api/token/data', { state: S2, baseRev: d1.body.rev }, bearer(T1));
  await step('F19 爸的手機讀到的資料', 'dad', 'GET', '/api/data');

  // ---------- /mcp：櫃台 ----------
  await mcp('F20 沒帶金鑰', null, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  await mcp('F21 金鑰是亂打的', 'ogt_' + 'B'.repeat(43), 'tools/list', {});
  record('F22 不是 POST', 'mcp', 'GET', '/mcp', await raw('anon', 'GET', '/mcp', undefined, { ...bearer(T1), accept: 'application/json, text/event-stream' }));
  await mcp('F23 從別的網頁來（瀏覽器帶 Origin）', T1, 'tools/list', {}, { origin: 'https://evil.example' });
  await mcp('F24 開始連線', T1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  await mcp('F25 工具清單（只有勾的那幾類能用的）', T1, 'tools/list', {});
  await call('F26 課表清單', T1, 'list_routines');
  await call('F27 單一課表', T1, 'get_routine', { routine_id: routineId });
  await call('F28 沒這份課表', T1, 'get_routine', { routine_id: 'nope' });
  await call('F29 週計畫', T1, 'get_week_plan');
  await call('F30 訓練清單', T1, 'list_workouts', { limit: 3 });
  await call('F31 最近一次訓練', T1, 'get_workout');
  await call('F32 指定一次訓練', T1, 'get_workout', { workout_id: 'wk2' });
  await call('F33 估最大重量', T1, 'estimate_1rm');
  await call('F34 估最大重量（指定動作、公式）', T1, 'estimate_1rm', { exercise_id: w0.entries[0].id, formula: 'brzycki' });
  await call('F35 肌群平衡（全部）', T1, 'muscle_balance', { period: 'all' });
  await call('F36 預覽下次練什麼', T1, 'preview_session', { routine_id: routineId });
  await call('F37 輪替課表', T1, 'get_programme');
  await call('F38 搜尋動作', T1, 'search_exercises', { query: 'squat', limit: 5 });
  await call('F39 搜尋動作（只看部位）', T1, 'search_exercises', { body_part: 'chest', limit: 3 });
  await call('F40 看體重：這張沒勾', T1, 'get_bodyweight');
  await call('F41 記訓練：這張只能看', T1, 'log_workout', { exercises: [{ exercise: 'squat', sets: [{ reps: 5, weight: 60 }] }] });
  // 寫課表
  const ex = [{ exercise: 'barbell squat', sets: 3, reps: 5, weight: 60 }, { exercise: 'bench press', sets: 3, reps: 8, rest_sec: 120 }];
  await call('F42 建課表：先預覽', T1, 'create_routine', { name: 'AI 排的腿日', exercises: ex, weekdays: ['monday', 'thursday'], dry_run: true });
  const cr = await call('F43 建課表：存', T1, 'create_routine', { name: 'AI 排的腿日', exercises: ex, weekdays: ['monday', 'thursday'] });
  const newId = cr.body?.result?.content?.[0]?.json?.routine?.id;
  await call('F44 建課表：動作名打錯', T1, 'create_routine', { name: '錯的', exercises: [{ exercise: 'zzzz qqq' }] });
  const lr = await call('F45 課表清單（看版本號）', T1, 'list_routines');
  const rev = lr.body?.result?.content?.[0]?.json?.revision;
  await call('F46 改課表：版本號舊了', T1, 'update_routine', { routine_id: newId, name: '新名字', expected_revision: rev - 1 });
  await call('F47 改課表：加一個動作', T1, 'update_routine', { routine_id: newId, add_exercises: [{ exercise: 'deadlift', sets: 2, reps: 5 }], expected_revision: rev });
  const lr2 = await call('F48 課表清單', T1, 'list_routines');
  const rev2 = lr2.body?.result?.content?.[0]?.json?.revision;
  await call('F49 刪課表：先預覽', T1, 'delete_routine', { routine_id: 'rt_token1', confirm: true, expected_revision: rev2, dry_run: true });
  await call('F50 刪課表', T1, 'delete_routine', { routine_id: 'rt_token1', confirm: true, expected_revision: rev2 });
  await step('F51 爸的手機讀到的資料（AI 改過課表）', 'dad', 'GET', '/api/data');

  // 第二張：記訓練、看體重和圍度
  const made2 = await step('F52 爸做第二張：記訓練、看體重和圍度、永久', 'dad', 'POST', '/api/tokens', { name: '記錄用', scopes: { workouts: 'apply', bodyweight: 'view', measurements: 'view' }, days: 0 });
  const T2 = made2.body.token;
  await mcp('F53 第二張的工具清單', T2, 'tools/list', {});
  await call('F54 體重', T2, 'get_bodyweight');
  await call('F55 圍度（沒有資料）', T2, 'get_measurements');
  const today = isoOf(Date.now());
  const logArgs = { date: isoOf(Date.now() - DAY), start: '19:30', duration_min: 50, name: '手臂', exercises: [{ exercise: 'dumbbell curl', sets: [{ reps: 12, weight: 12 }, { reps: 10, weight: 12, failure: true }] }, { exercise: 'plank', sets: [{ seconds: 60 }] }] };
  await call('F56 記訓練：先預覽', T2, 'log_workout', { ...logArgs, dry_run: true });
  await call('F57 記訓練：存', T2, 'log_workout', logArgs);
  await call('F58 記訓練：同一筆再送一次（不會記兩次）', T2, 'log_workout', logArgs);
  await call('F59 記訓練：日期在未來', T2, 'log_workout', { ...logArgs, date: isoOf(Date.now() + 3 * DAY) });
  await call('F60 記訓練：沒有的動作', T2, 'log_workout', { exercises: [{ exercise: 'zzzz qqq', sets: [{ reps: 5 }] }] });
  await call('F61 訓練清單（有剛記的）', T2, 'list_workouts', { limit: 2 });
  await step('F62 爸的手機讀到的資料（AI 記了訓練）', 'dad', 'GET', '/api/data');
  void today;

  // ---------- OAuth：Claude 怎麼連 ----------
  await step('F63 授權伺服器說明', 'anon', 'GET', '/.well-known/oauth-authorization-server');
  await step('F64 同一份（OpenID 的名字）', 'anon', 'GET', '/.well-known/openid-configuration');
  await step('F65 資源說明', 'anon', 'GET', '/.well-known/oauth-protected-resource');
  await step('F66 資源說明（/mcp）', 'anon', 'GET', '/.well-known/oauth-protected-resource/mcp');
  await step('F67 註冊：回跳網址不是 https', 'anon', 'POST', '/api/oauth/register', { redirect_uris: ['http://claude.ai/cb'] });
  await step('F68 註冊：沒給回跳網址', 'anon', 'POST', '/api/oauth/register', { client_name: 'x' });
  const reg = await step('F69 註冊 Claude', 'anon', 'POST', '/api/oauth/register', { client_name: 'Claude', redirect_uris: [CLAUDE_CB], grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'client_secret_post' });
  const cid = reg.body.client_id;
  const verifier = crypto.randomBytes(40).toString('base64url');
  const q = (extra = {}) => '/api/oauth/authorize?' + new URLSearchParams({ response_type: 'code', client_id: cid, redirect_uri: CLAUDE_CB, code_challenge: b64sha(verifier), code_challenge_method: 'S256', state: 'st-1', scope: 'workouts:view plans:apply offline_access', resource: base + '/mcp', ...extra }).toString();
  await step('F70 授權：不認識的 client', 'anon', 'GET', q({ client_id: 'ogc_nope' }));
  await step('F71 授權：回跳網址不對', 'anon', 'GET', q({ redirect_uri: 'https://evil.example/cb' }));
  await step('F72 授權：沒有 PKCE', 'anon', 'GET', q({ code_challenge_method: 'plain' }));
  await step('F73 授權：resource 不是這裡', 'anon', 'GET', q({ resource: 'https://other.example/mcp' }));
  await step('F74 授權：response_type 不對', 'anon', 'GET', q({ response_type: 'token' }));
  const idOf = r => decodeURIComponent((r.location || '').split('#/connect/')[1] || '');
  const a1 = await step('F75 授權：轉到同意頁', 'anon', 'GET', q());
  const req1 = idOf(a1);
  await step('F76 同意頁資料：沒登入', 'anon', 'GET', '/api/oauth/request?id=' + req1);
  await step('F77 同意頁資料：沒這個請求', 'mom', 'GET', '/api/oauth/request?id=nope');
  await step('F78 同意頁資料', 'mom', 'GET', '/api/oauth/request?id=' + req1);
  await step('F79 按同意：沒登入', 'anon', 'POST', '/api/oauth/approve', { id: req1, scopes: { workouts: 'view' }, days: 30 });
  const ap1 = await step('F80 媽按同意（看訓練、改課表、30 天）', 'mom', 'POST', '/api/oauth/approve', { id: req1, scopes: { workouts: 'view', plans: 'apply' }, days: 30 });
  await step('F81 同一個請求再按一次', 'mom', 'POST', '/api/oauth/approve', { id: req1, scopes: { workouts: 'view' }, days: 30 });
  const code1 = new URL(ap1.body.redirect).searchParams.get('code');
  await step('F82 換卡：驗證碼不對', 'anon', 'POST', '/api/oauth/token', { grant_type: 'authorization_code', code: code1, redirect_uri: CLAUDE_CB, client_id: cid, code_verifier: crypto.randomBytes(40).toString('base64url') }, {}, { form: true });
  await step('F83 換卡：同一張代碼用第二次', 'anon', 'POST', '/api/oauth/token', { grant_type: 'authorization_code', code: code1, redirect_uri: CLAUDE_CB, client_id: cid, code_verifier: verifier }, {}, { form: true });
  const a2 = await raw('anon', 'GET', q());
  const ap2 = await raw('mom', 'POST', '/api/oauth/approve', { id: idOf(a2), scopes: { workouts: 'view', plans: 'apply' }, days: 30 });
  const code2 = new URL(ap2.body.redirect).searchParams.get('code');
  await step('F84 換卡：別的 client', 'anon', 'POST', '/api/oauth/token', { grant_type: 'authorization_code', code: code2, redirect_uri: CLAUDE_CB, client_id: 'ogc_other', code_verifier: verifier }, {}, { form: true });
  const a3 = await raw('anon', 'GET', q());
  const ap3 = await raw('mom', 'POST', '/api/oauth/approve', { id: idOf(a3), scopes: { workouts: 'view', plans: 'apply' }, days: 30 });
  const code3 = new URL(ap3.body.redirect).searchParams.get('code');
  // Claude 送 JSON、client_id 放在 Basic 表頭：原版兩種都收
  const tk = await step('F85 換卡（client_id 放 Basic 表頭）', 'anon', 'POST', '/api/oauth/token', 'grant_type=authorization_code&code=' + code3 + '&redirect_uri=' + encodeURIComponent(CLAUDE_CB) + '&code_verifier=' + verifier, { 'content-type': 'application/x-www-form-urlencoded', authorization: 'Basic ' + Buffer.from(cid + ':').toString('base64') });
  const A1 = tk.body.access_token, R1 = tk.body.refresh_token;
  await mcp('F86 用 Claude 的卡：工具清單', A1, 'tools/list', {});
  await call('F87 用 Claude 的卡：媽的課表清單（沒有資料）', A1, 'list_routines');
  await step('F88 換新卡：refresh token 不對', 'anon', 'POST', '/api/oauth/token', { grant_type: 'refresh_token', refresh_token: 'ogr_' + 'C'.repeat(43) }, {}, { form: true });
  const rf = await step('F89 換新卡', 'anon', 'POST', '/api/oauth/token', { grant_type: 'refresh_token', refresh_token: R1, client_id: cid }, {}, { form: true });
  await step('F90 舊卡不能用了', 'anon', 'GET', '/api/token/me', undefined, bearer(A1));
  await step('F91 新卡可以', 'anon', 'GET', '/api/token/me', undefined, bearer(rf.body.access_token));
  await step('F92 不支援的換卡方式', 'anon', 'POST', '/api/oauth/token', { grant_type: 'password' }, {}, { form: true });
  await step('F93 媽的金鑰清單（看得到是 Claude 連的）', 'mom', 'GET', '/api/tokens');
  const a4 = await raw('anon', 'GET', q({ state: 'st-4' }));
  await step('F94 媽按拒絕', 'mom', 'POST', '/api/oauth/deny', { id: idOf(a4) });
  await step('F95 收回：用 refresh token', 'anon', 'POST', '/api/oauth/revoke', { token: rf.body.refresh_token }, {}, { form: true });
  await step('F96 收回後卡不能用', 'anon', 'GET', '/api/token/me', undefined, bearer(rf.body.access_token));
  await step('F97 收回不存在的：一樣回 200', 'anon', 'POST', '/api/oauth/revoke', { token: 'whatever' }, {}, { form: true });
  await step('F98 媽的金鑰清單（收回了）', 'mom', 'GET', '/api/tokens');

  // ---------- 收回、登出所有裝置、停用 ----------
  await step('F99 爸收回第一張', 'dad', 'POST', '/api/tokens/revoke', { id: made.body.id });
  await step('F100 第一張不能用了', 'anon', 'GET', '/api/token/me', undefined, bearer(T1));
  await step('F101 第二張還可以', 'anon', 'GET', '/api/token/me', undefined, bearer(T2));
  await step('F102 爸登出所有裝置', 'dad', 'POST', '/api/logout/all', {});
  await step('F103 第二張也不能用了', 'anon', 'GET', '/api/token/me', undefined, bearer(T2));
  await mcp('F104 /mcp 也不收', T2, 'tools/list', {});
  const m5 = await raw('mom', 'POST', '/api/tokens', { name: '媽的', scopes: { workouts: 'view' } });
  await step('F105 停用媽', 'charlie', 'POST', '/api/admin/user/disable', { id: ids.mom, disabled: true });
  await step('F106 停用的人金鑰不能用', 'anon', 'GET', '/api/token/me', undefined, bearer(m5.body.token));
  await step('F107 恢復媽', 'charlie', 'POST', '/api/admin/user/disable', { id: ids.mom, disabled: false });
  await step('F108 恢復後金鑰還可以（原版沒換簽章版本）', 'anon', 'GET', '/api/token/me', undefined, bearer(m5.body.token));
  await step('F109 全部收回', 'mom', 'POST', '/api/tokens/revoke', {});

  return { log, ids, keys, raw, jars };
}
