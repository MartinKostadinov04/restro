// @vitest-environment jsdom
// The Prepayment line of a reservation's sheet (#582): how the prepayment stands, and the amount
// Confirm takes while the card holds it, never above what it holds.
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { RvDetailView, RvFrame } from '@/server/reservations/view'
import { renderWithIntl } from '@/test-utils'

import {
  PrepaymentSection,
  usePrepaymentAmount,
  usePrepaymentPending,
} from './reservation-prepayment'
import { canOf } from './test-can'
import type { RvRunSpec } from './use-reservation-run'

type ReservationPrepaymentRead = NonNullable<RvDetailView['prepayment']>

vi.mock('@/server/reservations/actions', () => ({
  setPrepaymentAmountAction: vi.fn(),
  sendPaymentLinkAction: vi.fn(),
  paidInCashAction: vi.fn(),
  closeUnresolvedPrepaymentAction: vi.fn(),
}))

type Offers = RvDetailView['prepaymentOffers']

const NO_OFFERS: Offers = {
  link: false,
  cash: false,
  confirmLink: false,
  record: true,
  amountMinor: null,
  currency: 'EUR',
  closeUnresolved: false,
}

const frame = (payRule: boolean, device = false, manage = true): RvFrame => ({
  venueId: 'vn_demo',
  timezone: 'Europe/Sofia',
  today: '2026-11-20',
  dayEndsAt: '07:00',
  device,
  editPastNights: false,
  phoneRequired: true,
  can: canOf({ tonight: true, manage, payRule }),
})

/** The parts of a sheet's read the line uses: the row's id and name, and the prepayment. */
const detail = (prepayment: ReservationPrepaymentRead | null, status = 'requested') =>
  ({
    row: { id: 'rv_one', name: 'Maria', status },
    prepayment,
    prepaymentLate: null,
    prepaymentOffers: NO_OFFERS,
  }) as unknown as RvDetailView

const HELD: ReservationPrepaymentRead = {
  state: 'held',
  life: 'held',
  withPayment: true,
  amountMinor: 2000,
  heldMinor: 2000,
  currency: 'EUR',
  closableAt: null,
}

describe("the sheet's Prepayment line (#582)", () => {
  it('is not there for a booking that asked for none', () => {
    renderWithIntl(
      <PrepaymentSection
        detail={detail(null)}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('rv-prepay')).toBeNull()
  })

  it('says what the card holds, and takes a lower amount with the one it replaces for Undo', async () => {
    const user = userEvent.setup()
    const onAmount = vi.fn()
    renderWithIntl(
      <PrepaymentSection
        detail={detail(HELD)}
        frame={frame(true)}
        busy={false}
        onAmount={onAmount}
      />,
    )
    expect(screen.getByTestId('rv-prepay-state').textContent).toMatch(
      /20[.,]00 held on the guest's card · Confirm takes it/,
    )
    const field = screen.getByTestId('rv-prepay-amount')
    await user.clear(field)
    await user.type(field, '15{Enter}')
    expect(onAmount).toHaveBeenCalledWith(
      expect.objectContaining({
        reservationId: 'rv_one',
        amountMinor: 1500,
        previousMinor: 2000,
        currency: 'EUR',
      }),
    )
  })

  it('refuses an amount above what the card holds, and sends nothing', async () => {
    const user = userEvent.setup()
    const onAmount = vi.fn()
    renderWithIntl(
      <PrepaymentSection
        detail={detail(HELD)}
        frame={frame(true)}
        busy={false}
        onAmount={onAmount}
      />,
    )
    const field = screen.getByTestId('rv-prepay-amount')
    await user.clear(field)
    await user.type(field, '25')
    await user.tab()
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/At most .*20[.,]00/))
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(onAmount).not.toHaveBeenCalled()
  })

  it('reads as text once taken, and tells a role without the right who may change it', () => {
    const { unmount } = renderWithIntl(
      <PrepaymentSection
        detail={detail({ ...HELD, state: 'taken' })}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
      />,
    )
    expect(screen.getByTestId('rv-prepay-state').textContent).toMatch(/20[.,]00 taken/)
    expect(screen.queryByTestId('rv-prepay-amount')).toBeNull()
    unmount()

    renderWithIntl(
      <PrepaymentSection
        detail={detail(HELD)}
        frame={frame(false)}
        busy={false}
        onAmount={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('rv-prepay-amount')).toBeNull()
    expect(screen.getByTestId('rv-prepay-cant').textContent).toBe(
      'Only someone who sets the pay rule changes the amount.',
    )
  })

  it('offers the field on a shared device, where the PIN sheet names the person (D141)', () => {
    renderWithIntl(
      <PrepaymentSection
        detail={detail(HELD)}
        frame={frame(false, true)}
        busy={false}
        onAmount={vi.fn()}
      />,
    )
    expect(screen.getByTestId('rv-prepay-amount')).toBeTruthy()
  })

  it('offers no change of the amount once the request is answered: Confirm asked for it', () => {
    renderWithIntl(
      <PrepaymentSection
        detail={detail(HELD, 'reserved')}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
      />,
    )
    expect(screen.getByTestId('rv-prepay-state').textContent).toMatch(
      /20[.,]00 held on the guest's card$/,
    )
    expect(screen.queryByTestId('rv-prepay-amount')).toBeNull()
    expect(screen.queryByTestId('rv-prepay-cant')).toBeNull()
  })
})

/** A booking whose money is still wanted (#583): the link sent, no card held yet. */
const PENDING: ReservationPrepaymentRead = {
  state: 'asked',
  life: 'pending',
  withPayment: false,
  amountMinor: 2000,
  heldMinor: 2000,
  currency: 'EUR',
  closableAt: null,
}

const pendingDetail = (
  prepayment: ReservationPrepaymentRead | null,
  offers: Partial<Offers>,
  email: string | null = null,
) =>
  ({
    row: { id: 'rv_one', name: 'Maria', status: 'reserved' },
    prepayment,
    prepaymentLate: null,
    email,
    prepaymentOffers: { ...NO_OFFERS, amountMinor: 2000, ...offers },
  }) as unknown as RvDetailView

describe("the sheet's money still wanted (#583)", () => {
  it('reads Prepayment pending, with Send payment link first and Paid in cash beside it', () => {
    renderWithIntl(
      <PrepaymentSection
        detail={pendingDetail(PENDING, { link: true, cash: true })}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
        onSendLink={vi.fn()}
        onCash={vi.fn()}
      />,
    )
    expect(screen.getByTestId('rv-prepay-state').textContent).toMatch(/^Prepayment pending · /)
    const buttons = screen.getAllByRole('button').map((one) => one.textContent)
    expect(buttons).toEqual(['Send payment link', 'Paid in cash'])
    // A link not paid yet has no card payment behind it: no amount to change.
    expect(screen.queryByTestId('rv-prepay-amount')).toBeNull()
  })

  it('offers the link for a phone booking that asked nothing yet', () => {
    renderWithIntl(
      <PrepaymentSection
        detail={pendingDetail(null, { link: true })}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
        onSendLink={vi.fn()}
        onCash={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('rv-prepay-state')).toBeNull()
    expect(screen.getByTestId('rv-prepay-link')).toBeTruthy()
    expect(screen.queryByTestId('rv-prepay-cash')).toBeNull()
  })

  it('says the card is no longer held once the hold ran out', () => {
    renderWithIntl(
      <PrepaymentSection
        detail={pendingDetail(
          { ...PENDING, state: 'lapsed', life: 'lapsed', withPayment: true },
          { link: true, cash: true },
        )}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
        onSendLink={vi.fn()}
        onCash={vi.fn()}
      />,
    )
    expect(screen.getByTestId('rv-prepay-state').textContent).toBe(
      'The hold on the card has ended — send a payment link',
    )
  })

  it('asks for the email where the record holds none, then sends the one typed', async () => {
    const user = userEvent.setup()
    const onSendLink = vi.fn()
    renderWithIntl(
      <PrepaymentSection
        detail={pendingDetail(PENDING, { link: true })}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
        onSendLink={onSendLink}
        onCash={vi.fn()}
      />,
    )
    await user.click(screen.getByTestId('rv-prepay-link'))
    await user.click(screen.getByTestId('rv-prepay-link-send'))
    expect(onSendLink).not.toHaveBeenCalled()
    expect(screen.getByText("Type the guest's email.")).toBeTruthy()
    await user.type(screen.getByTestId('rv-prepay-link-email'), 'maria@example.com')
    await user.click(screen.getByTestId('rv-prepay-link-send'))
    expect(onSendLink).toHaveBeenCalledWith(
      expect.objectContaining({ reservationId: 'rv_one', email: 'maria@example.com' }),
    )
  })

  it('sends to the address on record, naming it, with no field to change it', async () => {
    const user = userEvent.setup()
    const onSendLink = vi.fn()
    renderWithIntl(
      <PrepaymentSection
        detail={pendingDetail(PENDING, { link: true }, 'maria@example.com')}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
        onSendLink={onSendLink}
        onCash={vi.fn()}
      />,
    )
    await user.click(screen.getByTestId('rv-prepay-link'))
    expect(screen.getByTestId('rv-prepay-link-to').textContent).toContain('maria@example.com')
    expect(screen.queryByTestId('rv-prepay-link-email')).toBeNull()
    await user.click(screen.getByTestId('rv-prepay-link-send'))
    expect(onSendLink).toHaveBeenCalledWith(expect.objectContaining({ email: null }))
  })

  it('names the amount before recording it paid in cash', async () => {
    const user = userEvent.setup()
    const onCash = vi.fn()
    renderWithIntl(
      <PrepaymentSection
        detail={pendingDetail(PENDING, { link: true, cash: true })}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
        onSendLink={vi.fn()}
        onCash={onCash}
      />,
    )
    await user.click(screen.getByTestId('rv-prepay-cash'))
    const dialog = screen.getByTestId('rv-prepay-cash-dialog')
    expect(dialog.textContent).toMatch(/Maria paid .*20[.,]00.* in cash\?/)
    await user.click(screen.getByTestId('rv-prepay-cash-dialog-do'))
    expect(onCash).toHaveBeenCalledWith(
      expect.objectContaining({ reservationId: 'rv_one', amountMinor: 2000, currency: 'EUR' }),
    )
  })

  it('shows a role that does not manage reservations no buttons and one line, pay rule or not', () => {
    renderWithIntl(
      <PrepaymentSection
        detail={pendingDetail(PENDING, { link: true, cash: true })}
        frame={frame(true, false, false)}
        busy={false}
        onAmount={vi.fn()}
        onSendLink={vi.fn()}
        onCash={vi.fn()}
      />,
    )
    expect(screen.queryAllByRole('button')).toEqual([])
    expect(screen.getByTestId('rv-prepay-pending-cant').textContent).toBe(
      'Only someone who manages reservations sends a payment link or records cash.',
    )
  })

  it('gives a role that manages reservations, without the pay rule, the link and cash (#322)', () => {
    renderWithIntl(
      <PrepaymentSection
        detail={pendingDetail(PENDING, { link: true, cash: true })}
        frame={frame(false)}
        busy={false}
        onAmount={vi.fn()}
        onSendLink={vi.fn()}
        onCash={vi.fn()}
      />,
    )
    const buttons = screen.getAllByRole('button').map((one) => one.textContent)
    expect(buttons).toEqual(['Send payment link', 'Paid in cash'])
    expect(screen.queryByTestId('rv-prepay-pending-cant')).toBeNull()
  })

  it('keeps the amount the pay rule’s while a manager without it sends the link', () => {
    // A request whose card form is open: the amount could change, but not by this role.
    renderWithIntl(
      <PrepaymentSection
        detail={
          {
            row: { id: 'rv_one', name: 'Maria', status: 'requested' },
            prepayment: { ...PENDING, withPayment: true },
            prepaymentLate: null,
            email: null,
            prepaymentOffers: { ...NO_OFFERS, amountMinor: 2000, link: true, cash: true },
          } as unknown as RvDetailView
        }
        frame={frame(false)}
        busy={false}
        onAmount={vi.fn()}
        onSendLink={vi.fn()}
        onCash={vi.fn()}
      />,
    )
    expect(screen.getByTestId('rv-prepay-link')).toBeTruthy()
    expect(screen.getByTestId('rv-prepay-cash')).toBeTruthy()
    expect(screen.queryByTestId('rv-prepay-amount')).toBeNull()
    expect(screen.getByTestId('rv-prepay-cant').textContent).toBe(
      'Only someone who sets the pay rule changes the amount.',
    )
  })
})

describe('a payment that ended when Restro lost access to the payment account (D213)', () => {
  it('says nothing was taken, and still offers the link and cash', () => {
    renderWithIntl(
      <PrepaymentSection
        detail={pendingDetail(
          { ...HELD, state: 'not_charged', life: 'released' },
          { link: true, cash: true },
        )}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
        onSendLink={vi.fn()}
        onCash={vi.fn()}
      />,
    )
    expect(screen.getByTestId('rv-prepay-state').textContent).toBe(
      'Nothing taken · Restro lost access to your payment account',
    )
    expect(screen.getByTestId('rv-prepay-link')).toBeTruthy()
    expect(screen.getByTestId('rv-prepay-cash')).toBeTruthy()
  })

  it('says it is not known if it was taken, with no amount to change', () => {
    renderWithIntl(
      <PrepaymentSection
        detail={detail({ ...HELD, state: 'outcome_unknown', life: 'unknown' })}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
        onSendLink={vi.fn()}
        onCash={vi.fn()}
      />,
    )
    expect(screen.getByTestId('rv-prepay-state').textContent).toBe(
      'Not known if taken · check it in the payment account used then',
    )
    expect(screen.queryByTestId('rv-prepay-amount')).toBeNull()
    expect(screen.queryByTestId('rv-prepay-link')).toBeNull()
    expect(screen.queryByTestId('rv-prepay-cash')).toBeNull()
  })

  it('answers all four staff commands with the ending, never the general wording', () => {
    const specs: RvRunSpec[] = []
    const run = (spec: RvRunSpec) => {
      specs.push(spec)
    }
    const one = { reservationId: 'rv_one', party: 'Maria', currency: 'EUR', done: vi.fn() }
    function Commands() {
      const amount = usePrepaymentAmount({ frame: frame(true), run, onChanged: vi.fn() })
      const pending = usePrepaymentPending({ frame: frame(true), run, onChanged: vi.fn() })
      return (
        <button
          type="button"
          onClick={() => {
            amount({ ...one, amountMinor: 1500, previousMinor: 2000, settled: vi.fn() })
            pending.sendLink({ ...one, email: null })
            pending.paidInCash({ ...one, amountMinor: 2000 })
            pending.closeUnresolved(one)
          }}
        >
          all four
        </button>
      )
    }
    renderWithIntl(<Commands />)
    screen.getByRole('button').click()
    expect(specs).toHaveLength(4)
    for (const spec of specs) {
      expect(spec.refusal?.('prepayment_unknown', undefined), spec.id).toBe(
        'The guest may already have paid. Check it in the payment account used then. If it was taken, record it with “Record money…”.',
      )
      expect(spec.refusal?.('prepayment_not_charged', undefined), spec.id).toBe(
        'Nothing taken · Restro lost access to your payment account',
      )
      expect(spec.refusal?.('prepayment_charged_late', undefined), spec.id).toBe(
        'The guest has already paid: the card was charged after all. Check the amount in the payment account used then, and record it with “Record money…”.',
      )
    }
    // The link and cash past the hold's deadline (D214).
    for (const spec of specs.slice(1, 3)) {
      expect(spec.refusal?.('prepayment_checking', undefined), spec.id).toBe(
        "The card payment is still being checked. Don't send a payment link or take cash yet.",
      )
    }
  })
})

describe('a payment nobody has an answer for yet, or ever (D214)', () => {
  const show = (over: Partial<ReservationPrepaymentRead>, offersRecord?: boolean) =>
    renderWithIntl(
      <PrepaymentSection
        detail={pendingDetail({ ...HELD, ...over }, {})}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
        onSendLink={vi.fn()}
        onCash={vi.fn()}
        {...(offersRecord === undefined ? {} : { offersRecord })}
      />,
    )

  it('says it is being checked past its deadline, never that the hold ended', () => {
    show({ state: 'checking', life: 'checking' }, true)
    expect(screen.getByTestId('rv-prepay-state').textContent).toBe(
      "Being checked · don't send a payment link or take cash yet",
    )
    expect(screen.queryByTestId('rv-prepay-link')).toBeNull()
    expect(screen.queryByTestId('rv-prepay-cash')).toBeNull()
    expect(screen.queryByTestId('rv-prepay-amount')).toBeNull()
    expect(screen.queryByTestId('rv-prepay-unknown-do')).toBeNull()
  })

  it('names Record money only to a person who is offered it', () => {
    for (const state of ['outcome_unknown', 'unresolved'] as const) {
      const { unmount } = show({ state, life: 'unknown' }, true)
      expect(screen.getByTestId('rv-prepay-unknown-do').textContent, state).toBe(
        'If it was taken, record it with “Record money…”.',
      )
      unmount()
      const other = show({ state, life: 'unknown' })
      expect(screen.queryByTestId('rv-prepay-unknown-do'), state).toBeNull()
      other.unmount()
    }
  })
})

describe('a payment the provider answered after it had ended (#1290)', () => {
  const show = (
    prepayment: Partial<ReservationPrepaymentRead> | null,
    prepaymentLate: RvDetailView['prepaymentLate'],
    offersRecord = true,
  ) => {
    const shown = pendingDetail(prepayment === null ? null : { ...HELD, ...prepayment }, {})
    return renderWithIntl(
      <PrepaymentSection
        detail={{ ...shown, prepaymentLate }}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
        onSendLink={vi.fn()}
        onCash={vi.fn()}
        offersRecord={offersRecord}
      />,
    )
  }
  const text = (id: string) => screen.queryByTestId(id)?.textContent ?? null

  it('says it was taken after all, and to record it to whoever is offered that', () => {
    const { unmount } = show({ state: 'charged_late', life: 'charged_late' }, null)
    expect(text('rv-prepay-state')).toBe(
      'Taken after all · check the amount in the payment account used then',
    )
    expect(text('rv-prepay-charged-late-do')).toBe('Record it with “Record money…”.')
    expect(text('rv-prepay-unknown-do')).toBeNull()
    expect(text('rv-prepay-amount')).toBeNull()
    unmount()
    show({ state: 'charged_late', life: 'charged_late' }, null, false)
    expect(text('rv-prepay-charged-late-do')).toBeNull()
  })

  it('says nothing was taken once that is the answer, and not to look for it', () => {
    show({ state: 'outcome_unknown', life: 'unknown' }, 'not_charged')
    expect(text('rv-prepay-state')).toBe('Nothing taken · the answer came later')
    expect(text('rv-prepay-unknown-do')).toBeNull()
  })

  it("adds one line beside the second payment's own, and stands alone without one", () => {
    const { unmount } = show({ state: 'taken', life: 'taken' }, 'charged_too')
    const added = 'The first card was charged too · refund it in the payment account used then'
    expect(text('rv-prepay-state')).toMatch(/taken/)
    expect(text('rv-prepay-charged-too')).toBe(added)
    unmount()
    show(null, 'charged_too')
    expect(text('rv-prepay-state')).toBeNull()
    expect(text('rv-prepay-charged-too')).toBe(added)
  })
})

describe("the sheet's Close as unresolved (#661)", () => {
  /** A held card whose capture never settled, 7 days past its deadline. */
  const STUCK: ReservationPrepaymentRead = {
    ...HELD,
    closableAt: new Date('2026-11-10T00:00:00Z'),
  }

  it('is not offered before the 7 days, or to someone who is not the owner', () => {
    renderWithIntl(
      <PrepaymentSection
        detail={pendingDetail(STUCK, { closeUnresolved: false })}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
        onCloseUnresolved={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('rv-prepay-unresolved')).toBeNull()
  })

  it("asks first, saying nothing reaches the provider and to check the provider's dashboard", async () => {
    const user = userEvent.setup()
    const onCloseUnresolved = vi.fn()
    renderWithIntl(
      <PrepaymentSection
        detail={pendingDetail(STUCK, { closeUnresolved: true })}
        frame={frame(false)}
        busy={false}
        onAmount={vi.fn()}
        onCloseUnresolved={onCloseUnresolved}
      />,
    )
    await user.click(screen.getByTestId('rv-prepay-unresolved'))
    const dialog = screen.getByTestId('rv-prepay-unresolved-dialog')
    expect(dialog.textContent).toContain("Close Maria's prepayment as unresolved?")
    expect(dialog.textContent).toContain('sends nothing to the payment provider')
    expect(dialog.textContent).toContain("payment provider's dashboard")
    expect(dialog.textContent).toContain(
      "After that, this prepayment can't be paid with a new link or marked “Paid in cash”.",
    )
    await user.click(screen.getByTestId('rv-prepay-unresolved-dialog-do'))
    expect(onCloseUnresolved).toHaveBeenCalledWith(
      expect.objectContaining({ reservationId: 'rv_one', party: 'Maria' }),
    )
  })

  it('reads the closed prepayment as not known if taken, with no link and no cash (D214)', () => {
    renderWithIntl(
      <PrepaymentSection
        detail={pendingDetail(
          { ...STUCK, state: 'unresolved', life: 'unknown', closableAt: null },
          {},
        )}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
        onSendLink={vi.fn()}
        onCash={vi.fn()}
      />,
    )
    expect(screen.getByTestId('rv-prepay-state').textContent).toBe(
      'Not known if taken · check it in the payment account used then',
    )
    expect(screen.queryByTestId('rv-prepay-link')).toBeNull()
    expect(screen.queryByTestId('rv-prepay-cash')).toBeNull()
  })
})
