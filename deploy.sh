#!/usr/bin/env bash
# One-step deploy for ews-hrms. Run from the repo root (/var/www/ews-hrms).
#   ./deploy.sh
#
# What it does, in order:
#   1. git pull                 (latest code)
#   2. build DATABASE_URL       (from server/.env, once, for this session)
#   3. prisma migrate deploy     (apply any pending DB migrations; no-op if caught up)
#   4. npm run build            (server incl. prisma generate, then client)
#   5. pm2 restart all          (reloads the API with the new code)
#   6. publish client/dist      (only if WEB_ROOT is set below)
#
# Then hard-refresh the browser (Ctrl+F5).

set -euo pipefail

cd "$(dirname "$0")"

# --- The ONE thing you may need to edit: where nginx serves the frontend ---
# Leave empty to skip the auto-publish and do your normal copy by hand.
WEB_ROOT=""
# e.g. WEB_ROOT="/var/www/ews-hrms-web-root"

hr() { printf '\n\033[1;36m==> %s\033[0m\n' "$1"; }

# 1. Pull
hr "1/6  git pull"
if ! git diff --quiet || ! git diff --staged --quiet; then
  echo "   working tree has uncommitted changes — they may block the pull."
  echo "   Commit or discard them first (git status), then re-run. Aborting."
  git status --short
  exit 1
fi
git pull

# 2. DATABASE_URL (prisma CLI reads it from the shell env, not from ./.env)
hr "2/6  export DATABASE_URL (from server/.env)"
export DATABASE_URL="$( (cd server && node -e "require('dotenv/config');const{env}=require('./src/config/env');process.stdout.write(env.DATABASE_URL)") )"
[ -n "$DATABASE_URL" ] || { echo "   could not build DATABASE_URL — check server/.env (DB_HOST/DB_USER/DB_PASSWORD/DB_NAME)."; exit 1; }
echo "   db: ${DATABASE_URL%%@*}@${DATABASE_URL##*@}"

# 3. Migrations (idempotent: 'no pending' when already applied)
hr "3/6  npx prisma migrate deploy"
( cd server && npx prisma migrate deploy --schema ../prisma/schema.prisma )
echo "   (if this hit P3009 'failed migration', fix that first: npx prisma migrate resolve --applied <name>)"

# 4. Build both (server incl. prisma generate, then client)
hr "4/6  npm run build (server + client)"
npm run build

# 5. Restart the API
hr "5/6  pm2 restart all"
pm2 restart all

# 6. Publish frontend
hr "6/6  publish client/dist"
if [ -n "$WEB_ROOT" ]; then
  rsync -a --delete client/dist/ "$WEB_ROOT/"
  echo "   published to $WEB_ROOT"
else
  echo "   WEB_ROOT not set — copy client/dist/ to your nginx web root manually."
fi

hr "done"
echo "Now hard-refresh the browser (Ctrl+F5) and smoke-test."
echo "  - Salary tab -> Calculate   (statutory engine: PF/ESIC/PT)"
echo "  - Configuration -> Calculation  (PF Wage Cap = 25000)"
echo "  - WFH Allocation tab      (500 should be gone)"
