# Bringing staging's database back from a backup

For staging's own Postgres (D216). The worker's `db-backup` job keeps the dumps (D143,
`docs/architecture/stack.md`, Backups): every hour while a venue is in service, about once a day
otherwise, kept for 30 days. A dump holds the data (`restro`) and the list of database updates
already applied (`drizzle`). It does not hold the queue of waiting jobs: the worker builds that again.

The commands run in **the server's terminal**: Coolify → **Terminal** → choose the server, not a
container ([Coolify: Terminal](https://coolify.io/docs/core/infrastructure/servers/web-terminal);
only a team owner or administrator can open it). Paste one block at a time and read its last line
before the next one. GitHub runs these same blocks on every pull request that touches the staging
deploy (`scripts/staging-rehearsal.sh`), so change them only together with that check.

The first two lines of every block find Restro's own containers, by the one service no other project
on the server has (`sim-pos`), so nothing else on the server is touched.

Backups must be on: `BACKUP_STORE` and the `R2_…` settings (`staging-coolify.md` §5).

## 1. The rehearsal: restore beside the real database

Nothing here touches the real database, and staging keeps running. Do it once after the backups are
switched on, and again now and then.

The block reads the backup in a container of its own, made from the worker's program and its backup
settings and gone when it ends. So it also works when the worker is stopped, or never started because
a deploy refused a damaged database. Only `database` and `sim-pos` have to be running.

```sh
restro=$(docker ps --filter label=com.docker.compose.service=sim-pos --format '{{.Label "com.docker.compose.project"}}')
container() { docker ps -q --filter "label=com.docker.compose.project=$restro" --filter "label=com.docker.compose.service=$1"; }
database=$(container database)
worker=$(docker ps -aq --filter "label=com.docker.compose.project=$restro" --filter "label=com.docker.compose.service=worker" | head -n 1)
docker exec "$database" dropdb -U postgres --if-exists --force restro_restore
docker exec "$database" createdb -U postgres -O restro_owner restro_restore
docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$worker" | grep -E '^(BACKUP_STORE|LOCAL_BACKUP_DIR|R2_[A-Z_]*)=' | docker run --rm --env-file /dev/stdin --volumes-from "$worker" "$(docker inspect --format '{{.Image}}' "$worker")" node dist/latest-backup.js | docker exec -i "$database" pg_restore -U postgres --role=restro_owner --no-owner --no-privileges --exit-on-error --single-transaction -d restro_restore
docker exec "$database" psql -U postgres -d restro_restore -c 'create schema pgboss authorization restro_owner'
for name in restro restro_restore; do docker exec "$database" psql -U postgres -d "$name" -At -c "select '$name: ' || (select count(*) from restro.venues) || ' venues, ' || (select count(*) from restro.auth_user) || ' accounts, ' || (select count(*) from restro.events) || ' changes, ' || (select count(*) from drizzle.__drizzle_migrations) || ' updates'"; done
```

**Good:** a line `latest-backup: db/restro-….dump, … bytes` (the name carries the date and time, in
UTC), then `CREATE SCHEMA`, then two lines that agree, or differ only by what happened since the
backup.
**Not yet:** the date and time in the name are before staging moved to this database
(`staging-database-move.md`). That dump is the old database's and proves nothing about this one. Try
again the next day: a new one is made within a day of the last, or within the hour while a venue is
in service.
**Bad:** `latest-backup: the backup store holds no dump` (backups are off, or none was taken yet),
or a line starting `pg_restore: error` or `docker:`. Stop there and tell the lead. The real database is
untouched.

Afterwards, take the copy away:

```sh
restro=$(docker ps --filter label=com.docker.compose.service=sim-pos --format '{{.Label "com.docker.compose.project"}}')
container() { docker ps -q --filter "label=com.docker.compose.project=$restro" --filter "label=com.docker.compose.service=$1"; }
docker exec "$(container database)" dropdb -U postgres --force restro_restore
```

## 2. The real thing: put the restored database in place

Everything written since the backup is lost, so this is Martin's decision, never a routine step. To
go back to an earlier backup than the newest, find its name in Cloudflare (R2 → the backup bucket)
and put it after `latest-backup.js` in the block above, for example
`node dist/latest-backup.js restro-20261224T020000Z.dump`.

**Photos.** A backup holds no photo files, only the list of them. Restro removes photos nobody uses
every night (#830), so a photo removed since that backup is on the list again without its files: where
the restored menu shows it, the picture is broken until somebody uploads it again.

**One photo store, one database.** The photos are on the volume `restro-data` (`/data/assets` and
`/data/cdn`) while `ASSET_STORE` and `PUBLISH_STORE` are `local`, as on staging, and in R2 buckets when
they are `r2`. Either way, a restored copy of the database must never have a worker running against
the live photo store, be it that volume or a bucket. The copy does not know where a photo was used
since, so its nightly cleanup would delete files the live menu still shows. §1 starts no worker, and
the steps below stop the worker before the restored database takes the live one's place. Never start
another worker on `restro_restore` or `restro_damaged`.

1. Run the block of §1 and check its two lines. Do not take the copy away. If the real database is
   damaged, its own line can be an error instead, or show too little: then only the line of
   `restro_restore` counts.
2. Paste this. It stops the web app and the worker if they run, so nobody writes meanwhile, and gives the
   restored database the real one's name. The damaged one is kept as `restro_damaged`.

```sh
restro=$(docker ps --filter label=com.docker.compose.service=sim-pos --format '{{.Label "com.docker.compose.project"}}')
container() { docker ps -q --filter "label=com.docker.compose.project=$restro" --filter "label=com.docker.compose.service=$1"; }
database=$(container database)
for name in web worker; do container "$name" | xargs -r docker stop; done
docker exec -i "$database" psql -U postgres -v ON_ERROR_STOP=1 --single-transaction <<'SQL'
alter database restro rename to restro_damaged;
alter database restro_restore rename to restro;
SQL
```

3. Coolify → the application → **Deploy**. The deploy runs any newer database updates and sets who
   may read and write what; the worker builds its queue again. **Good:** the database step's log ends
   with `THE DATABASE IS READY.`
4. Sign in and check. Once everything is right, and not before, remove the damaged one with the
   last block of §1, with `restro_damaged` in place of `restro_restore`.

## 3. When the database's disk itself is lost

A deploy then finds an empty database and stops, on purpose. Set `DATABASE_START_EMPTY` to `1` in
Coolify, **Deploy**, save the setting empty again, and follow §2 straight away, naming the backup you
want: after about a day the worker will have taken a new backup, of the empty database.
