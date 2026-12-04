-- 第 4 段：家人教練（改動單 2026-12-04_第四段家人教練「怎麼搬」）
-- 教練關係整份一列：原版 org.json（教練名單、教練碼、連線、同意書），家裡只有 4 人很小，
-- 每次請求讀出來交給原版 org-store.js 處理，有改再寫回；ver 防兩個請求同時改（讀到的版本還在才寫）
CREATE TABLE org (
  id   INTEGER PRIMARY KEY CHECK (id = 1),
  ver  INTEGER NOT NULL,
  data TEXT NOT NULL
);

-- 每個家人的分享紀錄：原版 share/<帳號>.json 的三個清單，各拆一張表，每筆一列（原樣 JSON 放 data）
-- seq 是寫入順序（原版清單的順序）；保留期限照原版 share-log.js，每次寫入時三張表一起清
-- 誰看過、誰改過什麼：紀錄 365 天、最多 5,000 筆；「同一天同一人看同一類」合成一筆（day、cat、actor 拿來找那筆）
CREATE TABLE share_log (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT NOT NULL,
  at        INTEGER NOT NULL,
  access    TEXT,                       -- 看過的那種才有：day|cat|actor kind|actor id
  data      TEXT NOT NULL
);
CREATE INDEX share_log_member ON share_log(member_id, seq);
CREATE INDEX share_log_access ON share_log(member_id, access);

-- 收件匣：教練的建議、留言、通知；回過的 365 天後清、最多 500 筆
CREATE TABLE share_inbox (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT NOT NULL,
  data      TEXT NOT NULL
);
CREATE INDEX share_inbox_member ON share_inbox(member_id, seq);

-- 可復原的修改：30 天、最多 300 筆
CREATE TABLE share_undo (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT NOT NULL,
  at        INTEGER NOT NULL,
  data      TEXT NOT NULL
);
CREATE INDEX share_undo_member ON share_undo(member_id, seq);
