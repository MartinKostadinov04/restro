#!/bin/sh
# `restro-demo-club`, in staging's web container: fills staging's demo club (#700, D216). A person
# starts it in Coolify's terminal and answers three questions; nothing else starts it. What it may
# write is decided by apps/web/scripts/lib/staging-guard.ts. The password is typed, never a setting,
# and never shown. Safe to run again: it brings the club back to the same state.
set -eu

if [ ! -t 0 ]; then
  echo "restro-demo-club is started by a person, in a terminal." >&2
  exit 1
fi

echo "This sets up the demo club on STAGING's database."
printf 'Type the word staging to go on: '
read -r target

printf 'One password for all demo accounts, 8 characters or more (it is not shown): '
trap 'stty echo' EXIT
trap 'exit 130' INT TERM
stty -echo
IFS= read -r password
stty echo
echo

printf 'Also set up a night in progress? Type yes or no: '
read -r night
case "$night" in
  yes) night=true ;;
  no) night=false ;;
  *)
    echo "Please answer yes or no. Nothing was changed." >&2
    exit 1
    ;;
esac

cd /app/apps/web
RESTRO_DEMO_TARGET="$target" STAGING_DEMO_PASSWORD="$password" SEED_NIGHT="$night" \
  node --disable-warning=ExperimentalWarning --experimental-transform-types \
  --import ./scripts/register-ts.mjs ./scripts/seed-demo-staging.ts
