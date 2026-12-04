-- 第 6 段（資料庫用量）：手機分頁下載「某版本之後改了什麼」照 (rev, p, k) 排序、從上一頁的位置接著拿
-- 舊索引只有 (user_id, rev)：每一頁都要把這段版本的列全部翻過、排好序再挑（5 年份第一次下載翻 1.2 萬列）
-- 新索引照同樣的順序排好，每頁從上次的位置接著讀、拿夠就停（test/d1-budget.mjs 量）
CREATE INDEX doc_rows_rev_pk ON doc_rows(user_id, rev, p, k);
DROP INDEX doc_rows_rev;
