#!/usr/bin/env bash
# One alert check. The crypto-grabber timer runs this every 5 minutes as the "cg" user.
# It first pulls any files you uploaded to GitHub, so the server always runs your latest version.
set -uo pipefail
DIR=/opt/crypto-grabber
cd "$DIR" || exit 1
# one check at a time: a manual run (cg brief, cg test...) waits for a running timer check to finish
exec 9>"${HOME:-/var/lib/cg}/run.lock"
flock -w 600 9 || { echo "another check is still running"; exit 0; }
before=$(sha1sum bot/package.json 2>/dev/null | cut -c1-40)
timeout 60 git pull -q --ff-only 2>/dev/null || echo "could not update from GitHub, using the current copy"
after=$(sha1sum bot/package.json 2>/dev/null | cut -c1-40)
if [ "$before" != "$after" ] || [ ! -d bot/node_modules/playwright ]; then
  echo "dependencies changed, reinstalling"
  (cd bot && npm install --no-audit --no-fund --silent && npx playwright install chromium) || true
fi
# 🚨 pump watch every check, 🧭 regime check once an hour: run from here so no extra services or admin rights are needed.
# Skipped when cg update has installed their own timers (then those run them instead).
if [ -f bot/pump.js ] && ! systemctl is-active --quiet crypto-grabber-pump.timer 2>/dev/null; then
  timeout 90 node bot/pump.js || echo "pump watch failed"
fi
if [ -f bot/regime.js ] && ! systemctl is-active --quiet crypto-grabber-regime.timer 2>/dev/null; then
  stamp="${HOME:-/var/lib/cg}/regime.hour"; hr=$(date -u +%Y%m%d%H)
  if [ "$(cat "$stamp" 2>/dev/null)" != "$hr" ]; then echo "$hr" > "$stamp"; timeout 120 node bot/regime.js || echo "regime check failed"; fi
fi
# 🔮 the ETH next-day call (and grading yesterday's): first check after each UTC daily close
if [ -f bot/predict.js ]; then
  pstamp="${HOME:-/var/lib/cg}/predict.day"; pday=$(date -u +%Y%m%d)
  if [ "$(cat "$pstamp" 2>/dev/null)" != "$pday" ]; then echo "$pday" > "$pstamp"; timeout 90 node bot/predict.js || echo "prediction failed"; fi
fi
exec node bot/alert.js
