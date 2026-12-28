# Moving staging's database to our own server

Martin's steps for the one-time move of staging's database from Supabase to our own Postgres, which
runs beside the app on the same server (D216). It takes about half an hour, and staging is down for
about ten minutes of it. After it, this file is only history; day-to-day steps are in
`staging-coolify.md`.

**What happens.** You paste a few settings and press **Deploy**. The deploy makes an empty database on
the server, copies everything from the old one into it, compares the two table by table, and only then
starts the app. The old database is only read. If anything is different or fails, the app does not
start and nothing is lost: the old database is still there as it was.

**What comes across.** Venues, menus, tables, orders, reservations, songs, accounts, roles, accesses,
PINs, paired tablets and the Log. People stay signed in.

**What does not.** The queue of jobs that wait to run. The worker makes the queue again when it starts,
with all its regular jobs. Jobs that were already waiting are handled like this:

| A job that was waiting | After the move |
| --- | --- |
| Sending an order, checking or refunding a payment, taking a prepayment | found again within a minute: the order or the payment itself is in the database, and a regular job looks for unfinished ones |
| Reading the simulated POS, tables, stock and song nights | read again on their usual schedule, within minutes |
| Removing an erased venue's data or a deleted venue's pages | found again: at the worker's start, or by the daily job |
| Publishing a menu, a booking page, QR files or the song queue file | not found again. The page keeps showing its last version until somebody publishes or changes it again |
| Photo sizes for a photo just uploaded | not found again: upload the photo again if it looks wrong |
| An email to a guest about their reservation | not sent |

So step 3 waits until the worker has nothing left to do.

## Before you start

- The lead has told you the change is merged into `staging`. **Do not press Deploy before step 3.**
- Nobody is testing on staging for the next half hour.
- Nothing is deleted or changed in Supabase, today or this week.
- **Coolify is version 4.3.3 or newer.** The number stands in small print by the name Coolify, in the
  menu on the left. If it is older, stop here and tell the lead: nothing has been touched yet. The new
  version puts the web app on two networks, and an older Coolify does not tell its proxy which of them to
  use, so the site can answer **504 Gateway Timeout** although everything runs
  ([Coolify: Gateway Timeout](https://coolify.io/docs/troubleshoot/applications/gateway-timeout)
  describes the error; the version comes from
  [Coolify's release notes](https://github.com/coollabsio/coolify/releases/tag/v4.3.3), "Fixed Traefik
  network labels for Docker Compose services", and its source).

## 1. Paste the new settings

The lead has added a block called "Our own database" to `E:\Restro\.env.staging.local`, with five fresh
passwords. In Coolify → the application → **Environment Variables** → **Developer view**, add these
lines under what is there, and **Save**:

| Setting | What it is |
| --- | --- |
| `DATABASE_SUPERUSER_PASSWORD` | the database's own administrator. Nothing in Restro uses it |
| `DATABASE_OWNER_PASSWORD` | the login that makes and changes tables, used only by the deploy |
| `DATABASE_APP_PASSWORD` | the web app's and the worker's login |
| `DATABASE_PURGE_PASSWORD` | the login of the job that erases a deleted venue's data |
| `DATABASE_BACKUP_PASSWORD` | the login of the backups |

Then set **Build time** to **Not available during build** for each of the five, as for every other
secret (`staging-coolify.md` §5).

Leave the old settings exactly as they are: `DATABASE_URL`, `DATABASE_URL_PURGE`,
`DATABASE_URL_BACKUP` and `SUPABASE_CA_CERT`. The new version does not use the first three, and they
are your way back.

## 2. Say where the old database is

Add one more setting, **`DATABASE_COPY_FROM`**, also **Not available during build**. Its value is a login that
can read every row of the old database:

- If `DATABASE_URL_BACKUP` has a value in Coolify, copy that value.
- If it is empty, use the string that starts `postgresql://postgres.` from `supabase-setup.md` §4.

Either way it must end in `?sslmode=verify-full&sslrootcert=/tmp/supabase-ca.crt`. `SUPABASE_CA_CERT`
must still hold the certificate; the copy uses it to be sure it talks to the right server.

Do not use the app's own `DATABASE_URL` here. That login cannot see every row, and the copy refuses it.

## 3. Stop, then Deploy

1. Leave staging alone for five minutes, so the worker finishes what waits.
2. Coolify → the application → **Stop**. Wait until it says it is stopped. From here nobody can write
   to the old database, so nothing is missed.
3. **Deploy**. The first one takes longer, because it builds two more images.

## 4. Read the result

Open the application's **Logs** and choose **`database-update`**. Coolify's docs do not say whether that
page still lists a service that has finished. If it is not there: Coolify → **Terminal** → choose the
server, and paste

```sh
docker logs "$(docker ps -aq --filter label=com.docker.compose.service=database-update | head -n 1)"
```

**Good.** You see a line for every table, `… rows, equal on both sides`, and near the end:

```
THE COPY IS FINISHED AND EQUAL. Take DATABASE_COPY_FROM away in Coolify now.
…
THE DATABASE IS READY. The web app and the worker start now.
```

`web`, `worker`, `sim-pos` and `database` then become **healthy** within a few minutes. Seeing
`database-update` as finished or exited is right: it runs once and stops.

Then open the real address, `https://restro.leventdev.com`. **Good:** Restro's page loads.
**504 Gateway Timeout:** Coolify's proxy does not reach the web app. That says nothing about the data:
the copy is good if the log said so. Wait two minutes and try again. If it stays, tell the lead "504"
and which version Coolify is, and leave the settings and both databases alone. To have staging back
meanwhile, use "The way back".

**Bad.** The last lines start `THE DATABASE STEP FAILED:` and say why, and `web` and `worker` do not
start. The log may name a venue or an organisation id, never a password, an email or a person, so you
may send those lines to the lead. Then:

| The message says | Do this |
| --- | --- |
| `The new database is not empty, so nothing was copied into it` | "The new database already holds something", below |
| `The database is empty and DATABASE_COPY_FROM is not set` | step 2, then **Deploy** |
| `The old database could not be read` or `pg_dump could not read the old database` | check the setting of step 2 and the certificate, then **Deploy** |
| anything else | send it to the lead. To have staging back meanwhile, use "The way back" |

If the copy stopped halfway, just press **Deploy** again. A half copy is kept apart from the real
database and thrown away at the next try; it can never be taken for a finished one.

## 5. Check, and empty the setting

1. In Coolify → **Environment Variables**, clear the value of `DATABASE_COPY_FROM` and save it empty, in
   both rows: the normal one and the preview one. Then open the page again and check that both rows are
   there and both are empty. This is what the log line "Take DATABASE_COPY_FROM away" means: the update
   treats an empty value as not set. Do not try to delete the rows. On 28 December 2026 Coolify refused
   that, because `docker-compose.staging.yml` names the setting; its docs describe the same rule for
   variables it manages itself
   ([Coolify: Environment Variables](https://coolify.io/docs/services/configuration/environment-variables)).
   **Do not skip this step.** While the new database's disk exists, a deploy with the setting filled
   copies nothing again. But if that disk were ever lost, the next deploy would copy the old database in
   once more and report success, and everything entered since the move would be missing without a
   warning. With the setting empty, the same deploy stops and says the database is empty.
2. Open staging. You are still signed in. Open a venue, its team and roles, and Tonight.
3. On a paired tablet, enter a PIN.
4. Tell the lead "moved, and the setting is empty".
5. At the next deploy, look at `database-update`'s log once: it must say
   `Step 1 of 3: nothing to copy.` If it says the old database was copied before, the setting still
   has a value: go back to 1.

## 6. Backups, and then the old project

1. The backups must be on: `BACKUP_STORE` is `r2` and the four `R2_…` settings are filled
   (`staging-coolify.md` §5). If you just added them, **Deploy** once more.
2. The next day, do the rehearsal in `db-restore.md` §1. It proves a backup can be brought back. The
   name of the backup it prints carries a date and time, in UTC: it must be **later than your move**.
   An earlier one is a backup of the old database and proves nothing; try again a day later.
3. On the server, check that Coolify never deletes the database's disk: **Servers** → the server →
   **Docker Cleanup** → **Delete unused volumes** is **off**
   ([Coolify: Docker cleanup](https://coolify.io/docs/core/infrastructure/servers/automated-docker-cleanup)).
   Coolify's docs do not say a stopped application's disk is spared when it is on.
4. Only after all three, with `DATABASE_COPY_FROM` empty (step 5), and after staging has worked for a
   week, may the old Supabase project be deleted. The same day, in Coolify, delete `DATABASE_URL`,
   `DATABASE_URL_PURGE` and `DATABASE_URL_BACKUP`, and save `SUPABASE_CA_CERT` empty in every row it has:
   the Compose file names it, so it stays in the list like `DATABASE_COPY_FROM`. Delete the `staging`
   environment's database secrets in GitHub too. From then on there is no way back to Supabase.

## The way back

The old database is untouched, and its settings are still in Coolify.

1. Tell the lead "back". The lead puts the previous version on the `staging` branch again and tells you
   when it is there.
2. Coolify → **Stop**, then **Deploy**.

What was entered on staging after the move stays in the new database and is not in the old one.

Coolify's own **Rollback** page is not the way here: its docs do not say whether it covers an
application made of several services
([Coolify: Rollbacks](https://coolify.io/docs/applications/deployments/rollbacks)).

**Moving again after that.** The new database still holds the first move, so a deploy would copy
nothing and start with that old data. When the lead has put the new version back on `staging`:

1. Coolify → **Stop**, then **Deploy**. Nobody uses staging yet: it shows the first move's data.
2. Empty the new database with the block below. What was entered there after the first move is lost;
   tell the lead first if any of it matters.
3. Fill in `DATABASE_COPY_FROM` again (step 2; its row is still there, empty) and **Deploy**, then go on
   from step 4. Step 5 empties the setting again.

## The new database already holds something

The copy only goes into an empty database, so that it can never write over anything. This block empties
the new one. **It deletes everything in staging's new database**, so use it only while the old one is
still the real one: before "moved", or after "back".

Coolify → **Terminal** → choose the server, not a container. Paste:

```sh
restro=$(docker ps --filter label=com.docker.compose.service=sim-pos --format '{{.Label "com.docker.compose.project"}}')
container() { docker ps -q --filter "label=com.docker.compose.project=$restro" --filter "label=com.docker.compose.service=$1"; }
for name in web worker; do container "$name" | xargs -r docker stop; done
docker exec "$(container database)" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c 'drop database restro with (force)' -c 'create database restro owner restro_owner'
```

**Good:** the last two lines are `DROP DATABASE` and `CREATE DATABASE`. Then check that
`DATABASE_COPY_FROM` is set (step 2) and press **Deploy**.
