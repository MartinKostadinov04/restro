// The fixture of the guest's song flow end-to-end test (#524; apps/web/e2e/songs-guest.spec.ts):
// an organisation "Songs Guest Club" of its own with Demo Bar published in the Editorial Style (the
// guest page needs a published menu: its address, its language and the card form's look), song
// requests switched on, on a clock no run can reach the end of (lib/song-club-clock.ts). The song
// tables themselves are set by `scripts/e2e/songs-guest.ts`, which is where raw SQL on them
// belongs (the write-target guard skips `e2e/` folders).
//
//   seed <sim host>   the venue and its published menu. Prints `seed_songs_guest_e2e_done` with the
//                     guest song page's path, the menu's path, the table's code and the venue's id.
//   index <sim host>  the organisation's index again, once `scripts/e2e/songs-guest.ts night` has set
//                     the venue taking requests: the menu's entry to the song page is drawn from
//                     the index (rule 4), which the worker writes after a publish.
//
// The venue is drawn in the Editorial Style, or in the one E2E_SEED_STYLE names.
//
// Like `db:seed:dev` this refuses to run unless NODE_ENV is development and the database is on this
// machine.

import { createPublishStore, publishStoreConfig } from '@restro/assets'
import type { TenantId } from '@restro/core'
import { prepareModules, prepareOpenedModules } from '@restro/core/prepare-venue'
import { venues, withTenant } from '@restro/db'
import { eq } from 'drizzle-orm'
import { writeOrganizationIndex } from '../../worker/src/publish/organization-index'
import { getPool } from '../src/server/db'
import { DEMO_BAR_VENUE } from './lib/demo-bar'
import { assertDevEnvironment } from './lib/guard'
import { seedDemoBarTable, seedStyleFromEnv } from './lib/seed-demo-bar-table'
import { SONG_CLUB_SERVICE_HOURS, songClubDayEndsAt } from './lib/song-club-clock'

const TENANT_ID = `tn_${'E2eSongsGuestClub'.padEnd(22, '0')}` as TenantId
const ORGANIZATION_SLUG = 'songs-guest-club'

async function seed(simHost: string): Promise<void> {
  const table = await seedDemoBarTable({
    tenantId: TENANT_ID,
    organizationName: 'Songs Guest Club',
    organizationSlug: ORGANIZATION_SLUG,
    simHost,
    style: seedStyleFromEnv('editorial'),
    ordering: { locationCheck: false, serviceHours: SONG_CLUB_SERVICE_HOURS },
    serviceDayEndsAt: songClubDayEndsAt,
    features: {
      filters: true,
      call_waiter: { enabled: false, kinds: [] },
      bill: false,
      ordering: false,
      pay: false,
    },
  })
  const pool = getPool()
  const [venue] = await withTenant(pool, TENANT_ID, (tx) =>
    tx.select().from(venues).where(eq(venues.slug, DEMO_BAR_VENUE.slug)),
  )
  if (venue === undefined) throw new Error('Demo Bar went missing')
  await prepareOpenedModules(pool, TENANT_ID, {
    venueId: venue.id,
    opened: { ordering: true, song_requests: true },
  })
  await prepareModules(pool, TENANT_ID, {
    venueId: venue.id,
    modules: { ordering: true, reservations: false, song_requests: true },
  })
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'seed_songs_guest_e2e_done',
      path: `/m/${ORGANIZATION_SLUG}/${DEMO_BAR_VENUE.slug}/songs`,
      menuPath: `/m/${ORGANIZATION_SLUG}/${DEMO_BAR_VENUE.slug}`,
      tableCode: table.code,
      venueId: venue.id,
    }),
  )
}

async function index(): Promise<void> {
  assertDevEnvironment(process.env)
  const pool = getPool()
  const store = await createPublishStore(publishStoreConfig(process.env))
  await writeOrganizationIndex({ pool, store }, TENANT_ID)
}

const [step, simHost] = process.argv.slice(2)
const run =
  step === 'seed' && simHost
    ? seed(simHost)
    : step === 'index'
      ? index()
      : Promise.reject(new Error('seed <host> | index'))
run
  .then(async () => {
    await getPool().end()
    process.exit(0)
  })
  .catch((error: unknown) => {
    console.error(
      `seed-songs-guest-e2e ${step} failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  })
