# 家庭版（opengym-family）

這是 [openGym](https://github.com/DuarteSantos8/openGym) v1.4.6 的家庭版分支，給一個家庭 4 個人自用，正在改寫成 Cloudflare Workers＋D1。授權照原版 AGPL-3.0。

- `baseline/`：原版 v1.4.6 的「標準答案」。改寫版每改一個接口，都要跑同一批操作比對
  - `run-all.sh`：從零重錄（需要本機 Docker 跑原版，啟動檔在倉庫外）
  - `record.mjs`：錄製腳本，每步寫明在測什麼
  - `recordings/`：錄下來的請求和回應，測試帳號、密碼都是假的，金鑰已遮蔽
  - `fixtures/`：從原版畫面實際操作得到的資料樣本
  - `screens/`：原版畫面截圖
