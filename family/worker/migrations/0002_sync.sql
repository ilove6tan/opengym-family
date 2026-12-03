-- 第 2 段：每人資料一筆一列（D16）。規則見 現況/B02_同步.md、現況/資料表設計.md
-- 每人一列：版本號、寫入編號、最上層欄位順序
CREATE TABLE docs (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  rev     INTEGER NOT NULL,
  wid     TEXT NOT NULL,
  keys    TEXT NOT NULL,            -- 最上層欄位順序（JSON 陣列）
  sig     INTEGER NOT NULL DEFAULT 0, -- 整份的總指紋（sync-rows.js rowSig 加總），手機用來檢查自己那份沒壞
  updated INTEGER NOT NULL,         -- 最後上傳時間（毫秒）
  pulled  INTEGER                   -- 最後下載時間（毫秒，原版 lastPull，最多 10 分鐘記一次）
);

-- 每人每筆資料一列。p：'$' 最上層欄位、'#' 清單順序、其他是清單名；k：欄位名或項目的鍵
-- 刪掉的列留著（gone=1、沒有內容），讓別的手機問「之後改了什麼」時知道要刪
CREATE TABLE doc_rows (
  user_id TEXT NOT NULL,
  p       TEXT NOT NULL,
  k       TEXT NOT NULL,
  rev     INTEGER NOT NULL,         -- 最後在哪個版本改的（含刪除）
  gone    INTEGER NOT NULL DEFAULT 0,
  h       TEXT,                     -- 內容指紋，比對手機以為的舊版用
  stamp   REAL NOT NULL DEFAULT 0,  -- 這列最大的時間戳（原版 highestStamp 用）
  data    TEXT,                     -- 內容（原樣 JSON 文字）
  PRIMARY KEY (user_id, p, k)
);
CREATE INDEX doc_rows_rev ON doc_rows(user_id, rev);
CREATE INDEX doc_rows_stamp ON doc_rows(user_id, gone, stamp);
