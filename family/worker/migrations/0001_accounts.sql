-- 第 1 段：帳號、Face ID、邀請碼、挑戰碼
-- 原則（現況/資料表設計.md）：要查的欄位拉出來，其餘整筆原樣放 data（JSON 文字）

CREATE TABLE users (
  id       TEXT PRIMARY KEY,
  name     TEXT NOT NULL,              -- 不唯一：原版 Face ID 註冊不檢查同名
  admin    INTEGER NOT NULL DEFAULT 0,
  owner    INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  created  TEXT NOT NULL,
  data     TEXT NOT NULL DEFAULT '{}'  -- 其餘欄位，例如 sv（登出所有裝置的版本）、invitedBy
);

CREATE TABLE passkeys (
  id        TEXT PRIMARY KEY,          -- Face ID 憑證編號
  user_id   TEXT NOT NULL REFERENCES users(id),
  created   TEXT,
  last_used TEXT,
  data      TEXT NOT NULL              -- publicKey、counter、transports、name
);
CREATE INDEX passkeys_user ON passkeys(user_id);

CREATE TABLE invites (
  code    TEXT PRIMARY KEY,
  used_by TEXT,
  created TEXT NOT NULL,
  data    TEXT NOT NULL                -- note、createdBy、usedAt
);

-- 原版放在伺服器記憶體；Cloudflare 每次請求可能在不同機器，改放這裡。用一次就刪、5 分鐘過期
CREATE TABLE challenges (
  cid  TEXT PRIMARY KEY,
  exp  INTEGER NOT NULL,               -- 毫秒時間戳
  data TEXT NOT NULL                   -- kind、challenge、name、uid、code
);
CREATE INDEX challenges_exp ON challenges(exp);
