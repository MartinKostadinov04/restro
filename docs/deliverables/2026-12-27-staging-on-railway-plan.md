# Staging on Railway: a plan kept for reference

**Status: parked, not approved, nothing built.** On 2026-12-27 Martin decided to stay on Coolify: "i think i am going to stay on coolify for now keep the plan as a reference if i decide to revive the idea". D172 (staging on Coolify) and D216 (staging's own database there) stay in force. Do not write tickets or code from this file until Martin revives it.

Made by: the Railway planning chat (Opus), from Martin's answers, `staging` at 0dcb4351 and Railway's documentation as read on 2026-12-27. Nothing was tried on Railway. Martin's answers are in `2026-12-27-staging-on-railway-decision-log.md`.

## If Martin revives it, start here

1. Read Railway's prices, limits and configuration pages again. They change, and one change was already announced (section 2).
2. Compare the code with section 2: it describes `staging` at 0dcb4351.
3. Ask Martin the questions in section 9, then have the plan approved.
4. Write a decision that amends D172 and D216, then the tickets.

## 1. Why it came up, and what it would cost

Martin has no login to the Coolify that runs staging, because it is shared with another company's projects. Every step there goes through its developer. Railway would give Martin their own account.

| Stage | Price | What fits |
|---|---|---|
| Trial | $5 once, up to 30 days | 5 services, 1 GB of memory each, 3 disks of 0.5 GB. Restro fits. When it ends, services stop, and the disks are deleted 30 days later |
| Free, after the trial | $5 of use a month at most | 3 services, 0.5 GB of memory each, one disk, services sleep. Restro does not fit: it runs four services (web, worker, simulated POS, database) |
| Hobby | $5 a month, including $5 of use | Restro fits. Use above $5 is billed |

- **Estimate: $10 to $15 a month,** assuming about 1 GB of memory in total. It is not measured; the trial would show the real figure. The unit prices were $10 per GB of memory a month, $20 per processor a month, $0.15 per GB of disk a month and $0.05 per GB sent out.
- **A hard spending limit exists,** $10 at the lowest. When it is reached, everything goes offline.
- Railway's data agreement places primary processing in the United States, even with the servers in Amsterdam. Martin accepted that for staging. D54 (data in the EU) has to be judged again before production.

## 2. What has to change in the code

| Today on Coolify | On Railway | Change |
|---|---|---|
| One compose file starts everything (`docker-compose.staging.yml`) | Each service is set up on its own. Compose files can be imported, but not every option is supported | Describe the services in Railway's own configuration. `railway.json` and `railway.toml` stop being read on 2027-01-01; the replacement is `.railway/railway.ts` |
| One `Dockerfile` with five targets | No documented way to choose a target; a service can name its own Dockerfile (`RAILWAY_DOCKERFILE_PATH`) | One Dockerfile per service, or images built by GitHub |
| `database-update` runs before web and worker start | A pre-deploy command runs on the private network, without disks, and stops the deploy if it fails | Move migrations and `db:roles` there. No start order between services is documented, so web and worker must cope with a deploy in progress |
| Web and worker share one disk (`/data`) for photos and published menus | A disk belongs to one service | Set `ASSET_STORE=r2` and `PUBLISH_STORE=r2` (section 3) |
| Worker and simulated POS share a folder for test scenarios; web and worker share the test-catalogue upload | Not possible | Leave both settings empty, which switches the feature off, or build another way in |
| Private names `restro-db`, `worker`, `sim-pos` | `<service>.railway.internal` | Put the names in settings. They are fixed in the compose file, in `apps/web/scripts/lib/staging-guard.ts` (database host) and in the demo club's script (`sim-pos:4010`). The guard must stay as strict as it is (D67) |
| Database listens on `restro-db`; `pg_hba.conf` admits the private network | A different private network | Check the listening address and `samenet` on Railway's network |
| Guest's address read from the proxy's header (`CLIENT_ADDRESS_FROM=proxy`) | `X-Real-IP` is documented, `X-Forwarded-For` is not | Probably a third mode in `bad-codes.ts` |
| Worker gets 30 seconds to finish | Default is 0 | Set `drainingSeconds` to 30 |
| Services run as the user `node`; the database image has its own | Disks are mounted as root | Check that the database can write to its disk |

The rules of D216 stay: the database has no public address, each service gets only its own secrets, and an empty database is refused unless `DATABASE_START_EMPTY=1`. The test that guards where secrets go (`scripts/staging-compose.test.ts`) needs an equal for Railway's configuration.

To check on the trial: whether 0.5 GB is enough for the database with its log files, the real memory use, and whether a free address stays the same after a redeploy.

## 3. Photos and published menus

The files keep their order: an organisation's originals under `tenants/<tenantId>/assets/…`, published menus under `m/<menuId>/<venueId>/…`, photo sizes under `a/<assetId>/…`. Only the place changes, to Cloudflare R2, which the code already supports.

- Two buckets: a private one for originals (`R2_BUCKET`) and a public one for menus and photo sizes (`R2_PUBLIC_BUCKET`). Backups use their own keys (`R2_BACKUP_*`).
- Railway's own buckets were private only, so guests could not load menus from them.
- The free allowance in `docs/architecture/stack.md` (10 GB) is far above what staging holds.
- Martin would need a Cloudflare account.

## 4. Everything tied to the address

No code names the address. It is only in settings, and the published menus hold relative paths, so a move is a change of settings and a new build. **This holds for any move, on Coolify or to production.**

| What | Where it comes from | What a new address does |
|---|---|---|
| Printed QR codes | `PUBLIC_BASE_URL`, else `BETTER_AUTH_URL` | **Cannot be changed after printing.** Nothing is printed yet |
| Signing in | `BETTER_AUTH_URL`; cookies belong to one host | Everyone signs in again |
| Paired tablets | A cookie on one host | Pair again |
| Notifications | Allowed per address in the browser | Switch on again on each device |
| Photos and menus | `NEXT_PUBLIC_CDN_BASE_URL`, fixed when web is built; must be `https` | Build again; allow the new address to load files (issue 835) |
| Booking page inside a venue's site | `BOOKING_FRAME_ANCESTORS`; the venue's site holds our address | The venue changes the address on its site |
| Links in emails to guests | The public address at the time of sending | Old links stop when the old address does |
| Stripe notices | Set in Stripe's dashboard, with its own signing secret | Add the new address there, paste the new secret |
| Apple Pay and Google Pay | The worker registers the guest page's host every 15 minutes | Nothing to do |
| Turnstile (the check against robots) | List of hosts in Cloudflare's dashboard | Add the new host |
| Sending email | Resend, by the sender's domain, not the page's address | Nothing, unless the sender's domain changes |

**The standard to keep, whatever hosts Restro:**

1. No address in code, only in settings.
2. No QR code is printed for a real venue before Restro has a domain Martin owns. Neither `restro.leventdev.com` (D184) nor a free Railway address qualifies. The permanent domain for QR codes is still an open question.
3. An old address, once printed or sent to guests, keeps redirecting for as long as it is in use.

For staging on Railway, Martin chose the free `*.up.railway.app` addresses.

## 5. The branch

`staging-railway` was made on 2026-12-27 as a copy of `staging` at 0dcb4351, and holds nothing of its own. It falls behind `staging` from that day. On revival, bring it up to date before using it.

The proposed way of working, not confirmed by Martin: everyone keeps building on `staging`; `staging` is merged into `staging-railway` regularly; only Railway changes go straight into `staging-railway`, through pull requests, because CI does not run on direct pushes to it. Once Railway works, one pull request brings the changes into `staging`, and Railway then follows `staging`.

## 6. Data and backups

- **Recommended: start clean** with the demo club, which fills in a menu, tables and staff accounts and connects the simulated POS. Martin leaned this way without confirming it.
- Copying means the one-time copy of D216. It does not bring the photos, which sit on the Coolify server, and saved connections such as Stripe's need the same sealing keys.
- Backups go to R2 through the existing nightly job (`BACKUP_STORE`). Do one restore, following `docs/runbooks/db-restore.md`, before staging is relied on.
- Whichever database moves first decides where the waiting change to roles (pull request 1317) runs first. With Coolify kept, that is the Coolify database.

## 7. Order of work, and the way back

1. Tickets are built on `staging-railway` and pass CI.
2. Martin opens a Railway account on the trial, checks that it is verified (an unverified trial limits outgoing connections), and turns automatic deploys off.
3. Martin opens a Cloudflare account and makes the two buckets and their keys.
4. Martin pastes the settings and secrets themselves. Agents never see them.
5. First deploy, with `DATABASE_START_EMPTY=1`, which is removed afterwards.
6. Martin runs the demo club command.
7. Martin adds the new address in Stripe and Turnstile.
8. A walk through staging: guest menu, order, payment in Stripe's sandbox, Tonight, a paired tablet, a booking, a photo upload.
9. One restore from a backup.
10. Before the trial ends: move to Hobby and set the spending limit.

**The way back:** Coolify's staging is not touched until the walk passes. Going back means using the old address again. What was entered on Railway in between is lost.

## 8. How production would follow

**Recommendation, not put to Martin yet: a separate production environment, not staging renamed.**

- Renaming would carry test venues, test accounts and test payment keys into production, and leave nowhere to try changes.
- A separate environment gets its own database, keys, buckets and address, and follows `main`, while staging follows `staging` (D179).
- The configuration is shared, so production is set up the same way as staging, with other values.

Before production, on any host: the owned domain, D54 judged again for that host, a restore drill (D103), live payment keys, and a workflow for production's migrations (issue 1181).

## 9. Questions left for Martin

1. Confirm the clean start (section 6).
2. Cancel the database move on Coolify, if it has not happened by then?
3. A separate production environment, as recommended in section 8?
4. Which domain Restro will own, and when to buy it.
