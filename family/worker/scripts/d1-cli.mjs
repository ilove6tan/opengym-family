// 伺服器指令共用：對 D1 下一句 SQL（透過 wrangler d1 execute）
// 要對哪個資料庫由呼叫的人帶：--remote（正式）或 --local [--persist-to 資料夾]（本機），可再加 --env、--config（臨時站的設定檔）
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER = path.join(WORKER, 'node_modules/.bin/wrangler');

/** 把命令列分成「自己的參數」和「要交給 wrangler 的資料庫位置」 */
export function splitArgs(argv) {
  const target = [], rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--remote' || a === '--local') target.push(a);
    else if (a === '--env' || a === '--persist-to' || a === '--config') target.push(a, argv[++i]);
    else rest.push(a);
  }
  if (!target.includes('--remote') && !target.includes('--local')) {
    console.error('要指定資料庫：--remote（正式）或 --local [--persist-to 資料夾]');
    process.exit(2);
  }
  return { target, rest };
}

/** 文字放進 SQL 用：單引號變兩個 */
export const q = v => `'${String(v).replace(/'/g, "''")}'`;

export function sql(target, command) {
  const out = execFileSync(WRANGLER, ['d1', 'execute', 'DB', ...target, '--command', command, '--json', '--yes'], { cwd: WORKER, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(out).flatMap(r => r.results || []);
}
