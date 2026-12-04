#!/usr/bin/env node
// 每日備份到 Notion（D37）：匯出 D1 → 壓縮 → 傳到 Notion「家庭健身每日備份」資料庫一列
// 傳完馬上從 Notion 下載回來，匯入一個全新的本機資料庫，每張表筆數要跟匯出時一樣（每天都做一次還原演練）
// 最後照保留規則清舊的（scripts/backup-retention.mjs：30 天每天、1 年每月一份，其他丟 Notion 垃圾桶）
//
// 用法：
//   node scripts/backup-notion.mjs --remote                         正式（每天排程跑）
//   node scripts/backup-notion.mjs --local --persist-to <資料夾> --label 測試   本機假資料試
//   node scripts/backup-notion.mjs --create-db <Notion 父頁面編號>       第一次：建資料庫，印出編號
// 需要的環境變數：NOTION_TOKEN（Charlie-Agent/.env）、BACKUP_NOTION_DB（資料庫編號，放 ~/LocalData/opengym-backup/config.env）
// 失敗就結束碼 1，排程外包程式（cron-with-retry.sh）記錄並在開 Claude 時報告
// 防什麼：Cloudflare 免費方案只能倒回 7 天、帳號出事資料全沒；備份傳了卻打不開（每天下載回來還原一次才算數）
// 抓不到什麼：Notion 本身出事（Notion 那邊的事）；Mac 一直沒開（排程健檢會報「超過間隔沒跑」）
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { splitArgs } from './d1-cli.mjs';
import { retention } from './backup-retention.mjs';

const WORKER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER = path.join(WORKER, 'node_modules/.bin/wrangler');
const NOTION = 'https://api.notion.com/v1';
const VER = '2022-06-28';
const PART = 10 * 1024 * 1024;   // 超過 20 MB 要分段傳，每段 10 MB
const TOKEN = process.env.NOTION_TOKEN;
if (!TOKEN) { console.error('沒有 NOTION_TOKEN（Charlie-Agent/.env）'); process.exit(2); }

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };

async function api(method, p, body, { raw, headers } = {}) {
  for (let i = 0; i < 6; i++) {
    const res = await fetch(p.startsWith('http') ? p : NOTION + p, {
      method,
      headers: { Authorization: 'Bearer ' + TOKEN, 'Notion-Version': VER, ...(raw ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    if (res.status === 429 || res.status >= 500) { await new Promise(r => setTimeout(r, (Number(res.headers.get('retry-after')) || 3 * (i + 1)) * 1000)); continue; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Notion 回 ${res.status}：${data.message || ''}`);
    return data;
  }
  throw new Error(`Notion 重試多次仍失敗：${method} ${p.split('?')[0]}`);
}

// ---------- 第一次：建資料庫 ----------
if (argv.includes('--create-db')) {
  const parent = opt('--create-db');
  const db = await api('POST', '/databases', {
    parent: { type: 'page_id', page_id: parent },
    title: [{ type: 'text', text: { content: '家庭健身每日備份' } }],
    properties: {
      名稱: { title: {} },
      日期: { date: {} },
      檔案: { files: {} },
      大小KB: { number: { format: 'number' } },
      筆數: { rich_text: {} },
      還原檢查: { select: { options: [{ name: '通過', color: 'green' }, { name: '失敗', color: 'red' }] } },
      來源: { select: { options: [{ name: '正式', color: 'blue' }, { name: '測試', color: 'gray' }] } },
    },
  });
  console.log(`建好了：${db.url}\n資料庫編號（寫進 ~/LocalData/opengym-backup/config.env 的 BACKUP_NOTION_DB）：${db.id}`);
  process.exit(0);
}

const DB_ID = process.env.BACKUP_NOTION_DB;
if (!DB_ID) { console.error('沒有 BACKUP_NOTION_DB（~/LocalData/opengym-backup/config.env）'); process.exit(2); }
const { target } = splitArgs(argv.filter(a => a !== '--label' && a !== opt('--label')));
const label = opt('--label', target.includes('--remote') ? '正式' : '測試');
const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);   // 台北日期
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-backup-'));

// 每張表幾筆：匯出檔裡每個 INSERT 是一筆
// wrangler 失敗時把它的錯誤訊息帶出來（只取前幾行）
const run = (args, o = {}) => {
  try { return execFileSync(WRANGLER, args, { cwd: WORKER, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 30, ...o }); }
  catch (e) { throw new Error(`wrangler ${args.slice(0, 2).join(' ')} 失敗：${String(e.stderr || e.stdout || e.message).replace(/\x1b\[[0-9;]*m/g, '').split('\n').filter(Boolean).slice(0, 3).join(' ')}`); }
};
const countRows = sqlText => {
  const n = {};
  for (const m of sqlText.matchAll(/^INSERT INTO "?([A-Za-z_][\w]*)"?/gm)) if (!/^(sqlite_|_cf_)/.test(m[1])) n[m[1]] = (n[m[1]] || 0) + 1;
  return n;
};
const fmt = n => Object.entries(n).sort().map(([k, v]) => `${k} ${v}`).join('、') || '空的';

try {
  // 1. 匯出
  const sqlFile = path.join(work, 'export.sql');
  if (target.includes('--remote')) {
    run(['d1', 'export', 'DB', ...target, '--output', sqlFile]);
  } else {
    // 本機測試：wrangler d1 export 不收 --persist-to，直接從本機資料庫檔匯出（Cloudflare 內部用的表不匯）
    const dir = path.join(target[target.indexOf('--persist-to') + 1] || '.wrangler/state', 'v3/d1/miniflare-D1DatabaseObject');
    const file = fs.readdirSync(dir).filter(f => f.endsWith('.sqlite')).map(f => path.join(dir, f))[0];
    if (!file) throw new Error('找不到本機資料庫檔：' + dir);
    const dump = execFileSync('sqlite3', [file, '.dump'], { encoding: 'utf8', maxBuffer: 1 << 30 });
    // 跟 Cloudflare 匯出一樣：不含交易開關、SQLite 自己的表、Cloudflare 內部的表
    fs.writeFileSync(sqlFile, dump.split('\n').filter(l => !/^(PRAGMA|BEGIN TRANSACTION|COMMIT)/.test(l) && !/^(INSERT INTO|CREATE TABLE|DELETE FROM) "?(_cf_|sqlite_)/.test(l)).join('\n'));
  }
  const sqlText = fs.readFileSync(sqlFile, 'utf8');
  const counts = countRows(sqlText);
  if (!/CREATE TABLE/i.test(sqlText)) throw new Error('匯出檔沒有資料表，匯出失敗');
  const gz = zlib.gzipSync(sqlText, { level: 9 });
  const sha = crypto.createHash('sha256').update(gz).digest('hex');
  const name = `opengym-${today}-${label}.sql.gz`;
  console.log(`匯出：${fmt(counts)}；壓縮後 ${(gz.length / 1024).toFixed(1)} KB`);

  // 2. 傳到 Notion（20 MB 以內一次傳，超過分段）
  const multi = gz.length > 20 * 1024 * 1024;
  const parts = multi ? Math.ceil(gz.length / PART) : 1;
  const up = await api('POST', '/file_uploads', { filename: name, content_type: 'application/gzip', ...(multi ? { mode: 'multi_part', number_of_parts: parts } : {}) });
  for (let i = 0; i < parts; i++) {
    const form = new FormData();
    form.append('file', new Blob([gz.subarray(i * PART, multi ? (i + 1) * PART : gz.length)], { type: 'application/gzip' }), name);
    if (multi) form.append('part_number', String(i + 1));
    await api('POST', `/file_uploads/${up.id}/send`, undefined, { raw: form });
  }
  if (multi) await api('POST', `/file_uploads/${up.id}/complete`, {});
  const page = await api('POST', '/pages', {
    parent: { database_id: DB_ID },
    properties: {
      名稱: { title: [{ text: { content: `${today} ${label}` } }] },
      日期: { date: { start: today } },
      檔案: { files: [{ type: 'file_upload', file_upload: { id: up.id }, name }] },
      大小KB: { number: Math.round(gz.length / 1024 * 10) / 10 },
      筆數: { rich_text: [{ text: { content: fmt(counts).slice(0, 1900) } }] },
      來源: { select: { name: label } },
    },
  });
  console.log(`傳到 Notion：${page.url}`);

  // 3. 還原演練：從 Notion 下載回來，雜湊要一樣，匯入全新的本機資料庫，每張表筆數要一樣
  let ok = false, why = '';
  try {
    const got = await api('GET', `/pages/${page.id}`);
    const url = got.properties.檔案.files[0]?.file?.url;
    if (!url) throw new Error('Notion 上找不到檔案');
    const back = Buffer.from(await (await fetch(url)).arrayBuffer());
    if (crypto.createHash('sha256').update(back).digest('hex') !== sha) throw new Error('下載回來的檔案跟上傳的不一樣');
    const restored = path.join(work, 'restored.sql');
    fs.writeFileSync(restored, zlib.gunzipSync(back));
    const persist = path.join(work, 'restore-db');
    run(['d1', 'execute', 'DB', '--local', '--persist-to', persist, '--file', restored, '--yes']);
    const tables = Object.keys(counts);
    // 一張表一句（D1 不收太長的 UNION）
    const q = tables.map(t => `SELECT '${t}' AS t, COUNT(*) AS n FROM "${t}";`).join(' ') || "SELECT 'none' AS t, 0 AS n;";
    const out = JSON.parse(run(['d1', 'execute', 'DB', '--local', '--persist-to', persist, '--command', q, '--json']));
    const back2 = Object.fromEntries(out.flatMap(r => r.results || []).filter(r => r.t !== 'none').map(r => [r.t, r.n]));
    const diff = tables.filter(t => back2[t] !== counts[t]);
    if (diff.length) throw new Error(`還原後筆數不同：${diff.map(t => `${t} 匯出 ${counts[t]}、還原 ${back2[t]}`).join('、')}`);
    ok = true;
  } catch (e) { why = e.message; }
  await api('PATCH', `/pages/${page.id}`, { properties: { 還原檢查: { select: { name: ok ? '通過' : '失敗' } } } });
  if (!ok) throw new Error('還原演練失敗：' + why);
  console.log('還原演練：從 Notion 下載回來、匯入全新資料庫，每張表筆數相同');

  // 4. 清舊的（只管同一種來源；正式和測試分開算）
  const rows = [];
  let cursor;
  do {
    const r = await api('POST', `/databases/${DB_ID}/query`, { filter: { property: '來源', select: { equals: label } }, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
    for (const p of r.results) { const d = p.properties.日期?.date?.start; if (d) rows.push({ id: p.id, date: d.slice(0, 10) }); }
    cursor = r.has_more ? r.next_cursor : null;
  } while (cursor);
  const { keep, trash } = retention(rows, today);
  for (const id of trash) await api('PATCH', `/pages/${id}`, { archived: true });
  console.log(`保留 ${keep.length} 份${trash.length ? `，${trash.length} 份太舊移到 Notion 垃圾桶` : ''}`);
} catch (e) {
  console.error('備份失敗：' + e.message);
  process.exitCode = 1;
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
