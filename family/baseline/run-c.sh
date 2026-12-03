#!/bin/bash
# 第 3 段標準答案：全新資料夾、邀請制關、密碼登入關、教練功能關，跑 record-c.mjs
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
COMPOSE_DIR="${COMPOSE_DIR:-$HOME/LocalData/code/opengym-baseline}"
export RUN="run-c-$(date +%Y%m%d-%H%M%S)"
echo "這次的資料夾：${COMPOSE_DIR}/runs/${RUN}"
cd "${COMPOSE_DIR}"
INVITE_ONLY=0 PASSWORD_LOGIN=0 TRAINERS=off docker-compose up -d --force-recreate api >/dev/null 2>&1
until curl -sf localhost:8080/api/health >/dev/null; do sleep 1; done
cd "${HERE}" && node record-c.mjs
