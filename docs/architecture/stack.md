# Stack

Oct 8, 2026 · @Martin · brought up to date for ordering on Oct 22, 2026 (D110–D124) and for paying on Oct 25, 2026 (D125–D127), and against `staging` on Dec 3, 2026 (#593)

**This file and `data-architecture.md` beside it are the one architecture source (Martin, 12-03).** The live document they used to mirror is retired. Where they and a decision differ, the decision wins; where they and the code on `staging` differ, say so in a pull request that fixes one or the other.

Restro runs as one TypeScript repository deployed as two small Node processes, a Next.js web app and a pg-boss worker. Staging runs them on Coolify on Martin's own server in the EU (D172, D184); production's host is open (D172). Its database is our own Postgres, a service of the same Coolify application (D216). Postgres holds both the data and the job queue, Cloudflare R2 is to serve menus, images and backups (staging keeps its files on a local volume, D172), and Cloudflare's free proxy is to guard the web app. At pilot traffic the platform should cost about $10–15 a month: every choice favours few moving parts and free tiers over scale, because traffic is low (Martin, 2026-10-08).

## Kickoff amendments (2026-10-08)

These override the rest of this file where they differ. The kickoff's stage plan is retired: the current phase is in `CLAUDE.md` (Scope right now), open work in the issues on the board (https://github.com/users/MartinKostadinov04/projects/1, D188); `docs/tracker.md` is frozen history.

| Area | Change |
| --- | --- |
| Database | Staging: our own Postgres 17, the `database` service of `docker-compose.staging.yml`, on a private network and a volume of its own (D216). Production: Postgres 17 on Supabase (West EU Ireland, D43, D54), organisation "Restro", project `restro-prod`, Data API off, Supabase Pro ($25/month) before money flows; its host runs only web + worker. Both: own hourly backups to R2 |
| Barsy freshness | Polling: `barsy-sync-tick` queues each venue's incremental and full pulls when its schedule says they are due. No webhooks (D41, D110), so no webhook queues exist; writes are waiter actions only (D110) and barsy has none yet |
| Faces | QR → phone only (D38); faces are packages (`packages/faces/*`) that pass one contract |
| Payments package | The `PaymentProvider` interface, its capability flags and the conformance suite are core's (`packages/core/src/connectors/payment/`, the suite `@restro/core/connectors/payment-testing`); `packages/payments` holds one package per provider: the simulated provider `sim-pay` (`packages/payments/sim-pay`) and the first real provider, Stripe (`packages/payments/stripe`, D126, D127). Built with paying in the app (part 2, spec #102) |
| Repo | Public GitHub `MartinKostadinov04/restro` (public since 2026-10-19, so CI is free). Pushing to `main` and merging one's own pull request are forbidden by `CLAUDE.md` |
| Cost | $0 for staging on Martin's server (D172); about $5–10 a month for production hosting plus domains; about $30–35 a month once payments run |

## At a glance

&#91;embedded content: runtime map · 2 processes, 1 database, 3 outside systems\]

Guests load menus from the CDN and talk to the web app only through the guest API (D121): the order, Send, a call to the waiter and, from part 2, paying (D127). The worker alone calls a POS, through a connector, and alone calls a payment provider; POS webhooks stay out (D41), while a provider's signed notices reach one web route (D125, D127).

## Choices

Each layer takes the most widely used tool that has a free or usage-priced tier, so AI agents have the most examples to learn from and the bill tracks real traffic. Versions are pinned exactly at setup.

| Layer | Choice | Why | Not chosen |
| --- | --- | --- | --- |
| Language | TypeScript, strict mode | Type errors catch most AI mistakes before code runs | — |
| Runtime | Node.js 24 LTS; Node 26 once it reaches LTS (expected late October 2026) | Every library and host supports Node first; pg-boss needs Node 22.12 or later | Bun: less example code, occasional library gaps |
| Repository | One repo, pnpm workspaces | Web, worker and shared packages in one place agents can follow | Several repos |
| Web framework | Next.js 16.4.x, the newest minor of the 16.x line (16.x is Active LTS); security patches applied within 48 hours | Most example code of any framework; server-rendered first paint for weak basement signal | Vite + Hono: two apps to wire together |
| UI | Tailwind CSS, shadcn/ui, react-hook-form + Zod for forms, TanStack Table, Recharts for owner stats | AI writes these reliably; light on the guest's phone | Heavy component suites |
| Validation | Zod | One validator for the editor, the Barsy adapter, the publisher and the API (checks V1–V12) | — |
| Database | Postgres 17, pinned. Staging: our own, on the staging server (D216). Production: Supabase (EU, Ireland, D43, D54; database host only, Data API, Auth and Storage off; Pro before money flows) | Relational and transactional, as the data model requires; one small instance covers pilot traffic | Serverless Postgres: the worker listens for new jobs and polls as a backstop, so it never sleeps and costs more |
| Data access | Drizzle ORM + drizzle-kit migrations | Reads like SQL, so queries can be reviewed; row-level security policies live in the schema | Prisma: heavier, hides the SQL |
| Background jobs | pg-boss 12, inside the same Postgres | No extra service; cron schedules, retries with backoff, dead-letter queues, debounce; jobs are queued in the same transaction as the data write (Drizzle adapter) | Inngest or Trigger.dev: another vendor; BullMQ: needs Redis |
| Files and CDN | Cloudflare R2 (EU jurisdiction) behind Cloudflare's CDN | No egress fees; snapshots, image variants and backups fit the free tier | S3 + CloudFront: egress fees |
| Images | sharp, in the worker | Makes each CDN variant once | Paid image services |
| Venue-admin login | Better Auth with its organization plugin | Free; accounts stay in our Postgres; tenant = organization with owner/admin/member roles, invitations, and staff roles per venue. Staff on a shared bar device use a PIN, not an account (D122 §7). Email and password (magic links optional), so a slow email never locks the owner out mid-service | Clerk: another vendor holding staff accounts |
| Email | Resend | Login links, invitations, the daily ops digest | — |
| Payments | Payments are a connector kind (D98): one `PaymentProvider` interface (create a hold, read a payment, capture, release, connect the venue's account, check notices, and one refund, `refundLine`, for a line staff mark not served, D148) with capability flags (hold window, partial capture, Apple Pay and Google Pay, refund notices, smallest payment), and one package per provider. Stripe is the first provider (D126, D125): Payment Intents with manual capture, direct charges on the venue's own account, the card form in the page (`@stripe/stripe-js` in `apps/web`, `stripe` in `packages/payments/stripe`). The worker makes every provider call; the web app takes the guest's pay commands, receives signed notices and loads the card form (D127) | The venue is the merchant on its own account at the provider, and Restro never holds money; Restro's fee is its subscription (D122 §9). The platform knows no provider's name. Stripe holds a wallet card inside Restro's own page, which is what D122 §8's order needs; its documentation and test mode are public. | Restro holding funds; Checkout Sessions (they need the guest's email, D125); myPOS first (parked, D126); building on one provider only |
| Barsy access | One typed client, split into `read` and `write`; native `fetch` with a 30-second timeout | Agents cannot invent endpoints; every write is a waiter action (D110); webhooks and POS registration stay out (D41) | Ad-hoc calls |
| POS connectors | A POS-neutral `ServiceConnector` interface owned by the integration layer, one package per connector (`packages/barsy`, `packages/connectors/sim-pos`), and one conformance kit every connector must pass (D122 §3, D124, spec #64) | The pilot's POS has not answered yet, so the platform is built against a simulated POS and proven by the checks a real connector must also pass; a timeout is always "unknown", never a second write | A connector per POS written ad hoc; waiting for the pilot's POS |
| Dates and money | Built-in `Intl` functions; integer minor units | Past-midnight schedules in Europe/Sofia; Barsy's rounding in one module | Floats |
| Interface text | next-intl (BG, EN) | Interface strings only; menu text comes from snapshots | — |
| Tests | Vitest, fast-check, Playwright, MSW with recorded Barsy responses, the `sim-pos` simulator, and `sim-pay` with the first provider's sandbox for payments | Agents can check their own work; property tests guard "more cautious than the till" | — |
| Code checks | Biome (lint + format), `tsc --noEmit`, dependency-cruiser | One fast tool, import rules that enforce the architecture, and gitleaks so no secret is ever committed | ESLint + Prettier: more configuration |
| Hosting | Staging: Coolify on Martin's own server in the EU, building from `staging` (D172, D179, D184). Production: open (D172) | Always-on processes for the queue. Cloudflare's free proxy is to sit in front: rate limits, Turnstile bot checks, and a cached static guest page that keeps menus up even if the host is down | Vercel: Hobby is non-commercial, Pro is $20 a seat plus a separate worker host. Railway was the kickoff's choice until D172 |
| Monitoring | Sentry (EU region, no personal data; chosen, not wired yet), guest events in our own Postgres, a Healthchecks.io watchdog, phone alerts by Telegram and Web Push | Errors; funnel data we own and Martin can query in SQL or Power BI (H1–H3); a phone alert within a minute when orders or money get stuck | PostHog: another vendor and a consent question; paid APM |

## UI libraries: in use, and considered but not adopted

Already in the admin, and kept: Sonner (the one Toaster), vaul (drawers), clsx and class-variance-authority (class names), `@hello-pangea/dnd` (the composer's drag and keyboard reorder), tw-animate-css (shadcn's enter and exit classes). A guest template adds none of them (the designer guide's §9.1: React and nothing else).

Also in the admin: `read-excel-file` (D208), which reads an Excel list in the person's browser. Only `apps/web/src/fill/excel.ts` imports it, and it loads only when such a file is chosen.

Considered and not adopted, so nobody proposes them again (D109):

| Library | Why not |
| --- | --- |
| motion (Framer Motion) | A template adds no animation library (§9.1) and its motion is plain CSS; the admin is calm shadcn (D107) |
| NumberFlow | A price must never animate: prices are `price.text` and money stays integer minor units (rule 8); a rolling number is motion without a tap |
| cmdk | A keyboard-first command palette is the opposite of D107 for an owner who is not a tech person |
| zustand | Server components read and server actions write (U4), so there is no client store to hold |
| Virtuoso, virtua | Every item stays in the markup; virtualising a long list is a proposal for Martin after a measurement, never added unasked (row 3 of `.claude/skills/template-review/references/web-interface-guidelines.restro-overrides.md`) |
| base-ui | Radix through shadcn is installed; swapping an installed library is churn |
| next-themes | The admin follows its own theme choice (`apps/web/src/lib/theme.ts`), and the Toaster reads it |
| dnd kit | `@hello-pangea/dnd` runs the composer, the Platform port map uses it, and a keyboard-reorder e2e depends on it |
| Leva | A live panel for tuning values while developing; it has no screen of the product to serve |

## Cost at pilot scale

Until the first production release, free plans and free tools are strongly preferred where the situation allows it; this is a preference, not a rule (D215).

Production should cost about $10–15 a month before money flows, almost all of it hosting, and about $35–40 once Supabase Pro is on (D43). The hosting rows are Railway's prices, the kickoff's choice; production's host is open again (D172), so they are redone when it is chosen. The usage figure is an estimate; check it against the first month's invoice.

| Item | Per month | Basis |
| --- | --- | --- |
| Railway Hobby plan | $5, which includes $5 of usage | Price page |
| Railway usage above that | about $3–5 | RAM $10 per GB-month, CPU $20 per vCPU-month, egress $0.05 per GB. Estimate: web and worker use about 0.5 GB of RAM in total and little CPU, so about $8–10 of usage |
| Supabase (database) | $0, then $25 | Free plan until money flows, then Pro, which includes about $10 of compute, enough for the smallest instance (D43) |
| Staging environment | $0 | Coolify on Martin's own server (D172) |
| Cloudflare R2 + CDN | $0 | Free tier: 10 GB-month of storage, 1 million writes, 10 million reads; egress is free |
| Sentry | $0 | Free plan: 5,000 errors, 1 user, 30-day lookback |
| Cloudflare proxy, Telegram alert bot | $0 | Free plans; guest analytics live in our own Postgres |
| Resend | $0 | Free tier: 3,000 emails a month, 100 a day |
| GitHub, uptime checks | $0 | Free plans |
| Domain | about $1 | Roughly €10–15 a year |
| Payment fees | $0 to Restro | Paid by the venue (D7) |

Through about 10 clubs hosting stays as D43 set it (D103). The bill grows with the number of clubs:

| Clubs | Per month | What changes | Ceiling |
| --- | --- | --- | --- |
| Pilot | about $10–15, then $35–40 | As above; Supabase Pro once money flows | n/a |
| About 10 | about $55–80 | Same split; a slightly larger Supabase instance and Resend's paid tier; agent time goes into portability, not into bigger plans. Point-in-time recovery is decided at go-live with paying clubs | $100 |
| About 50 | about $200–300 | A medium Supabase instance, two web replicas on the host's paid plan, Sentry Team, Resend's next tier; past the $100 trigger, so the plans are reviewed when it fires (see Open choices) | $500 |

The figures and ceilings leave out the AI coding subscription and the venues' payment fees.

What would raise the bill: a host's team plan (Railway Pro was $20 a month), Sentry Team at $26 a month, or traffic beyond the free tiers. The AI coding subscription and the venues' payment fees are not counted here.

## Repository and boundaries

One repository holds two deployable apps and the shared packages, with one package per connector and per payment provider; CI checks which may import which, so the architecture holds even when nobody reads the code line by line.

```text
restro/
├─ apps/
│  ├─ web/        Next.js: guest pages (menu, booking, song queue), venue admin, staff screens, guest API, payment-notice route; modules in src/<module>/
│  └─ worker/     Node: pg-boss jobs (POS sync and readings, sending orders, publishing, images, paying and refunds, modules, alerts, purge, backups)
├─ packages/
│  ├─ core/       field types, Zod schemas, apply(), applyService() (core/service), the permission list and what somebody holds (core/access, D212), the guest events' writer (core/events), resolver, checks, snapshot builder, design contract, seals
│  ├─ shell/      population rules → view model (pure: no React, no database)
│  ├─ faces/      guest templates (editorial-market today), each passing one contract (D105)
│  ├─ db/         Drizzle schema, migrations, row-level security, tenant-scoped client, roles
│  ├─ assets/     the publish store and the backup store (R2, or a local volume on staging), images
│  ├─ barsy/      typed Barsy client (read/ and write/), mappers, recorded fixtures
│  ├─ connectors/ one package per other connector; sim-pos is the simulated POS (kind `sim`)
│  ├─ payments/   one package per provider: sim-pay (simulated) and stripe (D126); the interface, capability flags and conformance suite are core's (packages/core/src/connectors/payment/)
│  └─ music/      one package per music search provider: youtube (D182)
├─ docs/          decisions, architecture, deliverables, runbooks
└─ CLAUDE.md      conventions, commands, the nine rules, what agents must never do
```

Import rules, checked in CI by dependency-cruiser (`.dependency-cruiser.cjs` holds each rule's exact paths):

- **Pure layers.** `shell` and the faces never import `db`, a connector, an app or anything with I/O; a face imports only itself, React and `@restro/shell` (`pure-layers-*`, `faces-only-react-and-shell`). A guest page never imports a face's preview, and only a face's `preview/` may do money math (`guest-never-imports-face-preview`, `faces-money-math-only-in-preview`). Guest pages read only the published files (`guest-page-reads-published-files-only`).
- **Write paths.** Only `core/apply`, `core/service` and `core/events` import the write side of `db` (`db-write-only-from-core-write-paths`); only the worker's purge job imports the purge side (`db-purge-only-from-worker-purge-job`). A write-target guard test pins which tables each writes. `@restro/core/service` and `@restro/core/events` may be imported only by the worker, the web app's route handlers and its server code (`core-service-only-from-service-callers`, `core-events-only-from-event-callers`); the notice route only `@restro/core/service/notices` (`notice-route-records-only`, D127). Only the worker opens a seal (`seal-open-only-from-worker`, D55).
- **Connectors.** Only `apps/worker` imports a connector package, `barsy` or one under `packages/connectors/` (`connectors-only-from-worker`, `web-no-connectors`). A connector's `write` part exposes only waiter actions (D110), such as adding an order to a table's bill. Webhook subscription and POS registration are setup, not waiter actions, and stay out (D41). `apps/web` never calls a POS; it reads POS state from Postgres, and readings and writes are worker jobs whose outcome reaches the phone through the guest state (D121).
- **Paying.** Only `apps/worker` imports a payment provider package and calls a provider (`payments-only-from-worker`). The web app checks a notice's signature and loads the card form only through `apps/web/src/connectors/<kind>/` (`web-provider-only-through-connectors`, D127), into a slot the template places: a face never loads a provider library (D72). `scripts/no-refunds.test.ts` allows a refund call only in the provider's `refundLine` and the worker's refund job (D148). The vendor-word walls keep the provider's name in `packages/payments/stripe/src` and `apps/web/src/connectors/stripe`.
- **Modules (D155).** The web app's module folders (`src/ordering`, `src/reservations`, `src/songs`, `src/venue-settings`) never import each other, and the shared `src/service` imports none of them (`modules-do-not-import-modules`, `service-imports-no-module`). Only `apps/web/src/music/` and the worker import a music package (`music-only-from-web-music-and-worker`), and only the song search and the nightly refresh import the song catalogue's writer (`song-catalogue-only-from-its-two-callers`, D173).
- **Kits and direction.** The connector and payment conformance kits are imported only by tests; `assets` never imports the database or barsy; packages never import apps; no circular imports.
- The libraries are named by the build tickets, such as `stripe` in `packages/payments/stripe` and `@stripe/stripe-js` in `apps/web` (D127); a ticket that does not name a dependency adds none.

## How the nine rules are enforced

Every non-negotiable rule in `data-architecture.md` is backed by a check that fails CI or by a database constraint, never by memory alone.

| Rule | Enforced by |
| --- | --- |
| 1. One write path | Import rule: only `core/apply` writes menu values, and `core/service` alone writes service tables, beside three narrow writers each pinned to its own tables (guest events D142, provider notices D127, the song catalogue D173); `packages/core/src/write-targets.test.ts` pins which tables each writes; every `field_values` row requires its layer, source and job (NOT NULL) |
| 2. Provenance | NOT NULL and check constraints; the `events` table is append-only (the app's database role has no UPDATE or DELETE on it). Service rows have no layer: `source`, `actor` and `job_id` are NOT NULL, plus `via`, and append-only service tables allow only SELECT and INSERT (D122 §9) |
| 3. POS ids stay in the backend | The snapshot Zod schema rejects unknown keys; a contract test fails if a POS id appears in any snapshot; a forbidden-values walk checks every guest API answer (D121); a connector's POS ids live in a backend-only reference type |
| 4. The shell reads only snapshots | Import rule; the shell's only input type is `Snapshot` |
| 5. Our layers only make the menu more cautious | Property tests (fast-check) on the resolver: whatever the layers hold, an item Barsy hides or takes off sale is never orderable, and an orderable item's price always equals Barsy's |
| 6. Absence is deletion only after a complete full read | Integration test with a failed page in the fixture: nothing is hidden. A reading with any failed part is `complete: false` in the connector interface, and a property test shows a partial reading ends no sitting, clears no order and lifts no pause |
| 7. Restro writes into a POS only as a waiter would (D110) | Menu sync stays read-only; a connector's `write` part exports only waiter actions (open a bill, add an order to it, split or move a bill, take a payment, ask for the bill or a receipt, cancel), each declared as such and checked by a test in the connector conformance kit; never back-office writes (items, prices, settings, users); tests only on a test installation. Provider notices are fine (D125): the notice route only checks and stores them. A guardrail test allows a refund call only in the one refund step and the worker's refund job, which uses its own refund key; the main provider key cannot refund (D125, D127, D148) |
| 8. Money is integer minor units, with the POS's rounding | One `money` module; Zod `.int()` on every amount; tests built from Barsy's own calculation examples |
| 9. POS accounts | One API user per connection per environment; staging configuration refuses production hosts; (later) one POS-registration owner, unique `pos_registrations.venue_id`, and a command schema that requires a server-generated `uuid` |

## Background jobs

All background work runs as pg-boss queues in the worker. A job that depends on a data change is queued in the same transaction as that change, so a crash can never leave one without the other.

**How a job reaches the worker (#1202).** The worker listens for new jobs (Postgres `LISTEN`, on one connection of its own): a job sent inside a transaction wakes it at the commit, and a rolled back one never does. Polling is the backstop, every 30 seconds per queue. A job that starts later or is retried wakes no one when it falls due, so the queues where a guest, a waiter or money waits for such a job are polled every 5 seconds, and no queue faster; `order-send`, never late itself, every 10 in case a wake-up is lost (`apps/worker/src/jobs/backstops.test.ts` holds the list). When the worker cannot listen at its start, its log says so and it polls every queue at the queue's own `pollingIntervalSeconds` until it is restarted; the idle database traffic is then several times higher. `LISTEN` needs a direct connection, which staging has (D216), or a pooler's session mode.

The queue names are `JOB_NAMES` in `packages/core/src/jobs.ts`; each job's file in `apps/worker/src/jobs/` says what starts it. Schedules run in Europe/Sofia time.

| Area | Queues | Started by |
| --- | --- | --- |
| Publishing | `publish-menu`, `publish-files`, `publish-live`, `asset-variants`, `publish-table-tokens`, `publish-organization-index`, `publish-booking`, `publish-song-queue` | the change they publish, queued in the same transaction; `publish-live-tick` every minute (the 07:00 rollover); `seal-table-codes` daily at 04:45; `publish-withdraw-tick` at the worker's start and every hour, which withdraws the guest files of deleted venues whose own jobs could not be queued (#819) |
| Menu sync | `barsy-connect`, `barsy-full-pull`, `barsy-incremental`, `asset-fetch`, `places-read` | `barsy-sync-tick` every minute queues each venue's pulls when its schedule says they are due; only a complete full pull may conclude a deletion (rule 6) |
| Ordering | `floor-read`, `table-read`, `order-send`, `order-slot-sweep`, `connection-probe`, `connection-idle-check` | a phone's or a screen's need, a Send (D115), the connection breaker (D120), a quiet connection during service hours or while a table staff opened by hand outside them is open (D192); ticks every minute: `floor-read-tick`, `table-read-tick`, `order-tidy-tick`, `connection-tick`, `connection-idle-tick`, `service-hours-tick`, `pre-opening-tick`; `stock-tick` every 5 minutes; `service-day-tick` hourly |
| Paying | `payment-prepare`, `payment-check`, `provider-notices`, `wallet-domain` | a guest's pay command, the paying phone's poll or a stored notice, one job per payment at a time; `provider-notices` every minute, `wallet-domain` every 15 minutes. Every provider write carries an idempotency key, so a retry never charges twice |
| Recovery and refunds | `payment-recovery-tick`, `payment-refund-tick`, `payment-refund-nightly` | every minute, every minute and hourly: finish or undo a stuck payment from its last recorded step (D127), each organisation in phases whose failure tells Restro's team after 3 passes in a row (#1050); send the refund of a line staff mark not served (D148) |
| Song requests | `song-night-tick`, `song-door-tick`, `song-refresh` | every minute (the night's releases, the automatic stop); the catalogue refresh nightly at 05:10 |
| Reservations | `guest-email` | a reservation command that emails the guest |
| Alerts and health | `alert-delivery`, `healthcheck-ping`, `worker-heartbeat` | every minute: Web Push and Telegram alerts; the Healthchecks.io ping; the heartbeat that tells `GET /health` the worker is alive |
| Housekeeping | `pairing-pointer-sweep`, `job-runs-sweep` | daily at 04:20 (the expired pointers of bar tablets' and phones' codes, and passkeys' expired questions); hourly and at the worker's start, failing the runs (`job_runs`) a stopped or hung worker left `running` for two hours with the note `run_interrupted` (#821) |
| Purge | `purge-venue`, `purge-tick` | an erased venue, and daily at 04:30 for retention and photos nobody uses (#830), through the role `restro_purge` (D83) |
| Backups | `db-backup` | hourly; takes a dump while a venue is in service hours (and for an hour after it closes) or has a table staff opened by hand outside them, otherwise about once a day. `pg_dump` of `restro` and `drizzle` (not `pgboss`) into a private R2 bucket of its own through `@restro/assets`; removes dumps older than 30 days; a failed run fails the job and messages the Restro team's Telegram chat. Runs only where `DATABASE_URL_BACKUP` (the role `restro_backup`, D143) is set |

Failed jobs land in a dead-letter queue.

Not built: the webhook queues (`barsy-inbox`, `barsy-refetch`, `barsy-health`; webhooks stay out, D41), a separate `barsy-reconcile`, the `health-check` that switches a venue to menu-only, `reconcile-money` (payments against POS bills) and the `ops-digest` email. The DJ queue's `request-queue-close` is dropped: song requests replaced it (decisions 162 to 171). Beside the queues, the worker's HTTP server answers `GET /health` and a few internal endpoints (opening a sealed value for an authorised actor, the Telegram link, the payment connection), reachable only on the private network with a service token (D122 §9).

## Data, tenancy and secrets

One Postgres database holds everything; the database itself, not just the code, keeps venues apart. Inside it, every table of ours is in the schema `restro` and the queue has its own, `pgboss`; a split into more schemas is not planned (D219). Each table's area (core, auth, jobs, guest events, money or bookings) is written in `packages/db/src/table-areas.ts`. Guest events have no foreign keys into the core except by id, so they can move to their own instance or an edge ingest without touching the menu engine; money keeps its foreign keys into the core (D103, corrected 11-09, after `0030_payment_tables.sql` turned out to have been built that way all along).

- **Tenancy.** Every tenant-owned table carries `tenant_id`. Row-level security limits each query to the tenant set for its transaction (`set_config('app.tenant_id', …)`), so a forgotten filter in AI-written code returns nothing instead of another venue's data. The app connects with a role that cannot bypass row-level security; migrations run with a separate owner role.
- **Guests.** Guests never read the database for the menu: they get snapshots from the CDN. The guest API (D121) looks the table code up by its hash and resolves it to venue and tenant; the code travels in a header, never in a query string.
- **Service data.** The service tables (sittings, orders, readings, the Log, payments, refunds, reservations, song requests and the rest) are tenant-scoped with row-level security in the same pattern and written only in `core/service`, by `applyService`. Paying adds `payments` (`py_` ids), `payment_lines`, `payment_steps`, `payment_holds`, `payment_refunds`, `payment_accounts` (written by the worker through `applyService`) and `provider_notices`. The one exception to tenant scope is `provider_notices`, the platform-level inbox of a payment provider's notices: it has no venue and no tenant, only the purge job erases a notice (18 months after it arrived), and the notice route's reach is pinned by the dependency rule `notice-route-records-only` (D127). Log entries are classed `night` (kept 31 days) or `record` (kept 18 months), and the daily purge deletes them by date through its own role (D83, D122 §9).
- **Table codes and PINs.** A table code has at least 128 random bits, stored as a hash with a sealed copy so stickers can be printed again; a staff PIN is stored as a keyed hash for lookup with a sealed copy beside it. Only the worker opens seals (D55, D122 §9).
- **Guest events.** Append-only and free of personal data, in `guest_events`. One writer, `recordEvents` in `core/events`, records them and never joins core tables (D103, D142); `table-areas.ts` keeps them in their own area for the move to their own schema (T85).
- **Payment accounts and keys.** Restro never sees a venue's provider password or key: the owner connects through the provider's own hosted form, and Restro keeps only the account's reference (D125). Restro's own restricted provider key lives only in the worker's environment, and the signing secret for notices only in the web app's. The guest's payment handle is stored as a hash and never logged (D127).
- **POS credentials.** Sealed with the worker's public key before they are stored (D55, `packages/core/src/seal`): the web app can seal a credential but never open one, and only the worker holds the private key (`seal-open-only-from-worker`). No webhook secrets exist (D41).
- **Backups.** The worker's `db-backup` job (ticket #320) dumps the database with `pg_dump` every hour while a venue is in service hours or has a table staff opened by hand outside them, and about once a day otherwise, into a private R2 bucket of its own (`R2_BACKUP_BUCKET`), and removes the dumps older than 30 days. It connects as `restro_backup` (D143, `DATABASE_URL_BACKUP`): `SELECT` only, with `BYPASSRLS`, because row-level security hides other tenants' rows from every other role; it dumps `restro` and `drizzle` (the migration journal) but not the queue's `pgboss`, which is rebuilt when the worker starts, and needs `pg_dump` of the server's major version (17) or newer in the worker's environment (the worker image's PostgreSQL 17 client is installed in the repo's `Dockerfile`, worker target only); without either it does not run, and the worker's log says so at start. A failed dump is never silent: the job fails and the Restro team's Telegram chat is messaged. The dumps have their own bucket, their own key (`R2_BACKUP_ACCESS_KEY_ID` and `R2_BACKUP_SECRET_ACCESS_KEY`, scoped to that bucket only) and the EU jurisdiction (`R2_BACKUP_ENDPOINT` defaults to `https://<account>.eu.r2.cloudflarestorage.com`), and no other credential reaches them: the asset store's key does not, and there is no fallback to it. Staging's own Postgres has no second copy at all (D216), and Supabase's own backups are not one for production today: on the free plan Supabase takes no automatic backups at all, they start at Pro (daily, kept 7 days; [free-plan backups](https://supabase.com/kb/faqs/platform/free-plan-backups), [pricing](https://supabase.com/pricing)). Until the project is on Pro these dumps are the only copy, and the move to Pro happens before the first club goes live. Point-in-time recovery is decided at go-live with paying clubs. The runbook for staging's own Postgres is written (`docs/runbooks/db-restore.md`), and GitHub runs its command blocks on every pull request that touches the staging deploy (`scripts/staging-rehearsal.sh`); the worker's automated test also restores a dump into an empty local database. D103 asks for one restore drill before the first club goes live.
- **Retention.** Database space is limited, by the staging server's disk and by production's Supabase plan, and privacy law needs limits anyway: raw Barsy records, the payment provider's inbox, events, IP addresses and device ids each get a retention period, set with the legal check (D25).
- **Card data.** None touches our servers: the card form is the provider's own, loaded into the guest page, and the card goes from the browser to the provider (D98, D127). No card digits and no phone, device or IP identifier are stored with a payment.
- **EU and privacy.** Staging on Martin's server in the EU, its database included (D172, D216), production's database at Supabase Ireland (D54), R2 with EU jurisdiction, Sentry's EU region with personal data switched off. Before the first guest: a privacy notice and terms for guests, and a data processing agreement with each venue that says who is controller and who is processor.

## Environments and delivery

Code reaches production only through a green pull request and a check on staging; no environment except production ever writes to a live venue's Barsy.

| Environment | Runs on | Barsy | Purpose |
| --- | --- | --- | --- |
| Local / agent | Node + Postgres (a container or a dev database) | Recorded fixtures (MSW) only | Building and tests |
| CI | GitHub Actions with a Postgres service container | Recorded fixtures | Every pull request, and pushes to `main`, `staging` and any feature set's own branch (`<area>/foundation`) |
| Staging | Coolify on Martin's own server in the EU, at `https://restro.leventdev.com`, a fixed domain Levente controls (D172, D184): web, worker and `sim-pos` from `docker-compose.staging.yml` | Reads: a pilot venue, through its own API user. Writes: the Barsy test installation only (D33). `sim-pos` runs beside it (Martin's OK, 11-25) | Builds from the `staging` branch (D179); Martin walks changes there before promoting them |
| Production | Open (D172) | Pilot venues, one API user each | Live |

`sim-pos` runs locally and in CI as the pilot POS's stand-in; source kind `sim` is refused by the worker in production and hidden from the source picker there.

Paying follows the same rule (rule 7, D125): locally and in CI it runs against `sim-pay`, and the first real provider is tested only in its sandbox, with the provider's test accounts, never on a venue's live account. A notice whose live or test flag does not match the environment is refused.

1. An agent works on a branch per ticket, following `CLAUDE.md`.
2. It opens a pull request per ticket into `staging` (D179). CI runs the type check, lint, import rules, gitleaks, unit, property, integration and contract tests, and the build. Anything red blocks the merge.
3. A second agent, not the author, reviews the pull request against `CLAUDE.md` and the nine rules.
4. After a green CI and review, the lead merges each pull request into `staging`. Martin deploys staging from that branch in Coolify; each deploy first runs the database migrations and `db:roles` on the server, and the new web app and worker start only if they succeed (D216, `docs/runbooks/staging-coolify.md` §7).
5. Martin walks staging, then promotes it: he merges the pull request from `staging` into `main`, which is production (D179).
6. No production deploys from Thursday to Sunday, 18:00–08:00 local, except fixes Martin approves.
7. Dependency updates arrive as one grouped pull request a month (Renovate), with exact versions; security patches for Next.js and Node go out within 48 hours.

## Monitoring

Martin should learn about a problem from an alert, never from a venue.

- **Errors:** Sentry in the web app and the worker (EU region, personal data off), each error tagged with the request or job that caused it. Chosen, not wired yet.
- **Logs:** structured JSON logs (pino), one object per line, in the host's log view (Coolify on staging).
- **Health:** the worker's `GET /health` and its heartbeat show the worker is alive. When the POS stops answering, or a sent order stays Unconfirmed, ordering pauses and alerts reach staff, the owner and the Restro team (D120, D122 §6). When the payment provider stops answering for a venue's account, or Restro loses access to it, paying pauses (ordering to the bill goes on) and owners and managers are alerted (D120, D125, D127). Alerts go out by Web Push and Telegram (`alert-delivery`). An outside watchdog (Healthchecks.io, pinged every minute by `healthcheck-ping`) alerts the Restro team when Restro itself stops. A job that watches outbox age, snapshot age and sync lag (`health-check`) is not built.
- **Guest funnel:** anonymous events (menu opened, item added, checkout started, paid) written to our own Postgres. No third-party analytics and no cookies; Martin can query them in SQL or Power BI. They are the evidence for H1–H3 and feed the owner stats (D31).
- **Night promise (D102):** the menu never goes down, because it is static files on the CDN. Platform features (service actions, song requests, bookings) may pause for minutes, never hours: within a minute of the platform turning unhealthy the phone shows "requests paused", and the alert reaches Martin by Telegram. No one is on call until clubs pay for it.
- **Daily digest:** not built (`ops-digest`, an email of failed jobs and sync lag).

## Open choices and upgrade paths

Two items need Martin's OK before setup; everything else waits until a trigger below actually happens.

- [ ] **Production host:** open (D172); chosen before the first club goes live.
- [ ] **Point-in-time recovery** (about $100 a month): decided at go-live with paying clubs, not for the pilot (D103).
- [x] **Changes from the 2026-10-08 review, applied in this file:** Next.js 16.4.x; Postgres 17; only the confirmed payment route gets built; waiter-only writes (D110, which replaced the write allowlist for live Barsy); Cloudflare proxy with rate limits and Turnstile from day one; a cached static guest page; guest analytics in our own database instead of PostHog; Telegram alerts and deep health checks; hourly backups during service; no deploys on busy nights; gitleaks.

| When this happens | Then |
| --- | --- |
| A club or a market needs another payment provider (myPOS is parked, D126) | Build the next provider package behind the same `PaymentProvider` interface (D98) |
| A reliability incident on a service night, or the bill crossing about $100 a month | Review the plans or move a part. Neon, a host's own Postgres or a VPS are acceptable alternatives; on Supabase its Data API, Auth and Storage stay off. The move is a redeploy, prepared by the portability work (T85, D103) |
| Restro wants a per-transaction fee after the pilot | Restro's fee is a fixed subscription (D122 §9), so nothing counts a fee per order; a different model needs its own decision (D98, Q77) |
| Traffic grows | A second web replica |
| The payment flow outgrows pg-boss | Move only that flow to a workflow engine (Inngest or Temporal) |
| A team joins | The host's team plan; Sentry Team ($26 a month) |
| Node 26 reaches LTS | One upgrade pull request, tested on staging |

## Sources

Prices and versions as checked on 2026-10-08:

- [Railway plans and resource prices](https://docs.railway.com/pricing/plans)
- [Railway backups](https://docs.railway.com/reference/backups)
- [Railway regions](https://docs.railway.com/reference/deployment-regions)
- [Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/)
- [pg-boss](https://pgboss.io/): version 12, Node 22.12+, Postgres 13+, cron, retries, dead-letter queues, debounce, transactional send via the Drizzle adapter
- [Next.js blog](https://nextjs.org/blog): 16.4 released 2026-10-06; the 2026-09-30 security release patched the then-newest minor (16.3.8)
- [Node.js releases](https://nodejs.org/en/about/previous-releases): Node 24 LTS, Node 26 Current
- [Better Auth organization plugin](https://www.better-auth.com/docs/plugins/organization)
- [Resend pricing](https://resend.com/pricing)
- [Sentry pricing](https://sentry.io/pricing/)
- [PostHog pricing](https://posthog.com/pricing)
- [Next.js support policy](https://nextjs.org/support-policy): 16.x is Active LTS for the whole major
