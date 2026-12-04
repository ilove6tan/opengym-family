#!/bin/bash
# 家人操作卡截圖：乾淨資料庫、邀請制開，Charlie 用第一張碼註冊當管理員、發一張碼給媽，再跑指定的腳本
S="$(cd "$(dirname "$0")" && pwd)"; W="$(cd "$S/../.." && pwd)"
pkill -f "wrangler dev --env localtest --port 8814"; sleep 1
P="$(mktemp -d)"
cd "$W" && ./node_modules/.bin/wrangler d1 migrations apply DB --env localtest --local --persist-to "$P" >/dev/null 2>&1
./node_modules/.bin/wrangler d1 execute DB --env localtest --local --persist-to "$P" --command "INSERT INTO invites (code, used_by, created, data) VALUES ('FIRSTCODE0000001', NULL, '2026-12-04T00:00:00Z', '{}')" >/dev/null 2>&1
VK="$(node -e 'const k=require("web-push").generateVAPIDKeys();console.log(k.publicKey+" "+k.privateKey)')"
./node_modules/.bin/wrangler dev --env localtest --port 8814 --persist-to "$P" --log-level error --var ORIGIN:http://localhost:8814 --var RP_ID:localhost --var INVITE_ONLY:1 --var TRAINERS:on --var MCP:on --var VAPID_PUBLIC:${VK% *} --var VAPID_PRIVATE:${VK#* } --var SESSION_SECRET:"$(openssl rand -hex 32)" > "$S/dev.log" 2>&1 &
DEV=$!
for i in $(seq 1 60); do curl -sf http://localhost:8814/api/health >/dev/null && break; sleep 0.5; done
read CODE CHARLIE_SID <<< "$(node "$S/prep.mjs")"; export CODE CHARLIE_SID
cd "$S" && node "${1:-cards.mjs}"; R=$?
kill $DEV 2>/dev/null; wait $DEV 2>/dev/null
exit $R
