#!/usr/bin/env bash
# Starts (or restarts) the server in its own session so it outlives the command that started it.
# Codespaces puts secrets in the environment of lifecycle commands; SSH shells read them from this file.
set -e
cd "$(dirname "$0")/.."
if [ -z "$ACCESS_CODES" ] && [ -f /workspaces/.codespaces/shared/user-secrets-envs.json ]; then
  ACCESS_CODES=$(node -e 'console.log(require("/workspaces/.codespaces/shared/user-secrets-envs.json").ACCESS_CODES || "")')
  export ACCESS_CODES
fi
export NODE_ENV=production TRUST_PROXY=1 SCANS_PER_HOUR=${SCANS_PER_HOUR:-6}
pkill -f "node src/server.js" || true
setsid -f node src/server.js > /tmp/storefront-guard.log 2>&1 < /dev/null
sleep 2
cat /tmp/storefront-guard.log
