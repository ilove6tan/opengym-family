-- 第 5 段：推播提醒（改動單 2026-12-04_第五段推播提醒）
-- 推播訂閱：原版 db.json subs。每支手機（瀏覽器）一列；rowid 就是原版陣列的順序（重新訂閱移到最後、超過 20 筆刪最舊的）
-- data：原版那一筆其餘的欄位（keys、deviceId、created）
CREATE TABLE push_subs (
  endpoint TEXT PRIMARY KEY,
  user_id  TEXT NOT NULL,
  data     TEXT NOT NULL
);
CREATE INDEX push_subs_user ON push_subs(user_id);

-- 正在練（D28，原第二批）：原版放記憶體的 presence。訓練畫面開著時手機每 20 秒回報一次
-- updated：最後一次回報（毫秒）；hidden_at：畫面收到背景的時間（沒有就是 NULL）；data：畫面給的進度（動作、組數、開始時間）
CREATE TABLE presence (
  user_id   TEXT PRIMARY KEY,
  updated   INTEGER NOT NULL,
  hidden_at INTEGER,
  data      TEXT NOT NULL
);
