// The demo seed's one run, shared by `pnpm db:seed:demo` (this machine) and
// `pnpm db:seed:demo:staging` (the "Staging demo club" workflow, #700): the accounts, the
// organisation, its members, the club, its staff and, when the plan asks, the night. Each entry
// point checks where it is first (its own guard) and prints its own summary; what differs between
// the two is the plan (`demo-seed-plan.ts`), never this code.
//
// The accounts are written the way `seed-dev.ts` and the demo seed always have: Better Auth's own
// internal adapter, with its own password hash, an admin-made account whose address is verified.
// The organisation goes through Better Auth's `createOrganization`, whose hook provisions the
// tenant. Safe to repeat: an account, the organisation and a membership are found before they are
// made, and an existing account is given the run's password again.
import { provisionTenant } from '@restro/core/apply'
import { authMember, authOrganization } from '@restro/db'
import { and, eq } from 'drizzle-orm'

import { createAuth } from '../../src/server/auth'
import { getAuthDb, getPool } from '../../src/server/db'
import { authModelId } from '../../src/server/ids'
import { DEMO_ORGANIZATION, DEMO_PEOPLE } from './demo-club'
import type { DemoSeedPlan } from './demo-seed-plan'
import { type SeededDemoClub, seedDemoClub } from './seed-demo-club'
import {
  type SeededDemoNight,
  type SeededPeople,
  seedDemoNight,
  seedDemoPeople,
} from './seed-demo-night'

/** What one run left behind. */
export interface DemoSeedRun {
  readonly tenantId: string
  readonly club: SeededDemoClub
  readonly people: SeededPeople
  /** Null when the plan seeds no night. */
  readonly night: SeededDemoNight | null
}

/** Runs the demo seed with one password for every account. The caller has checked where it is. */
export async function runDemoSeed(input: {
  readonly password: string
  readonly plan: DemoSeedPlan
}): Promise<DemoSeedRun> {
  const auth = createAuth({ scripts: true })
  const context = await auth.$context
  const db = getAuthDb()
  const pool = getPool()
  const passwordHash = await context.password.hash(input.password)

  // 1. The accounts: the owner first, then the people who work the night.
  const accounts = new Map<string, string>()
  for (const person of DEMO_PEOPLE) {
    const existing = await context.internalAdapter.findUserByEmail(person.email)
    if (existing) {
      accounts.set(person.email, existing.user.id)
      await context.internalAdapter.updatePassword(existing.user.id, passwordHash)
      continue
    }
    const user = await context.internalAdapter.createUser(
      { email: person.email, name: person.name, emailVerified: true },
      { method: 'admin' },
    )
    await context.internalAdapter.linkAccount({
      userId: user.id,
      providerId: 'credential',
      accountId: user.id,
      password: passwordHash,
    })
    accounts.set(person.email, user.id)
  }
  const ownerEmail = DEMO_PEOPLE[0]?.email ?? ''
  const ownerId = accounts.get(ownerEmail)
  if (ownerId === undefined) throw new Error('the demo club has no owner account')

  // 2. The organisation (= tenant), through Better Auth so its hook provisions the tenant row.
  const [found] = await db
    .select({ id: authOrganization.id })
    .from(authOrganization)
    .where(eq(authOrganization.slug, DEMO_ORGANIZATION.slug))
    .limit(1)
  let tenantId: string
  if (found) {
    tenantId = found.id
    await provisionTenant(pool, { tenantId, name: DEMO_ORGANIZATION.name })
  } else {
    const created = await auth.api.createOrganization({
      body: { name: DEMO_ORGANIZATION.name, slug: DEMO_ORGANIZATION.slug, userId: ownerId },
    })
    tenantId = created.id
  }

  // 3. Everyone is a member of it: the owner as owner, the rest as members, which is what a staff
  // record needs before it can be linked to an account.
  for (const person of DEMO_PEOPLE) {
    const userId = accounts.get(person.email)
    if (userId === undefined) continue
    const [membership] = await db
      .select({ id: authMember.id })
      .from(authMember)
      .where(and(eq(authMember.organizationId, tenantId), eq(authMember.userId, userId)))
      .limit(1)
    if (membership) continue
    await db.insert(authMember).values({
      id: authModelId('member'),
      organizationId: tenantId,
      userId,
      role: person.defaultRole === null ? 'owner' : 'member',
    })
  }

  // 4. The club itself, up to the published snapshot.
  const club = await seedDemoClub(
    pool,
    tenantId,
    { userId: ownerId, organizationSlug: DEMO_ORGANIZATION.slug },
    input.plan.club,
  )

  // 5. The staff and, when asked, the night, as the owner's own screens write them.
  const scope = {
    pool,
    tenantId,
    venueId: club.venueId,
    userId: ownerId,
    sessionId: 'seed-demo',
    signedInAt: new Date(),
    operator: false,
  }
  const people = await seedDemoPeople(scope, accounts)
  const night = input.plan.night
    ? await seedDemoNight(pool, tenantId, club, scope, { recordBills: input.plan.recordBills })
    : null
  return { tenantId, club, people, night }
}
