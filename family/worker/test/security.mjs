// 上線前安全檢查：接口表裡每一個接口，跟原版比「沒登入、一般家人、別的網站帶登入狀態、亂送內容」四種壞請求的反應
// 劇本 baseline/scenario-s.mjs，標準答案 recordings/phase-s.json（run-s.sh 對原版錄）
// 防什麼：哪個接口忘了檢查登入或管理員、別的網站能借你的登入狀態改資料、壞資料讓伺服器出錯（500）並露出程式內部、
//         安全標頭或登入 cookie 屬性跟原版不一樣；新加的接口沒錄原版就直接失敗（要重錄）
// 抓不到什麼：要帶正確編號才看得到的「讀到別人的資料」（第 4～6 段比對已逐步比）；規則本身太寬；正式站 https 才有的設定
// 跟原版不同、而且說得出為什麼的，寫在 ALLOWED（每條寫原因）
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { scenarioS, routeKeys } from '../../baseline/scenario-s.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.resolve(HERE, '..');
const REC = path.resolve(WORKER, '../baseline/recordings');
// 預設 8813；被別的專案占用時用 SEC_PORT 換埠
const PORT = Number(process.env.SEC_PORT) || 8813;
const BASE = `http://localhost:${PORT}`;
const wrangler = path.join(WORKER, 'node_modules/.bin/wrangler');
const PERSIST = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-test-s-'));

// 跟原版不一樣、可以接受的：步驟名 → 原因（比對時這幾步改成只檢查「改寫版比原版嚴或一樣」）
const ALLOWED = {
  // D16：同步改成只送有改的那幾筆，上傳格式跟原版整份上傳不同，送空的內容兩邊都回 400，只是訊息不同
  'PUT /api/data 一般家人': '同步改成逐筆上傳（D16），擋下的訊息不同',
};
// 改寫版自己加的接口（原版沒有，原版回 404）：沒登入一定要擋（401），其他情況不能出錯
const OURS_ONLY = {
  'GET /api/data/changes': '同步改成逐筆後，手機問「之後改了什麼」用的（D16）',
};

// 回應裡不能出現的東西：程式錯誤名稱、程式檔位置、資料庫內部訊息
const LEAK = /(TypeError|ReferenceError|SyntaxError: (?!Unexpected token|Expected|Bad control|Unterminated)|at [\w.<>]+ \(|\.m?js:\d+|node_modules|SQLITE_|D1_ERROR|no such (table|column)|stack)/;

let pass = 0, fail = 0;
const check = (name, ok, why = '') => { ok ? pass++ : fail++; if (!ok || process.env.VERBOSE) console.log(`${ok ? '通過' : '失敗'}  ${name}${ok ? '' : '\n      ' + why}`); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

execFileSync(wrangler, ['d1', 'migrations', 'apply', 'DB', '--env', 'localtest', '--local', '--persist-to', PERSIST], { cwd: WORKER, stdio: 'ignore' });
const dev = spawn(wrangler, ['dev', '--env', 'localtest', '--port', String(PORT), '--persist-to', PERSIST, '--log-level', 'error',
  '--var', `ORIGIN:${BASE}`, '--var', 'RP_ID:localhost', '--var', 'INVITE_ONLY:0', '--var', 'TRAINERS:on', '--var', 'MCP:on',
  '--var', `SESSION_SECRET:${crypto.randomBytes(32).toString('hex')}`], { cwd: WORKER, stdio: ['pipe', 'pipe', 'pipe'] });
dev.stderr.on('data', d => process.env.DEBUG && process.stderr.write(d));
try {
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await new Promise(r => setTimeout(r, 300)); try { up = (await fetch(BASE + '/api/health')).ok; } catch {} }
  if (!up) throw new Error('本機伺服器沒起來');
  const rec = JSON.parse(fs.readFileSync(path.join(REC, 'phase-s.json'), 'utf8'));

  // 接口表有、標準答案沒有：新加的接口還沒對原版錄過
  const recorded = new Set(rec.filter(s => s.key).map(s => s.key));
  const missing = routeKeys().filter(k => !recorded.has(k));
  check('接口表每個接口都有原版的標準答案', missing.length === 0, `沒錄到：${missing.join('、')}（跑 baseline/run-s.sh 重錄）`);

  const { log } = await scenarioS({ base: BASE, rp: { rpId: 'localhost', origin: BASE } });
  const mine = Object.fromEntries(log.map(x => [x.step, x]));
  for (const b of rec) {
    const g = mine[b.step];
    if (!g) { check(b.step, false, '改寫版沒跑到這一步'); continue; }
    if (b.kind === 'headers' || b.kind === 'cookie') { check(b.step, same(b.res, g.res), `原版 ${JSON.stringify(b.res)}\n      改寫版 ${JSON.stringify(g.res)}`); continue; }
    const want = { status: b.res.status, error: b.res.error, code: b.res.code };
    const got = { status: g.res.status, error: g.res.error, code: g.res.code };
    const name = b.step;
    const own = OURS_ONLY[b.key];
    if (own && b.res.status === 404) {
      if (b.kind === 'anon') check(`${name}（改寫版自己的接口：${own}）`, got.status === 401, `改寫版 ${JSON.stringify(got)}`);
    } else if (ALLOWED[name]) {
      // 允許不同：改寫版也得是擋下（4xx），不能變成放行
      check(`${name}（跟原版不同：${ALLOWED[name]}）`, got.status >= 400 && got.status < 500, `改寫版 ${JSON.stringify(got)}`);
    } else {
      check(name, same(want, got), `原版 ${JSON.stringify(want)}\n      改寫版 ${JSON.stringify(got)}`);
    }
    check(`${name}：沒出錯、沒露出程式內部`, g.res.status < 500 && !LEAK.test(g.res.text), `${g.res.status} ${g.res.text.slice(0, 200)}`);
  }
  // 只有原版允許不同的那幾步，錄的時候原版本身有沒有露出內部（給人看，不算失敗）
  for (const b of rec) if (b.res?.text && LEAK.test(b.res.text)) console.log(`提醒  原版這步就會露出內部：${b.step}  ${b.res.text.slice(0, 120)}`);
} finally {
  if (dev.exitCode === null) { const done = new Promise(r => dev.once('exit', r)); dev.kill('SIGTERM'); await done; }
  fs.rmSync(PERSIST, { recursive: true, force: true });
}
console.log(`上線前安全檢查共 ${pass + fail} 項，通過 ${pass}，失敗 ${fail}`);
process.exit(fail ? 1 : 0);
