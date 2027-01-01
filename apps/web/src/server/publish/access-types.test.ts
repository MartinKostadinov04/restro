// Publishing's reads do not compile without what the permission check gave (D212). Each function
// below is never called: `tsc` is what tests it, because an `@ts-expect-error` above a line that
// compiles is itself an error. Core's own reads: `place-types.test.ts` there.

import type { Can } from '@restro/core'
import type { DbPool } from '@restro/db'
import { expect, it } from 'vitest'

import type { PublishReads } from './access'
import {
  loadHeldRows,
  loadHistoryPage,
  loadVersioningView,
  readAutomation,
  readBusy,
  readLastRun,
  readPaused,
  type ViewScope,
} from './load'
import { loadPublisherState } from './publisher-state'
import { loadVenuePublishState } from './summary'

declare const pool: DbPool
declare const reads: PublishReads
declare const bookings: Can<'bookings.see'>
declare const menu: Can<'menu.see'>
declare const scope: ViewScope & { readonly venueName: string }
declare const noProof: Omit<typeof scope, 'can'>
const at = { tenantId: 'tn_x', venueId: 'vn_x' }

const neverCalled = [
  // @ts-expect-error the versions need the proof
  () => loadVersioningView(noProof),
  // @ts-expect-error the answer may be a no
  () => loadVersioningView({ ...scope, can: reads.see }),
  // @ts-expect-error seeing how a menu stands is not seeing its versions
  () => loadVersioningView({ ...scope, can: bookings }),
  // @ts-expect-error seeing how a menu stands is not seeing its history
  () => loadHistoryPage({ ...scope, can: bookings }, 'nd_x'),
  // @ts-expect-error naming the venue is not a proof
  () => loadVenuePublishState(pool, at),
  // @ts-expect-error the answer may be a no
  () => loadVenuePublishState(pool, reads.state),
  // @ts-expect-error seeing the menu is not seeing how its publish is getting on
  () => loadVenuePublishState(pool, menu),
  // @ts-expect-error naming the venue is not a proof
  () => loadPublisherState(pool, at),
  // @ts-expect-error the answer may be a no
  () => loadPublisherState(pool, reads.state),
  // @ts-expect-error naming the venue is not a proof
  () => loadHeldRows(pool, at, 'nd_x'),
  // @ts-expect-error naming the venue is not a proof
  () => readBusy(pool, at, 'nd_x'),
  // @ts-expect-error naming the venue is not a proof
  () => readLastRun(pool, at),
  // @ts-expect-error naming the venue is not a proof
  () => readPaused(pool, at),
  // @ts-expect-error naming the venue is not a proof
  () => readAutomation(pool, at, { timezone: 'Europe/Sofia' }),
  // @ts-expect-error the answer may be a no
  () => readAutomation(pool, reads.see, { timezone: 'Europe/Sofia' }),
  // @ts-expect-error seeing how a menu stands is not seeing when the POS is read
  () => readAutomation(pool, bookings, { timezone: 'Europe/Sofia' }),
]

it('a read about publishing without its proof does not compile', () => {
  expect(neverCalled).toHaveLength(16)
})
