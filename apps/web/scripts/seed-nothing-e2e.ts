// Fixtures for the end-to-end test of the pages that say there is nothing to open (#1305). Run by the
// test itself:
//
//   seed   an organisation "Quiet Club" of its own with two venues made by hand and every module off,
//          and four people: an owner; a waiter with a waiter's rights at the first venue; a floater with
//          a waiter's rights at both; and a member with no role at any venue. Idempotent. Prints
//          `{"venueId": …}`, the first venue, as its last line.
//
// Like `db:seed:dev` this refuses to run unless NODE_ENV is development and the database is on
// this machine.
import { provisionVenue, setModules } from '@restro/core/apply'
import { authMember, authOrganization, venues, withTenant } from '@restro/db'
import { and, eq } from 'drizzle-orm'

import { createAuth } from '../src/server/auth'
import { getAuthDb, getPool } from '../src/server/db'
import { authModelId } from '../src/server/ids'
import { assertDevEnvironment, readAdminCredentials } from './lib/guard'
import { holdRoleAtVenue, seedOwnerPool } from './lib/seed-venue-role'

const ORGANIZATION = { name: 'Quiet Club', slug: 'quiet-club' }
const VENUES = [
  { name: 'Quiet Club Sofia', slug: 'quiet-club-sofia' },
  { name: 'Quiet Club Varna', slug: 'quiet-club-varna' },
] as const
const EMAILS = {
  owner: 'quiet-owner@demo-club.test',
  waiter: 'quiet-waiter@demo-club.test',
  floater: 'quiet-floater@demo-club.test',
  member: 'quiet-member@demo-club.test',
} as const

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

async function ensureOrganization(
  auth: ReturnType<typeof createAuth>,
  creatorId: string,
  members: readonly (readonly [string, string])[],
): Promise<string> {
  const db = getAuthDb()
  const [found] = await db
    .select({ id: authOrganization.id })
    .from(authOrganization)
    .where(eq(authOrganization.slug, ORGANIZATION.slug))
    .limit(1)
  const tenantId =
    found?.id ??
    (
      await auth.api.createOrganization({
        body: { name: ORGANIZATION.name, slug: ORGANIZATION.slug, userId: creatorId },
      })
    ).id
  for (const [userId, role] of members) {
    const [membership] = await db
      .select({ id: authMember.id })
      .from(authMember)
      .where(and(eq(authMember.organizationId, tenantId), eq(authMember.userId, userId)))
      .limit(1)
    if (!membership) {
      await db
        .insert(authMember)
        .values({ id: authModelId('member'), organizationId: tenantId, userId, role })
    } else {
      await db.update(authMember).set({ role }).where(eq(authMember.id, membership.id))
    }
  }
  return tenantId
}

async function seed(): Promise<void> {
  assertDevEnvironment(process.env)
  const { password } = readAdminCredentials(process.env)
  const auth = createAuth({ scripts: true })
  const ownerId = await ensureUser(auth, EMAILS.owner, 'Quiet Owner', password)
  const waiterId = await ensureUser(auth, EMAILS.waiter, 'Quiet Waiter', password)
  const floaterId = await ensureUser(auth, EMAILS.floater, 'Quiet Floater', password)
  const memberId = await ensureUser(auth, EMAILS.member, 'Quiet Member', password)
  const tenantId = await ensureOrganization(auth, ownerId, [
    [ownerId, 'owner'],
    [waiterId, 'member'],
    [floaterId, 'member'],
    [memberId, 'member'],
  ])

  const pool = getPool()
  const venueIds: string[] = []
  for (const { name, slug } of VENUES) {
    const find = () =>
      withTenant(pool, tenantId, (tx) =>
        tx.select({ id: venues.id }).from(venues).where(eq(venues.slug, slug)).limit(1),
      )
    let [venue] = await find()
    if (!venue) {
      await provisionVenue(pool, tenantId, { name, slug })
      ;[venue] = await find()
    }
    if (!venue) throw new Error('a venue was not made')
    venueIds.push(venue.id)
    await setModules(pool, tenantId, {
      venueId: venue.id,
      modules: { ordering: false, reservations: false, song_requests: false },
    })
  }

  const owner = seedOwnerPool('seed-nothing-e2e')
  try {
    const held = [
      [waiterId, 'Quiet Waiter', venueIds.slice(0, 1)],
      [floaterId, 'Quiet Floater', venueIds],
    ] as const
    for (const [userId, displayName, at] of held) {
      for (const venueId of at) {
        await holdRoleAtVenue(owner, {
          tenantId,
          venueId,
          userId,
          displayName,
          roleName: 'Floor',
          permissions: ['tables.open_close', 'alerts.answer'],
        })
      }
    }
  } finally {
    await owner.end()
  }
  console.log(JSON.stringify({ venueId: venueIds[0] }))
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
      `seed-nothing-e2e ${step} failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  })
