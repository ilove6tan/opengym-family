#!/bin/bash
# 第 5 段標準答案：全新資料夾、邀請制關、密碼登入關、教練功能開，跑 record-e.mjs
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
COMPOSE_DIR="${COMPOSE_DIR:-$HOME/LocalData/code/opengym-baseline}"
export RUN="run-e-$(date +%Y%m%d-%H%M%S)"
echo "這次的資料夾：${COMPOSE_DIR}/runs/${RUN}"
cd "${COMPOSE_DIR}"
INVITE_ONLY=0 PASSWORD_LOGIN=0 TRAINERS=on docker-compose up -d --force-recreate api >/dev/null 2>&1
until curl -sf localhost:8080/api/health >/dev/null; do sleep 1; done
cd "${HERE}" && node record-e.mjs
