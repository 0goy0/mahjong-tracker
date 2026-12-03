#!/bin/sh
# Deploy the latest main onto the Fly.io Sprite. Runs ON the Sprite (invoked by
# the GitHub Action via `sprite exec`). Idempotent and safe to re-run.
#
# Preserves everything untracked/gitignored: data/ (live DB, uploads, backups),
# .env.sprite (secrets), node_modules, client/dist. Only reinstalls deps / rebuilds
# the client when those inputs actually changed, to keep deploys fast and cheap.
set -e
APP="$HOME/mahjong-tracker"
cd "$APP"

OLD=$(git rev-parse HEAD 2>/dev/null || echo none)
echo "deploy: current HEAD $OLD"

git fetch --quiet origin main
git reset --hard origin/main
NEW=$(git rev-parse HEAD)
echo "deploy: updated to $NEW"

changed() { [ "$OLD" = none ] || git diff --name-only "$OLD" "$NEW" | grep -q "$1"; }

# Server deps: only on lockfile change (npm ci wipes node_modules, and npm's
# blocked install-scripts mean better-sqlite3 must be rebuilt from source after).
if [ "$OLD" = none ] || changed '^package\(-lock\)\?\.json'; then
  echo "deploy: package-lock changed -> npm ci + rebuild better-sqlite3"
  npm ci --omit=dev
  ( cd node_modules/better-sqlite3 && npm run build-release )
else
  echo "deploy: server deps unchanged -> skip"
fi

# Website: only when client source changed (needs dev deps + a vite build).
if [ "$OLD" = none ] || changed '^client/'; then
  echo "deploy: client changed -> rebuild website"
  npm --prefix client ci
  npm --prefix client run build
else
  echo "deploy: client unchanged -> skip"
fi

echo "deploy: restarting service"
sprite-env services restart mahjong --duration 3s || sprite-env services start mahjong --duration 3s

# The app re-sets the Telegram webhook on boot (PUBLIC_URL is set). Give it a
# moment, then confirm it took; the deploy fails loudly if the bot didn't come up.
sleep 6
set -a; . ./.env.sprite; set +a
node -e '
const TB=require("node-telegram-bot-api");
new TB(process.env.TELEGRAM_TOKEN,{}).getWebHookInfo()
  .then(i=>{ if(!i.url){console.error("deploy: webhook NOT set after restart"); process.exit(1);} console.log("deploy: webhook OK", i.url); })
  .catch(e=>{ console.error("deploy: getWebHookInfo failed:", e.message); process.exit(1); });
'
echo "deploy: done ✅"
