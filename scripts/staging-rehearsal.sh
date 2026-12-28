#!/usr/bin/env bash
# Rehearses staging's move to its own Postgres (D216) on a throwaway GitHub machine, with the real
# docker-compose.staging.yml, the real images and the commands of the runbooks. Every secret, both
# databases and all the data are made up here and gone with the machine. It never reaches staging,
# Supabase or any account, and it refuses to run anywhere but on GitHub.
#
# The staging-database job of .github/workflows/images.yml runs it. It runs the file under the least
# favourable conditions a hosting platform may add: see platform.yml below.
set -euo pipefail

if [ "${GITHUB_ACTIONS:-}" != true ]; then
  echo "This rehearsal starts and deletes containers and volumes: it runs on GitHub only." >&2
  exit 1
fi

cd "$(dirname "$0")/.."
HELPERS=$PWD/scripts/staging-rehearsal
WORK=$RUNNER_TEMP/staging-rehearsal
SETTINGS=$WORK/settings.env
OFFERED=$WORK/offered.env
LOGS=$WORK/logs
PROJECT=restro-staging
OLD_HOST=old-db.example.test
ORIGIN=https://restro.example.test
DEMO_PASSWORD=ci-only-demo-not-a-secret
NODE_TS=(node --disable-warning=ExperimentalWarning --experimental-transform-types --import ./scripts/register-ts.mjs)
EXTRA=()
mkdir -p "$WORK/tls" "$WORK/socket" "$LOGS"
STARTED=$SECONDS

# ---------------------------------------------------------------------------------------- helpers

step() {
  [ -z "${OPEN_GROUP:-}" ] || echo '::endgroup::'
  OPEN_GROUP=1
  echo "::group::[$((SECONDS - STARTED)) s] $*"
}
fail() {
  echo "::error::$*" >&2
  exit 1
}
good() { echo "GOOD: $*"; }
same() { [ "$2" = "$3" ] || fail "$1: expected '$2', found '$3'"; good "$1"; }

# Settings live in one file, as they do in Coolify, and never in this shell: a shell variable would
# win over the file and hide a missing setting.
set_setting() {
  sed -i "/^$1=/d" "$SETTINGS"
  printf '%s=%s\n' "$1" "$2" >> "$SETTINGS"
}
take_away() { sed -i "/^$1=/d" "$SETTINGS"; }
setting() { sed -n "s/^$1=//p" "$SETTINGS"; }
secret() {
  local value
  value=$(openssl rand -hex 32)
  echo "::add-mask::$value" >&2
  printf '%s' "$value"
}

dc() {
  docker compose --project-name "$PROJECT" --env-file "$SETTINGS" \
    --file docker-compose.staging.yml --file "$WORK/platform.yml" "${EXTRA[@]}" "$@"
}
container() { dc ps --all --quiet "$1"; }
super() { docker exec -i "$(container database)" psql -U postgres -v ON_ERROR_STOP=1 -At "$@"; }
old() { docker exec -i old-db psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -At "$@"; }

DEPLOYS=0
# As Coolify does it: the old containers go first, the volumes stay, then everything starts.
deploy() {
  local status=0 name
  DEPLOYS=$((DEPLOYS + 1))
  name=$(container database)
  [ -z "$name" ] || docker logs "$name" > "$LOGS/database-$DEPLOYS.log" 2>&1
  dc down --timeout 60 > "$WORK/down.txt" 2>&1 || { cat "$WORK/down.txt"; fail 'the old containers did not go'; }
  dc up --detach --no-build > "$WORK/up.txt" 2>&1 || status=$?
  STEP_LOG=$LOGS/step-$DEPLOYS.log
  docker logs "$(container database-update)" > "$STEP_LOG" 2>&1 || true
  echo "--- what the database step said (deploy $DEPLOYS, ended with $status)"
  cat "$STEP_LOG"
  return "$status"
}
said() { grep -Eq -- "$1" "$STEP_LOG" || fail "the database step did not say: $1"; good "it said: $1"; }

# Web and the worker exist but were never started by this deploy.
stay_down() {
  local name
  for name in web worker; do
    same "$name was not started" 0001-01-01T00:00:00Z \
      "$(docker inspect --format '{{.State.StartedAt}}' "$(container "$name")")"
  done
}
refused() {
  if deploy; then fail "this deploy had to be refused: $1"; fi
  said "$1"
  said 'THE DATABASE STEP FAILED'
  stay_down
}
healthy() {
  local name state attempt
  for name in database sim-pos web worker; do
    for attempt in $(seq 1 100); do
      state=$(docker inspect --format '{{.State.Health.Status}}' "$(container "$name")")
      [ "$state" != healthy ] || break
      sleep 3
    done
    [ "$state" = healthy ] || {
      docker logs --tail 60 "$(container "$name")" 2>&1
      fail "$name is $state (looked $attempt times)"
    }
    good "$name is healthy"
  done
  same 'the database step ran once and ended well' 'exited 0' \
    "$(docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$(container database-update)")"
}
deployed() {
  deploy || { cat "$WORK/up.txt"; fail 'this deploy had to succeed'; }
  said 'THE DATABASE IS READY'
  healthy
}

# Everything in staging's database, as one number: tables, rights, rows and applied updates.
# Two lines do not count: pg_dump's own random word, and the counter behind the numbers of the
# applied updates, which Postgres never takes back (a skipped number means nothing).
fingerprint() {
  docker exec "$(container database)" pg_dump -U postgres restro |
    grep -v -e '^\\\(un\)\?restrict ' -e "setval('drizzle.__drizzle_migrations_id_seq'" |
    sha256sum | cut -d ' ' -f 1
}
# The next deploys carry these updates too, after the repository's own: name, SQL, name, SQL …
with_updates() {
  local folder
  folder=$(mktemp -d "$WORK/migrations-XXXX")
  cp -r packages/db/migrations/. "$folder"
  node --input-type=module - "$folder" "$@" << 'END'
import { readFileSync, writeFileSync } from 'node:fs'
const [folder, ...updates] = process.argv.slice(2)
const journal = JSON.parse(readFileSync(`${folder}/meta/_journal.json`, 'utf8'))
const last = journal.entries.at(-1)
for (let at = 0; at < updates.length; at += 2) {
  const idx = last.idx + 1 + at / 2
  const tag = `${String(idx).padStart(4, '0')}_${updates[at]}`
  journal.entries.push({ ...last, idx, when: last.when + 1 + at, tag })
  writeFileSync(`${folder}/${tag}.sql`, updates[at + 1])
}
writeFileSync(`${folder}/meta/_journal.json`, JSON.stringify(journal))
END
  chmod -R a+rX "$folder"
  cat > "$WORK/updates.yml" << END
services:
  database-update:
    volumes: ["$folder:/app/packages/db/migrations:ro"]
END
  EXTRA=(--file "$WORK/updates.yml")
}
databases() { super -c "select string_agg(datname, ' ' order by datname) from pg_database where not datistemplate"; }

# The n-th block of commands under a heading of a runbook, run as a person would paste it.
runbook() {
  local file=$1 heading=$2 number=$3 block
  block=$(awk -v heading="$heading" -v number="$number" '
    /^## / { inside = index($0, heading) > 0 }
    inside && /^```sh$/ { count++; copying = (count == number); next }
    /^```$/ { copying = 0 }
    copying { print }' "docs/runbooks/$file")
  [ -n "$block" ] || fail "docs/runbooks/$file has no block $number under '$heading'"
  bash -c "${4:-cat}" <<< "$block" > "$WORK/block.sh"
  echo "--- block $number under '$heading'"
  bash "$WORK/block.sh" 2>&1 | tee "$WORK/block.txt"
}

ask_web() { docker exec -i "$1" node --input-type=module - "${@:2}" < "$HELPERS/ask-web.mjs"; }
who() { ask_web "$(container web)" who "$1" | jq -r .email; }

# ------------------------------------------------------------------------- settings and containers

step 'Settings, all made up'
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=Rehearsal CA' \
  -keyout "$WORK/tls/ca.key" -out "$WORK/tls/ca.crt" 2> /dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=$OLD_HOST" \
  -keyout "$WORK/tls/server.key" -out "$WORK/tls/server.csr" 2> /dev/null
openssl x509 -req -in "$WORK/tls/server.csr" -CA "$WORK/tls/ca.crt" -CAkey "$WORK/tls/ca.key" \
  -CAcreateserial -days 2 -extfile <(printf 'subjectAltName=DNS:%s' "$OLD_HOST") \
  -out "$WORK/tls/server.crt" 2> /dev/null
chmod 755 "$WORK/tls"
chmod 644 "$WORK"/tls/*

OLD_ADMIN=$(secret) OLD_OWNER=$(secret) OLD_APP=$(secret) OLD_PURGE=$(secret) OLD_BACKUP=$(secret)
old_url() { printf 'postgres://%s:%s@%s:5432/postgres?sslmode=verify-full&sslrootcert=/tmp/supabase-ca.crt' "$1" "$2" "${3:-$OLD_HOST}"; }

: > "$SETTINGS"
pnpm --silent keys:seal --write-env "$SETTINGS" > /dev/null
{
  printf 'SUPABASE_CA_CERT="%s"\n' "$(cat "$WORK/tls/ca.crt")"
  cat << END
NEXT_PUBLIC_CDN_BASE_URL=$ORIGIN/cdn
NEXT_PUBLIC_TURNSTILE_SITE_KEY=1x00000000000000000000AA
NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_ci_only_not_a_key
TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA
BETTER_AUTH_URL=$ORIGIN
END
} >> "$SETTINGS"
for name in DATABASE_SUPERUSER_PASSWORD DATABASE_OWNER_PASSWORD DATABASE_APP_PASSWORD \
  DATABASE_PURGE_PASSWORD DATABASE_BACKUP_PASSWORD BETTER_AUTH_SECRET REVEAL_SERVICE_TOKEN \
  STAFF_PIN_PEPPER GUEST_PASS_KEY BILL_ID_KEY SIM_POS_CONTROL_TOKEN; do
  set_setting "$name" "$(secret)"
done
# Only the shape of a test-mode restricted key: the worker checks that before it starts (#503).
set_setting STRIPE_SECRET_KEY "rk_test_$(secret)"
# The old database's settings, which stay in the list until the old project is deleted.
set_setting DATABASE_URL "$(old_url restro_app "$OLD_APP")"
set_setting DATABASE_URL_OWNER "$(old_url postgres "$OLD_OWNER")"
set_setting DATABASE_URL_PURGE "$(old_url restro_purge "$OLD_PURGE")"
set_setting DATABASE_URL_BACKUP "$(old_url restro_backup "$OLD_BACKUP")"
# The optional secrets, offered to every service but set for none: a service that names one still
# finds it blank, so nothing is switched on, and every other service must hold the mask instead.
for name in DATABASE_COPY_FROM STRIPE_NOTICE_SECRET GUEST_LINK_KEY MUSIC_SEARCH_API_KEY \
  STRIPE_REFUND_KEY TELEGRAM_BOT_TOKEN HEALTHCHECKS_PING_URL VAPID_PRIVATE_KEY RESEND_API_KEY \
  R2_BACKUP_ACCESS_KEY_ID R2_BACKUP_SECRET_ACCESS_KEY; do
  printf '%s=%s\n' "$name" "$(secret)" >> "$OFFERED"
done

# The least favourable case: all settings offered to every service, and one more shared network. The
# socket folder is this rehearsal's own, for the database tests at the end.
cat > "$WORK/platform.yml" << END
services:
  web: &platform
    env_file: ["$SETTINGS", "$OFFERED"]
    networks: { platform: {} }
  worker: *platform
  database-update: *platform
  sim-pos:
    env_file: ["$SETTINGS", "$OFFERED"]
    networks: { default: {}, platform: {} }
  database:
    env_file: ["$SETTINGS", "$OFFERED"]
    networks: { platform: {} }
    volumes: ["$WORK/socket:/var/run/postgresql"]
networks:
  platform:
    external: true
END
docker network create platform > /dev/null
dc config --quiet

step 'Build the images'
dc build --quiet

step 'The old database: a hosted Postgres with TLS, filled with the demo data'
docker run --detach --name old-db --network platform --network-alias "$OLD_HOST" \
  --network-alias other-db.example.test --publish 127.0.0.1:5433:5432 --volume "$WORK/tls:/tls:ro" \
  --env POSTGRES_USER=supabase_admin --env POSTGRES_DB=postgres --env POSTGRES_PASSWORD="$OLD_ADMIN" \
  --entrypoint bash postgres:17.10 -c '
    install -o postgres -g postgres -m 600 /tls/server.key /var/lib/postgresql/server.key
    exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tls/server.crt \
      -c ssl_key_file=/var/lib/postgresql/server.key' > /dev/null
# The image restarts Postgres once at first start; TCP answers only after that.
for attempt in $(seq 1 60); do
  docker exec old-db pg_isready -h 127.0.0.1 -U supabase_admin > /dev/null 2>&1 && break
  [ "$attempt" != 60 ] || fail 'the old database did not start'
  sleep 1
done
# The hosted kind of owner: no superuser, like the one staging has today.
old -q << END
create role postgres login nosuperuser bypassrls createrole createdb password '$OLD_OWNER';
alter database postgres owner to postgres;
END
in_old() (
  export DATABASE_URL_OWNER="postgres://postgres:$OLD_OWNER@localhost:5433/postgres"
  export DATABASE_URL="postgres://restro_app:$OLD_APP@localhost:5433/postgres"
  export DATABASE_APP_PASSWORD=$OLD_APP DATABASE_PURGE_PASSWORD=$OLD_PURGE DATABASE_BACKUP_PASSWORD=$OLD_BACKUP
  export DEV_ADMIN_EMAIL=owner@example.test DEV_ADMIN_PASSWORD=$DEMO_PASSWORD
  export ASSET_STORE=local PUBLISH_STORE=local LOCAL_ASSET_DIR=$WORK/old-files LOCAL_PUBLISH_DIR=$WORK/old-cdn
  export CDN_BASE_URL=http://localhost:3000/cdn NEXT_PUBLIC_CDN_BASE_URL=http://localhost:3000/cdn
  export BETTER_AUTH_URL=http://localhost:3000 NODE_ENV=development
  for name in STAFF_PIN_PEPPER BETTER_AUTH_SECRET BILL_ID_KEY SEAL_PUBLIC_KEY SEAL_PRIVATE_KEY; do
    export "$name=$(setting "$name")"
  done
  "$@"
)
tonight() { in_old pnpm --filter @restro/web exec "${NODE_TS[@]}" ./scripts/seed-tonight-e2e.ts "$@"; }
in_old pnpm db:migrate
in_old pnpm db:roles
in_old pnpm db:seed:demo
tonight seed
# The demo data has no operator, and nothing in the two tables the roles were moved out of (D212),
# which stay for the way back. All three must come across.
old -q << END
insert into restro.operators (user_id, granted_by)
  select id, 'rehearsal' from restro.auth_user where email = 'tonight-owner@demo-club.test';
insert into restro.venue_roles (id, tenant_id, venue_id, name, source, actor, job_id)
  select 'rl_rehearsal' || row_number() over (order by id), tenant_id, id, 'Rehearsal', 'restro', 'system', 'rehearsal'
  from restro.venues;
insert into restro.staff_assignments (tenant_id, staff_member_id, venue_id, role_id, source, actor, job_id)
  select m.tenant_id, m.id, r.venue_id, r.id, 'restro', 'system', 'rehearsal'
  from restro.staff_members m join restro.venue_roles r on r.tenant_id = m.tenant_id and r.job_id = 'rehearsal';
END

step 'On the old database: an owner signs in, and a tablet is paired'
dc run --detach --no-deps --name old-web \
  --env DATABASE_URL="$(old_url restro_app "$OLD_APP")" web > /dev/null
for attempt in $(seq 1 60); do
  OWNER=$(ask_web old-web sign-in tonight-owner@demo-club.test "$DEMO_PASSWORD" 2> "$WORK/ask.txt") && break
  [ "$attempt" != 60 ] || { cat "$WORK/ask.txt"; docker logs --tail 40 old-web; fail 'nobody can sign in on the old side'; }
  sleep 5
done
sleep 5
TABLET=$(ask_web old-web sign-in tonight-tablet@demo-club.test "$DEMO_PASSWORD")
tonight device tonight-tablet@demo-club.test
docker rm --force old-web > /dev/null
good 'one owner session and one paired tablet'

# ------------------------------------------------------------------------------- from nothing

step 'An empty database and no setting: refused'
refused 'The database is empty and DATABASE_COPY_FROM is not set'

step 'From nothing, said on purpose: everything comes up'
set_setting DATABASE_START_EMPTY 1
deployed
said 'Step 1 of 3: starting with an empty database'
take_away DATABASE_START_EMPTY

step 'Who can reach the database, and with what'
for name in $(docker ps --all --quiet --filter "label=com.docker.compose.project=$PROJECT"); do
  same "no published port on $(docker inspect --format '{{.Name}}' "$name")" 0 \
    "$(docker inspect --format '{{json .HostConfig.PortBindings}}' "$name" | jq 'length')"
done
same 'its network has no way out' true "$(docker network inspect --format '{{.Internal}}' "${PROJECT}_database")"
same 'on its network: only itself, web and the worker' 'database web worker' \
  "$(docker network inspect --format '{{range .Containers}}{{.Name}} {{end}}' "${PROJECT}_database" |
    tr ' ' '\n' | sed -n "s/^$PROJECT-\(.*\)-1$/\1/p" | sort | xargs)"
ADDRESSES=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$(container database)")
# shellcheck disable=SC2086 # one word per address
REACHED=$(docker exec -i "$(container sim-pos)" node --input-type=module - restro-db database $ADDRESSES << 'END'
import { connect } from 'node:net'
for (const host of process.argv.slice(2)) {
  const answer = await new Promise((resolve) => {
    const socket = connect({ host, port: 5432, timeout: 3000 })
    const done = (word) => { socket.destroy(); resolve(word) }
    socket.on('connect', () => done('open')).on('timeout', () => done('shut')).on('error', () => done('shut'))
  })
  if (answer === 'open') console.log(host)
}
END
)
same 'the simulated POS reaches the database by no name or address' '' "$REACHED"
# Every secret the file masks in a service was offered to its container, under its own name. Values
# are compared, never printed.
for name in web worker sim-pos database database-update; do
  HELD=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$(container "$name")")
  MASKED=$(dc config --format json | jq -r --arg name "$name" \
    '.services[$name].environment | to_entries[] | select(.value == "not-for-this-service") | .key')
  [ "$(wc -w <<< "$MASKED")" -ge 9 ] || fail "$name masks too little to prove anything"
  for other in $MASKED; do
    VALUE=$(sed -n "s/^$other=//p" "$SETTINGS" "$OFFERED")
    [ -n "$VALUE" ] || fail "$other was not offered to $name, so this proves nothing about it"
    ! grep -qF -- "$VALUE" <<< "$HELD" || fail "$name holds the value of $other"
  done
  for VALUE in "$OLD_ADMIN" "$OLD_OWNER" "$OLD_APP" "$OLD_PURGE" "$OLD_BACKUP"; do
    ! grep -qF -- "$VALUE" <<< "$HELD" || fail "$name holds a password of the old database"
  done
  good "$name holds none of the $(wc -w <<< "$MASKED") settings that are not its own"
done
same 'web talks to the new database' "postgres://restro_app:$(setting DATABASE_APP_PASSWORD)@restro-db:5432/restro" \
  "$(docker exec "$(container web)" printenv DATABASE_URL)"
if docker exec --env PGPASSWORD="$(setting DATABASE_SUPERUSER_PASSWORD)" "$(container worker)" \
  psql 'host=restro-db user=postgres dbname=restro' -c 'select 1' > "$WORK/hba.txt" 2>&1; then
  fail 'the superuser got in over the network'
fi
grep -q 'no pg_hba.conf entry' "$WORK/hba.txt" || { cat "$WORK/hba.txt"; fail 'the superuser was refused for another reason'; }
good 'the superuser is refused over the network'
same 'a search finds Cyrillic whatever its case' t "$(super -d restro -c "select 'МОХИТО' ilike '%мохито%'")"

step 'The demo club, started by a person on the server'
if docker exec -i "$(container web)" restro-demo-club < /dev/null > "$WORK/demo.txt" 2>&1; then
  fail 'the demo club started without a terminal'
fi
grep -q 'in a terminal' "$WORK/demo.txt" || { cat "$WORK/demo.txt"; fail 'refused for another reason'; }
demo_club() {
  local status=0 answer
  mkfifo "$WORK/keys"
  exec 9<> "$WORK/keys"
  script --quiet --return --command "docker exec -it $(container web) restro-demo-club" /dev/null \
    < "$WORK/keys" > "$WORK/demo.txt" 2>&1 &
  for answer in "$@"; do
    sleep 4
    printf '%s\n' "$answer" >&9
  done
  wait $! || status=$?
  exec 9>&-
  rm "$WORK/keys"
  return "$status"
}
if demo_club production "$DEMO_PASSWORD" no; then fail 'the demo club took the word production'; fi
same 'refused: nothing was made' 0 "$(super -d restro -c 'select count(*) from restro.venues')"
demo_club staging "$DEMO_PASSWORD" yes || { cat "$WORK/demo.txt"; fail 'the demo club was not made'; }
tail -n 25 "$WORK/demo.txt"
! grep -qF -- "$DEMO_PASSWORD" "$WORK/demo.txt" || fail 'the typed password was shown'
same 'its owner signs in with the typed password' owner@club-biad.test \
  "$(who "$(ask_web "$(container web)" sign-in owner@club-biad.test "$DEMO_PASSWORD")")"

# --------------------------------------------------------------------------- what must be refused

step 'A failing update leaves the database as it was'
dc stop --timeout 60 web worker > /dev/null 2>&1
BEFORE=$(fingerprint)
# Postgres's own words about the second one quote an address out of the table.
with_updates rehearsal_good 'create table restro.rehearsal (id integer);' \
  rehearsal_bad 'select email::integer from restro.auth_user;'
refused 'all of this deploy.s updates were taken back'
said 'db:migrate failed at: code 22P02'
! grep -qF '@club-biad' "$STEP_LOG" || fail 'the log quotes a row'
same 'nothing changed' "$BEFORE" "$(fingerprint)"
EXTRA=()

step 'A copy into a database that holds something: refused'
set_setting DATABASE_COPY_FROM "$(old_url restro_backup "$OLD_BACKUP")"
refused 'The new database is not empty, so nothing was copied into it'
same 'nothing changed' "$BEFORE" "$(fingerprint)"
same 'nothing was left beside it' 'postgres restro' "$(databases)"

step 'The runbook empties the new database'
runbook staging-database-move.md 'The new database already holds something' 1
same 'emptied' 'DROP DATABASE CREATE DATABASE' "$(tail -n 2 "$WORK/block.txt" | xargs)"
empty() { same 'the new database is empty' 0 "$(super -d restro -c "select count(*) from pg_namespace where nspname in ('restro', 'drizzle', 'pgboss')")"; }
empty

step 'A login that may not see every row: refused'
set_setting DATABASE_COPY_FROM "$(old_url restro_app "$OLD_APP")"
refused 'The old database could not be read|pg_dump could not read the old database'
empty

step 'A server that is not the one its certificate names: refused'
set_setting DATABASE_COPY_FROM "$(old_url restro_backup "$OLD_BACKUP" other-db.example.test)"
refused 'The old database could not be read'
empty

step 'A copy that is cut off halfway'
set_setting DATABASE_COPY_FROM "$(old_url restro_backup "$OLD_BACKUP")"
# pg_dump needs this catalogue table and nothing before it does, so the copy waits there.
docker exec --detach old-db psql -U supabase_admin -d postgres \
  -c 'begin; lock table pg_catalog.pg_ts_template in access exclusive mode; select pg_sleep(900)'
deploy > "$WORK/cut.txt" 2>&1 &
CUT=$!
for attempt in $(seq 1 120); do
  # Only the container this deploy started: a running one.
  STEP=$(dc ps --quiet database-update 2> /dev/null || true)
  if [ -n "$STEP" ] && docker logs "$STEP" 2>&1 | grep -q 'the old database was read'; then break; fi
  [ "$attempt" != 120 ] || { cat "$WORK/cut.txt"; fail 'the copy did not get halfway'; }
  sleep 1
done
sleep 3
docker kill "$STEP" > /dev/null || { cat "$WORK/cut.txt"; fail 'the copy did not wait halfway'; }
if wait "$CUT"; then fail 'a deploy whose copy was cut off went on'; fi
stay_down
same 'a half copy lies beside the real one' 'postgres restro restro_incoming' "$(databases)"
empty
DEPLOYS=$((DEPLOYS + 1))
old -q -c "select count(pg_terminate_backend(pid)) from pg_stat_activity where datname = 'postgres' and pid <> pg_backend_pid()" > /dev/null

# ------------------------------------------------------------------------------------ the copy

step 'The copy'
COUNTS="select format('select %L || '' '' || count(*) from %I.%I;', n.nspname || '.' || c.relname, n.nspname, c.relname)
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ('restro', 'drizzle') and c.relkind in ('r', 'p') order by 1"
counts() { "$@" -c "$COUNTS" | "$@" | sort; }
counts old > "$WORK/old-counts.txt"
OLD_WRITES="select md5(string_agg(relname || ' ' || n_tup_ins || ' ' || n_tup_upd || ' ' || n_tup_del, ',' order by relid)) from pg_stat_user_tables"
sleep 2
WRITES=$(old -c "$OLD_WRITES")
# An update the old database does not have yet runs on the copied rows, not on empty tables.
with_updates rehearsal_pending "do \$\$ begin
  if not exists (select from restro.role_assignments) then raise exception 'no rows'; end if;
end \$\$; comment on table restro.venues is 'rehearsed';"
deployed
EXTRA=()
said 'THE COPY IS FINISHED AND EQUAL'
same 'an update still to come ran after the copy' rehearsed \
  "$(super -d restro -c "select obj_description('restro.venues'::regclass)")"
sed -n 's/^copy: \([a-z_]*\.[a-z_0-9]*\): \([0-9]*\) rows, equal on both sides\.$/\1 \2/p' "$STEP_LOG" | sort > "$WORK/said-counts.txt"
diff "$WORK/old-counts.txt" "$WORK/said-counts.txt" || fail 'the step named other tables or counts than the old database has'
good "$(wc -l < "$WORK/old-counts.txt") tables, each named with the old database's own count"
same 'nothing was written to the old database' "$WRITES" "$(old -c "$OLD_WRITES")"
same 'nothing is left beside the new one' 'postgres restro' "$(databases)"
super_restro() { super -d restro "$@"; }
counts super_restro > "$WORK/new-counts.txt"
for table in venues tenants auth_member staff_members staff_assignments venue_roles roles \
  role_assignments shared_devices operators auth_user auth_account auth_session events log_entries; do
  grep -q "^restro\.$table [1-9]" "$WORK/old-counts.txt" || fail "the old database has no rows in $table"
  same "$table came across" "$(grep "^restro\.$table " "$WORK/old-counts.txt")" \
    "$(grep "^restro\.$table " "$WORK/new-counts.txt")"
done

step 'The same people still get in'
still_in() {
  local ids tenant venue web session
  same 'the owner is still signed in' tonight-owner@demo-club.test "$(who "$OWNER")"
  same 'the tablet is still signed in' tonight-tablet@demo-club.test "$(who "$TABLET")"
  same 'a new sign-in works' tonight-owner@demo-club.test \
    "$(who "$(ask_web "$(container web)" sign-in tonight-owner@demo-club.test "$DEMO_PASSWORD")")"
  web=$(container web)
  session=$(ask_web "$web" who "$TABLET" | jq -r .sessionId)
  read -r tenant venue ids < <(super -d restro -F ' ' -c "select d.tenant_id, d.venue_id, s.user_id
    from restro.shared_devices d join restro.auth_session s on s.id = d.session_id where s.id = '$session'")
  pin() { docker exec "$web" "${NODE_TS[@]}" ./scripts/pin-check-e2e.ts "$tenant" "$venue" "$ids" "$session" "$1"; }
  same 'a PIN works on the paired tablet' ok "$(pin 1234)"
  same 'a wrong PIN does not' pin_wrong "$(pin 9999)"
}
still_in

step 'A second deploy with the setting copies nothing; one without it neither'
deployed
said 'The old database was copied before, so nothing was copied this time'
take_away DATABASE_COPY_FROM
deployed
said 'Step 1 of 3: nothing to copy'
still_in

# ------------------------------------------------------------------------------------- rights

step 'Who may read and write what, on the copied database'
node "$HELPERS/socket-door.mjs" "$WORK/socket/.s.PGSQL.5432" 5544 &
DOOR=$!
sleep 2
(
  export CI=true
  export DATABASE_URL_OWNER="postgres://postgres:over-the-socket@localhost:5544/restro"
  export DATABASE_URL="postgres://restro_app:over-the-socket@localhost:5544/restro"
  export DATABASE_URL_PURGE="postgres://restro_purge:over-the-socket@localhost:5544/restro"
  export DATABASE_APP_PASSWORD=over-the-socket DATABASE_PURGE_PASSWORD=over-the-socket DATABASE_BACKUP_PASSWORD=over-the-socket
  pnpm vitest run --project packages/db packages/db/tests/rls-guard.test.ts packages/db/tests/app-role.test.ts \
    packages/db/tests/purge-role.test.ts packages/db/tests/backup-role.test.ts
)
kill "$DOOR"

# ------------------------------------------------------------------------------------ backups

step 'A backup, and the restore of docs/runbooks/db-restore.md'
set_setting BACKUP_STORE local
set_setting LOCAL_BACKUP_DIR /data/backups
deployed
docker exec -i "$(container worker)" node --input-type=module-typescript - < apps/worker/tests/back-up-now.ts
runbook db-restore.md '1. The rehearsal' 1
same 'the restored copy holds what the real one does' \
  "$(sed -n 's/^restro: \(.*\), [0-9]* changes, \(.*\)$/\1 \2/p' "$WORK/block.txt")" \
  "$(sed -n 's/^restro_restore: \(.*\), [0-9]* changes, \(.*\)$/\1 \2/p' "$WORK/block.txt")"
grep -Eq '^restro: [1-9][0-9]* venues' "$WORK/block.txt" || fail 'the block compared nothing'
IN_BACKUP=$(sed -n 's/^restro_restore: \(.*\), [0-9]* changes, \(.*\)$/\1 \2/p' "$WORK/block.txt")

step 'The restored database takes the real one'\''s place'
runbook db-restore.md '2. The real thing' 1
deployed
still_in
runbook db-restore.md '1. The rehearsal' 2 'sed s/restro_restore/restro_damaged/g'
same 'the damaged one is gone' 'postgres restro' "$(databases)"

step 'The same restore when the database is so damaged that no worker can start'
dc stop --timeout 60 web worker > /dev/null 2>&1
super -d restro -q -c 'drop schema restro cascade' -c 'drop schema drizzle cascade' -c 'drop schema pgboss cascade' > /dev/null 2>&1
refused 'The database is empty and DATABASE_COPY_FROM is not set'
runbook db-restore.md '1. The rehearsal' 1
same 'the backup was read without a running worker' "$IN_BACKUP" \
  "$(sed -n 's/^restro_restore: \(.*\), [0-9]* changes, \(.*\)$/\1 \2/p' "$WORK/block.txt")"
stay_down
runbook db-restore.md '2. The real thing' 1
deployed
still_in
runbook db-restore.md '1. The rehearsal' 2 'sed s/restro_restore/restro_damaged/g'
same 'the damaged one is gone' 'postgres restro' "$(databases)"

# -------------------------------------------------------------------------------------- logs

step 'No secret, no connection string and nobody'\''s data in a log'
docker logs "$(container database)" > "$LOGS/database-last.log" 2>&1
[ "$(find "$LOGS" -name 'step-*.log' | wc -l)" -ge 10 ] || fail 'the logs of the database step were not kept'
for value in "$OLD_ADMIN" "$OLD_OWNER" "$OLD_APP" "$OLD_PURGE" "$OLD_BACKUP" "$DEMO_PASSWORD" \
  "$(setting DATABASE_SUPERUSER_PASSWORD)" "$(setting DATABASE_OWNER_PASSWORD)" \
  "$(setting DATABASE_APP_PASSWORD)" "$(setting DATABASE_PURGE_PASSWORD)" "$(setting DATABASE_BACKUP_PASSWORD)"; do
  ! grep -rqF -- "$value" "$LOGS" || fail 'a password is in a log'
done
! grep -rEq 'postgres(ql)?://|BEGIN CERTIFICATE' "$LOGS" || fail 'a connection string or a certificate is in a log'
NAMES=$(super -d restro -c 'select email from restro.auth_user union select display_name from restro.staff_members')
[ "$(wc -l <<< "$NAMES")" -gt 5 ] || fail 'there are no names to look for'
while IFS= read -r name; do
  ! grep -qF -- "$name" "$LOGS"/step-*.log || fail 'somebody'\''s name or address is in the log of the database step'
done <<< "$NAMES"
good "$(find "$LOGS" -type f | wc -l) logs, none of it in any"

echo '::endgroup::'
echo "The rehearsal is done: $DEPLOYS deploys in $((SECONDS - STARTED)) s."
