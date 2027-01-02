import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { defineConfig, devices } from '@playwright/test'

import { e2eSealEnvironment } from '../worker/src/e2e-seal-keys'
import { E2E_GUEST_LINK_KEY, PASSKEY_ORIGIN, TONIGHT_PIN_PEPPER } from './e2e/support'

// The repo keeps one `.env.local` at its root (docs/guides/local-development.md): use it for the database address when
// there is one. Values already in the environment win; CI sets DATABASE_URL itself.
const rootEnvFile = fileURLToPath(new URL('../../.env.local', import.meta.url))
if (existsSync(rootEnvFile)) process.loadEnvFile(rootEnvFile)

// A port that `pnpm dev` (3000) does not use, so the tests always hit the production build.
// `E2E_PORT` moves both servers when another checkout is running its own tests on this machine.
const PORT = Number(process.env.E2E_PORT ?? 3100)
const ORIGIN = `http://127.0.0.1:${PORT}`
// The second server runs `next dev`, only for the pages that exist in development alone (the
// development harness of the item sheet, /dev/item-sheet).
const DEV_PORT = PORT + 1
const DEV_ORIGIN = `http://127.0.0.1:${DEV_PORT}`
// Where the item sheet's test stores the photos it uploads (git ignores `.local`).
const E2E_ASSET_DIR = fileURLToPath(new URL('../../.local/assets-e2e', import.meta.url))
// Where the guest page's test publishes its menus (seed-guest-e2e.ts writes, `/cdn` serves).
const E2E_PUBLISH_DIR = fileURLToPath(new URL('../../.local/cdn-e2e', import.meta.url))
// The setup scripts run in this process and read the same stores as the servers below.
process.env.ASSET_STORE = 'local'
process.env.LOCAL_ASSET_DIR = E2E_ASSET_DIR
process.env.PUBLISH_STORE = 'local'
process.env.LOCAL_PUBLISH_DIR = E2E_PUBLISH_DIR

// A throwaway key pair, made here because the web servers start before the global setup runs.
// The public half (base64url DER, what `pnpm keys:seal` prints) goes to the web servers: the
// Integration tab seals with it (without it the tab shows 'sync keys are not set up') and every
// new table code is sealed with it (#70). Both halves go to the worker only, which opens the table
// codes for the Tables screen through its reveal endpoint (the worker's helper names them).
const SEAL_KEYS = e2eSealEnvironment()
// The bearer token of the worker's reveal endpoint, for the test servers only.
const REVEAL_SERVICE_TOKEN = 'e2e-only-reveal-token-not-used-anywhere-else-0123456789'
// The worker's health port, which also serves the reveal endpoint; it moves with E2E_PORT.
const WORKER_PORT = PORT + 2
// The simulated POS the Send's test adds sent orders to (#77; never a real one); it moves with E2E_PORT.
const SIM_PORT = PORT + 3
// The site the booking page's embed test frames it from (#581, D178): the spec serves a page on this
// port, and only `127.0.0.1` on it is allowed (`localhost` on the same port is another site, which
// the browser must refuse). It moves with E2E_PORT. Not in the build's environment: the web server
// reads it when it runs, which is what the spec proves.
const FRAME_HOST_PORT = PORT + 4
// PORT + 5 is Booking Club's own website (#609, `e2eVenueWebsite` in e2e/support.ts): the fixture
// names it in the venue's settings, and the embed spec serves the club's page there over https.
// PORT + 6 serves the same build on `localhost` (#1280, `PASSKEY_ORIGIN` in e2e/support.ts): a
// passkey can't belong to an IP address, which every other address here is.

const serverEnvironment = (origin: string) => ({
  ...(process.env as Record<string, string>),
  BETTER_AUTH_URL: origin,
  // Throwaway secret for the test servers only; a real one comes from the environment.
  BETTER_AUTH_SECRET:
    process.env.BETTER_AUTH_SECRET ?? 'e2e-only-secret-not-used-anywhere-else-0123456789',
  // Photos go to disk, in a folder of their own.
  ASSET_STORE: 'local',
  LOCAL_ASSET_DIR: E2E_ASSET_DIR,
  PUBLISH_STORE: 'local',
  LOCAL_PUBLISH_DIR: E2E_PUBLISH_DIR,
  ...SEAL_KEYS.web,
  REVEAL_SERVICE_TOKEN,
  // The location pass's key (#76), for the test servers only; a real one comes from the environment.
  GUEST_PASS_KEY:
    process.env.GUEST_PASS_KEY ?? 'e2e-only-guest-pass-key-not-used-anywhere-else-0123456789',
  // The PIN pepper (#72) for the Tonight screen's PIN sheet (#85), for the test servers only.
  STAFF_PIN_PEPPER: process.env.STAFF_PIN_PEPPER ?? TONIGHT_PIN_PEPPER,
  // The guest link's key (#579), the web servers' and the worker's alike, for the test servers
  // only: the booking link spec works a booking's token out with it. Never the runner's own.
  GUEST_LINK_KEY: E2E_GUEST_LINK_KEY,
  // The one other site that may frame the booking page in the tests (#581); never the runner's own.
  BOOKING_FRAME_ANCESTORS: `http://127.0.0.1:${FRAME_HOST_PORT}`,
  PAYMENTS_PROVIDER: 'sim-pay',
  // Not production: the simulated provider's stand-in onboarding page (#398) is offered only where
  // the environment is named and is not production, as the worker's simulator is.
  PAYMENTS_ENV: 'test',
  // The platform's prepayment gate (#582), open on the test servers only, against the simulated
  // provider: the reservations' Send payment link (#583) needs it. Never opened anywhere else.
  PREPAYMENTS_ALLOWED: 'true',
  // Tonight's "Turn on" (RR-86) needs the public key; the spec stubs the browser's push APIs. In the
  // key's shape, no key at all: nothing is ever pushed in a test.
  VAPID_PUBLIC_KEY: `B${'p'.repeat(86)}`,
  // `localhost`, not 127.0.0.1: the endpoint answers a Host of localhost, *.railway.internal or a
  // name listed in WORKER_PRIVATE_HOSTS only.
  WORKER_REVEAL_URL: `http://localhost:${WORKER_PORT}`,
  // Cloudflare's published test secret (it passes every token, .env.example), for the Send's test
  // (#77) and the Pay's (#110): without a secret every Send and Pay fails the human check. The
  // build needs the matching test site key, NEXT_PUBLIC_TURNSTILE_SITE_KEY (CI sets it; the test
  // stubs Cloudflare's script).
  TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY ?? '1x0000000000000000000000000000000AA',
})

// The REAL worker runs beside the web servers, for the Publish tab (brief S3-05): "Publish" only
// queues a job, and the worker publishes it. It holds this run's key pair (never a developer's
// from the root .env.local: these values win over the runner's own environment), so it reveals
// and seals table codes (#70); with WORKER_POS_SYNC=off it registers no POS sync job, so it never
// calls a till. WORKER_SEND=on runs the Send (#77), which only reaches the simulated POS here.
const workerEnvironment = {
  ...serverEnvironment(ORIGIN),
  // The worker takes all three VAPID settings or none: here none, so it pushes nothing.
  VAPID_PUBLIC_KEY: '',
  WORKER_ID: 'e2e-worker',
  // Where the guest link in an email leads (#579): the key above needs it.
  PUBLIC_BASE_URL: ORIGIN,
  WORKER_HEALTH_PORT: String(WORKER_PORT),
  LOG_LEVEL: process.env.E2E_WORKER_LOG_LEVEL ?? 'warn',
  ...SEAL_KEYS.worker,
  WORKER_POS_SYNC: 'off',
  WORKER_SEND: 'on',
  // The owner's Paying settings (#116) connect to the simulated card provider, never a real one:
  // the worker builds only it (no Stripe key), and the web servers name it for a venue that has not
  // connected yet.
  PAYMENTS_ENV: 'test',
  STRIPE_SECRET_KEY: '',
  WORKER_PAYMENTS_SIM: 'on',
}

export default defineConfig({
  testDir: './e2e',
  // Playwright empties its output folder at the start of every run. The screenshot matrix keeps
  // its pictures in test-results/faces-visual/<face>/ (one folder per template), so Playwright's own
  // files go in a folder beside it and a run for one template leaves another's pictures alone.
  outputDir: './test-results/playwright',
  globalSetup: './e2e/global-setup.ts',
  // The sign-in tests share one demo owner and Better Auth's rate limiter (3 sign-ins per
  // 10 seconds), so the files run one after the other.
  workers: 1,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  // In CI each shard writes a blob report; the `e2e-report` job merges them into one html report.
  // A shard no longer runs with `--shard` (scripts/e2e-shards.mjs picks its files), which is what
  // numbered the blob file: CI names it with E2E_SHARD, so the four shards' files do not collide,
  // and with E2E_ATTEMPT, so a re-run shard's file does not replace the earlier attempt's (#1177).
  reporter: process.env.CI
    ? [
        ['github'],
        [
          'blob',
          process.env.E2E_SHARD
            ? { fileName: `report-${process.env.E2E_SHARD}-${process.env.E2E_ATTEMPT ?? '1'}.zip` }
            : {},
        ],
      ]
    : 'list',
  use: {
    baseURL: ORIGIN,
    trace: 'on-first-retry',
    // A bound on every single action and navigation (#591): without one both wait for ever, so a
    // click on a control that never appears used up the whole test or hook budget (150 to 240 s)
    // and the report named the hook, not the control. A healthy step here takes well under a
    // second; these are Playwright's documented examples (10 s, 30 s) with room for a loaded CI
    // runner, and below sign-in.ts's 20 s per step for the actions. `actionTimeout` is also the
    // default of `waitForResponse` and `waitForEvent`. An action that is slow by design gives its
    // own `timeout`; expect's own 5 s default is unchanged.
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
  projects: [
    {
      name: 'chromium',
      testIgnore: /item-sheet\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'item-sheet-dev',
      testMatch: /item-sheet\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], baseURL: DEV_ORIGIN },
    },
  ],
  // `pnpm test:e2e` runs `next build` first, then this starts the built app, and a dev server
  // beside it. It needs the local database (`pnpm db:local`, `pnpm db:migrate && pnpm db:roles`;
  // CI has a Postgres service).
  webServer: [
    {
      command: `next start --hostname 127.0.0.1 --port ${PORT}`,
      url: `${ORIGIN}/api/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: serverEnvironment(ORIGIN),
    },
    {
      command: `next dev --hostname 127.0.0.1 --port ${DEV_PORT}`,
      url: `${DEV_ORIGIN}/api/health`,
      reuseExistingServer: false,
      timeout: 180_000,
      env: { ...serverEnvironment(DEV_ORIGIN), NODE_ENV: 'development' },
    },
    {
      command: `next start --hostname localhost --port ${new URL(PASSKEY_ORIGIN).port}`,
      url: `${PASSKEY_ORIGIN}/api/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: serverEnvironment(PASSKEY_ORIGIN),
    },
    {
      command: 'pnpm --filter @restro/worker exec tsx src/index.ts',
      url: `http://127.0.0.1:${WORKER_PORT}/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: workerEnvironment,
    },
    {
      // Starts on Demo Bar; the Send's test loads the scenario it needs through the control calls.
      command: `pnpm --dir ../.. sim:serve --scenario demo-bar --port ${SIM_PORT}`,
      url: `http://127.0.0.1:${SIM_PORT}/control`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
})
