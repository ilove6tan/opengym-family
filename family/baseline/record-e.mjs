// 對原版 v1.4.6 錄第 5 段標準答案（劇本在 scenario-e.mjs）
// 用法：run-e.sh 會開一個全新、邀請制關、密碼登入關、教練功能開的原版，再跑這支
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scenarioE } from './scenario-e.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE || 'http://localhost:8080';
const { log } = await scenarioE({ base: BASE, rp: { rpId: 'localhost', origin: BASE } });
fs.writeFileSync(path.join(HERE, 'recordings/phase-e.json'), JSON.stringify(log, null, 2) + '\n');
for (const s of log) console.log(`${s.res.status}  ${s.who.padEnd(8)} ${s.step}${s.res.body?.code ? '  [' + s.res.body.code + ']' : ''}${s.res.body?.error ? '  ' + s.res.body.error : ''}`);
