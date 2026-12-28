// @vitest-environment jsdom
// Reservations while card payments are stopped (#1290): the flag is the first thing on each of its
// three views and follows what the view reads next, and a booking whose prepayment needs a look
// carries the mark on its row and in its sheet.
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  floorPlanAction,
  guestListAction,
  reservationNightAction,
  saveGuestAction,
} from '@/server/reservations/actions'
import type {
  RvDetailView,
  RvFrame,
  RvGuestListView,
  RvNightView,
  RvPlanView,
  RvRowView,
} from '@/server/reservations/view'
import { FEED_POLL_MS } from '@/service/live-feed'
import { renderWithIntl } from '@/test-utils'
import { FloorPlan } from './floor-plan'
import { GuestsView } from './guests-view'
import { NightList } from './night-list'
import { PrepaymentSection } from './reservation-prepayment'
import { RV_STATUSES } from './statuses'

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/venues/vn_demo',
  useSearchParams: () => new URLSearchParams(''),
  unstable_rethrow: vi.fn(),
}))
vi.mock('@/server/reservations/actions', () => ({
  reservationNightAction: vi.fn(),
  reservationDetailAction: vi.fn(),
  floorPlanAction: vi.fn(),
  guestListAction: vi.fn(),
  saveGuestAction: vi.fn(),
}))

const TODAY = '2026-11-09'
const LOST: NonNullable<RvFrame['flag']> = {
  state: 'lost',
  provider: 'Stripe',
  source: 'Till',
  canReconnect: true,
}

const WORKING: RvFrame = {
  venueId: 'vn_demo',
  timezone: 'Europe/Sofia',
  today: TODAY,
  dayEndsAt: '07:00',
  device: false,
  editPastNights: false,
  phoneRequired: true,
  can: {
    tonight: true,
    manage: true,
    block: false,
    editPast: false,
    endNight: false,
    guests: true,
    payRule: false,
    plan: false,
  },
}
const STOPPED: RvFrame = { ...WORKING, flag: LOST }

const row = (over: Partial<RvRowView> = {}): RvRowView => ({
  id: 'rv_one',
  kind: 'booking',
  status: 'reserved',
  time: '23:30',
  until: '02:00',
  name: 'Ivanova',
  partySize: 4,
  spots: ['Table 7'],
  askedFor: null,
  note: null,
  reason: null,
  late: false,
  byVenue: false,
  seatedAt: null,
  endedAt: null,
  prepayment: 'none',
  ...over,
})

const night = (rows: readonly RvRowView[]): RvNightView => ({
  day: TODAY,
  today: true,
  passed: false,
  closed: false,
  refusal: null,
  settingsMissing: false,
  hasMore: false,
  days: [TODAY],
  deleted: [],
  waiting: [],
  rows,
  counts: {
    all: rows.length,
    late: 0,
    prepayment: 0,
    byStatus: Object.fromEntries(
      RV_STATUSES.map((state) => [state, rows.filter((one) => one.status === state).length]),
    ) as RvNightView['counts']['byStatus'],
  },
})

const PLAN: RvPlanView = {
  day: TODAY,
  today: true,
  passed: false,
  tooOld: false,
  settingsMissing: false,
  plans: [],
  planId: null,
  planName: null,
  kinds: [],
  spots: [],
  extent: { x: 0, y: 0, width: 640, height: 520 },
  unreadable: 0,
  groups: [],
  outlinePad: 20,
  waiting: [],
}

const GUESTS = {
  rows: [
    { id: 'gs_1', name: 'Ivanova', phone: null, regular: false, archived: false, mine: false },
  ],
  hasMore: false,
  privateList: false,
} satisfies RvGuestListView

/** Each view as its page draws it, with the next read's frame answering what the view asks again. */
const VIEWS = {
  'the list': (frame: RvFrame) => <NightList mark={null} initial={night([row()])} frame={frame} />,
  'the floor plan': (frame: RvFrame) => <FloorPlan mark={null} initial={PLAN} frame={frame} />,
  'the guests': (frame: RvFrame) => (
    <GuestsView initial={GUESTS} frame={frame} email="owner@example.test" />
  ),
} as const
const NAMES = Object.keys(VIEWS) as (keyof typeof VIEWS)[]

const reads = (frame: RvFrame) => {
  vi.mocked(reservationNightAction).mockResolvedValue({ ok: true, frame, night: night([row()]) })
  vi.mocked(floorPlanAction).mockResolvedValue({ ok: true, frame, plan: PLAN })
  vi.mocked(guestListAction).mockResolvedValue({ ok: true, frame, guests: GUESTS })
  vi.mocked(saveGuestAction).mockResolvedValue({ ok: true, details: {} } as never)
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ mark: null }), { status: 200 })),
  )
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  )
})

afterEach(() => {
  vi.useRealTimers()
})

/** The screen's next read, as the clock brings it. */
const nextRead = () => act(() => vi.advanceTimersByTimeAsync(FEED_POLL_MS + 100))

describe('the flag on Reservations', () => {
  it.each(NAMES)('is the first thing on %s, once', (name) => {
    reads(STOPPED)
    const { container } = renderWithIntl(VIEWS[name](STOPPED))
    const flags = screen.getAllByTestId('pause-banner')
    expect(flags).toHaveLength(1)
    expect(flags[0]?.getAttribute('data-state')).toBe('lost')
    expect(within(flags[0] as HTMLElement).getByRole('link', { name: 'Reconnect' })).toBeTruthy()
    // Nothing a person reads or presses stands before it.
    const text = container.textContent ?? ''
    expect(text.startsWith(flags[0]?.textContent ?? '-')).toBe(true)
  })

  it.each(NAMES)('is not on %s while card payments work', (name) => {
    reads(WORKING)
    renderWithIntl(VIEWS[name](WORKING))
    expect(screen.queryByTestId('pause-banner')).toBeNull()
  })

  it.each(['the list', 'the floor plan'] as const)(
    'comes to an open screen of %s when payments stop, and leaves when they are back',
    async (name) => {
      vi.useFakeTimers()
      reads(STOPPED)
      renderWithIntl(VIEWS[name](WORKING))
      expect(screen.queryByTestId('pause-banner')).toBeNull()
      await nextRead()
      expect(screen.getByTestId('pause-banner')).toBeTruthy()
      reads(WORKING)
      await nextRead()
      expect(screen.queryByTestId('pause-banner')).toBeNull()
    },
  )

  it('follows what the guest list reads next', async () => {
    reads(STOPPED)
    renderWithIntl(VIEWS['the guests'](WORKING))
    expect(screen.queryByTestId('pause-banner')).toBeNull()
    // Archiving is what makes this view read again.
    await userEvent.click(
      within(screen.getByTestId('rv-g-row')).getAllByRole('button')[1] as HTMLElement,
    )
    await userEvent.click(await screen.findByTestId('rv-g-row-archive'))
    await waitFor(() => expect(screen.getByTestId('pause-banner')).toBeTruthy())
  })
})

describe('the mark on a booking', () => {
  it('is on the row of the one that needs a look, and on no other', () => {
    reads(WORKING)
    renderWithIntl(
      <NightList
        mark={null}
        initial={night([row({ id: 'rv_a', name: 'Petrov', look: 'open' }), row({ id: 'rv_b' })])}
        frame={WORKING}
      />,
    )
    const [marked, plain] = screen.getAllByTestId('rv-row') as [HTMLElement, HTMLElement]
    expect(within(marked).getByTestId('payment-look').textContent).toBe('Card payment needs a look')
    expect(within(plain).queryByTestId('payment-look')).toBeNull()
  })

  const sheet = (look: boolean) =>
    renderWithIntl(
      <PrepaymentSection
        detail={
          {
            row: { id: 'rv_one', name: 'Maria', status: 'requested', ...(look ? { look } : {}) },
            prepayment: {
              state: 'held',
              life: 'held',
              withPayment: true,
              amountMinor: 2000,
              heldMinor: 2000,
              currency: 'EUR',
              closableAt: null,
            },
            prepaymentOffers: {
              link: false,
              cash: false,
              confirmLink: false,
              record: true,
              amountMinor: null,
              currency: 'EUR',
              closeUnresolved: false,
            },
          } as unknown as RvDetailView
        }
        frame={WORKING}
        busy={false}
        onAmount={vi.fn()}
      />,
    )

  it('stands beside the prepayment’s own line in the sheet', () => {
    sheet(true)
    const section = screen.getByTestId('rv-prepay')
    expect(within(section).getByTestId('payment-look').textContent).toBe(
      'Card payment needs a look',
    )
    expect(within(section).getByTestId('rv-prepay-state')).toBeTruthy()
  })

  it('is not in the sheet of a booking whose prepayment is as it should be', () => {
    sheet(false)
    expect(screen.queryByTestId('payment-look')).toBeNull()
  })
})
