-- 第 6 段：AI 助理連接器（改動單 2026-12-04_第六段AI助理連接器）
-- 個人金鑰：原版 db.json apiTokens。設定頁自己發的、Claude 連線時同意頁發的都在這裡
-- hash：金鑰的 SHA-256（原版 h），金鑰本身不存；data：原版那一筆整份（名稱、範圍、到期、用過時間、連接器資料）
CREATE TABLE api_tokens (
  id      TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  hash    TEXT NOT NULL UNIQUE,
  exp     INTEGER,
  data    TEXT NOT NULL
);
CREATE INDEX api_tokens_user ON api_tokens(user_id);

-- 連接器的 client：原版 db.json oauthClients（Claude 每次重新連線會註冊一個新的）；data：原版那一筆整份
CREATE TABLE oauth_clients (
  id   TEXT PRIMARY KEY,
  used INTEGER NOT NULL,
  data TEXT NOT NULL
);

-- 原版放記憶體的兩個表：等同意中的請求（pending，10 分鐘）、一次性代碼（codes，10 分鐘）
-- Cloudflare 每次請求可能在不同機器，記憶體不共用，跟 Face ID 挑戰碼一樣放 D1
-- k：'r:' 加請求編號，或 'c:' 加代碼；at：建立時間（毫秒）
CREATE TABLE oauth_parked (
  k    TEXT PRIMARY KEY,
  at   INTEGER NOT NULL,
  data TEXT NOT NULL
);
