// Fixtures for the DJ's screen end-to-end test (#526). Run by the test itself:
//
//   seed   an organisation "Songs Club" of its own with one venue made by hand, song requests
//          switched on (and Ordering, so a waiter has a screen to be sent to), and four people:
//          an owner (every permission); a DJ whose role holds the song queue and the ordering pause
//          the door reuses (D171) and nothing else; a second DJ with the song queue alone, who may
//          read the door but not work it; and a waiter whose role holds no song right. Idempotent.
//          The venue has no service hours and a service day that ends hours after the seeding
//          (lib/song-club-clock.ts). Prints `{"venueId": …}` as its last line.
//
// The night's requests are written by `e2e/songs-night.ts` (the song tables are core/service's alone,
// write-targets.test.ts, and fixtures in an `e2e` folder are the one place a test sets them up).
//
// Like `db:seed:dev` this refuses to run unless NODE_ENV is development and the database is on
// this machine.
import { provisionVenue, setModules, setOpenedModules } from '@restro/core/apply'
import { authMember, authOrganization, venues, withTenant } from '@restro/db'
import { and, eq } from 'drizzle-orm'

import { createAuth } from '../src/server/auth'
import { getAuthDb, getPool } from '../src/server/db'
import { authModelId } from '../src/server/ids'
import { assertDevEnvironment, readAdminCredentials } from './lib/guard'
import { holdRoleAtVenue, seedOwnerPool } from './lib/seed-venue-role'
import { songClubDayEndsAt } from './lib/song-club-clock'

const ORGANIZATION = { name: 'Songs Club', slug: 'songs-club' }
const VENUE = { name: 'Songs Club Sofia', slug: 'songs-club' }
const EMAILS = {
  owner: 'songs-owner@demo-club.test',
  dj: 'songs-dj@demo-club.test',
  djNoDoor: 'songs-dj-no-door@demo-club.test',
  waiter: 'songs-waiter@demo-club.test',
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
  const ownerId = await ensureUser(auth, EMAILS.owner, 'Songs Owner', password)
  const djId = await ensureUser(auth, EMAILS.dj, 'Songs DJ', password)
  const djNoDoorId = await ensureUser(auth, EMAILS.djNoDoor, 'Songs DJ without the door', password)
  const waiterId = await ensureUser(auth, EMAILS.waiter, 'Songs Waiter', password)
  const tenantId = await ensureOrganization(auth, ownerId, [
    [ownerId, 'owner'],
    [djId, 'member'],
    [djNoDoorId, 'member'],
    [waiterId, 'member'],
  ])

  const pool = getPool()
  const findVenue = () =>
    withTenant(pool, tenantId, (tx) =>
      tx
        .select({ id: venues.id, timezone: venues.timezone })
        .from(venues)
        .where(eq(venues.slug, VENUE.slug))
        .limit(1),
    )
  let [venue] = await findVenue()
  if (!venue) {
    await provisionVenue(pool, tenantId, { name: VENUE.name, slug: VENUE.slug })
    ;[venue] = await findVenue()
  }
  if (!venue) throw new Error('the venue was not made')
  const venueId = venue.id
  // Song requests on, and Ordering so the waiter has Tonight to be sent to; no reservations.
  await setOpenedModules(pool, tenantId, {
    venueId,
    opened: { ordering: true, song_requests: true },
  })
  await setModules(pool, tenantId, {
    venueId,
    modules: { ordering: true, reservations: false, song_requests: true },
  })

  const owner = seedOwnerPool('seed-songs-e2e')
  try {
    // The night the DJ's fixture writes stays tonight until the run is over (#1324).
    await owner.query('update restro.venues set service_day_ends_at = $2 where id = $1', [
      venueId,
      songClubDayEndsAt(new Date(), venue.timezone),
    ])
    const roles = [
      [djId, 'Songs DJ', 'DJ', ['songs.queue', 'ordering.pause']],
      [djNoDoorId, 'Songs DJ without the door', 'DJ without the door', ['songs.queue']],
      [waiterId, 'Songs Waiter', 'Floor', ['tables.open_close', 'alerts.answer']],
    ] as const
    for (const [userId, displayName, roleName, permissions] of roles) {
      await holdRoleAtVenue(owner, {
        tenantId,
        venueId,
        userId,
        displayName,
        roleName,
        permissions,
      })
    }
  } finally {
    await owner.end()
  }
  console.log(JSON.stringify({ venueId }))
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
      `seed-songs-e2e ${step} failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  })
