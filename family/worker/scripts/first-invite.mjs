#!/usr/bin/env node
// 上線第一張邀請碼：正式環境是邀請制，第一個人（Charlie）註冊也要碼，而這時還沒有管理員能發（B01 已知問題）
//   node scripts/first-invite.mjs --remote
// 碼的格式跟管理頁發的一樣（16 個十六進位字）；已經有人註冊就不發（之後由管理頁發）
import crypto from 'node:crypto';
import { splitArgs, sql, q } from './d1-cli.mjs';

const { target } = splitArgs(process.argv.slice(2));
const n = sql(target, 'SELECT COUNT(*) AS n FROM users')[0].n;
if (n > 0) { console.error(`已經有 ${n} 個帳號：之後的邀請碼請管理員在管理頁發`); process.exit(1); }
const code = crypto.randomBytes(8).toString('hex').toUpperCase();
const data = { note: '第一張（伺服器指令）', createdBy: 'server' };
sql(target, `INSERT INTO invites (code, used_by, created, data) VALUES (${q(code)}, NULL, ${q(new Date().toISOString())}, ${q(JSON.stringify(data))})`);
console.log(`第一張邀請碼：\n\n    ${code}\n\n註冊時輸入。第一個註冊的人自動是管理員兼擁有者。`);
