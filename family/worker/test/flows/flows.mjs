// 防什麼：網站改版後主要流程（記一次訓練、3D 回放、排課表、家人教練）點下去壞掉卻沒人發現，上線前先用真瀏覽器走一遍
// 範圍：自己開本機伺服器＋全新暫存資料庫、建假帳號，用 iPhone 尺寸（393×852）點真的畫面；不碰正式站、正式資料庫和家人資料
// 抓不到什麼：真 iPhone Safari 的差異、Cloudflare 上的計算時間和額度、推播、Face ID 畫面本身（登入用假鑰匙直接拿憑證）、靜態檔沒重建時的新改動
//
// 用法：node test/flows/flows.mjs（在 family/worker 底下；測的是 public-dev/，前端改過要先跑 npm run build:assets）
// 可換：CHROME（瀏覽器路徑）、PW_CORE（playwright-core 路徑）、FLOWS_BREAK（自我測試用：指向一個 .mjs，匯出 onContext(ctx, 流程名)，故意弄壞某個流程）
// 結果：每個流程一行「✓ 名稱」或「✗ 名稱：原因」，最後一行「總結 通過 N 沒過 M」；結束碼 0 全過、1 有流程沒過、2 檢查本身跑不起來
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FakePasskey } from '../fake-passkey.mjs';
import { docToRows, diffRows } from '../../../shared/sync-rows.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.resolve(HERE, '../..');
const WRANGLER = path.join(WORKER, 'node_modules/.bin/wrangler');
const FLOWS = ['記一次訓練', '3D 回放', '排課表', '家人教練'];
const VIEW = { viewport: { width: 393, height: 852 }, deviceScaleFactor: 2, locale: 'zh-TW', timezoneId: 'Asia/Taipei', isMobile: false };
// 失敗截圖放這裡（每次覆蓋），方便看壞在哪
const SHOTS = path.join(os.tmpdir(), 'gym-flows-shots');
const t0 = Date.now();

// 收尾要做的事（關伺服器、關瀏覽器、刪暫存資料庫）；不管成功失敗、按 Ctrl+C 都會跑
const cleanups = [];
let cleaned = false;
async function cleanup() {
  if (cleaned) return; cleaned = true;
  for (const f of cleanups.reverse()) { try { await f(); } catch { /* 收尾失敗不影響結果 */ } }
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, async () => { await cleanup(); process.exit(2); });

// 檢查本身跑不起來：四個流程都標沒跑，結束碼 2
async function cannotRun(reason) {
  for (const f of FLOWS) console.log(`✗ ${f}：沒跑，檢查本身起不來（${reason}）`);
  console.log(`總結 通過 0 沒過 ${FLOWS.length}`);
  await cleanup();
  process.exit(2);
}
process.on('unhandledRejection', e => cannotRun('程式出錯：' + String(e?.message || e).split('\n')[0]));

// ── 找瀏覽器和 playwright（跟其他真瀏覽器測試用同一份） ──
function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const base = path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1255');
  const dir = fs.existsSync(base) && fs.readdirSync(base).find(d => d.startsWith('chrome-mac'));
  return dir ? path.join(base, dir, 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing') : '';
}
const CHROME = findChrome();
if (!CHROME || !fs.existsSync(CHROME)) await cannotRun('找不到 Chrome for Testing，可用 CHROME 指定');
const PW = process.env.PW_CORE || path.join(os.homedir(), '.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core/index.mjs');
if (!fs.existsSync(PW)) await cannotRun('找不到 playwright-core，可用 PW_CORE 指定');
const { chromium } = await import(PW);
if (!fs.existsSync(WRANGLER)) await cannotRun('找不到 wrangler，先在 family/worker 跑 npm ci');
if (!fs.existsSync(path.join(WORKER, 'public-dev/index.html'))) await cannotRun('沒有 public-dev/，先跑 npm run build:assets');
const breaker = process.env.FLOWS_BREAK ? await import(path.resolve(process.env.FLOWS_BREAK)) : null;

// ── 本機伺服器：空的埠、全新暫存資料庫，只用 --local，不碰 Cloudflare ──
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.unref(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const run = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, { cwd: WORKER, timeout: 60000 }, (err, out, errOut) => err ? rej(new Error((errOut || out || err.message).trim().split('\n').at(-1))) : res(out)));

const PORT = await freePort();
const BASE = `http://localhost:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-flows-'));
cleanups.push(() => fs.rmSync(TMP, { recursive: true, force: true }));
try {
  await run(WRANGLER, ['d1', 'migrations', 'apply', 'DB', '--env', 'localtest', '--local', '--persist-to', TMP]);
} catch (e) { await cannotRun('建暫存資料庫失敗：' + e.message); }

const { default: webpush } = await import(path.join(WORKER, 'node_modules/web-push/src/index.js'));
const vk = webpush.generateVAPIDKeys();
const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
const devLog = path.join(TMP, 'dev.log');
const dev = spawn(WRANGLER, ['dev', '--env', 'localtest', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', TMP, '--log-level', 'error',
  '--var', `ORIGIN:${BASE}`, '--var', 'RP_ID:localhost', '--var', 'INVITE_ONLY:0', '--var', 'TRAINERS:on', '--var', 'MCP:on',
  '--var', `VAPID_PUBLIC:${vk.publicKey}`, '--var', `VAPID_PRIVATE:${vk.privateKey}`, '--var', `SESSION_SECRET:${secret}`],
  { cwd: WORKER, detached: true, stdio: ['ignore', fs.openSync(devLog, 'a'), fs.openSync(devLog, 'a')] });
// 整組行程一起關（wrangler 底下還有 workerd）
cleanups.push(async () => {
  try { process.kill(-dev.pid, 'SIGTERM'); } catch { return; }
  for (let i = 0; i < 20; i++) { try { process.kill(-dev.pid, 0); } catch { return; } await new Promise(r => setTimeout(r, 150)); }
  try { process.kill(-dev.pid, 'SIGKILL'); } catch { /* 已經關了 */ }
});
let up = false;
for (let i = 0; i < 120 && !up; i++) {
  if (dev.exitCode !== null) break;
  try { up = (await fetch(BASE + '/api/health')).ok; } catch { await new Promise(r => setTimeout(r, 500)); }
}
if (!up) await cannotRun('本機伺服器沒起來：' + (fs.readFileSync(devLog, 'utf8').trim().split('\n').at(-1) || '沒有訊息'));

// ── 假帳號（接口直接註冊，假 Face ID 鑰匙） ──
// Charlie：第一個註冊＝管理員，走流程 1～3；媽媽：教練，有一份「教練排的課表」；爸爸：家人，有一筆舊訓練，同意媽媽當教練
async function call(jar, method, p, body) {
  const h = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...(jar.c ? { cookie: jar.c } : {}) };
  const r = await fetch(BASE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const c of r.headers.getSetCookie()) { const [pair] = c.split(';'); if (pair.startsWith('gymsid=')) jar.c = pair; }
  return { status: r.status, body: await r.json().catch(() => null) };
}
async function register(name) {
  const key = new FakePasskey({ rpId: 'localhost', origin: BASE }), jar = {};
  const o = await call(jar, 'POST', '/api/register/options', { name });
  const v = await call(jar, 'POST', '/api/register/verify', { cid: o.body?.cid, credential: key.register(o.body?.options || {}) });
  if (v.status !== 200 || !jar.c) throw new Error(`註冊${name}回 ${v.status}`);
  return { jar, id: v.body.user.id, sid: jar.c.split('=')[1] };
}
const COACH_ROUTINE = '教練排的課表';
let charlie, mom, dad;
try {
  charlie = await register('Charlie');
  mom = await register('媽媽');
  dad = await register('爸爸');
  const fixture = JSON.parse(fs.readFileSync(path.join(WORKER, '../baseline/fixtures/charlie_after_first_workout.json'), 'utf8')).state;
  const momDoc = structuredClone(fixture); momDoc.routines[0].name = COACH_ROUTINE;
  const empty = { keys: [], rows: new Map() };
  const need = (r, what) => { if (r.status !== 200) throw new Error(`${what}回 ${r.status}`); return r; };
  need(await call(mom.jar, 'PUT', '/api/data', { baseRev: 0, stamped: true, ...diffRows(empty, docToRows(momDoc)) }), '放媽媽的資料');
  need(await call(dad.jar, 'PUT', '/api/data', { baseRev: 0, stamped: true, ...diffRows(empty, docToRows(fixture)) }), '放爸爸的資料');
  need(await call(charlie.jar, 'POST', '/api/admin/user/trainer', { id: mom.id, free: true }), '把媽媽設成教練');
  const code = need(await call(mom.jar, 'POST', '/api/trainer/codes', {}), '媽媽產生代碼').body.code;
  const share = (await call(dad.jar, 'GET', '/api/sharing')).body;
  const cn = need(await call(dad.jar, 'POST', '/api/sharing/connect', { code, consent: { v: share.consent.v, hash: share.consent.hash }, scopes: share.defaults }), '爸爸連線');
  need(await call(mom.jar, 'POST', '/api/trainer/requests/answer', { id: cn.body.id, accept: true }), '媽媽接受爸爸');
} catch (e) { await cannotRun('建假帳號失敗：' + e.message); }

// ── 瀏覽器（軟體繪圖，3D 回放在沒有顯示卡的環境也畫得出來） ──
let browser;
try {
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
} catch (e) { await cannotRun('瀏覽器開不起來：' + String(e.message).split('\n')[0]); }
cleanups.push(() => browser.close());
fs.mkdirSync(SHOTS, { recursive: true });

class Fail extends Error {}

// 開一支「手機」：帶某人的登入、記下頁面錯誤和伺服器 5xx
async function phone(f, who) {
  const ctx = await browser.newContext({ ...VIEW, serviceWorkers: 'block' });
  ctx.setDefaultTimeout(10000);
  await ctx.addCookies([{ name: 'gymsid', value: who.sid, url: BASE }]);
  if (breaker?.onContext) await breaker.onContext(ctx, f.name);
  const p = await ctx.newPage();
  p.on('pageerror', e => f.problems.push(`「${f.step}」時頁面出錯：${e.message.split('\n')[0].slice(0, 120)}`));
  p.on('response', r => { if (r.status() >= 500) f.problems.push(`「${f.step}」時伺服器回 ${r.status()}（${r.request().method()} ${r.url().replace(BASE, '')}）`); });
  f.pages.push(p); f.ctxs.push(ctx);
  const w = {
    p,
    go: async hash => { await p.goto(BASE + '/#' + hash); await p.waitForLoadState('networkidle').catch(() => {}); await w.dismiss(); },
    text: (t, exact = true) => p.getByText(t, { exact }).first(),
    click: async (t, wait = 800) => { const l = p.getByText(t, { exact: true }).first(); await l.click(); await p.waitForTimeout(wait); },
    // 等某段字出現在畫面上，等不到就算這一步沒過
    see: async (t, why, timeout = 10000) => {
      const l = typeof t === 'string' ? p.getByText(t, { exact: false }).first() : p.locator(`text=${t}`).first();
      try { await l.waitFor({ state: 'visible', timeout }); } catch { throw new Fail(why); }
    },
    // 新帳號第一次打開會跳的選功能、導覽、新功能介紹：一律關掉
    dismiss: async () => {
      // 這些視窗會在頁面載完後才跳出來：每支手機第一次先等它最多 4 秒
      if (!w.dismissed) {
        w.dismissed = true;
        await p.getByText(/你想要多少功能？|1\.4\.6 新功能/).first().waitFor({ timeout: 4000 }).catch(() => {});
      }
      for (let i = 0; i < 6; i++) {
        await p.waitForTimeout(300);
        if (await p.getByText('你想要多少功能？').count()) { await w.click('全部'); await w.click('略過'); continue; }
        if (await p.getByText('來個 1 分鐘導覽？').count()) { await w.click('略過'); continue; }
        if (await p.locator('#modal-root').getByText('太棒了！', { exact: true }).count()) { await p.locator('#modal-root').getByText('太棒了！', { exact: true }).first().click(); await p.waitForTimeout(800); continue; }
        break;
      }
    },
  };
  return w;
}

// 跑一個流程：每一步記名字，出錯時回報卡在哪一步
async function flow(name, fn) {
  const f = { name, step: '開始', problems: [], pages: [], ctxs: [] };
  const step = async label => {
    if (f.problems.length) throw new Fail(f.problems[0]);
    f.step = label;
  };
  let reason = null;
  try {
    await fn(f, step);
    // 最後等一下，讓還在路上的請求回來
    await f.pages.at(-1)?.waitForTimeout(500);
    if (f.problems.length) reason = f.problems[0];
  } catch (e) {
    if (f.problems.length) reason = f.problems[0];
    else if (e instanceof Fail) reason = `「${f.step}」${e.message}`;
    else reason = `「${f.step}」這一步操作不下去（${String(e.message).split('\n')[0].replace(/\s+/g, ' ').slice(0, 120)}）`;
  }
  if (reason) {
    const shot = path.join(SHOTS, name.replace(/\s/g, '') + '.png');
    await f.pages.at(-1)?.screenshot({ path: shot }).catch(() => {});
    reason += `；截圖 ${shot}`;
  }
  for (const c of f.ctxs) await c.close().catch(() => {});
  console.log(reason ? `✗ ${name}：${reason}` : `✓ ${name}`);
  return !reason;
}

// 量畫布有沒有畫東西：截圖丟回瀏覽器讀像素，算跟角落顏色不同的比例
async function canvasStats(p, a, b) {
  return p.evaluate(async ([a, b]) => {
    const load = src => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = 'data:image/png;base64,' + src; });
    const px = async src => { const i = await load(src); const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const x = c.getContext('2d'); x.drawImage(i, 0, 0); return x.getImageData(0, 0, i.width, i.height).data; };
    const A = await px(a), B = await px(b);
    let drawn = 0, moved = 0;
    const n = A.length / 4;
    for (let i = 0; i < A.length; i += 4) {
      if (Math.abs(A[i] - A[0]) + Math.abs(A[i + 1] - A[1]) + Math.abs(A[i + 2] - A[2]) > 30) drawn++;
      if (Math.abs(A[i] - B[i]) + Math.abs(A[i + 1] - B[i + 1]) + Math.abs(A[i + 2] - B[i + 2]) > 30) moved++;
    }
    return { drawn: drawn / n, moved: moved / n };
  }, [a.toString('base64'), b.toString('base64')]);
}

const results = [];

// ── 1. 記一次訓練：開始 → 記一組（60 公斤 × 8 下）→ 結束 → 完成卡顯示總重量 480 kg ──
results.push(await flow('記一次訓練', async (f, step) => {
  const w = await phone(f, charlie);
  await step('打開首頁');
  await w.go('/');
  await w.see('嗨，Charlie', '首頁沒出現「嗨，Charlie」');
  await step('按開始、選自由訓練');
  await w.p.getByRole('button', { name: '開始' }).first().click();
  await w.see('自由訓練（邊練邊選動作）', '開始畫面沒有「自由訓練」');
  await w.click('自由訓練（邊練邊選動作）', 1200);
  if (await w.p.getByText('全部在一頁', { exact: true }).count()) await w.click('全部在一頁');
  await w.see('新增動作', '訓練畫面沒有「新增動作」');
  await step('加槓鈴臥推、填 1 組 60 公斤 × 8 下');
  await w.click('新增動作', 1000);
  await w.p.getByPlaceholder(/搜尋/).fill('槓鈴臥推');
  await w.p.locator('text=/^槓鈴臥推/').first().click();
  await w.p.getByLabel('組數', { exact: true }).fill('1');
  await w.p.getByLabel('次數', { exact: true }).fill('8');
  await w.p.getByLabel(/^重量（kg）$/).fill('60');
  await w.click('新增至本次訓練', 1000);
  await w.p.keyboard.press('Escape'); await w.p.waitForTimeout(800);
  const ticks = w.p.locator('button[aria-label*="組完成"]');
  if (await ticks.count() !== 1) throw new Fail(`訓練畫面應該有 1 組，看到 ${await ticks.count()} 組`);
  await step('打勾完成這一組');
  await ticks.first().click();
  await w.see('480 kg', '打勾後上方總量沒變成 480 kg');
  await w.see('1/1 組', '打勾後沒顯示「1/1 組」');
  await step('按結束訓練');
  await w.p.locator('#modal-root').getByText('結束訓練', { exact: true }).click();
  await w.p.waitForTimeout(500);
  if (await w.p.getByText('完成並儲存', { exact: true }).count()) await w.click('完成並儲存', 500);
  // 練完會先自動播 3D 回放（流程 2 另外測），這裡直接略過看原版完成卡
  await step('等完成卡');
  try { await w.p.locator('.rp').waitFor({ timeout: 6000 }); await w.p.locator('.rp-skip').click(); } catch { /* 沒播回放也沒關係，完成卡有出來就好 */ }
  await w.see('訓練完成！', '結束後沒出現「訓練完成！」完成卡');
  const body = await w.p.innerText('body');
  const vol = body.match(/總訓練量\s*([\d,]+)\s*kg/)?.[1];
  if (vol !== '480') throw new Fail(`完成卡總訓練量應該是 480 kg，看到 ${vol ?? '沒有數字'}`);
}));

// ── 2. 3D 回放：換一支手機（證明訓練真的存到伺服器）→ 歷史紀錄 → 打開剛才那筆 → 看回放 → 畫布有畫、會動、能略過 ──
results.push(await flow('3D 回放', async (f, step) => {
  const w = await phone(f, charlie);
  await step('打開歷史紀錄');
  await w.go('/history');
  await w.see('480 kg', '歷史紀錄沒有剛才那筆 480 kg 的訓練（可能是「記一次訓練」沒存進去）');
  await step('打開剛才那筆訓練');
  await w.p.locator('text=/自由訓練/').first().click();
  await w.see('60×8', '訓練內容沒顯示「60×8」');
  await step('從訓練選項按看回放');
  await w.p.getByRole('button', { name: /選項|更多/ }).last().click();
  // 人體模型：記下下載成功、失敗或根本沒去抓
  const isGlb = r => /\/replay\/body(_female)?\.glb/.test(r.url());
  const glb = new Promise(res => {
    w.p.on('response', r => { if (isGlb(r)) res(r.ok() ? 'ok' : `伺服器回 ${r.status()}`); });
    w.p.on('requestfailed', r => { if (isGlb(r)) res(`下載失敗 ${r.failure()?.errorText || ''}`.trim()); });
    setTimeout(() => res('10 秒內沒去下載'), 10000);
  });
  await w.click('看回放', 300);
  const g = await glb;
  if (g !== 'ok') throw new Fail(`人體模型沒載到（${g}），回放播不出來`);
  try { await w.p.locator('.rp').waitFor({ timeout: 8000 }); } catch { throw new Fail('按了看回放沒出現回放畫面'); }
  await step('回放播放中');
  try { await w.p.locator('.rp-card .name', { hasText: '槓鈴臥推' }).waitFor({ timeout: 6000 }); } catch { throw new Fail('回放沒播到「槓鈴臥推」這個動作'); }
  await w.p.waitForTimeout(800);
  const gl = w.p.locator('.rp-gl');
  const a = await gl.screenshot();
  await w.p.waitForTimeout(1500);
  const b = await gl.screenshot();
  const s = await canvasStats(w.p, a, b);
  if (s.drawn < 0.02) throw new Fail(`3D 畫布幾乎是空的（有畫的只有 ${(s.drawn * 100).toFixed(1)}%）`);
  if (s.moved < 0.003) throw new Fail(`3D 畫面 1.5 秒內沒有在動（變化 ${(s.moved * 100).toFixed(2)}%）`);
  await step('按略過');
  await w.p.locator('.rp-skip').click();
  try { await w.p.locator('.rp').waitFor({ state: 'detached', timeout: 5000 }); } catch { throw new Fail('按略過回放沒關掉'); }
}));

// ── 3. 排課表：新增課表、取名、加一個動作 → 自動存 → 重新整理、換一支手機都還在 ──
const ROUTINE = '煙霧測試課表';
results.push(await flow('排課表', async (f, step) => {
  const w = await phone(f, charlie);
  await step('打開計畫的訓練課表');
  await w.go('/plan');
  await w.click('訓練課表');
  await w.see('新增課表', '訓練課表分頁沒有「新增課表」');
  await step('新增課表、取名');
  await w.p.getByText('新增課表', { exact: true }).last().click(); await w.p.waitForTimeout(1000);
  await w.p.getByLabel('課表名稱').fill(ROUTINE);
  await step('加槓鈴深蹲');
  await w.click('新增動作', 1000);
  await w.p.getByPlaceholder(/搜尋/).fill('槓鈴深蹲');
  await w.p.locator('button[aria-label="新增「槓鈴深蹲 (Barbell Squat)」"]').click();
  await w.p.keyboard.press('Escape');
  await w.see('3 × 10', '課表裡沒出現加進去的動作（3 × 10）');
  await step('等自動存檔');
  const saved = w.p.waitForResponse(r => r.url().endsWith('/api/data') && r.request().method() === 'PUT', { timeout: 10000 }).catch(() => null);
  await w.p.getByLabel('課表名稱').press('Tab');
  const r = await saved;
  if (!r) throw new Fail('改完課表 10 秒內沒有存到伺服器');
  if (r.status() !== 200) throw new Fail(`存課表時伺服器回 ${r.status()}`);
  await step('重新整理後看課表');
  await w.p.reload(); await w.p.waitForLoadState('networkidle').catch(() => {}); await w.dismiss();
  await w.go('/plan'); await w.click('訓練課表');
  await w.see(ROUTINE, `重新整理後訓練課表裡沒有「${ROUTINE}」`);
  await w.see('1 個動作', '重新整理後課表不是 1 個動作');
  await step('換一支手機看課表');
  const w2 = await phone(f, charlie);
  await w2.go('/plan'); await w2.click('訓練課表');
  await w2.see(ROUTINE, `換一支手機後訓練課表裡沒有「${ROUTINE}」（沒存到伺服器）`);
}));

// ── 4. 家人教練：媽媽（教練）看爸爸的進度 → 計畫分頁指派課表 → 爸爸的課表頁看得到 ──
results.push(await flow('家人教練', async (f, step) => {
  const w = await phone(f, mom);
  await step('打開教練頁');
  await w.go('/trainer');
  await w.see('爸爸', '教練頁成員清單沒有爸爸');
  await step('看爸爸的進度');
  await w.click('爸爸', 1500);
  await w.see('上次訓練', '爸爸的頁面沒有「上次訓練」');
  await w.see('每週訓練次數', '爸爸的頁面沒有「每週訓練次數」圖');
  await step('切到計畫分頁');
  await w.p.getByText('計畫', { exact: true }).first().click();
  await w.see('Full Body A', '計畫分頁沒列出爸爸的課表');
  await step('指派課表給爸爸');
  await w.p.getByRole('button', { name: /指派課表/ }).first().click();
  await w.see(COACH_ROUTINE, `指派視窗沒有「${COACH_ROUTINE}」可以選`);
  const send = w.p.getByRole('button', { name: /傳送給/ }).last();
  if (!(await send.isEnabled())) throw new Fail('「傳送給」按鈕按不下去');
  await send.click();
  await w.see('來自媽媽', '送出後爸爸的課表清單沒出現「來自媽媽」的新課表');
  await step('爸爸的手機看課表');
  const d = await phone(f, dad);
  await d.go('/plan'); await d.click('訓練課表');
  await d.see(COACH_ROUTINE, `爸爸的訓練課表裡沒有「${COACH_ROUTINE}」`);
}));

const pass = results.filter(Boolean).length;
console.log(`總結 通過 ${pass} 沒過 ${results.length - pass}`);
if (process.env.FLOWS_TIME) console.error(`花了 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
await cleanup();
process.exit(pass === results.length ? 0 : 1);
