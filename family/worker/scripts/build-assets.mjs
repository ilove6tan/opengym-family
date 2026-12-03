// 把原版前端和動作圖片組成 Cloudflare 靜態檔資料夾 public/
// 防什麼：少了動作圖片、檔案數超過 Cloudflare 上限 20,000 個、安全標頭沒帶上
// 範圍：frontend/dist（要先在 frontend/ 跑 npm run build）＋ catalogue/media
// 抓不到什麼：前端本身建置錯誤（那是 vite 的事）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const OUT = path.resolve(HERE, '../public');
const DIST = path.join(ROOT, 'frontend/dist');
const MEDIA = path.join(ROOT, 'catalogue/media');
const MAX_FILES = 20000;
const MAX_BYTES = 25 * 1024 * 1024;

if (!fs.existsSync(path.join(DIST, 'index.html'))) {
  console.error('找不到 frontend/dist/index.html，先在 frontend/ 跑 npm run build');
  process.exit(1);
}
fs.rmSync(OUT, { recursive: true, force: true });
fs.cpSync(DIST, OUT, { recursive: true });
fs.cpSync(MEDIA, path.join(OUT, 'exercise-media'), { recursive: true });

// 原版 web/Dockerfile 的 CONTENT_SECURITY_POLICY 和 web/nginx.conf.template 的標頭，原樣搬過來
const CSP = "default-src 'self'; script-src 'self' 'sha256-G6hveK3W3qL6wotsg9mMbpCvPnzXurSHhi8Jb3TS2Vc='; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; font-src 'self' data:; connect-src 'self' https: http:; worker-src 'self'; manifest-src 'self'; frame-src https://www.youtube-nocookie.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
const headers = `/*
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
  Referrer-Policy: same-origin
  Content-Security-Policy: ${CSP}

/assets/*
  Cache-Control: public, max-age=31536000, immutable

/exercise-media/*
  Cache-Control: public, max-age=2592000, immutable
  Cross-Origin-Resource-Policy: same-origin

/index.html
  Cache-Control: no-cache, must-revalidate

/sw.js
  Cache-Control: no-cache, must-revalidate
`;
fs.writeFileSync(path.join(OUT, '_headers'), headers);

// 檢查檔案數和單檔大小
let count = 0, biggest = { size: 0, file: '' };
const walk = d => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else {
      count++;
      const s = fs.statSync(p).size;
      if (s > biggest.size) biggest = { size: s, file: path.relative(OUT, p) };
    }
  }
};
walk(OUT);

// 本機測試用的小份（public-dev/）：wrangler dev 會監看每個靜態檔，1.3 萬個會讓它當掉（2026-12-03 實測 spawn EBADF）
// 只留每個動作資料夾前 20 個檔，正式上線用完整的 public/
const DEV = path.resolve(HERE, '../public-dev');
fs.rmSync(DEV, { recursive: true, force: true });
fs.cpSync(OUT, DEV, { recursive: true, filter: src => {
  const rel = path.relative(OUT, src);
  if (!rel.startsWith('exercise-media' + path.sep)) return true;
  if (fs.statSync(src).isDirectory()) return true;
  const dir = path.dirname(src);
  return fs.readdirSync(dir).sort().indexOf(path.basename(src)) < 20;
}});
console.log(`靜態檔 ${count} 個（上限 ${MAX_FILES}），最大 ${(biggest.size / 1048576).toFixed(1)} MB：${biggest.file}`);
if (count > MAX_FILES || biggest.size > MAX_BYTES) { console.error('超過 Cloudflare 靜態檔上限'); process.exit(1); }
