# Runbook: staging on Coolify

Martin's steps, click by click, for staging on his own server (D172). It replaces §5 of
`docs/runbooks/staging-deploy.md` (Railway) and its private address; the rest of that file still
holds, and this one points back to it where it does. The order and the reasons behind it are in
`docs/deliverables/2026-11-09-staging-chain-for-stripe-checks.md` (#117, checks 4 and 5).

## 0. Ground rules

- **No secret in chat, in the repo, or in a log.** Values go from their source straight into
  Coolify, a GitHub environment secret, or a git-ignored file on this PC. Tell the lead "it's set",
  never the value.
- **The deploy is yours.** Agents never deploy and never run a migration against staging from
  this PC. Every step below that changes staging is a click of yours.
- **Staging is test mode throughout.** Stripe keys start `pk_test_` / `rk_test_` / `sk_test_`; the
  web build refuses any other publishable key. If a value does not start with one of those, stop
  and tell the lead.
- **Nothing here touches a venue's real POS.** Staging's bills come from the simulated POS
  (`sim-pos`), which runs beside the app on the server and nowhere near a venue.

## 1. What must be true first

| | Why |
| --- | --- |
| #375 merged into `main` | it puts the Dockerfile and `docker-compose.staging.yml` into the repository; Coolify builds from them |
| #554 merged (the ordering and paying work) | staging deploys from the `staging` branch, where every reviewed change lands first (D179, `staging-deploy.md` §1) |
| PR #199 merged, the five secrets set, the migration run | `docs/runbooks/staging-deploy.md` §2 and §3, unchanged: the database must have its tables before the app starts |
| A Turnstile widget for the staging address (§2) | `staging-deploy.md` §4, with that host name as the widget's domain |

Sections 2 to 5 below can be done before the merges; the first deploy (§6) waits for all four.

## 2. The address

Staging's address is **`https://restro.leventdev.com`** (D184, Martin 11-30), a fixed domain
Levente controls; its DNS already points at the server. Below, **`<staging address>`** means
exactly that, with no slash at the end. It doesn't change on a redeploy.

- It goes into `BETTER_AUTH_URL` and `PUBLIC_BASE_URL` as `https://restro.leventdev.com`, and
  into `NEXT_PUBLIC_CDN_BASE_URL` as `https://restro.leventdev.com/cdn` (§5).
- The Turnstile widget's host name is exactly `restro.leventdev.com`.
- Check 4's Stripe endpoint and check 5's wallet registration use this host (§8).
- It must be served over **HTTPS** with a real certificate. Sign-in cookies, Stripe's notices and
  the wallets all need it, and the web build refuses an `http://` address. Coolify requests a
  Let's Encrypt certificate once the `web` service has the domain and runs. Until then the host
  shows Coolify's self-signed default (seen 11-30). If that's still there after the first
  deploy, ask Levente to check the DNS record and ports 80 and 443.

## 3. The project (5 minutes)

1. Coolify → **Projects** → **+ Add** → name it `Restro`.
2. Inside it, Coolify has made an environment called `production`. Add one called **`staging`**
   and work only there. Leave `production` empty: production's host is still open (D172).

Restro gets its own project so its network, variables and volume stay apart from your other
projects on the same server.

## 4. The application (10 minutes)

1. In `Restro` → `staging` → **+ New** → **Public Repository**. The repository is public, so
   Coolify needs no access to your GitHub account, and it does not redeploy on its own when
   `staging` changes: you deploy when you choose.
2. Repository URL: `https://github.com/MartinKostadinov04/restro`. Branch: **`staging`**.
3. **Build Pack:** `Docker Compose`.
4. **Base Directory:** `/` (the repository root; the build needs the whole workspace).
   **Docker Compose Location:** `/docker-compose.staging.yml`. Then **Continue**.
5. Coolify reads the file and shows three services: **`web`**, **`worker`** and **`sim-pos`**.
   If it shows anything else, stop and tell the lead.

## 5. The domain and the variables (15 minutes)

**Domain.** Open the `web` service → **Domains**. Replace the generated `sslip.io` address
with `https://restro.leventdev.com:3000` (https, and `:3000` at the end). The `:3000` tells
Coolify which port inside the container the site answers on; visitors never see it, and the
`<staging address>` is the same without it. Leave **`worker`** and **`sim-pos`** without a domain: they are reached only by the web app,
over the project's private network. Add no port mappings anywhere.

**Variables.** The lead fills a git-ignored file on this PC, `E:\Restro\.env.staging.local`,
generating every random key locally, with a comment above each line saying where the value
came from. The values only you can fetch (the database strings, the Stripe test keys, the
Turnstile keys) are left as named blanks for you to fill from their source. Then:

1. Coolify → the application → **Environment Variables** → **Developer view**.
2. Paste the file's lines, **Save**.
3. Switch back to the normal view. Every variable the Compose file marks as required is
   highlighted while empty, and Coolify will not deploy until each one is set.
4. `SUPABASE_CA_CERT` is several lines long: if the paste flattened it, open that variable,
   tick **Is Multiline**, and paste the certificate text again (the same text as the GitHub
   secret of the same name).
5. **Build time:** only the variables starting `NEXT_PUBLIC_` are needed while the image is
   built (they are public values the web app carries to phones). Coolify makes every new
   variable available at build time by default; on every other variable switch that to
   **Not available during build**, so no secret is handed to a build. (The images would ignore
   them anyway, but they should not be passed at all.) Tell the lead if the screen looks
   different from this.

What goes where, so you can check the lead's file. You paste one list; the Compose file hands
each value only to the services that name it, which is how the private seal key reaches the
worker and never the web app.

| Variable | web | worker | sim-pos | Value |
| --- | --- | --- | --- | --- |
| `DATABASE_URL` | ✓ | ✓ | | the app role's pooler string (`supabase-setup.md` §4), ending `sslmode=verify-full&sslrootcert=/tmp/supabase-ca.crt` (the container writes the certificate to that file at start); never the owner's |
| `DATABASE_URL_PURGE` | | ✓ | | the purge role's string, the same way |
| `SUPABASE_CA_CERT` | ✓ | ✓ | | the certificate text, as in the GitHub secret |
| `BETTER_AUTH_URL` | ✓ | | | `<staging address>` |
| `BETTER_AUTH_SECRET`, `GUEST_PASS_KEY`, `STAFF_PIN_PEPPER` | ✓ | | | fresh random values, generated locally |
| `REVEAL_SERVICE_TOKEN` | ✓ | ✓ | | one fresh random value, the same in both |
| `SEAL_PUBLIC_KEY` | ✓ | ✓ | | the public half of a new pair (`pnpm keys:seal`) |
| `SEAL_PRIVATE_KEY` | | ✓ | | the private half: the worker only |
| `BILL_ID_KEY` | | ✓ | | a fresh random value |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | ✓ | | | from the Turnstile widget (§1). Where `PAYMENTS_ENV=production`, one of Cloudflare's test secrets stops the web app at start-up, naming `TURNSTILE_SECRET_KEY` (#1029) |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | ✓ | | | the `pk_test_…` key |
| `NEXT_PUBLIC_CDN_BASE_URL` | ✓ | | | `<staging address>/cdn` |
| `GUEST_LINK_KEY` | ✓ | ✓ | | one fresh random value, the same in both: it signs a guest's own booking link (#579) |
| `PUBLIC_BASE_URL` | ✓ | ✓ | | `<staging address>`: the address in that link, and on the web app the table QR codes' default. The worker refuses `GUEST_LINK_KEY` without it |
| `STRIPE_NOTICE_SECRET` | ✓ | | | the signing secret of the test-mode endpoint (§8); can be blank at the first deploy |
| `STRIPE_SECRET_KEY` | | ✓ | | the `rk_test_…` key |
| `MUSIC_SEARCH_API_KEY` | ✓ | ✓ | | the music service's key, one value for the whole platform, the same in both (#911, D182). Blank means a guest's song search answers that the service is unavailable, while every song already in our own table stays searchable, and the worker registers no nightly song refresh |
| `DATABASE_URL_BACKUP` | | ✓ | | the backup role's (`restro_backup`) string, built like `DATABASE_URL` and ending the same `sslmode=verify-full&sslrootcert=/tmp/supabase-ca.crt`; blank means no backup job (#339, D143) |
| `BACKUP_STORE` | | ✓ | | `r2` |
| `R2_ACCOUNT_ID` | | ✓ | | the Cloudflare account id (names the account, grants nothing) |
| `R2_BACKUP_BUCKET` | | ✓ | | the name of the dumps' own private bucket |
| `R2_BACKUP_ACCESS_KEY_ID`, `R2_BACKUP_SECRET_ACCESS_KEY` | | ✓ | | the dumps' own key, scoped to that bucket only |
| `R2_BACKUP_ENDPOINT` | | ✓ | | blank (the default is the EU endpoint) |
| `SIM_POS_CONTROL_TOKEN` | | | ✓ | a fresh random value |

Optional, and left blank on staging unless the lead says otherwise: `VAPID_PUBLIC_KEY` and `BOOKING_FRAME_ANCESTORS` (the sites that may frame the booking page, #581;
`docs/runbooks/staging-deploy.md` §6) and `SUPPORT_EMAIL` (the one shared company support address the "No organisation yet" page names for asking an invite, #474; the line stays hidden while it is blank; Martin sets the value) (web); `STRIPE_REFUND_KEY`, `BARSY_PRODUCTION_HOSTS`, the Telegram,
Healthchecks, Web Push and receipt-email settings (worker); `SIM_POS_SCENARIO` (the simulator's
starting scenario, `club-biad` when blank: the demo club's, §11).

Already written in the Compose file, so not in your paste: `ASSET_STORE` and `PUBLISH_STORE`
(`local`), the shared folder they use, `PAYMENTS_ENV=staging`, `PAYMENTS_PROVIDER=stripe`,
`PREPAYMENTS_ALLOWED=true` on `web` and `worker` (staging only: production stays shut whatever it says),
`BARSY_ENV=staging`, `WORKER_HEALTH_PORT=8081`, the worker's private address
`http://worker:8081` and the name it answers on, the simulator's allowed host, `LOG_LEVEL=info`, `SIM_POS_SCENARIO_DIR=/sim-scenarios` on `worker` and `sim-pos` (the volume `sim-scenarios`, mounted read-write on both: it holds the uploaded test catalogues, D190; the simulator writes one record there, `active.json`, the name of the uploaded scenario loaded last; it is not in git and not in the backup),
and `CLIENT_ADDRESS_FROM=proxy` (with no Cloudflare in front, the web app takes a guest's address
only from what Coolify's proxy adds, never from headers a visitor can fake).
The worker runs without `NODE_ENV=production` on purpose: that setting would refuse the
simulated POS.

The exact list is the Compose file's. If the merged file differs from this table, the lead
corrects this table in the same pull request that changes the file.

## 6. The first deploy, and what to check

1. Coolify → the application → **Deploy**. The first build takes a while (it installs and
   builds the whole workspace); later ones reuse what has not changed.
2. When it finishes, each of the three services should show **healthy**.
3. Open `<staging address>`: the sign-in page loads, with a padlock.
4. Open `<staging address>/api/health`: it answers `{"status":"ok"}`.
5. Tell the lead "deployed" and nothing else.

**If something is red:** send the lead the service's name and the step that failed (Build or
Running). Coolify's logs can contain values, so do not paste them into chat; the lead will ask
for the few lines it needs. Do not change settings at random: the first build is the first real
test of the Dockerfile and of how Coolify passes variables, and the fix belongs in the
repository.

## 7. Redeploys

- **Code without a new migration:** Coolify → **Deploy**. Photos and published menus are on a
  volume both services share, so they survive the redeploy.
- **Code with a new migration:** run **DB migrate (staging)** first (`staging-deploy.md` §3),
  then deploy. A container never migrates the database.

## 8. Checks 4 and 5

- **Check 4 (signed notices):** once staging runs, the lead connects a staging venue to a Stripe
  **test** connected account and adds a test-mode endpoint in Stripe at
  `https://restro.leventdev.com/api/payments/notices/stripe` (D184). Its signing secret becomes
  `STRIPE_NOTICE_SECRET` (§5); you paste it and redeploy. Until then the route answers 503 on
  purpose and Stripe retries.
- **Check 5 (Apple Pay and Google Pay):** no purchase is needed. The host is
  `restro.leventdev.com` (D184), so check 5 runs on it once staging runs with a real
  certificate (§2). A wallet registration belongs to one exact host. An agent registers that
  host with Stripe for
  test mode through the API; then you open the guest page on your phone and tap the wallet, with
  a real card already in it: with test keys Stripe does not charge it (`staging-deploy.md` §8).

## 9. The refund key's address lock, and an unknown refund (#503)

The refund key (`STRIPE_REFUND_KEY`, a restricted `rk_` key with "Charges and Refunds" Write in
its Connect column) can refund any payment of a connected venue: Stripe has no refunds-only
permission. Stripe lets you lock a key to the addresses it may be used from, with an **access
policy** (https://docs.stripe.com/keys#access-policies). Set it, but know its limit: Stripe's docs
do not say a policy applies to requests made on a venue's account, which is how Restro refunds.
So Restro never relies on it (#503, Martin 11-28).

**Setting the lock (Martin, in Stripe's Dashboard, in test mode for staging).**

1. The worker needs a **fixed IPv4 outbound address**: the address Stripe sees when the worker
   calls it. On Coolify that is the server's own public IPv4 address. On Railway it needs the
   **Pro** plan's static outbound IPs. A host without a fixed address cannot use the lock: leave
   it unset there and tell the lead.
2. Dashboard → **Access policies** (https://dashboard.stripe.com/api-access-policies) →
   **+ Create policy**. Name it (for example "Restro worker, staging"), choose **IP addresses**,
   and enter the worker's IPv4 address, or a CIDR range (for one address, `/32`). **Next**, then
   **Create policy**.
3. Dashboard → **API keys** → the refund key's overflow menu (⋯) → **Manage access policy** →
   pick the policy → **Save**. Only the refund key gets it.
4. Mark a paid line "Not served" on staging and check the refund is sent. If it fails, check the
   address in the policy against the worker's outbound address, and read the worker's log (#1197):
   - "the provider offers no line refund here": the worker has no `STRIPE_REFUND_KEY`.
   - "the provider refused a refund" with `trace.status` 401: Stripe does not accept the key itself
     (mistyped, cut short, expired or rotated).
   - The same line with 403: read `trace.code`. `more_permissions_required` is a key without
     "Charges and Refunds" Write in its Connect column; `account_invalid` is a key with no access to
     the venue's account, for example one from another sandbox.
   - For Stripe's own words, which the log leaves out on purpose, look `trace.requestId` up in
     Workbench → **Logs** of the Stripe account the key belongs to.

**Production.** The same steps on the live refund key with production's worker address, once
production's host is chosen (D172); give production its own policy. Production's platform key
(`STRIPE_SECRET_KEY`) must be a restricted `rk_live_` key too: the worker refuses a secret key
(`sk_`) as the platform key in staging and in production.

**When an owner reports a refund nobody at the venue made.** The owners' push reads "A €40
refund was made in Stripe's dashboard or outside Restro at 02:00. If nobody at the venue made it,
tell Restro." Restro's software cannot tell who made a refund: Stripe gives no field that names
the key or the person. Restro's team checks by hand, in Workbench → **Logs**
(https://docs.stripe.com/workbench/overview#request-logs):

1. Filter to method `POST`, endpoint `/v1/refunds`, the venue's connected account, around the
   time in the push. A key's overflow menu (⋯) → **View request logs** shows one key's requests.
2. Read each request's **Source** (a direct API request, or the Dashboard) and its **IP address**.
3. An API request from an address that is not the worker's means a key leaked: rotate it (API
   keys → ⋯ → **Rotate key**), put the new key in the environment and redeploy. Restro's own
   refunds stay off until Restro's team switches them back on.
4. A Dashboard request is a person with access to the venue's account: tell the owner what the log
   shows. The docs do not say the log names the person.

Only Restro's team switches refunds from Restro back on after a stop, never an owner.

## 10. Not in this runbook

Production (its host is open, D172), Sentry, Resend, the Telegram bot, the public R2 bucket, the
CDN domain. The database backups are switched on with the `DATABASE_URL_BACKUP` rows of the §5 table (#339); while that one is blank the worker runs no backup job.

## 11. The demo club on staging (#700)

The "Staging demo club" workflow sets up Club Biad (the club of `pnpm db:seed:demo`) on the
staging database, set up as a real restaurant would run it. You asked for this on 11-30. It is the
one case where the demo seed writes beyond this PC. It does that through a staging-only guard of
its own: the staging pooler, as the app role, from that workflow. The local seed's guard is
unchanged (D67). The run is safe to repeat: a second run brings the club back to the same state.

**Once, before the first run:**

1. This change is merged into `staging`, and Coolify has redeployed (§7), so the `sim-pos` service
   runs the club's scenario. If you ever set `SIM_POS_SCENARIO` in Coolify, clear it (or set it
   to `club-biad`) and redeploy. With another scenario the worker's next floor read takes the
   club's tables away.
2. Any pending migration has run (`staging-deploy.md` §3).
3. GitHub → Settings → Environments → `staging` → **Add environment secret**, three times:

| Secret | Where the value comes from |
| --- | --- |
| `STAGING_DEMO_PASSWORD` | a fresh password, 8 characters or more, that you keep in your password manager as "Restro staging demo club". Every demo account signs in with it |
| `STAGING_SEAL_PUBLIC_KEY` | the same value as `SEAL_PUBLIC_KEY` in Coolify (§5). The tables' QR codes are sealed with it |
| `STAGING_STAFF_PIN_PEPPER` | the same value as `STAFF_PIN_PEPPER` in Coolify (§5). Every staff member gets a PIN with it |

The run also uses three secrets that are already there: `SUPABASE_CA_CERT`,
`STAGING_DATABASE_URL` and `STAGING_DATABASE_URL_OWNER`. Only their host and project ref are
read; the run never logs in as the owner.

**Each run:**

1. GitHub → **Actions** → **Staging demo club** → **Run workflow**, branch **`staging`**. Tick
   `seed_night` only if you want a night already in progress: open tables, orders in the bag,
   waiter calls and tonight's book, keyed by the venue's service day.
2. **Review deployments** → tick `staging` → **Approve and deploy**.
3. The run's last line lists counts (venues, menu items, tables, spots, staff) and the sign-in
   addresses, all `@club-biad.test`. It never prints the guest address: its code is random on
   purpose (D68). Tell the lead the run number.

**Sign in:** `<staging address>`, as `owner@club-biad.test` (or `manager@`, `host@`,
`waiter1@`, `waiter2@`, `bar@`), with `<from your password manager>`. The guest page and the QR
sheet are reached from the venue inside the app.

**Check that the worker syncs from `sim-pos`:**

- The simulated POS connection → **Sync history** shows a new **Tables read** run marked
  **Completed** within about six minutes of the run. The seed's own read is the first line; the
  worker reads the floor again every five minutes. A **Failed** run means the worker could not
  reach `sim-pos`: send the lead its line, not Coolify's logs.
- With `seed_night` ticked: Tonight shows the simulator's bills on tables 9, 22 and 45 within a
  minute or two. The worker reads the bill of every table open for phones.

**What the run sets up, and what waits for you:**

| Set up by the run | Waits for you (names only; values never in chat) |
| --- | --- |
| Six accounts: the owner, and five staff on the default roles, each with a PIN | — |
| The venue on the simulated POS: its floor, tables and areas, the QR codes, the menu with allergens and descriptions, one item hidden | — |
| The ported floor plan, the Club design, and the legal details with the privacy link | — |
| Ordering every night 22:00–06:00, the location check off, and the guest services: ordering, the bag and the bill, waiter calls, Pay | Card payments: the venue's Settings → Paying → Connect, Stripe's hosted test onboarding. It needs `STRIPE_SECRET_KEY` (worker), `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` (web build) and `STRIPE_NOTICE_SECRET` (web), all in Coolify (§5, §8). Until then a guest's Pay is refused |
| Reservations: the rules, the booking page open (guests ask for a night and an Area; staff confirm) | Prepayments: the platform's gate is open on staging (the Compose file's `PREPAYMENTS_ALLOWED`); the switch and the amount are the owner's, in Settings → Reservations → Online bookings, once card payments are connected and `STRIPE_NOTICE_SECRET` is set (Stripe's notices record a refund against the reservation). Guest emails need `RESEND_API_KEY`, `GUEST_EMAIL_FROM_ADDRESS`, `GUEST_LINK_KEY` and `PUBLIC_BASE_URL` (worker); `GUEST_LINK_KEY` and `PUBLIC_BASE_URL` on web too |
| The Ordering, Reservations and Song requests modules on | Song requests: the guest's search and the nightly refresh need `MUSIC_SEARCH_API_KEY` (web and worker), in Coolify (§5). Until you paste it a search answers that the service is unavailable, and songs already in our own table stay searchable. The run switches the module on for this demo club only; the owner's own switch in Settings → Modules stays locked, on every venue, until the abuse limits are decided |
| The published menu, booking file and QR files, written by the worker's publish job | Receipts by email: `RECEIPT_FROM_ADDRESS` with `RESEND_API_KEY` (worker). Staff push alerts: `VAPID_PUBLIC_KEY` (web and worker), `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` (worker). Telegram: `TELEGRAM_BOT_TOKEN` and `TELEGRAM_TEAM_CHAT_ID` (worker) |

**If it fails:** send the lead the run number and the name of the red step. Its messages name
settings, never values. Running it again is safe.
