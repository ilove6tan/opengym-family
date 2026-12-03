-- 第 3 段：換機碼、找回碼；輸錯次數
-- 換機碼和找回碼只存雜湊（原版 device-link.js），碼本身只顯示一次
CREATE TABLE device_links (
  h       TEXT PRIMARY KEY,            -- 碼的雜湊
  user_id TEXT NOT NULL,
  exp     INTEGER NOT NULL,            -- 毫秒時間戳；換機碼 10 分鐘、找回碼 1 天
  data    TEXT NOT NULL                -- kind（recovery 才有）、by（誰產生的）、created
);
CREATE INDEX device_links_user ON device_links(user_id);

-- 原版放記憶體的兩種計數，Cloudflare 每次請求可能在不同機器，改放這裡
--   burst|地址：這一分鐘送了幾次（帳號類接口每個地址每分鐘 60 次）
--   link|地址：輸錯換機碼幾次（前 20 次不算，之後暫停 30 秒起、每次加倍、最多 15 分鐘，1 小時沒錯就忘掉）
CREATE TABLE strikes (
  k     TEXT PRIMARY KEY,
  n     INTEGER NOT NULL,
  start INTEGER NOT NULL,              -- burst：這一分鐘從哪時開始；link：最後一次輸錯
  until INTEGER NOT NULL DEFAULT 0     -- link：暫停到什麼時候
);
