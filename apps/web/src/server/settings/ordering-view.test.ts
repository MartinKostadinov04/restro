// "Open now" on Settings › Hours: a change of hours then applies from now (plan §6). It is about the
// hours the venue has set, so a venue that has set none is not "open now", although its phones may
// order and its alerts are sent at any hour (#1336).
import { DEFAULT_ORDERING_SETTINGS, type OrderingSettings } from '@restro/core'
import { seedCan } from '@restro/core/seed-authority'
import type { Venue } from '@restro/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { loadOrderingView } from './ordering-view'

const NONE = DEFAULT_ORDERING_SETTINGS.serviceHours
const FRIDAY = { ...NONE, fri: { opens: '22:00', lastOrders: '04:00', closes: '05:00' } }

const openNow = async (serviceHours: OrderingSettings['serviceHours']) => {
  const venue = {
    id: 'vn_1',
    settings: { ordering: { ...DEFAULT_ORDERING_SETTINGS, serviceHours } },
    timezone: 'Europe/Sofia',
    serviceDayEndsAt: '07:00',
    currency: 'EUR',
  } as unknown as Venue
  // No POS and no spot, so nothing is read from the database.
  const view = await loadOrderingView({
    tenantId: 'tn_1',
    can: seedCan('venue.see', 'tn_1', 'vn_1'),
    venue,
    hasPos: false,
    canChange: true,
    canEditLegal: false,
    email: 'owner@example.test',
  })
  return view.openNow
}

describe('"open now" on the Hours section', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('is on between opening and closing alone', async () => {
    vi.setSystemTime('2026-10-23T18:59:00Z') // Friday 21:59 in Sofia
    expect(await openNow(FRIDAY)).toBe(false)
    vi.setSystemTime('2026-10-23T19:00:00Z')
    expect(await openNow(FRIDAY)).toBe(true)
    vi.setSystemTime('2026-10-24T02:00:00Z') // Saturday 05:00
    expect(await openNow(FRIDAY)).toBe(false)
  })

  it('is off on a weekday the venue is closed', async () => {
    vi.setSystemTime('2026-10-21T20:00:00Z')
    expect(await openNow(FRIDAY)).toBe(false)
  })

  it('is off at every hour where no weekday is opened (#1336)', async () => {
    for (let hour = 0; hour < 24; hour++) {
      vi.setSystemTime(Date.parse('2026-10-23T04:00:00Z') + hour * 3_600_000)
      expect(await openNow(NONE), new Date().toISOString()).toBe(false)
    }
  })
})
