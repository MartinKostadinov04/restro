// `pnpm db:seed:demo:staging`: the demo club of `pnpm db:seed:demo`, set up on the staging
// database as a restaurant would run it (#700). Martin, 11-30: "i want a demo environment that has
// setup everything like a restaurant would currently in the staging - all features set up". Run
// only by `restro-demo-club` (docker/demo-club.sh), which a person starts in staging's web container
// (docs/runbooks/staging-coolify.md §11); never from a developer's machine or GitHub (D216).
//
// The same run as the local seed (`lib/seed-demo-run.ts`) with staging's plan
// (`lib/demo-seed-plan.ts`): the simulator by its service name, no simulated payment account, the
// files left to the worker's publish job, the booking page open, and the night only on request.
//
// Its guard (`lib/staging-guard.ts`) is a second door beside the local one, which stays as it was
// (D67): staging's own database as the app role, for a person who typed the word, and nothing else.
// The accounts' password is typed there too; the run prints counts and the made-up sign-in
// addresses, never the guest address (D68), an id or a secret.
import { randomBytes } from 'node:crypto'

import { venues, withTenant } from '@restro/db'
import { isNull } from 'drizzle-orm'

import { assertAuthRoleIsSafe, getPool } from '../src/server/db'
import { closeJobProducer } from '../src/server/jobs'
import { DEMO_PEOPLE } from './lib/demo-club'
import { readSeedNight, stagingDemoSeedPlan, stagingSummary } from './lib/demo-seed-plan'
import { runDemoSeed } from './lib/seed-demo-run'
import {
  assertStagingDatabaseIsPrivate,
  assertStagingDemoEnvironment,
  readStagingDemoPassword,
  redacted,
  stagingSecretsOf,
} from './lib/staging-guard'

const SCRIPT = 'db:seed:demo:staging'

/** The keys staging's own services hold, which the seed needs the same values of. */
const REQUIRED_KEYS = [
  // The worker's sealing public key: the Tables' codes are sealed with it (`issueAllTableTokens`).
  'SEAL_PUBLIC_KEY',
  // The web app's PIN pepper: every new staff member is given a PIN (`staff.add`).
  'STAFF_PIN_PEPPER',
] as const

async function main(): Promise<void> {
  assertStagingDemoEnvironment(process.env, SCRIPT)
  await assertStagingDatabaseIsPrivate(SCRIPT)
  const password = readStagingDemoPassword(process.env, SCRIPT)
  const missing = REQUIRED_KEYS.filter((name) => !process.env[name]?.trim())
  if (missing.length > 0) {
    throw new Error(`${SCRIPT} refuses to run: ${missing.join(', ')} not set.`)
  }
  const plan = stagingDemoSeedPlan({ seedNight: readSeedNight(process.env, SCRIPT) })

  // Better Auth wants a secret to start. This run issues no session, cookie or token, and an
  // account's password hash does not depend on it, so a fresh random one that lives only in this
  // process is enough: the web app's own secret never leaves its service.
  process.env.BETTER_AUTH_SECRET = randomBytes(48).toString('base64url')

  // Connected as the app role, and never one that bypasses row-level security: `@restro/db`'s
  // pool checks its own connections; Better Auth's pool is checked here before it writes.
  await assertAuthRoleIsSafe()

  const run = await runDemoSeed({ password, plan })
  const live = await withTenant(getPool(), run.tenantId, (tx) =>
    tx.select({ id: venues.id }).from(venues).where(isNull(venues.archivedAt)),
  )
  console.log(
    JSON.stringify(
      stagingSummary({
        venues: live.length,
        club: run.club,
        people: run.people,
        night: run.night,
        accounts: DEMO_PEOPLE,
      }),
    ),
  )
}

main()
  .then(async () => {
    await closeJobProducer()
    await getPool().end()
    process.exit(0)
  })
  .catch(async (error: unknown) => {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error'
    console.error(`${SCRIPT} failed: ${redacted(message, stagingSecretsOf(process.env))}`)
    await closeJobProducer().catch(() => undefined)
    process.exit(1)
  })
