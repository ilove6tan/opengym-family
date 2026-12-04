-- 第 4 段（D25）：訓練紀錄那幾列多存日期和精簡內容，教練看家人進度時舊紀錄不用整筆解析
-- d：訓練日期（項目的 d 欄，不是文字就空著）；lite：項目去掉 entries（每組細節）後的 JSON
-- 只有 p = 'workouts' 的列會填；同步的讀寫、指紋、合併都不看這兩欄
ALTER TABLE doc_rows ADD COLUMN d TEXT;
ALTER TABLE doc_rows ADD COLUMN lite TEXT;
UPDATE doc_rows SET
  d = CASE WHEN json_type(data, '$.d') = 'text' THEN json_extract(data, '$.d') END,
  lite = CASE WHEN json_type(data) = 'object' THEN json_remove(data, '$.entries') END
WHERE p = 'workouts' AND gone = 0 AND json_valid(data);
CREATE INDEX doc_rows_date ON doc_rows(user_id, p, d);
