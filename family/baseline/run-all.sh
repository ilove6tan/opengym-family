#!/bin/bash
# 從零重錄一次標準答案：新的資料夾 → 關邀請制跑第一段 → 開邀請制跑第二段
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
COMPOSE_DIR="${COMPOSE_DIR:-$HOME/LocalData/code/opengym-baseline}"
export RUN="run-$(date +%Y%m%d-%H%M%S)"
echo "這次的資料夾：${COMPOSE_DIR}/runs/${RUN}"
cd "${COMPOSE_DIR}"
INVITE_ONLY=0 docker-compose up -d --force-recreate api >/dev/null 2>&1
until curl -sf localhost:8080/api/health >/dev/null; do sleep 1; done
cd "${HERE}" && rm -f recordings/shared-state.json && node record.mjs a
cd "${COMPOSE_DIR}"
INVITE_ONLY=1 docker-compose up -d --force-recreate api >/dev/null 2>&1
until curl -sf localhost:8080/api/health >/dev/null; do sleep 1; done
cd "${HERE}" && node record.mjs b
