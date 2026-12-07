#!/bin/bash
# 正式站上線（也用在之後每次更新）：每一步沒過就停，最後網站真的回應了才印「上線完成」
#   scripts/go-live.sh
# 順序：查額度 → 機密檔 → 打包網頁 → 全部檢查（本機，沒過就不碰雲端）→ 第一次才建資料庫 → 建資料表 → 傳上 Cloudflare → 確認網站活著 → 第一次才發邀請碼
# 照臨時站 ~/LocalData/opengym-trials/mcptrial/deploy.sh 的做法，差在機密不寫進設定檔
set -e
W="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$W/../.." && pwd)"
SECRETS="$HOME/LocalData/opengym-secrets/prod.json"
SITE="https://gym.ilove6tan.workers.dev"
LOG="$HOME/LocalData/opengym-secrets/go-live-test.log"
WR="$W/node_modules/.bin/wrangler"
# 跟 wrangler.jsonc 的 account_id 一樣；查額度的腳本要用
export CLOUDFLARE_ACCOUNT_ID=e169472eaf9d6cdbad4abbb4eae96c16
cd "$W"

# 1. 今天額度用超過 20% 就停（跟撲克網站共用免費額度，D36）
node scripts/quota-check.mjs || { echo "額度不夠，今天不上線"; exit 1; }

# 2. 機密檔：沒有就產生，有就沿用（不重產）
node scripts/make-secrets.mjs

# 3. 打包網頁：前端建置 → 組成 public/
(cd "$ROOT/frontend" && npm run build >/dev/null) || { echo "前端建置失敗，沒有上線"; exit 1; }
node scripts/build-assets.mjs || { echo "靜態檔組裝失敗，沒有上線"; exit 1; }

# 4. 全部檢查，沒過就停
# 安全檢查預設用 8813 埠，興麥平台本機伺服器也用 8813，這裡換一個避開
SEC_PORT=8833 npm test > "$LOG" 2>&1 || { echo "檢查沒過，沒有上線，看 ${LOG}"; exit 1; }
echo "全部檢查通過"

# 5. 第一次才建資料庫；不讓 wrangler 自己改設定檔，ID 由這裡填
FIRST_TIME=0
if sed -n '1,/"env"/p' wrangler.jsonc | grep -q '"database_name": "gym", "database_id": "local-only"'; then
  FIRST_TIME=1
  ID=$("$WR" d1 create gym --update-config=false 2>&1 | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)
  [ -n "$ID" ] || { echo "建資料庫失敗，沒有上線"; exit 1; }
  sed -i '' "s/\"database_name\": \"gym\", \"database_id\": \"local-only\"/\"database_name\": \"gym\", \"database_id\": \"${ID}\"/" wrangler.jsonc
  grep -q "\"database_id\": \"${ID}\"" wrangler.jsonc || { echo "資料庫 ID 沒填進設定檔，沒有上線"; exit 1; }
  echo "資料庫建好了：${ID}（設定檔已更新，記得存 git）"
fi

# 6. 建資料表（只跑還沒跑過的）
"$WR" d1 migrations apply DB --remote

# 7. 傳上 Cloudflare：機密一起帶（同樣的值，重帶不會變）
"$WR" deploy --secrets-file "$SECRETS"

# 8. 網站真的回應了才算數
OK=0
for i in $(seq 1 20); do curl -sf "${SITE}/api/health" >/dev/null && { OK=1; break; }; sleep 3; done
[ "$OK" = 1 ] || { echo "傳上去了但網站沒回應，先別給家人網址；看 Cloudflare 後台的錯誤紀錄"; exit 1; }
curl -sf "${SITE}/" | grep -q '<title>' || { echo "接口活著但首頁打不開，先別給家人網址"; exit 1; }

# 9. 第一次才發邀請碼（已經有人註冊就會自己跳過）
if [ "$FIRST_TIME" = 1 ]; then node scripts/first-invite.mjs --remote; fi

echo "上線完成：${SITE}"
