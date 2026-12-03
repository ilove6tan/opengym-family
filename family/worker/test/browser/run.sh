#!/bin/bash
# 每次從乾淨資料庫跑 A8：停舊伺服器、換新資料庫、開伺服器、註冊登入、跑測試、停伺服器
S="$(cd "$(dirname "$0")" && pwd)"
# 暫存（資料庫、截圖、登入憑證）放這裡，不進 git
[ -f "$S/secret.txt" ] || openssl rand -hex 32 > "$S/secret.txt"
W="$(cd "$S/../.." && pwd)"
pkill -f "wrangler dev --env localtest --port 8796" ; sleep 1
mkdir -p "$S/old" && mv "$S/persist" "$S/old/persist-$(date +%s)" 2>/dev/null; mkdir "$S/persist"
cd "$W" && ./node_modules/.bin/wrangler d1 migrations apply DB --env localtest --local --persist-to "$S/persist" >/dev/null 2>&1
./node_modules/.bin/wrangler dev --env localtest --port 8796 --persist-to "$S/persist" --log-level error --var ORIGIN:http://localhost:8796 --var RP_ID:localhost --var INVITE_ONLY:0 --var SESSION_SECRET:"$(cat "$S/secret.txt")" > "$S/dev.log" 2>&1 &
DEV=$!
for i in $(seq 1 60); do curl -sf http://localhost:8796/api/health >/dev/null && break; sleep 0.5; done
cd "$S" && node login.mjs && node a8.mjs; R=$?
kill $DEV 2>/dev/null; wait $DEV 2>/dev/null
exit $R
