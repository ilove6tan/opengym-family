// 對原版 v1.4.6 錄第 6 段標準答案（劇本在 scenario-f.mjs）
// 用法：run-e.sh 會開一個全新、邀請制關、密碼登入關、教練功能開的原版，再跑這支
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scenarioF } from './scenario-f.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE || 'http://localhost:8080';
const fixture = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures/charlie_after_first_workout.json'), 'utf8'));
// 原版格式：整份上傳
const pushState = (raw, who, state, rev = 0) => raw(who, 'PUT', '/api/data', { state, baseRev: rev, stamped: true });
const { log } = await scenarioF({ base: BASE, rp: { rpId: 'localhost', origin: BASE }, pushState, state: fixture.state });
// 金鑰原文不進 git（專案規則：含金鑰的檔案不存）：每把換成固定的假值，同一把換成同一個，比對時「同一把出現在哪」照樣比得到
// 一次性代碼、同意請求編號 10 分鐘就失效，不用換
const fake = new Map();
const mask = v => { if (!fake.has(v)) fake.set(v, v.slice(0, 4) + crypto.createHash('sha256').update('fake' + fake.size).digest('base64url').slice(0, 43)); return fake.get(v); };
const text = JSON.stringify(log, null, 2).replace(/og[tr]_[A-Za-z0-9_-]{43}/g, mask);
fs.writeFileSync(path.join(HERE, 'recordings/phase-f.json'), text + '\n');
for (const s of log) console.log(`${s.res.status}  ${s.who.padEnd(8)} ${s.step}${s.res.body?.code ? '  [' + s.res.body.code + ']' : ''}${s.res.body?.error ? '  ' + s.res.body.error : ''}`);
