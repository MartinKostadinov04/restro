// Fixtures for the owner's Paying settings end-to-end test (#116). Run by the test itself:
//
//   seed             an organisation "Paying Club" of its own with one venue on the simulated POS
//                    (it declares that it closes a bill with a payment type and moves lines to a
//                    payment table, so Settings lists Paying), three tables, an owner, a member
//                    whose role may not connect payments (the read-only view), and a member who
//                    holds the venue's Owner role (it marks payment tables, #215). Idempotent.
//
// The venue's payment account is set by `e2e/paying-account.ts`: the paying tables are written by
// core/service alone (write-targets.test.ts), and fixtures in an `e2e` folder are the one place a
// test sets one up, as the pay harness does.
//
// Written the way the service paths write it, as the database owner. Like `db:seed:dev` this
// refuses to run unless NODE_ENV is development and the database is on this machine. No provider
// is called: the test's connect runs against the worker's simulated provider.

import { newId } from '@restro/core'
import { createIntegration, mapBarsyVenue, upsertBarsyVenues } from '@restro/core/apply'
import { prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import { authOrganization, venues, withTenant } from '@restro/db'
import { eq } from 'drizzle-orm'
import pg from 'pg'

import { createAuth } from '../src/server/auth'
import { getAuthDb, getPool } from '../src/server/db'
import { assertDevEnvironment, readAdminCredentials } from './lib/guard'
import { memberAs } from './lib/seed-member'
import { holdRoleAtVenue } from './lib/seed-venue-role'

const ORGANIZATION = { name: 'Paying Club', slug: 'paying-club' }
const VENUE = { name: 'Paying Club Sofia', slug: 'paying-club' }
const EMAILS = {
  owner: 'paying-owner@demo-club.test',
  viewer: 'paying-viewer@demo-club.test',
  venueOwner: 'paying-venue-owner@demo-club.test',
} as const
const HOST = 'paying-club.seed.test'

async function ensureUser(
  auth: ReturnType<typeof createAuth>,
  email: string,
  name: string,
  password: string,
): Promise<string> {
  const context = await auth.$context
  const hash = await context.password.hash(password)
  const existing = await context.internalAdapter.findUserByEmail(email)
  if (existing) {
    await context.internalAdapter.updatePassword(existing.user.id, hash)
    return existing.user.id
  }
  const user = await context.internalAdapter.createUser(
    { email, name, emailVerified: true },
    { method: 'admin' },
  )
  await context.internalAdapter.linkAccount({
    userId: user.id,
    providerId: 'credential',
    accountId: user.id,
    password: hash,
  })
  return user.id
}

function ownerPool(): pg.Pool {
  const url = process.env.DATABASE_URL_OWNER
  if (!url) throw new Error('seed-paying-e2e needs DATABASE_URL_OWNER (see .env.example).')
  assertDevEnvironment({ ...process.env, DATABASE_URL: url })
  return new pg.Pool({ connectionString: url, max: 1 })
}

async function seed(): Promise<void> {
  const owner = ownerPool()
  const { password } = readAdminCredentials(process.env)
  const auth = createAuth({ scripts: true })
  const db = getAuthDb()
  try {
    const ownerId = await ensureUser(auth, EMAILS.owner, 'Paying Owner', password)
    const viewerId = await ensureUser(auth, EMAILS.viewer, 'Paying Viewer', password)
    const venueOwnerId = await ensureUser(auth, EMAILS.venueOwner, 'Paying Venue Owner', password)
    const [found] = await db
      .select({ id: authOrganization.id })
      .from(authOrganization)
      .where(eq(authOrganization.slug, ORGANIZATION.slug))
      .limit(1)
    const tenantId =
      found?.id ??
      (
        await auth.api.createOrganization({
          body: { name: ORGANIZATION.name, slug: ORGANIZATION.slug, userId: ownerId },
        })
      ).id
    for (const [userId, role] of [
      [ownerId, 'owner'],
      [viewerId, 'member'],
      [venueOwnerId, 'member'],
    ] as const) {
      await memberAs(tenantId, userId, role)
    }

    const pool = getPool()
    const findVenue = () =>
      withTenant(pool, tenantId, (tx) =>
        tx.select({ id: venues.id }).from(venues).where(eq(venues.slug, VENUE.slug)).limit(1),
      )
    let [venue] = await findVenue()
    if (!venue) {
      await prepareVenue(pool, tenantId, { name: VENUE.name, slug: VENUE.slug })
      ;[venue] = await findVenue()
    }
    if (!venue) throw new Error('the venue was not made')
    const venueId = venue.id

    // The venue is served by the simulated POS, which declares what paying needs. Its places become
    // the venue's tables when the venue is mapped (D95): three, in one hall.
    let integrationId = (
      await owner.query<{ id: string }>(
        `select id from restro.integrations where tenant_id = $1 and kind = 'sim' and removed_at is null`,
        [tenantId],
      )
    ).rows[0]?.id
    if (integrationId === undefined) {
      integrationId = (
        await createIntegration(pool, seedAuthority(tenantId), { kind: 'sim', host: HOST })
      ).id
      await upsertBarsyVenues(pool, seedAuthority(tenantId), integrationId, [
        { bid: 1, name: 'Paying Club' },
      ])
      for (const number of ['1', '2', '3']) {
        await owner.query(
          `insert into restro.places
             (id, tenant_id, integration_id, bid, place_id, place_num, salon_name, salon_id, salon_weight, is_public)
           values ($1, $2, $3, 1, $4, $4, 'Hall', 'hall', 1, true)`,
          [newId('tb'), tenantId, integrationId, number],
        )
      }
      const mapped = await mapBarsyVenue(pool, seedAuthority(tenantId), integrationId, 1, venueId)
      if (!mapped.ok) throw new Error('the venue could not be mapped to the simulated POS')
    }
    // A POS table starts Not assigned (D194 §2): the guests' tables are Guest, as the owner tags
    // them (a payment table the tests tag stays Payment).
    await owner.query(
      `update restro.tables set tag = 'guest' where venue_id = $1 and tag = 'not_assigned'`,
      [venueId],
    )
    await owner.query(
      `update restro.integrations
          set config = config || jsonb_build_object('service_capabilities', $2::jsonb)
        where id = $1`,
      [
        integrationId,
        JSON.stringify({
          close_with_payment_type: true,
          move_lines_to_table: true,
          record_tip_on_close: false,
        }),
      ],
    )

    // Two staff members: the viewer, whose role may open and close tables and read the Log (more
    // than Staff's rights, so Table manager and Settings open for it, read-only: D157), and
    // the venue owner, an organisation member who holds the venue's Owner role (so, unlike an
    // organisation owner or admin, the rights come from the venue role alone).
    const staffRoles = [
      {
        userId: viewerId,
        name: 'Paying Viewer',
        role: 'Floor',
        permissions: ['tables.open_close', 'log.view'],
      },
      {
        userId: venueOwnerId,
        name: 'Paying Venue Owner',
        role: 'Owner',
        // What an Owner role holds that this test needs; the others are not reached from the Table manager.
        permissions: ['tables.open_close', 'settings.payment_tables'],
      },
    ]
    for (const person of staffRoles) {
      await holdRoleAtVenue(owner, {
        tenantId,
        venueId,
        userId: person.userId,
        displayName: person.name,
        roleName: person.role,
        permissions: person.permissions,
      })
    }
    console.log(JSON.stringify({ level: 'info', event: 'seed_paying_e2e_done', tenantId, venueId }))
  } finally {
    await owner.end()
  }
}

const [step] = process.argv.slice(2)
const run = step === 'seed' ? seed() : Promise.reject(new Error('seed'))
run
  .then(async () => {
    await getPool().end()
    process.exit(0)
  })
  .catch((error: unknown) => {
    console.error(
      `seed-paying-e2e ${step} failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  })
