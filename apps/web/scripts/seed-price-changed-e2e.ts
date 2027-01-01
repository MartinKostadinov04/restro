// Fixtures for the changed price's end-to-end test (D222, #1478). Run by the test itself:
//
//   seed <sim host> [Style]   an organisation "Price Club" of its own with Demo Bar on a simulated
//                             POS, its instance pointed at the simulator the test runs
//                             (127.0.0.1:<port>), table 1 with a code the test knows and a fresh
//                             sitting, and the menu published in the Style the test names:
//                             scripts/lib/seed-demo-bar-table.ts.
//   raise                     the POS's price of the Negroni, half a euro up, written as a read of
//                             the POS writes it and NOT published: the page a guest has open, and
//                             any page opened now, still shows the old one.
//
// Like `db:seed:dev` this refuses to run unless NODE_ENV is development and the database is on
// this machine. Each step prints one JSON line (`seed_price_e2e_done`, `raise_price_e2e_done`).
import { type ChangeSet, newId, type VenueId } from '@restro/core'
import { apply } from '@restro/core/apply'
import { seedAuthority } from '@restro/core/seed-authority'
import { withTenant } from '@restro/db'
import { sql } from 'drizzle-orm'

import { getPool } from '../src/server/db'
import { assertDevEnvironment } from './lib/guard'
import { isSeedStyle, type SeedStyle, seedDemoBarTable } from './lib/seed-demo-bar-table'

const TENANT_ID = `tn_${'E2ePriceClub'.padEnd(22, '0')}`
/** Demo Bar's first item, the Negroni (scenarios/demo-bar.json). */
const ARTICLE = '2001'
const STEP_MINOR = 50

async function seed(simHost: string, style: SeedStyle, scenario?: string): Promise<void> {
  const { path, code } = await seedDemoBarTable({
    tenantId: TENANT_ID,
    organizationName: 'Price Club',
    organizationSlug: 'price-club',
    simHost,
    style,
    ...(scenario === undefined ? {} : { scenario }),
    ordering: { locationCheck: false },
    features: {
      filters: true,
      call_waiter: { enabled: false, kinds: [] },
      bill: false,
      ordering: true,
      pay: false,
    },
  })
  console.log(JSON.stringify({ level: 'info', event: 'seed_price_e2e_done', path, code }))
}

/** The Negroni's price as the last read left it: the value, its scope and the record it cites. */
interface ReadPrice extends Record<string, unknown> {
  integration: string
  scope: 'master' | `venue:${VenueId}`
  value: { amount_minor: number; currency: string }
  record: string
  mapping: number
}

async function raise(): Promise<void> {
  assertDevEnvironment(process.env)
  const pool = getPool()
  const found = await withTenant(pool, TENANT_ID, (tx) =>
    tx.execute<ReadPrice>(sql`
      select l.integration_id as integration, f.scope, f.value,
             f.source_record_id as record, f.mapping_version as mapping
        from restro.field_values f
        join restro.source_links l on l.node_id = f.node_id
       where l.external_type = 'article' and l.external_id = ${ARTICLE}
         and f.field_key = 'price' and f.layer = 'till'`),
  )
  const price = found.rows[0]
  if (price === undefined || found.rows.length !== 1) {
    throw new Error(`expected one read price of article ${ARTICLE}, found ${found.rows.length}`)
  }
  const oldMinor = price.value.amount_minor
  const newMinor = oldMinor + STEP_MINOR
  const applied = await apply(
    pool,
    TENANT_ID,
    {
      id: newId('cs'),
      source: `till:${price.integration}`,
      jobId: newId('jb'),
      actor: `integration:${price.integration}`,
      observedAt: new Date().toISOString(),
      ops: [
        {
          op: 'setField',
          node: {
            link: {
              integration: price.integration,
              externalType: 'article',
              externalId: ARTICLE,
            },
          },
          fieldKey: 'price',
          layer: 'till',
          scope: price.scope,
          value: { ...price.value, amount_minor: newMinor },
          sourceRecordId: price.record,
          mappingVersion: price.mapping,
        },
      ],
    } as ChangeSet,
    seedAuthority(TENANT_ID),
  )
  if (applied.rejected.length > 0) {
    throw new Error(`the price was refused: ${JSON.stringify(applied.rejected)}`)
  }
  console.log(JSON.stringify({ level: 'info', event: 'raise_price_e2e_done', oldMinor, newMinor }))
}

function run(): Promise<void> | null {
  const [step, simHost, style = 'basic', scenario] = process.argv.slice(2)
  if (step === 'seed' && simHost !== undefined && isSeedStyle(style)) {
    return seed(simHost, style, scenario)
  }
  if (step === 'raise') return raise()
  return null
}

const running = run()
if (running === null) {
  console.error('seed-price-changed-e2e: unknown step (seed <sim host> [Style] [scenario] | raise)')
  process.exit(1)
}
running
  .then(async () => {
    await getPool().end()
    process.exit(0)
  })
  .catch((error: unknown) => {
    console.error(
      `seed-price-changed-e2e failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  })
