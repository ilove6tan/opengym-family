// 對原版 v1.4.6 錄手機 App 配對的標準答案（劇本在 scenario-p.mjs）
// 用法：run-p.sh 會開一個全新、邀請制關、密碼登入關的原版，再跑這支
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scenarioP } from './scenario-p.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE || 'http://localhost:8080';
const { log } = await scenarioP({ base: BASE, rp: { rpId: 'localhost', origin: BASE } });
// 手機憑證會一直有效到 90 天後，不進 git：換成「憑證」兩個字
const text = JSON.stringify(log, (k, v) => (k === 'token' && typeof v === 'string' ? '憑證' : v), 2);
fs.writeFileSync(path.join(HERE, 'recordings/phase-p.json'), text + '\n');
for (const s of log) console.log(`${s.res.status}  ${s.who.padEnd(8)} ${s.step}${s.res.body?.code ? '  [' + s.res.body.code + ']' : ''}${s.res.body?.error ? '  ' + s.res.body.error : ''}`);
