// @vitest-environment jsdom
// "Card payment needs a look" on Tonight and End of night (#1290): the mark on a table's tile, the
// line of what is true in its sheet, the flag at the top of End of night, and the mark on a refund
// that waits because the provider refuses Restro.
import { shippedRole } from '@restro/core'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { Frame, NightView } from '@/server/tonight/night-view'
import { loadNightPayments } from '@/server/tonight/payment-load'
import type { TableTile, TonightView } from '@/server/tonight/view'
import { PayingFlag } from '@/service/paying-flag'
import { canOf } from '@/service/tonight-asks'
import { renderWithIntl } from '@/test-utils'

import { NightPage } from './night-page'
import { NightRefunds } from './night-payments'
import { type NightSlots, NO_SLOTS } from './night-slots'
import { nightSlots } from './night-slots-part2'
import { TonightPanel } from './tonight-panel'

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))
vi.mock('@/server/tonight/actions', () => ({
  openAllTablesAction: vi.fn(),
  openTableAction: vi.fn(),
  closeTableAction: vi.fn(),
  newGuestsAction: vi.fn(),
  tableBookedLaterAction: vi.fn(),
  tableBillAction: vi.fn().mockResolvedValue({ ok: true, bill: null }),
  cancelShareAction: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  usePathname: () => '/venues/vn_demo',
  useSearchParams: () => new URLSearchParams(''),
  unstable_rethrow: vi.fn(),
}))
vi.mock('@/server/tonight/tables', () => ({}))
vi.mock('@/server/tonight/payment-actions', () => ({ nightPaymentsAction: vi.fn() }))
vi.mock('@/server/tonight/payment-load', () => ({ loadNightPayments: vi.fn() }))
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }))
vi.mock('@/server/tonight/night-actions', () => ({ sentOrdersAction: vi.fn() }))

const VENUE = 'vn_0123456789ABCDEFGHIJKL'
const LABEL = 'Card payment needs a look'

const tile = (id: string, over: Partial<TableTile> = {}): TableTile => ({
  id,
  label: id.slice(3),
  numbered: true,
  state: 'open',
  canOrder: true,
  hidden: false,
  since: '21:53',
  sentOrders: 0,
  sittingId: 'st_1',
  payRule: null,
  parties: [],
  ...over,
})

function tonight(tables: readonly TableTile[], openClose = true) {
  renderWithIntl(
    <TonightPanel
      mark={null}
      view={
        {
          venueId: VENUE,
          source: 'Till',
          currency: 'EUR',
          provider: 'Stripe',
          device: false,
          asks: false,
          operator: false,
          can: { ...canOf(shippedRole('manager').permissions), openClose },
          nightEnd: null,
          phoneOrders: null,
          canOrderCount: 0,
          outsideHours: false,
          banners: [],
          paying: null,
          rows: [],
          outOfStock: [],
          groups: [{ barId: null, name: null, paused: false, tables }],
          paymentTables: [],
          openCount: 1,
          tableCount: tables.length,
          pausableBars: [],
          canPauseAll: false,
          now: '2026-11-26T20:00:00.000Z',
          timezone: 'Europe/Sofia',
        } as unknown as TonightView
      }
    />,
  )
}

const tiles = () => screen.getAllByTestId('table-tile') as HTMLElement[]

describe('the mark on Tonight', () => {
  it('is on the tile of the table that needs a look, and on no other', () => {
    tonight([tile('tb_1', { looks: [{ look: 'open', provider: 'Stripe' }] }), tile('tb_2')])
    const [marked, plain] = tiles() as [HTMLElement, HTMLElement]
    expect(within(marked).getByTestId('payment-look').textContent).toBe(LABEL)
    // The tile's own state is still said, and a screen reader hears both.
    expect(marked.getAttribute('data-state')).toBe('open')
    expect(marked.getAttribute('aria-label')).toMatch(new RegExp(`^.+, ${LABEL}$`))
    expect(within(plain).queryByTestId('payment-look')).toBeNull()
    expect(plain.getAttribute('aria-label')).not.toContain(LABEL)
  })

  it('says in the table’s sheet what is true of the payment, with the POS named', async () => {
    tonight([tile('tb_1', { looks: [{ look: 'locked', provider: 'Stripe' }] })])
    await userEvent.click(tiles()[0] as HTMLElement)
    const sheet = await screen.findByTestId('table-sheet')
    expect(within(sheet).getByTestId('payment-look').textContent).toBe(LABEL)
    expect(within(sheet).getByTestId('payment-look-line').textContent).toContain('Check in Till')
  })

  it('says nothing in the sheet of a table whose payments are as they should be', async () => {
    tonight([tile('tb_1')])
    await userEvent.click(tiles()[0] as HTMLElement)
    expect(
      within(await screen.findByTestId('table-sheet')).queryByTestId('payment-look'),
    ).toBeNull()
  })

  it('opens a closed table that needs a look for a person who may not open tables, to read it', async () => {
    const closed = { state: 'closed', since: null, sittingId: null } as const
    tonight(
      [
        tile('tb_1', { ...closed, looks: [{ look: 'unknown', provider: 'Stripe' }] }),
        tile('tb_2', closed),
      ],
      false,
    )
    const [marked, plain] = tiles() as [HTMLElement, HTMLElement]
    // The other closed table stays what it was: a status, nothing to press.
    expect(plain.tagName).toBe('DIV')
    await userEvent.click(marked)
    const sheet = await screen.findByTestId('table-sheet')
    expect(within(sheet).getByTestId('payment-look-line').textContent).toContain('Stripe account')
    expect(within(sheet).queryByTestId('sh-open')).toBeNull()
  })
})

const night = (slots: NightSlots) =>
  renderWithIntl(
    <NightPage
      mark={null}
      slots={slots}
      frame={
        {
          venueId: VENUE,
          source: 'Till',
          currency: 'EUR',
          today: '2026-11-26',
          timezone: 'Europe/Sofia',
          now: '2026-11-26T20:00:00.000Z',
          device: false,
          asks: false,
          can: canOf([]),
          canDownload: false,
        } as unknown as Frame
      }
      view={
        {
          day: '2026-11-26',
          today: false,
          hasService: false,
          dayEndsAt: '07:00',
          ended: false,
          endedAt: null,
          full: false,
          days: ['2026-11-26'],
          fix: [],
          answered: [],
          sent: { rows: [], counts: { all: 0 }, hasMore: false },
          totals: { addedMinor: 0 },
          reservations: null,
          money: null,
        } as unknown as NightView
      }
    />,
  )

describe('End of night', () => {
  it('has the flag first, once', () => {
    night({
      ...NO_SLOTS,
      flag: (
        <PayingFlag
          venueId={VENUE}
          source="Till"
          provider="Stripe"
          state="refused"
          canReconnect={false}
        />
      ),
    })
    const page = screen.getByTestId('tonight-night')
    expect(screen.getAllByTestId('pause-banner')).toHaveLength(1)
    expect(page.firstElementChild?.getAttribute('data-testid')).toBe('pause-banner')
  })

  it('takes the flag from what the read of its payments says of card payments', async () => {
    /** The top of the page, as the page's own server part fills it. */
    async function top(stopped: object | null) {
      const payments = {
        day: '2026-11-26',
        fix: [],
        noReceipt: [],
        notBrought: [],
        stornoFix: [],
        paying: null,
        counts: { all: 0 },
        money: null,
        stopped,
      }
      vi.mocked(loadNightPayments).mockResolvedValue({ ok: true, payments } as never)
      const { flag } = await nightSlots(
        {} as never,
        { day: '2026-11-26', today: false, money: null } as unknown as NightView,
        { venueId: VENUE, source: 'Till', canConnect: true, device: false } as unknown as Frame,
      )
      return flag
    }
    expect(await top(null)).toBeNull()
    night({ ...NO_SLOTS, flag: await top({ state: 'refused', provider: 'Stripe' }) })
    expect(screen.getByTestId('pause-banner').textContent).toContain('Stripe')
  })

  it('has none while card payments work', () => {
    night(NO_SLOTS)
    expect(screen.queryByTestId('pause-banner')).toBeNull()
  })

  it('marks the refund the provider refuses Restro, and no other', () => {
    const refund = (refundId: string, waitsForAccess: boolean) => ({
      refundId,
      paymentId: 'py_1',
      paymentNumber: 'AB3CD',
      table: '7',
      numbered: true,
      amountMinor: 500,
      currency: 'EUR',
      receiptNumber: '12',
      serviceDate: '2026-11-26',
      earlier: false,
      failed: false,
      storno: null,
      seen: null,
      noReceipt: false,
      ...(waitsForAccess ? { waitsForAccess } : {}),
    })
    renderWithIntl(
      <NightRefunds
        refunds={[refund('rf_1', true), refund('rf_2', false)]}
        frame={
          {
            venueId: VENUE,
            currency: 'EUR',
            source: 'Till',
            can: canOf(['payments.see']),
          } as unknown as Frame
        }
        provider="Stripe"
      />,
    )
    const [waits, plain] = screen.getAllByTestId('night-refund') as [HTMLElement, HTMLElement]
    expect(within(waits).getByTestId('payment-look').textContent).toBe('Refund needs a look')
    expect(within(plain).queryByTestId('payment-look')).toBeNull()
  })
})
