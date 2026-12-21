// `pnpm db:seed:dev`: a demo owner, the organisation "Demo Club" and its venue "Demo Club Sofia"
// (slug `demo-club`), for local development and the e2e test. Idempotent: run it again and it
// brings the demo data back to this state (the owner's password follows DEV_ADMIN_PASSWORD).
//
// It refuses to run unless NODE_ENV is "development" and the database is on this machine
// (scripts/lib/guard.ts). It goes through the real paths: the organisation is created with Better
// Auth's `createOrganization` (whose hook creates the tenant row), the venue with core's
// `provisionVenue`, and the venue's menu with core's `provisionMenu` and `apply()` (a made-up
// barsy integration and pull: see lib/demo-menu.ts). It connects as the app role (DATABASE_URL),
// like the web app.
//
// Beside the hand-made Demo Club Sofia it seeds two till venues: Demo Bar on the simulated POS
// (#71, lib/demo-bar.ts) and Demo Lounge on the made-up barsy instance (#26, lib/demo-till.ts).
import { CALL_WAITER_KINDS, menuPath, type VenueId } from '@restro/core'
import { provisionTenant, provisionVenue, setGuestFeatures } from '@restro/core/apply'
import { authMember, authOrganization, venues, withTenant } from '@restro/db'
import { and, eq } from 'drizzle-orm'

import { createAuth } from '../src/server/auth'
import { getAuthDb, getPool } from '../src/server/db'
import { authModelId } from '../src/server/ids'
import { runSettingsCommand } from '../src/server/settings/command'
import {
  assertDevEnvironment,
  readAdminCredentials,
  seedsDemoBar,
  seedsDemoMenu,
  seedsDemoTill,
} from './lib/guard'
import { seedDemoBar } from './lib/seed-demo-bar'
import { seedDemoMenu } from './lib/seed-demo-menu'
import { seedDemoTill } from './lib/seed-demo-till'

const ORGANIZATION = { name: 'Demo Club', slug: 'demo-club' }
const VENUE = { name: 'Demo Club Sofia', slug: 'demo-club' }

async function main(): Promise<void> {
  assertDevEnvironment(process.env)
  const { email, password } = readAdminCredentials(process.env)

  const auth = createAuth({ scripts: true })
  const context = await auth.$context
  const db = getAuthDb()
  const pool = getPool()

  // 1. The owner.
  let userId: string
  const existing = await context.internalAdapter.findUserByEmail(email)
  const passwordHash = await context.password.hash(password)
  if (existing) {
    userId = existing.user.id
    await context.internalAdapter.updatePassword(userId, passwordHash)
  } else {
    const user = await context.internalAdapter.createUser(
      { email, name: 'Demo Owner', emailVerified: true },
      { method: 'admin' },
    )
    userId = user.id
    await context.internalAdapter.linkAccount({
      userId,
      providerId: 'credential',
      accountId: userId,
      password: passwordHash,
    })
  }

  // 2. The organisation (= tenant), through Better Auth so that its hook provisions the tenant.
  const [found] = await db
    .select({ id: authOrganization.id })
    .from(authOrganization)
    .where(eq(authOrganization.slug, ORGANIZATION.slug))
    .limit(1)
  let organizationId: string
  if (found) {
    organizationId = found.id
    // Safe to repeat: this is a no-op when the tenant row exists.
    await provisionTenant(pool, { tenantId: organizationId, name: ORGANIZATION.name })
  } else {
    const created = await auth.api.createOrganization({
      body: { name: ORGANIZATION.name, slug: ORGANIZATION.slug, userId },
    })
    organizationId = created.id
  }

  // 3. The owner is a member (createOrganization adds the creator; a re-run may need it).
  const [membership] = await db
    .select({ id: authMember.id })
    .from(authMember)
    .where(and(eq(authMember.organizationId, organizationId), eq(authMember.userId, userId)))
    .limit(1)
  if (!membership) {
    await db
      .insert(authMember)
      .values({ id: authModelId('member'), organizationId, userId, role: 'owner' })
  }

  // 4. The venue.
  const [venueRow] = await withTenant(pool, organizationId, (tx) =>
    tx
      .select({ id: venues.id, publicId: venues.publicId })
      .from(venues)
      .where(eq(venues.slug, VENUE.slug))
      .limit(1),
  )
  const venue =
    venueRow ?? (await provisionVenue(pool, organizationId, { name: VENUE.name, slug: VENUE.slug }))
  const venueId = venue.id

  // 5. The demo menu (made-up items), unless SEED_DEMO_MENU=0: then the venue starts empty and
  // its menu comes from a real barsy sync (the Stage 2 acceptance run).
  const menu = seedsDemoMenu(process.env)
    ? await seedDemoMenu(pool, organizationId, venueId, userId)
    : null

  // 6. Demo Bar: a venue on a simulated POS (#71), unless SEED_DEMO_MENU=0. Its menu is written
  // through apply() from the same scenario file the simulator loads; its bars and tables come
  // from the simulator through the worker's floor reading (start `pnpm sim:serve` and the worker).
  const demoBar = seedsDemoBar(process.env) ? await seedDemoBar(pool, organizationId) : null

  // 6b. Demo Lounge (#26): a till venue on the made-up barsy instance (`dev-seed.test`) beside the
  // hand-made Demo Club Sofia, so barsy's settings, its Menu source part and "Overrides to review"
  // can be seen without a real barsy. Made-up data: SEED_DEMO_MENU=0 or SEED_DEMO_TILL=0 skips it.
  const demoTill = seedsDemoTill(process.env)
    ? await seedDemoTill(pool, organizationId, userId)
    : null

  // 7. Demo Bar's guest services on, for the ordering and paying walks from a phone. The change
  // reaches guests with the next publish. Its page draws Basic, the default design.
  if (demoBar !== null) {
    const demoBarId = demoBar.venueId as VenueId
    // Its legal details first: ordering from the phone turns on only once the venue has a privacy
    // notice link (RR-O44), and paying needs them too (#198). Made-up values, saved the way the
    // owner's Paying settings save them.
    const legal = await runSettingsCommand(
      {
        pool,
        tenantId: organizationId,
        venueId: demoBarId,
        userId,
        sessionId: 'seed-dev',
        signedInAt: new Date(),
        operator: false,
      },
      {
        type: 'settings.paying_set',
        changes: {
          legalDetails: {
            name: 'Demo Bar EOOD',
            eik: '123456789',
            address: 'Sofia, 1 Demo Street',
            privacyUrl: 'https://demo-bar.example/privacy',
          },
        },
        providerMinMinor: 0,
      },
    )
    if (!legal.ok) throw new Error(`the Demo Bar's legal details were refused: ${legal.error}`)
    await setGuestFeatures(pool, organizationId, {
      venueId: demoBarId,
      features: {
        filters: true,
        call_waiter: { enabled: true, kinds: [...CALL_WAITER_KINDS] },
        bill: true,
        ordering: true,
        pay: true,
      },
    })
  }

  console.log(
    JSON.stringify({
      level: 'info',
      event: 'seed_dev_done',
      menu,
      demoBar,
      demoTill,
      organization: ORGANIZATION.name,
      organizationId,
      venue: VENUE.name,
      venueId,
      // The guest address: the slug and the venue's random public code (D68).
      menuPath: menuPath({ slug: VENUE.slug, publicId: venue.publicId }),
      owner: email,
    }),
  )
}

main()
  .then(async () => {
    await getPool().end()
    process.exit(0)
  })
  .catch((error: unknown) => {
    console.error(`db:seed:dev failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
