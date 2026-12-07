#!/usr/bin/env node
// 正式站機密：產生登入簽章用的 SESSION_SECRET 和推播用的一對 VAPID 鑰匙，存到 iCloud 和 git 以外
//   node scripts/make-secrets.mjs
// 存在 ~/LocalData/opengym-secrets/prod.json（只有自己能讀），上線時 go-live.sh 跟程式一起傳上 Cloudflare
// 已經有就不重產：推播鑰匙一換，家人手機的通知全部失效、要每個人重開；簽章一換，全家要重新 Face ID 登入
// 只印檔案位置和公鑰前幾個字，不印密鑰
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import webpush from 'web-push';

const DIR = path.join(os.homedir(), 'LocalData/opengym-secrets');
const FILE = path.join(DIR, 'prod.json');

if (fs.existsSync(FILE)) {
  const s = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const missing = ['SESSION_SECRET', 'VAPID_PUBLIC', 'VAPID_PRIVATE'].filter(k => !s[k]);
  if (missing.length) { console.error(`機密檔少了 ${missing.join('、')}，請找 AI 看，不要自己刪檔重產`); process.exit(1); }
  console.log(`機密檔已經有了，沿用：${FILE}（推播公鑰開頭 ${s.VAPID_PUBLIC.slice(0, 8)}）`);
  process.exit(0);
}

fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
const vapid = webpush.generateVAPIDKeys();
const secrets = {
  SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
  VAPID_PUBLIC: vapid.publicKey,
  VAPID_PRIVATE: vapid.privateKey,
};
fs.writeFileSync(FILE, JSON.stringify(secrets, null, 2) + '\n', { mode: 0o600 });
console.log(`機密檔產生好了：${FILE}（推播公鑰開頭 ${secrets.VAPID_PUBLIC.slice(0, 8)}）`);
