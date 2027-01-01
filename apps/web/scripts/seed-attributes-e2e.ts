// Attributes of the demo venue, for the attributes test (#1447): until a file's column can make one
// (#1448), nothing on a screen does. Run by the test itself:
//
//   seed <name> <name>   two attributes guests see, each with a Bulgarian name alone, in this order
//   clear                every attribute of the venue and the texts under them, so that the other
//                        specs on the demo venue find the item panel and the menu as they were
//
// Like `db:seed:dev` this refuses to run unless NODE_ENV is development and the database is on
// this machine.
import { findOrCreateAttribute } from '@restro/core/apply'
import { seedAuthority } from '@restro/core/seed-authority'
import { authOrganization, venues, withTenant } from '@restro/db'
import { eq } from 'drizzle-orm'
import pg from 'pg'

import { getAuthDb, getPool } from '../src/server/db'
import { assertDevEnvironment } from './lib/guard'

async function demoVenue(): Promise<{ tenantId: string; venueId: string }> {
  const [organization] = await getAuthDb()
    .select({ id: authOrganization.id })
    .from(authOrganization)
    .where(eq(authOrganization.slug, 'demo-club'))
    .limit(1)
  if (!organization) throw new Error('Run `pnpm db:seed:dev` first: there is no demo organisation.')
  const [venue] = await withTenant(getPool(), organization.id, (tx) =>
    tx.select({ id: venues.id }).from(venues).where(eq(venues.slug, 'demo-club')).limit(1),
  )
  if (!venue) throw new Error('Run `pnpm db:seed:dev` first: there is no demo venue.')
  return { tenantId: organization.id, venueId: venue.id }
}

/** Nothing in the app removes an attribute, so this does it as the database owner (dev machine only). */
async function clear(): Promise<void> {
  const ownerUrl = process.env.DATABASE_URL_OWNER
  if (!ownerUrl) throw new Error('seed-attributes-e2e needs DATABASE_URL_OWNER (see .env.example).')
  assertDevEnvironment({ ...process.env, DATABASE_URL: ownerUrl })
  const { tenantId, venueId } = await demoVenue()
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 1 })
  try {
    await owner.query(
      `delete from restro.field_values where tenant_id = $1
         and field_key in (select key from restro.attributes where tenant_id = $1 and venue_id = $2)`,
      [tenantId, venueId],
    )
    await owner.query('delete from restro.attributes where tenant_id = $1 and venue_id = $2', [
      tenantId,
      venueId,
    ])
  } finally {
    await owner.end()
  }
}

async function seed(names: readonly string[]): Promise<void> {
  const { tenantId, venueId } = await demoVenue()
  for (const name of names) {
    const made = await findOrCreateAttribute(getPool(), seedAuthority(tenantId), {
      venueId,
      label: { bg_BG: name },
      guestsSee: true,
    })
    if (!made.ok) throw new Error(`no attribute: ${made.reason}`)
  }
}

async function main(): Promise<void> {
  assertDevEnvironment(process.env)
  const [command, ...names] = process.argv.slice(2)
  await clear()
  if (command === 'seed') await seed(names)
  else if (command !== 'clear') throw new Error(`no command ${command ?? ''}: seed or clear`)
}

main()
  .then(async () => {
    await getPool().end()
    process.exit(0)
  })
  .catch((error: unknown) => {
    console.error(
      `seed-attributes-e2e failed: ${error instanceof Error ? error.stack : String(error)}`,
    )
    process.exit(1)
  })
