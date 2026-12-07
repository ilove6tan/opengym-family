#!/bin/bash
# 正式站上線（也用在之後每次更新）：每一步沒過就停，最後網站真的回應了才印「上線完成」
#   scripts/go-live.sh
# 順序：程式都存 git 了 → 查額度 → 機密檔 → 打包網頁 → 全部檢查（本機，沒過就不碰雲端）→ 第一次才建資料庫（ID 存 git 推上）
#       → 建資料表 → 傳上 Cloudflare → 確認網站活著 → 第一次才發邀請碼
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

# 第一次上線：設定檔的正式資料庫 ID 還是 local-only（只看 env 之前那段，本機測試那段名稱不同）
FIRST_TIME=0
if sed -n '1,/"env"/p' wrangler.jsonc | grep -q '"database_name": "gym", "database_id": "local-only"'; then FIRST_TIME=1; fi

# 0. 程式都存 git、推上 GitHub 了才上線：線上跑的要跟公開倉庫一樣（D5 授權），退回時才對得上（操作步驟第 2 段）
[ -z "$(git -C "$ROOT" status --porcelain)" ] || { echo "程式倉庫還有沒存 git 的改動，先存 git 再上線"; git -C "$ROOT" status --short | head; exit 1; }
git -C "$ROOT" fetch -q origin family
[ "$(git -C "$ROOT" rev-parse HEAD)" = "$(git -C "$ROOT" rev-parse origin/family)" ] || { echo "本機跟 GitHub 的 family 分支不一樣，先推上 GitHub 再上線"; exit 1; }

# 1. 今天額度用超過 20% 就停（跟撲克網站共用免費額度，D36）
node scripts/quota-check.mjs || { echo "額度檢查沒過（額度不夠，或登入過期、查不到用量，原因看上面那行），今天不上線"; exit 1; }

# 2. 機密檔：第一次沒有就產生；之後一定要沿用舊的
#    換電腦後機密檔不見了，不能產生新的蓋掉：推播鑰匙一換家人通知全失效、簽章一換全家要重新登入
if [ "$FIRST_TIME" = 0 ] && [ ! -f "$SECRETS" ]; then
  echo "正式站已經上線過，但這台電腦沒有機密檔 ${SECRETS}，停下來；先找回舊的機密檔（不要重新產生）"
  exit 1
fi
node scripts/make-secrets.mjs

# 3. 打包網頁：前端建置 → 組成 public/
(cd "$ROOT/frontend" && npm run build >/dev/null) || { echo "前端建置失敗，沒有上線"; exit 1; }
node scripts/build-assets.mjs || { echo "靜態檔組裝失敗，沒有上線"; exit 1; }

# 4. 全部檢查，沒過就停
# 安全檢查預設用 8813 埠，興麥平台本機伺服器也用 8813，這裡換一個避開
SEC_PORT=8833 npm test > "$LOG" 2>&1 || { echo "檢查沒過，沒有上線，看 ${LOG}"; exit 1; }
echo "全部檢查通過"

# 5. 第一次才建資料庫；不讓 wrangler 自己改設定檔，ID 由這裡填，馬上存 git 推上
if [ "$FIRST_TIME" = 1 ]; then
  ID=$("$WR" d1 create gym --update-config=false 2>&1 | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)
  [ -n "$ID" ] || { echo "建資料庫失敗，沒有上線"; exit 1; }
  sed -i '' "s/\"database_name\": \"gym\", \"database_id\": \"local-only\"/\"database_name\": \"gym\", \"database_id\": \"${ID}\"/" wrangler.jsonc
  grep -q "\"database_id\": \"${ID}\"" wrangler.jsonc || { echo "資料庫 ID 沒填進設定檔，沒有上線"; exit 1; }
  git -C "$ROOT" commit -q -m "family: production D1 id (created by go-live.sh)" -- family/worker/wrangler.jsonc
  git -C "$ROOT" push -q origin family || { echo "資料庫建好了但推不上 GitHub，沒有上線；先推上去再重跑"; exit 1; }
  echo "資料庫建好了：${ID}（設定檔已存 git、推上 GitHub）"
fi

# 6. 建資料表（只跑還沒跑過的）
#    在傳程式之前跑：資料表只加不刪（操作步驟第 2 段），所以下一步失敗時舊程式照樣讀得懂
"$WR" d1 migrations apply DB --remote

# 7. 傳上 Cloudflare：機密一起帶（同樣的值，重帶不會變）
"$WR" deploy --secrets-file "$SECRETS"

# 8. 網站真的回應了才算數
OK=0
for i in $(seq 1 20); do curl -sf "${SITE}/api/health" >/dev/null && { OK=1; break; }; sleep 3; done
[ "$OK" = 1 ] || { echo "傳上去了但網站沒回應，先別給家人網址；看 Cloudflare 後台的錯誤紀錄"; exit 1; }
curl -sf "${SITE}/" | grep -q '<title>' || { echo "接口活著但首頁打不開，先別給家人網址"; exit 1; }

# 9. 第一次才發邀請碼；沒發成功不擋（網站已經上線），但要講清楚怎麼補
if [ "$FIRST_TIME" = 1 ]; then
  node scripts/first-invite.mjs --remote || echo "網站上線了，但第一張邀請碼沒發成功；補跑：node scripts/first-invite.mjs --remote"
fi

echo "上線完成：${SITE}"
