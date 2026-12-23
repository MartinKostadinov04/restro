// Fixtures for the end-to-end walk of Restro's team (D211, #1226). Run by the test itself (`seed`):
//
//   seed   an organisation "Door Club" with an owner and one venue that takes orders (its Log is on
//          Tonight), and an account of Restro's team that belongs to no organisation. The grant is
//          written as the database owner: the app's own role can only read it. Idempotent, and it
//          deletes nothing: the Log keeps the lines of earlier runs.
//
// Like `db:seed:dev` this refuses to run unless NODE_ENV is development and the database is on
// this machine.
import { provisionMenu, provisionVenue } from '@restro/core/apply'
import { authOrganization, venues, withTenant } from '@restro/db'
import { eq } from 'drizzle-orm'
import pg from 'pg'

import { createAuth } from '../src/server/auth'
import { getAuthDb, getPool } from '../src/server/db'
import { assertDevEnvironment, readAdminCredentials } from './lib/guard'

const ORGANIZATION = { name: 'Door Club', slug: 'door-club' }
const VENUE = { name: 'Door Club Sofia', slug: 'door-club-sofia' }
const OWNER_EMAIL = 'door-owner@demo-club.test'
const TEAM_EMAIL = 'restro-team@demo-club.test'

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

async function seed(): Promise<void> {
  assertDevEnvironment(process.env)
  const ownerUrl = process.env.DATABASE_URL_OWNER
  if (!ownerUrl) throw new Error('seed-team-e2e needs DATABASE_URL_OWNER (see .env.example).')
  const { password } = readAdminCredentials(process.env)

  const auth = createAuth({ scripts: true })
  const ownerId = await ensureUser(auth, OWNER_EMAIL, 'Door Owner', password)
  const teamId = await ensureUser(auth, TEAM_EMAIL, 'Restro Person', password)

  const [found] = await getAuthDb()
    .select({ id: authOrganization.id })
    .from(authOrganization)
    .where(eq(authOrganization.slug, ORGANIZATION.slug))
    .limit(1)
  // Creating the organisation provisions its tenant row too (server/auth.ts).
  const organizationId =
    found?.id ??
    (await auth.api.createOrganization({ body: { ...ORGANIZATION, userId: ownerId } })).id
  const pool = getPool()
  const [venue] = await withTenant(pool, organizationId, (tx) =>
    tx.select({ id: venues.id }).from(venues).limit(1),
  )
  if (venue === undefined) {
    const { id } = await provisionVenue(pool, organizationId, VENUE)
    await provisionMenu(pool, organizationId, id)
  }

  const owner = new pg.Pool({ connectionString: ownerUrl, max: 1 })
  try {
    await owner.query(
      `update restro.venues set settings = settings || '{"modules":{"ordering":true}}'::jsonb
        where tenant_id = $1`,
      [organizationId],
    )
    await owner.query(
      `insert into restro.operators (user_id, granted_by) values ($1, 'seed-team-e2e')
       on conflict (user_id) do update set granted_at = now(), revoked_at = null`,
      [teamId],
    )
  } finally {
    await owner.end()
  }
  console.log(JSON.stringify({ level: 'info', event: 'seed_team_e2e_done', organizationId }))
}

const [step] = process.argv.slice(2)
if (step !== 'seed') {
  console.error(`seed-team-e2e: unknown step "${step}" (seed)`)
  process.exit(1)
}
seed()
  .then(async () => {
    await getPool().end()
    process.exit(0)
  })
  .catch((error: unknown) => {
    console.error(
      `seed-team-e2e ${step} failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  })
