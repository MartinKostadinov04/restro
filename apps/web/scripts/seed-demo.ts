// `pnpm db:seed:demo`: the demo club of Martin's acceptance walk, set up in one command — a venue
// on the simulated POS with the real club's floor plan ported from its earlier prototype, a
// Bulgarian club menu, a design, the settings and guest features ordering and paying need, the
// staff to switch between, and a night already in progress (open tables, bills, sent orders in the bag,
// waiter calls, bookings in every state, a waiting list, a blocked booth), with the snapshot
// published so the guest page serves.
//
// It prints, at the end, every address and sign-in it made, because the venue's public code is
// drawn at random (D68) and no URL can be known in advance.
//
// Like `db:seed:dev` it refuses to run unless NODE_ENV is "development" and the database is on
// this machine, and it connects as the app role. Repeat it and it brings the club back to this
// state: the organisation, the venue, the instance, the menu, the plan and the staff are found
// before they are made, and the night is keyed by the service day, so a second run on the same
// night adds nothing twice.
//
// The run itself is `lib/seed-demo-run.ts`, shared with the staging demo club
// (`seed-demo-staging.ts`, #700); this file is the local guard, the local plan and the printout.
import { venuePath } from '@restro/core'

import { getPool } from '../src/server/db'
import { DEMO_ORGANIZATION, DEMO_PEOPLE, DEMO_VENUE } from './lib/demo-club'
import { localDemoSeedPlan } from './lib/demo-seed-plan'
import { assertDevEnvironment, readAdminCredentials } from './lib/guard'
import { runDemoSeed } from './lib/seed-demo-run'

const SCRIPT = 'db:seed:demo'

async function main(): Promise<void> {
  assertDevEnvironment(process.env, SCRIPT)
  // One local development password for every account of the demo club, from the environment: the
  // seed invents no secret and commits none (`.env.example` publishes the pair it ships with).
  const { password } = readAdminCredentials(process.env)

  const { tenantId, club, people, night } = await runDemoSeed({
    password,
    plan: localDemoSeedPlan(process.env),
  })
  // The local plan always seeds the night.
  if (night === null) throw new Error('the demo night was not seeded')

  console.log(
    JSON.stringify({
      level: 'info',
      event: 'seed_demo_done',
      organization: DEMO_ORGANIZATION.name,
      organizationSlug: DEMO_ORGANIZATION.slug,
      tenantId,
      venue: DEMO_VENUE.name,
      venueId: club.venueId,
      // The guest address: the slug and the venue's random public code (D68).
      menuPath: club.path,
      tables: club.tables,
      tablesWithCodes: club.codeHashes.size,
      codesIssuedNow: club.codesIssued,
      spots: club.spots,
      plan: club.planId,
      areas: club.areas,
      menuSections: club.sections,
      menuItems: club.articles,
      night,
      staff: people.staff,
      staffSkipped: people.skipped,
      signIns: DEMO_PEOPLE.map((person) => ({ email: person.email, role: person.role })),
    }),
  )
  if (night.skipped.length > 0 || people.skipped.length > 0) {
    console.log(`${SCRIPT}: ${[...night.skipped, ...people.skipped].join('; ')}`)
  }

  // The same addresses again, in plain lines: the walk-through is read by the product owner, not
  // by a log reader, and the venue's public code is different on every database (D68).
  const base = process.env.PUBLIC_BASE_URL ?? 'http://localhost:3400'
  console.log(
    [
      '',
      'The demo club is ready.',
      `  Staff screens   ${base}/venues`,
      `  This venue      ${base}${venuePath(club.venueId, 'studio')}`,
      `  Guest menu      ${base}${club.path}`,
      `  QR sheet        ${base}${venuePath(club.venueId, 'tables-print')}`,
      '  Sign in as      ' + DEMO_PEOPLE.map((person) => person.email).join(', '),
      '  Password        the one in your .env.local (DEV_ADMIN_PASSWORD)',
      '',
    ].join('\n'),
  )
}

main()
  .then(async () => {
    await getPool().end()
    process.exit(0)
  })
  .catch((error: unknown) => {
    console.error(`${SCRIPT} failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
