// 對原版 v1.4.6 錄上線前安全檢查的標準答案（劇本在 scenario-s.mjs）
// 用法：run-s.sh 會開一個全新、邀請制關、密碼登入關、教練功能開、MCP 開的原版，再跑這支
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scenarioS } from './scenario-s.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE || 'http://localhost:8080';
const { log } = await scenarioS({ base: BASE, rp: { rpId: 'localhost', origin: BASE } });
fs.writeFileSync(path.join(HERE, 'recordings/phase-s.json'), JSON.stringify(log, null, 2) + '\n');
const n = {};
for (const s of log) if (s.res?.status) n[s.res.status] = (n[s.res.status] || 0) + 1;
console.log(`錄了 ${log.length} 步；狀態碼分布 ${JSON.stringify(n)}`);
