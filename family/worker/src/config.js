// 讀設定：寫法照原版 api/server.js 頂端（同樣的字當開、同樣的預設值）
const on = v => /^(1|true|yes|on)$/i.test(v || '');
const notOff = v => !/^(0|false|no|off)$/i.test(v || '');

export function configOf(env) {
  const ORIGIN = env.ORIGIN || 'http://localhost:8787';
  const lang = String(env.DEFAULT_LANG || '').trim();
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) {
    throw new Error('SESSION_SECRET 沒設定或太短（至少 32 字）');
  }
  return {
    RP_ID: env.RP_ID || 'localhost',
    ORIGIN,
    RP_NAME: env.RP_NAME || 'openGym',
    INVITE_ONLY: on(env.INVITE_ONLY),
    FIRST_USER_ADMIN: on(env.FIRST_USER_ADMIN),
    ALLOW_GUEST: notOff(env.ALLOW_GUEST),
    // 第 4 段家人教練：原版預設關，家裡要用所以 wrangler 設定裡打開
    TRAINERS: on(env.TRAINERS),
    // 第 6 段 AI 助理連接器：個人金鑰原版預設開（API_TOKENS=off 才關）；/mcp 原版要 MCP=on，wrangler 設定裡打開
    API_TOKENS: notOff(env.API_TOKENS),
    MCP: on(env.MCP),
    DEFAULT_LANG: /^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})?$/.test(lang) ? lang : '',
    SESSION_DAYS: Math.max(1, +(env.SESSION_DAYS || 90) || 90),
    SECURE: /^https:/i.test(ORIGIN) ? ' Secure;' : '',
    SAME_SITE: /^strict$/i.test(env.SESSION_SAMESITE || '') ? 'Strict' : 'Lax',
    SECRET: env.SESSION_SECRET,
    // 第 5 段推播：鑰匙放 Cloudflare 機密設定（原版放 data/vapid.json、沒有就自己產生）
    // 簽章裡的聯絡方式照原版：VAPID_SUBJECT 沒設時，https 網站用網址，本機用 mailto:admin@localhost
    VAPID: env.VAPID_PUBLIC && env.VAPID_PRIVATE
      ? { publicKey: env.VAPID_PUBLIC, privateKey: env.VAPID_PRIVATE, subject: env.VAPID_SUBJECT || (/^https:/i.test(ORIGIN) ? ORIGIN : 'mailto:admin@localhost') }
      : null,
  };
}
