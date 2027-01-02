// How the staff pages use the mark (#1203): each makes it before it reads, for its own screen and
// day, and hands it to the screen it draws. A page that made it after the read would miss a change,
// and one that handed on nothing would bring back the full read at every tick.
import type { Venue } from '@restro/db'
import type { ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { AlertsSection } from '../ordering/settings/alerts-section'
import { TonightTab } from '../ordering/tonight-tab'
import { ReservationsTab } from '../reservations/reservations-tab'

/** What happened, in order: the mark's start and end, and each read's start. */
const happened = vi.hoisted(() => [] as string[])
const drawnMark = vi.hoisted(() => vi.fn())
const read = vi.hoisted(() => (name: string, result: unknown) => async () => {
  happened.push(`read:${name}`)
  return result
})

vi.mock('@/server/screen-mark', () => ({ drawnMark }))
vi.mock('next-intl/server', () => ({
  getTranslations: async () => (key: string) => key,
  getLocale: async () => 'bg',
}))
vi.mock('@/server/env', () => ({ webPushPublicKey: () => undefined }))
vi.mock('@/server/staff/facts', () => ({ factsOfSignIn: async () => ({}) }))
vi.mock('@/server/staff/service', () => ({ rememberedAtSharedDevice: async () => false }))
vi.mock('@/server/staff/acting', () => ({
  signedInActor: async () => ({ kind: 'user', userId: 'u1', sessionId: 's1' }),
}))
vi.mock('@/server/tonight/load', () => ({
  loadTonightView: read('actions', { ok: true, view: { can: {} } }),
}))
vi.mock('@/server/tonight/night-load', () => ({
  loadNightAccess: async () => ({
    ok: true,
    access: { keys: ['tonight.see', 'tonight.orders_see', 'records.night', 'records.log'] },
  }),
  loadSentOrders: read('sent', { ok: true, list: {}, frame: {} }),
  loadLog: read('log', { ok: true, log: { day: '2026-12-01' }, frame: {} }),
  loadNight: read('night', { ok: true, night: { day: '2026-12-01' }, frame: {} }),
}))
vi.mock('@/server/reservations/load', () => ({
  // Which views are listed, asked before the view is read: no data of the screen.
  loadReservationAccess: async () => ({
    ok: true,
    frame: { can: { bookingsSee: true, guestsSee: true } },
  }),
  loadReservationNight: read('list', { ok: true, night: { day: '2026-12-01' }, frame: {} }),
  loadFloorPlan: read('plan', { ok: true, plan: { day: '2026-12-01' }, frame: {} }),
  loadGuestList: read('guests', { ok: true, guests: {}, frame: {} }),
}))
vi.mock('@/server/composer/access', () => ({ venueToShow: async () => ({}) }))
vi.mock('@/server/settings/alerts-view', () => ({ loadAlertsView: read('alerts', {}) }))

vi.mock('../ordering/tonight-panel', () => ({ TonightPanel: () => null }))
vi.mock('../ordering/sent-orders-tab', () => ({ SentOrdersTab: () => null }))
vi.mock('../ordering/log-tab', () => ({ LogTab: () => null }))
vi.mock('../ordering/night-page', () => ({ NightPage: () => null, NightFailed: () => null }))
vi.mock('../ordering/night-slots-part2', () => ({ nightSlots: async () => ({}) }))
vi.mock('../ordering/tonight-tabs', () => ({ TonightTabs: () => null }))
vi.mock('../ordering/settings/alerts-panel', () => ({ AlertsPanel: () => null }))
vi.mock('../reservations/floor-plan', () => ({ FloorPlan: () => null }))
vi.mock('../reservations/night-list', () => ({ NightList: () => null }))
vi.mock('../reservations/guests-view', () => ({ GuestsView: () => null }))
vi.mock('../reservations/reservations-tabs', () => ({ ReservationsTabs: () => null }))

const venue = { id: 'vn_1', timezone: 'Europe/Sofia', serviceDayEndsAt: '07:00' } as Venue
const viewer = {
  sharedDevice: false,
  venueRole: true,
  menu: true,
  design: true,
  tables: true,
  tonight: true,
  settings: new Set<never>(),
} as const
const who = {
  tenantId: 'tn_1',
  venue,
  userId: 'u1',
  email: 'a@b.test',
  sessionId: 's1',
  viewer,
}

type Tabs = ReactElement<{ contents: Record<string, ReactElement<{ mark: string | null }>> }>

beforeEach(() => {
  happened.length = 0
  drawnMark.mockReset()
  // Slow on purpose: a read that did not wait for the mark would start in between.
  drawnMark.mockImplementation(async () => {
    happened.push('mark:start')
    await new Promise((resolve) => setTimeout(resolve, 5))
    happened.push('mark:made')
    return 'the-mark'
  })
})

/** The one mark the page asked for, made before the read of `name` began. */
function askedBefore(name: string) {
  expect(happened).toEqual(['mark:start', 'mark:made', `read:${name}`])
  expect(drawnMark).toHaveBeenCalledOnce()
  return drawnMark.mock.calls[0]?.[0] as Record<string, unknown>
}

describe('the mark on a staff page', () => {
  it.each(['actions', 'sent', 'log', 'night'])('Tonight, the %s view', async (view) => {
    const page = (await TonightTab({ ...who, view })) as Tabs
    expect(askedBefore(view)).toEqual({ tenantId: 'tn_1', venue, screen: 'tonight', viewer })
    expect(page.props.contents[view]?.props.mark).toBe('the-mark')
  })

  it.each(['list', 'plan'])('Reservations, the %s of the day shown', async (view) => {
    const page = (await ReservationsTab({ ...who, view, day: '2026-12-01' })) as Tabs
    expect(askedBefore(view)).toEqual({
      tenantId: 'tn_1',
      venue,
      screen: 'reservations',
      viewer,
      day: '2026-12-01',
    })
    expect(page.props.contents[view]?.props.mark).toBe('the-mark')
  })

  it('Settings, Alerts', async () => {
    const panel = (await AlertsSection({
      tenantId: 'tn_1',
      venue,
      email: 'a@b.test',
      canUnlinkPerson: false,
      canRecipients: false,
      canTelegram: false,
      viewer,
    })) as ReactElement<{ mark: string | null }>
    expect(askedBefore('alerts')).toEqual({ tenantId: 'tn_1', venue, screen: 'alerts', viewer })
    expect(panel.props.mark).toBe('the-mark')
  })
})
