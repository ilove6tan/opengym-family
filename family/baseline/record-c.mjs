// 對原版 v1.4.6 錄第 3 段標準答案（劇本在 scenario-c.mjs）
// 用法：run-c.sh 會開一個全新、邀請制關、密碼登入關、教練功能關的原版，再跑這支
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scenarioC } from './scenario-c.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE || 'http://localhost:8080';
const fixture = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures/charlie_after_first_workout.json'), 'utf8'));
// 原版格式：整份上傳
const pushState = (raw, who, state) => raw(who, 'PUT', '/api/data', { state, baseRev: 0, stamped: true });
const log = await scenarioC({ base: BASE, rp: { rpId: 'localhost', origin: BASE }, pushState, state: fixture.state });
fs.writeFileSync(path.join(HERE, 'recordings/phase-c.json'), JSON.stringify(log, null, 2) + '\n');
for (const s of log) console.log(`${s.res.status}  ${s.who.padEnd(12)} ${s.step}`);
