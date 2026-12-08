#!/bin/bash
# 手機 App 配對標準答案：全新資料夾、邀請制關、密碼登入關，跑 record-p.mjs
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
COMPOSE_DIR="${COMPOSE_DIR:-$HOME/LocalData/code/opengym-baseline}"
export RUN="run-p-$(date +%Y%m%d-%H%M%S)"
echo "這次的資料夾：${COMPOSE_DIR}/runs/${RUN}"
cd "${COMPOSE_DIR}"
INVITE_ONLY=0 PASSWORD_LOGIN=0 docker-compose up -d --force-recreate api >/dev/null 2>&1
until curl -sf localhost:8080/api/health >/dev/null; do sleep 1; done
cd "${HERE}" && node record-p.mjs
