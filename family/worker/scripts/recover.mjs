#!/usr/bin/env node
// 擁有者自己找回（原版 api/recover.js）：Face ID 全掉了、又沒有別的管理員能幫忙時，從伺服器這邊產生一張找回碼
//   node scripts/recover.mjs "名字" --remote
//   node scripts/recover.mjs --id <帳號編號> --remote      同名有好幾個時
// 碼用一次、1 天內有效；產生時這個人所有裝置登出。在登入頁「無法登入？」→「我有代碼」輸入
// 規則照原版 server.js 3832～3843：找不到、同名好幾個、停用中都不產生
import { makeLinkCode, hashLinkCode, RECOVERY_TTL_MS } from '../../../api/device-link.js';
import { splitArgs, sql, q } from './d1-cli.mjs';

const { target, rest } = splitArgs(process.argv.slice(2));
let id = null;
const words = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i] === '--id') id = rest[++i] || null;
  else if (!rest[i].startsWith('-')) words.push(rest[i]);
}
const name = words.join(' ').trim();
if (!name && !id) { console.log('用法：node scripts/recover.mjs "名字" --remote ｜ node scripts/recover.mjs --id <帳號編號> --remote'); process.exit(2); }

// 原版 password.js nameKey：全形半形統一、去頭尾空白、不分大小寫
const nameKey = s => String(s || '').normalize('NFKC').trim().toLowerCase();
const users = sql(target, 'SELECT id, name, created, admin, owner, disabled FROM users ORDER BY rowid');
const found = id ? users.filter(u => u.id === id) : users.filter(u => nameKey(u.name) === nameKey(name));
const tag = u => (u.owner ? '（擁有者）' : u.admin ? '（管理員）' : '');
if (!found.length) { console.error(id ? '沒有這個帳號編號' : '沒有這個名字的帳號'); process.exit(1); }
if (found.length > 1) {
  console.error('同名的帳號有好幾個，用 --id 指定：');
  for (const u of found) console.error(`  --id ${u.id}   「${u.name}」${tag(u)}，建立於 ${u.created || '不明'}`);
  process.exit(1);
}
const u = found[0];
if (u.disabled) { console.error('這個帳號停用中：先在管理頁恢復'); process.exit(1); }

const code = makeLinkCode();
const now = Date.now();
const exp = now + RECOVERY_TTL_MS;
// 同一次送出：所有裝置登出、舊的碼作廢、寫入找回碼（只存雜湊）
// 每一句都加「帳號還在、沒停用」：上面讀完到這裡寫入之間被停用或刪掉，就什麼都不寫
const live = `EXISTS (SELECT 1 FROM users WHERE id = ${q(u.id)} AND disabled = 0)`;
const h = hashLinkCode(code);
sql(target, [
  `DELETE FROM device_links WHERE exp <= ${now}`,
  `UPDATE users SET data = json_set(data, '$.sv', COALESCE(json_extract(data, '$.sv'), 0) + 1) WHERE id = ${q(u.id)} AND disabled = 0`,
  `DELETE FROM device_links WHERE user_id = ${q(u.id)} AND ${live}`,
  `INSERT INTO device_links (h, user_id, exp, data) SELECT ${q(h)}, ${q(u.id)}, ${exp}, ${q(JSON.stringify({ created: now, kind: 'recovery', by: 'server' }))} WHERE ${live}`,
].join('; '));
// 讀回來確認真的寫進去了，才把碼印出來
if (!sql(target, `SELECT 1 AS ok FROM device_links WHERE h = ${q(h)}`).length) {
  console.error('沒寫進去：這個帳號剛好被停用或刪掉了，重新跑一次看看');
  process.exit(1);
}
console.log(`「${u.name}」（${u.id}）${tag(u)}的找回碼：\n\n    ${code}\n`);
console.log(`用一次，${new Date(exp).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' })} 前有效。這個帳號的所有裝置已經登出。`);
console.log('在登入頁按「無法登入？」→「我有代碼」輸入，那支手機會新增一支 Face ID 並登入。');
