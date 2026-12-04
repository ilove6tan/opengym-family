// 同時送出的檢查（第 3 段第二個 AI 挑錯找到的「檢查完、寫入前」空檔）
// 做法：在 Node 裡直接呼叫同一份 Worker 程式，資料庫換成記憶體 SQLite；
//       在程式「要寫入的那一刻」先插進另一個人的動作（例如所有裝置登出），看寫入有沒有被擋下
//       本機同時送兩個請求很難剛好撞在那幾毫秒，這樣每次都撞得到
// 防什麼：登出、停用、發找回碼之後還留下新的 Face ID 或換機碼；管理員被刪光；Face ID 名字被蓋掉；
//         刪 Face ID 沒刪成卻作廢了換機碼；找回碼刪了舊 Face ID 卻沒加新的
// 抓不到什麼：Cloudflare 上 D1 的實際行為（D1 一次只跑一批，跟這裡的 SQLite 交易相同）
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../src/index.js';
import { FakePasskey } from './fake-passkey.mjs';
import { docToRows, diffRows } from '../../shared/sync-rows.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let sqlite;
// 寫入前插隊：下一個寫入句子符合 match 時，先跑 then（只跑一次）
let cut = null;
const cutIfDue = sqls => {
  if (cut && sqls.some(s => cut.match.test(s))) { const f = cut.then; cut = null; f(); }
};
class Stmt {
  constructor(sql, args = []) { this.sql = sql; this.args = args; }
  bind(...a) { return new Stmt(this.sql, a); }
  async first() { return sqlite.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: sqlite.prepare(this.sql).all(...this.args) }; }
  async run() { cutIfDue([this.sql]); return this._run(); }
  _run() {
    const st = sqlite.prepare(this.sql);
    if (st.columns().length) return { results: st.all(...this.args), meta: { changes: 0 } };
    const r = st.run(...this.args); return { meta: { changes: Number(r.changes) } };
  }
}
const DB = {
  prepare: sql => new Stmt(sql),
  async batch(stmts) {
    cutIfDue(stmts.map(s => s.sql));
    sqlite.exec('BEGIN');
    try { const out = stmts.map(s => s._run()); sqlite.exec('COMMIT'); return out; }
    catch (e) { sqlite.exec('ROLLBACK'); throw e; }
  },
};
const ORIGIN = 'http://localhost:8787';
const env = { DB, ORIGIN, RP_ID: 'localhost', INVITE_ONLY: '0', FIRST_USER_ADMIN: '1', ALLOW_GUEST: '0', DEFAULT_LANG: 'zh-TW', TRAINERS: 'on', SESSION_SECRET: 'x'.repeat(64) };

let jar, keys, ipN;
function fresh() {
  sqlite = new DatabaseSync(':memory:');
  for (const f of fs.readdirSync(path.join(HERE, '../migrations')).sort()) sqlite.exec(fs.readFileSync(path.join(HERE, '../migrations', f), 'utf8'));
  jar = {}; keys = {}; ipN = 0; cut = null;
}
async function call(who, method, p, body) {
  const h = { 'sec-fetch-site': 'same-origin', 'cf-connecting-ip': '10.2.' + Math.floor(ipN / 200) + '.' + (ipN++ % 200) };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (jar[who]) h.cookie = jar[who];
  const res = await worker.fetch(new Request(ORIGIN + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  let data = null; try { data = await res.json(); } catch {}
  for (const c of res.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); if (k === 'gymsid') jar[who] = v ? `gymsid=${v}` : undefined; }
  return { status: res.status, body: data };
}
async function reg(who, name) {
  keys[who] = new FakePasskey({ rpId: 'localhost', origin: ORIGIN });
  const o = await call(who, 'POST', '/api/register/options', { name });
  const v = await call(who, 'POST', '/api/register/verify', { cid: o.body.cid, credential: keys[who].register(o.body.options) });
  if (v.status !== 200) throw new Error('註冊失敗 ' + JSON.stringify(v.body));
  return v.body.user.id;
}
const proof = async who => { const o = await call(who, 'POST', '/api/login/options', {}); return { cid: o.body.cid, credential: keys[who].login(o.body.options) }; };
const one = (q, ...a) => sqlite.prepare(q).get(...a);
const bumpSv = uid => sqlite.prepare("UPDATE users SET data = json_set(data, '$.sv', COALESCE(json_extract(data, '$.sv'), 0) + 1) WHERE id = ?").run(uid);

const results = [];
const check = (label, ok, detail = '') => { results.push({ label, ok }); console.log(`${ok ? '通過' : '失敗'}  ${label}${detail ? '：' + detail : ''}`); };

// 1. 管理員 A 刪自己，寫入前另一個管理員 B 剛刪掉自己 → A 要被擋，至少留一個管理員
fresh();
{
  const a = await reg('a', 'A'); const b = await reg('b', 'B'); await reg('c', 'C');
  await call('a', 'POST', '/api/admin/user/role', { id: b, admin: true });
  cut = { match: /DELETE FROM users/, then: () => { for (const t of ['passkeys', 'device_links', 'doc_rows', 'docs']) sqlite.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(b); sqlite.prepare('DELETE FROM users WHERE id = ?').run(b); } };
  const r = await call('a', 'POST', '/api/account/delete', { name: 'A', ...await proof('a') });
  const admins = one('SELECT COUNT(*) AS n FROM users WHERE admin = 1').n;
  check('1 兩個管理員同時刪自己，後到的被擋、還有管理員', r.status === 409 && admins === 1, `狀態碼 ${r.status}，剩 ${admins} 個管理員`);
  check('1 被擋的那個人資料都還在', one('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?', a).n === 1);
  void a;
}
// 2. 擁有者拿掉 B 的管理員，寫入前擁有者在另一個分頁刪了自己 → 不能變成沒有管理員
fresh();
{
  const o = await reg('o', 'O'); const b = await reg('b', 'B'); await reg('c', 'C');
  await call('o', 'POST', '/api/admin/user/role', { id: b, admin: true });
  cut = { match: /UPDATE users SET admin/, then: () => { sqlite.prepare('DELETE FROM passkeys WHERE user_id = ?').run(o); sqlite.prepare('DELETE FROM users WHERE id = ?').run(o); } };
  const r = await call('o', 'POST', '/api/admin/user/role', { id: b, admin: false });
  const admins = one('SELECT COUNT(*) AS n FROM users WHERE admin = 1').n;
  check('2 拿掉管理員和擁有者刪自己同時，還有管理員', admins === 1, `狀態碼 ${r.status}，剩 ${admins} 個管理員`);
}
// 3. 產生換機碼，寫入前按了「所有裝置登出」 → 不能留下新的換機碼
fresh();
{
  const a = await reg('a', 'A');
  cut = { match: /INSERT INTO device_links/, then: () => { bumpSv(a); sqlite.prepare('DELETE FROM device_links WHERE user_id = ?').run(a); } };
  const r = await call('a', 'POST', '/api/account/device-link', await proof('a'));
  const left = one('SELECT COUNT(*) AS n FROM device_links WHERE user_id = ?', a).n;
  check('3 產生換機碼和所有裝置登出同時，登出後沒有留下碼', r.status === 401 && left === 0, `狀態碼 ${r.status}，剩 ${left} 張碼`);
}
// 4. 產生換機碼，寫入前管理員剛發了找回碼 → 找回碼不能被刪掉、也不能多出換機碼
fresh();
{
  await reg('o', 'O'); const a = await reg('a', 'A');
  cut = { match: /INSERT INTO device_links/, then: () => { bumpSv(a); sqlite.prepare("INSERT INTO device_links (h, user_id, exp, data) VALUES ('REC', ?, ?, '{\"kind\":\"recovery\"}')").run(a, Date.now() + 86400000); } };
  const r = await call('a', 'POST', '/api/account/device-link', await proof('a'));
  const rec = one("SELECT COUNT(*) AS n FROM device_links WHERE h = 'REC'").n;
  const all = one('SELECT COUNT(*) AS n FROM device_links WHERE user_id = ?', a).n;
  check('4 產生換機碼和管理員發找回碼同時，找回碼還在、沒有多出換機碼', r.status === 401 && rec === 1 && all === 1, `狀態碼 ${r.status}，找回碼 ${rec}，共 ${all} 張`);
}
// 5. 加 Face ID 最後一步，寫入前按了「所有裝置登出」 → 不能加進去
fresh();
{
  const a = await reg('a', 'A');
  const add = await call('a', 'POST', '/api/account/passkeys/options', await proof('a'));
  const ipad = new FakePasskey({ rpId: 'localhost', origin: ORIGIN });
  cut = { match: /INSERT INTO passkeys/, then: () => bumpSv(a) };
  const r = await call('a', 'POST', '/api/account/passkeys/verify', { cid: add.body.cid, credential: ipad.register(add.body.options), name: 'iPad' });
  const n = one('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?', a).n;
  check('5 加 Face ID 和所有裝置登出同時，新的那支沒加進去', r.status === 401 && n === 1, `狀態碼 ${r.status}，共 ${n} 支`);
}
// 6. 用 Face ID 確認身分時，同時另一個請求改了這支的名字 → 名字不能被蓋回去
fresh();
{
  const a = await reg('a', 'A');
  const id = keys.a.id;
  cut = { match: /UPDATE passkeys SET last_used/, then: () => sqlite.prepare("UPDATE passkeys SET data = json_set(data, '$.name', '新名字') WHERE id = ?").run(id) };
  await call('a', 'POST', '/api/account/device-link', await proof('a'));
  const name = one("SELECT json_extract(data, '$.name') AS v FROM passkeys WHERE id = ?", id).v;
  check('6 確認身分和改名同時，名字沒被蓋掉', name === '新名字', `名字是 ${name}`);
}
// 7. 刪一支 Face ID，寫入前另一支剛被刪（這支變成最後一支）→ 刪不成，換機碼也不能被作廢
fresh();
{
  const a = await reg('a', 'A');
  const add = await call('a', 'POST', '/api/account/passkeys/options', await proof('a'));
  const ipad = new FakePasskey({ rpId: 'localhost', origin: ORIGIN });
  await call('a', 'POST', '/api/account/passkeys/verify', { cid: add.body.cid, credential: ipad.register(add.body.options) });
  const link = await call('a', 'POST', '/api/account/device-link', await proof('a'));
  cut = { match: /DELETE FROM passkeys/, then: () => sqlite.prepare('DELETE FROM passkeys WHERE id = ?').run(keys.a.id) };
  const r = await call('a', 'DELETE', '/api/account/passkeys?id=' + encodeURIComponent(ipad.id), await proof('a'));
  const links = one('SELECT COUNT(*) AS n FROM device_links WHERE user_id = ?', a).n;
  check('7 刪 Face ID 沒刪成時，換機碼還在', link.status === 200 && r.status === 409 && links === 1, `狀態碼 ${r.status}，換機碼 ${links} 張`);
}
// 8. Face ID 滿 20 支的人用找回碼，寫入前帳號剛被停用 → 不能刪了舊的、新的卻沒加
fresh();
{
  const o = await reg('o', 'O'); const a = await reg('a', 'A');
  for (let i = 1; i < 20; i++) sqlite.prepare("INSERT INTO passkeys (id, user_id, created, last_used, data) VALUES (?, ?, '2026-01-01T00:00:00.000Z', NULL, '{\"publicKey\":\"x\",\"counter\":0}')").run('old' + i, a);
  const rec = await call('o', 'POST', '/api/admin/user/recovery', { id: a });
  const lo = await call('new', 'POST', '/api/device-link/options', { code: rec.body.code });
  const phone = new FakePasskey({ rpId: 'localhost', origin: ORIGIN });
  cut = { match: /INSERT INTO passkeys/, then: () => sqlite.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(a) };
  const v = await call('new', 'POST', '/api/device-link/verify', { code: rec.body.code, cid: lo.body.cid, credential: phone.register(lo.body.options) });
  const n = one('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?', a).n;
  check('8 找回碼讓位和停用同時，舊的 Face ID 沒被白刪', lo.body?.recovery === true && v.status === 400 && n === 20, `狀態碼 ${v.status}，共 ${n} 支`);
  void o;
}
// 9. 一般管理員幫家人發找回碼，寫入前那個家人剛被擁有者升成管理員 → 不發
fresh();
{
  await reg('o', 'O'); const m = await reg('m', 'M'); const u = await reg('u', 'U');
  await call('o', 'POST', '/api/admin/user/role', { id: m, admin: true });
  cut = { match: /INSERT INTO device_links/, then: () => sqlite.prepare('UPDATE users SET admin = 1 WHERE id = ?').run(u) };
  const r = await call('m', 'POST', '/api/admin/user/recovery', { id: u });
  const links = one('SELECT COUNT(*) AS n FROM device_links WHERE user_id = ?', u).n;
  check('9 發找回碼和對方被升成管理員同時，不發碼', r.status === 409 && links === 0, `狀態碼 ${r.status}，${links} 張碼`);
}

// ---------- 第 4 段（第二個 AI 挑錯 2026-12-04）：教練建議、教練改資料 ----------
// 準備：c 當教練，d 連線（課表直接改、體重只能提建議），d 收件匣有一則體重建議
async function coachSetup() {
  fresh();
  const c = await reg('c', 'C'); const d = await reg('d', 'D');
  const fixture = JSON.parse(fs.readFileSync(path.join(HERE, '../../baseline/fixtures/charlie_after_first_workout.json'), 'utf8')).state;
  await call('d', 'PUT', '/api/data', { baseRev: 0, stamped: true, ...diffRows({ keys: [], rows: new Map() }, docToRows(fixture)) });
  await call('c', 'POST', '/api/admin/user/trainer', { id: c, free: true });
  const code = (await call('c', 'POST', '/api/trainer/codes', {})).body.code;
  const sh = (await call('d', 'GET', '/api/sharing')).body;
  const cn = await call('d', 'POST', '/api/sharing/connect', { code, consent: { v: sh.consent.v, hash: sh.consent.hash }, scopes: { ...sh.defaults, bodyweight: 'suggest' } });
  await call('c', 'POST', '/api/trainer/requests/answer', { id: cn.body.id, accept: true });
  const sg = await call('c', 'POST', '/api/trainer/ops', { memberId: d, ops: [{ op: 'bodyweight.put', d: '2026-12-01', w: 70.1 }] });
  return { c, d, sid: sg.body.suggestionId };
}
const bwCount = d => (one("SELECT COUNT(*) AS n FROM doc_rows WHERE user_id = ? AND p = 'bodyweight' AND gone = 0 AND data LIKE '%70.1%'", d).n);
const statusOf = (d, id) => one("SELECT json_extract(data, '$.status') AS s FROM share_inbox WHERE member_id = ? AND json_extract(data, '$.id') = ?", d, id)?.s;
// 10. 家人按接受，套用前另一支手機已經接受了同一則 → 這邊不能再套用一次
{
  const { d, sid } = await coachSetup();
  cut = { match: /json_extract\(data, '\$\.id'\) = \?2 AND json_extract\(data, '\$\.status'\) = 'open'/, then: () => sqlite.prepare("UPDATE share_inbox SET data = json_set(data, '$.status', 'accepted') WHERE json_extract(data, '$.id') = ?").run(sid) };
  const r = await call('d', 'POST', '/api/sharing/inbox/answer', { id: sid, accept: true });
  const n = bwCount(d), undos = one('SELECT COUNT(*) AS n FROM share_undo WHERE member_id = ?', d).n;
  check('10 兩支手機同時接受同一則建議，只套用一次', r.status === 410 && n === 0 && undos === 0, `狀態碼 ${r.status}，體重 ${n} 筆，復原紀錄 ${undos} 筆`);
}
// 11. 「標成看過」讀到還開著、寫回前那則已被接受 → 不能把狀態蓋回開著
{
  const { d, sid } = await coachSetup();
  cut = { match: /WHERE seq = \?1 AND json_extract\(data, '\$\.status'\) IS \?2/, then: () => sqlite.prepare("UPDATE share_inbox SET data = json_set(data, '$.status', 'accepted') WHERE json_extract(data, '$.id') = ?").run(sid) };
  await call('d', 'POST', '/api/sharing/inbox/seen', {});
  const st = statusOf(d, sid);
  check('11 標成看過和接受同時，狀態還是已接受', st === 'accepted', `狀態 ${st}`);
}
// 12. 教練直接改課表，寫入那一批失敗（可復原紀錄寫不進去）→ 家人資料也不能被改
{
  const { c, d } = await coachSetup();
  const rev0 = one('SELECT rev FROM docs WHERE user_id = ?', d).rev;
  cut = { match: /INSERT INTO share_undo/, then: () => sqlite.exec('DROP TABLE share_undo') };
  let r; try { r = await call('c', 'POST', '/api/trainer/ops', { memberId: d, ops: [{ op: 'routine.put', routine: { name: '新課表', ex: [{ id: '0043', sets: 3, reps: 8 }] } }] }); } catch (e) { r = { status: 'thrown' }; }
  const rev1 = one('SELECT rev FROM docs WHERE user_id = ?', d).rev;
  const added = one("SELECT COUNT(*) AS n FROM doc_rows WHERE user_id = ? AND data LIKE '%新課表%'", d).n;
  check('12 教練改課表時紀錄寫不進去，家人資料也沒被改', rev1 === rev0 && added === 0, `狀態 ${r.status}，版本 ${rev0}→${rev1}，新課表 ${added} 列`);
}

const bad = results.filter(r => !r.ok);
console.log(`\n同時送出檢查共 ${results.length} 項，通過 ${results.length - bad.length}，失敗 ${bad.length}`);
process.exit(bad.length ? 1 : 0);
