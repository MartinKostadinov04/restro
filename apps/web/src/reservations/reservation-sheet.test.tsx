// @vitest-environment jsdom
// The sheet keeps itself current while it is open, and says who changed the reservation meanwhile.
// Only somebody else's change is news (the screen review's S18): the hostess's own write already
// said itself in its toast, so a line she wrote — on her own sign-in, or as the person a shared
// device remembers, which the read marks `mine` — never raises the notice. And what the sheet says
// when the server answers without the reservation, or a read of it breaks (#1257).
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { reservationDetailAction } from '@/server/reservations/actions'
import type { RvDetailView, RvFrame, RvHistoryView } from '@/server/reservations/view'
import { renderWithIntl } from '@/test-utils'

import { ReservationSheet } from './reservation-sheet'
import { canOf } from './test-can'

vi.mock('@/server/reservations/actions', () => ({ reservationDetailAction: vi.fn() }))
// The poll, fast enough for a test.
vi.mock('@/service/live-feed', () => ({ FEED_POLL_MS: 20 }))

const frame: RvFrame = {
  venueId: 'vn_demo',
  timezone: 'Europe/Sofia',
  today: '2026-11-20',
  dayEndsAt: '07:00',
  device: false,
  editPastNights: false,
  phoneRequired: true,
  can: canOf({ tonight: true, manage: true }),
}

const line = (seq: number, mine: boolean, name: string): RvHistoryView => ({
  seq,
  time: '22:00',
  kind: 'reservation.changed',
  fromState: 'reserved',
  toState: 'reserved',
  reason: null,
  by: { who: { kind: 'person', name }, telegram: false },
  mine,
})

const detail = (history: readonly RvHistoryView[]): RvDetailView => ({
  row: {
    id: 'rv_one',
    kind: 'booking',
    status: 'reserved',
    time: '23:00',
    until: null,
    name: 'Ivanova',
    partySize: 4,
    spots: ['Маса 7'],
    askedFor: null,
    note: null,
    reason: null,
    late: false,
    byVenue: false,
    seatedAt: null,
    endedAt: null,
    prepayment: 'none',
  },
  day: '2026-11-20',
  made: null,
  phone: null,
  email: null,
  guestId: null,
  spotIds: ['sp_7'],
  version: '1',
  mine: true,
  payRule: { rule: null, beaten: [] },
  history,
  endedByNightEnd: false,
  prepayment: null,
  money: null,
  prepaymentOffers: {
    link: false,
    cash: false,
    confirmLink: false,
    record: true,
    amountMinor: null,
    currency: 'EUR',
    closeUnresolved: false,
  },
})

/** Opens the sheet on the first version, then answers every later read with the second. */
async function openAndChange(next: RvHistoryView) {
  const first = detail([line(1, true, 'Maria')])
  const second = detail([line(1, true, 'Maria'), next])
  vi.mocked(reservationDetailAction)
    .mockResolvedValueOnce({ ok: true, frame, detail: first })
    .mockResolvedValue({ ok: true, frame, detail: second })
  renderWithIntl(
    <ReservationSheet
      frame={frame}
      reservationId="rv_one"
      writable
      busy={false}
      onEdit={vi.fn()}
      onCopy={vi.fn()}
      onNoShow={vi.fn()}
      onPutBack={vi.fn()}
      onCancel={vi.fn()}
      onConfirm={vi.fn()}
      onDecline={vi.fn()}
      onDelete={vi.fn()}
      onArrive={null}
      onGuests={null}
      onFree={null}
      onChangeTables={null}
      onPayRule={vi.fn()}
      onClose={vi.fn()}
    />,
  )
  // The first read, then at least one poll after it that returned the second version.
  await waitFor(() =>
    expect(vi.mocked(reservationDetailAction).mock.calls.length).toBeGreaterThanOrEqual(3),
  )
}

beforeEach(() => {
  vi.mocked(reservationDetailAction).mockReset()
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the sheet, while it is open', () => {
  it('raises no notice for a line the reader wrote', async () => {
    await openAndChange(line(2, true, 'Maria'))
    expect(screen.queryByTestId('rv-stale')).toBeNull()
  })

  it('says who changed it when somebody else did', async () => {
    await openAndChange(line(2, false, 'Petar'))
    await waitFor(() => expect(screen.getByTestId('rv-stale').textContent).toContain('Petar'))
  })
})

describe('the sheet, for a party sitting down', () => {
  // A walk-in another hostess seated, read by someone who may not manage: "Free the table" is the
  // only thing under "…", so the "…" itself shows whether it is offered.
  async function openSeated(spots: readonly string[]) {
    const base = detail([])
    vi.mocked(reservationDetailAction).mockResolvedValue({
      ok: true,
      frame: { ...frame, can: canOf({ tonight: true }) },
      detail: {
        ...base,
        row: { ...base.row, kind: 'walk_in', status: 'seated', spots },
        spotIds: spots.map((_, i) => `sp_${i}`),
        mine: false,
      },
    })
    renderWithIntl(
      <ReservationSheet
        frame={{ ...frame, can: canOf({ tonight: true }) }}
        reservationId="rv_one"
        writable
        busy={false}
        onEdit={vi.fn()}
        onCopy={vi.fn()}
        onNoShow={vi.fn()}
        onPutBack={vi.fn()}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        onDecline={vi.fn()}
        onDelete={vi.fn()}
        onArrive={null}
        onGuests={null}
        onFree={vi.fn()}
        onChangeTables={null}
        onPayRule={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    await waitFor(() => expect(vi.mocked(reservationDetailAction)).toHaveBeenCalled())
  }

  it('offers to free the table while the party holds one', async () => {
    await openSeated(['Маса 7'])
    await waitFor(() => expect(screen.getByTestId('rv-more')).toBeTruthy())
  })

  // Freeing returns the spots and leaves the party seated (D134), so once they are back there is
  // nothing left to free (the screen review's R4).
  it('does not offer it once the party holds no spot', async () => {
    await openSeated([])
    await waitFor(() => expect(screen.getByText('None yet')).toBeTruthy())
    expect(screen.queryByTestId('rv-more')).toBeNull()
  })
})

describe('the sheet, on a colleague’s booking', () => {
  // The buttons are the ones the server lets the role run (S20 of the 11-18 screen review):
  // editing and cancelling take tonight's key or the booking book's; deleting another's booking
  // takes the booking book's alone.
  async function openTheirs(can: { tonight: boolean; manage: boolean }) {
    const roleFrame = { ...frame, can: canOf(can) }
    vi.mocked(reservationDetailAction).mockResolvedValue({
      ok: true,
      frame: roleFrame,
      detail: { ...detail([]), mine: false },
    })
    renderWithIntl(
      <ReservationSheet
        frame={roleFrame}
        reservationId="rv_one"
        writable
        busy={false}
        onEdit={vi.fn()}
        onCopy={vi.fn()}
        onNoShow={vi.fn()}
        onPutBack={vi.fn()}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        onDecline={vi.fn()}
        onDelete={vi.fn()}
        onArrive={null}
        onGuests={null}
        onFree={null}
        onChangeTables={null}
        onPayRule={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    await waitFor(() => expect(screen.getByTestId('rv-edit')).toBeTruthy())
    expect(screen.getByTestId('rv-cancel')).toBeTruthy()
  }

  it('lets the booking book’s key alone edit, cancel and delete it', async () => {
    await openTheirs({ tonight: false, manage: true })
    await userEvent.setup().click(screen.getByTestId('rv-more'))
    expect(await screen.findByTestId('rv-delete')).toBeTruthy()
  })

  it('lets tonight’s key alone edit and cancel it, and not delete it', async () => {
    await openTheirs({ tonight: true, manage: false })
    await userEvent.setup().click(screen.getByTestId('rv-more'))
    expect(await screen.findByTestId('rv-copy-open')).toBeTruthy()
    expect(screen.queryByTestId('rv-delete')).toBeNull()
  })
})

describe('the sheet, on an online request (#578)', () => {
  async function openRequest(
    can: { tonight: boolean; manage: boolean },
    email: string | null,
    onDecline = vi.fn(),
  ) {
    const roleFrame = { ...frame, can: canOf(can) }
    const base = detail([])
    vi.mocked(reservationDetailAction).mockResolvedValue({
      ok: true,
      frame: roleFrame,
      detail: { ...base, row: { ...base.row, status: 'requested' }, email, mine: false },
    })
    renderWithIntl(
      <ReservationSheet
        frame={roleFrame}
        reservationId="rv_one"
        writable
        busy={false}
        onEdit={vi.fn()}
        onCopy={vi.fn()}
        onNoShow={vi.fn()}
        onPutBack={vi.fn()}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        onDecline={onDecline}
        onDelete={vi.fn()}
        onArrive={null}
        onGuests={null}
        onFree={null}
        onChangeTables={vi.fn()}
        onPayRule={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    await waitFor(() => expect(screen.getByText('Requested')).toBeTruthy())
  }

  it('offers Confirm first and Decline beside it, and neither Cancel nor Change tables', async () => {
    await openRequest({ tonight: true, manage: false }, 'ivanova@example.com')
    const confirm = screen.getByTestId('rv-sheet-confirm')
    expect(confirm.textContent).toBe('Confirm')
    expect(screen.getByTestId('rv-sheet-decline').textContent).toBe('Decline')
    // Confirm is the one filled button: Edit steps back beside it.
    expect(confirm.compareDocumentPosition(screen.getByTestId('rv-edit'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
    expect(screen.queryByTestId('rv-cancel')).toBeNull()
    expect(screen.queryByTestId('rv-sheet-change-tables')).toBeNull()
    expect(screen.queryByTestId('rv-answer-who')).toBeNull()
  })

  it('asks once before declining, naming the guest and the email he gets', async () => {
    const onDecline = vi.fn()
    await openRequest({ tonight: true, manage: false }, 'ivanova@example.com', onDecline)
    const user = userEvent.setup()
    await user.click(screen.getByTestId('rv-sheet-decline'))
    const dialog = await screen.findByTestId('rv-decline-dialog')
    expect(dialog.textContent).toContain('Decline Ivanova’s request?')
    expect(dialog.textContent).toContain(
      'Ivanova gets an email that the request could not be taken.',
    )
    expect(screen.getByTestId('rv-decline-dialog-keep').textContent).toBe('Keep the request')
    await user.click(screen.getByTestId('rv-decline-dialog-do'))
    expect(onDecline).toHaveBeenCalledWith('rv_one', 'Ivanova', expect.any(Function))
  })

  it('does not promise an email to a guest who left none', async () => {
    await openRequest({ tonight: true, manage: false }, null)
    await userEvent.setup().click(screen.getByTestId('rv-sheet-decline'))
    const dialog = await screen.findByTestId('rv-decline-dialog')
    expect(dialog.textContent).not.toContain('gets an email')
  })

  it('tells a role that may not answer who may, with no buttons', async () => {
    await openRequest({ tonight: false, manage: false }, null)
    expect(screen.queryByTestId('rv-sheet-confirm')).toBeNull()
    expect(screen.queryByTestId('rv-sheet-decline')).toBeNull()
    expect(screen.getByTestId('rv-answer-who').textContent).toContain('confirms or declines')
  })
})

describe('the sheet, on a booking with money (#584)', () => {
  const PAID = {
    amountMinor: 3000,
    currency: 'EUR',
    method: 'cash',
    returned: 'none',
    refundedMinor: 0,
    refundHeldMinor: 0,
    refundNotKnownMinor: 0,
    taking: false,
    dispute: null,
  } as const satisfies NonNullable<RvDetailView['money']>

  type OnCancel = ComponentProps<typeof ReservationSheet>['onCancel']

  async function openPaid(
    money: NonNullable<RvDetailView['money']> | null,
    over: {
      payRule?: boolean
      onCancel?: OnCancel
      /** The booking's own read where the case needs more than its money. */
      detail?: (base: RvDetailView) => RvDetailView
      /** What shows once the sheet is read; Edit where the booking is still ahead. */
      ready?: string
      locale?: 'en' | 'bg'
    } = {},
  ) {
    const roleFrame = {
      ...frame,
      can: canOf({ tonight: true, manage: true, payRule: over.payRule ?? true }),
    }
    const base = { ...detail([]), money }
    vi.mocked(reservationDetailAction).mockResolvedValue({
      ok: true,
      frame: roleFrame,
      detail: over.detail === undefined ? base : over.detail(base),
    })
    renderWithIntl(
      <ReservationSheet
        frame={roleFrame}
        reservationId="rv_one"
        writable
        busy={false}
        onEdit={vi.fn()}
        onCopy={vi.fn()}
        onNoShow={vi.fn()}
        onPutBack={vi.fn()}
        onCancel={over.onCancel ?? vi.fn()}
        onConfirm={vi.fn()}
        onDecline={vi.fn()}
        onDelete={vi.fn()}
        onArrive={null}
        onGuests={null}
        onFree={null}
        onChangeTables={null}
        onPayRule={vi.fn()}
        onRecordMoney={vi.fn()}
        onClose={vi.fn()}
      />,
      { locale: over.locale ?? 'en' },
    )
    await waitFor(() => expect(screen.getByTestId(over.ready ?? 'rv-edit')).toBeTruthy())
  }

  /** A booking whose prepayment is still wanted: its card hold ran out (#583). */
  const lapsed =
    (status: RvDetailView['row']['status'], record: boolean) =>
    (base: RvDetailView): RvDetailView => ({
      ...base,
      row: { ...base.row, status, prepayment: 'lapsed' },
      prepayment: {
        state: 'lapsed',
        life: 'lapsed',
        withPayment: true,
        amountMinor: 2000,
        heldMinor: 2000,
        currency: 'EUR',
        closableAt: null,
      },
      prepaymentOffers: { ...base.prepaymentOffers, record },
    })

  it('offers Record money on a closed booking whose prepayment is still pending (#669)', async () => {
    await openPaid(null, { detail: lapsed('no_show', true), ready: 'rv-money' })
    expect(screen.getByTestId('rv-money-none')).toBeTruthy()
    expect(screen.getByTestId('rv-money-record').textContent).toBe('Record money…')
  })

  /** A booking whose prepayment nobody knows the outcome of (D214). */
  const unknown = (base: RvDetailView): RvDetailView => ({
    ...base,
    prepayment: {
      state: 'unresolved',
      life: 'unknown',
      withPayment: true,
      amountMinor: 2000,
      heldMinor: 2000,
      currency: 'EUR',
      closableAt: null,
    },
    prepaymentOffers: { ...base.prepaymentOffers, record: true },
  })

  it('points a person who may record money at Record money, when nobody knows if it was taken', async () => {
    await openPaid(null, { detail: unknown, ready: 'rv-prepay' })
    expect(screen.getByTestId('rv-prepay-unknown-do').textContent).toContain('Record money…')
    expect(screen.getByTestId('rv-money-record')).toBeTruthy()
  })

  it('names Record money to nobody who is not offered it', async () => {
    await openPaid(null, { detail: unknown, payRule: false, ready: 'rv-prepay' })
    expect(screen.queryByTestId('rv-prepay-unknown-do')).toBeNull()
    expect(screen.queryByTestId('rv-money-record')).toBeNull()
  })

  it('leaves the money still wanted to Paid in cash while the party is to come', async () => {
    await openPaid(null, { detail: lapsed('reserved', false), ready: 'rv-prepay' })
    expect(screen.queryByTestId('rv-money')).toBeNull()
    expect(screen.queryByTestId('rv-money-record')).toBeNull()
  })

  it('reads the amount, how it came and whether it was given back', async () => {
    await openPaid({ ...PAID, returned: 'given_back' })
    expect(screen.getByTestId('rv-money-line').textContent).toMatch(/30.*Cash.*Given back/)
    expect(screen.getByTestId('rv-money-record').textContent).toBe('Record money…')
  })

  // A refund the provider holds (#1398): the money is on its way back, not back.
  describe('with a refund the provider holds', () => {
    const online = { ...PAID, method: 'online', amountMinor: 5000 } as const
    const lineOf = () => screen.getByTestId('rv-money-line').textContent ?? ''

    it.each([
      ['en', 'Being given back', 'Given back'],
      ['bg', 'Връща се', 'Върнато'],
    ] as const)(
      'says all of it is being given back, whatever was recorded (%s)',
      async (locale, said, never) => {
        for (const returned of ['none', 'to_give_back', 'given_back', 'kept'] as const) {
          await openPaid(
            { ...online, returned, refundedMinor: 5000, refundHeldMinor: 5000 },
            { locale },
          )
          expect(lineOf(), returned).toContain(said)
          expect(lineOf(), returned).not.toContain(never)
          cleanup()
        }
      },
    )

    it.each([
      ['en', '€20.00 of €50.00 being given back'],
      ['bg', 'връщат се 20,00\u00a0€ от 50,00\u00a0€'],
    ] as const)('says a part is being given back (%s)', async (locale, said) => {
      await openPaid({ ...online, refundedMinor: 2000, refundHeldMinor: 2000 }, { locale })
      expect(lineOf()).toContain(said)
    })

    it.each([
      ['en', '€20.00 of €50.00 given back · €10.00 of €50.00 being given back'],
      ['bg', 'върнати 20,00\u00a0€ от 50,00\u00a0€ · връщат се 10,00\u00a0€ от 50,00\u00a0€'],
    ] as const)(
      'says what went back, then what is still on its way, with one made and another held (#1412, %s)',
      async (locale, said) => {
        await openPaid({ ...online, refundedMinor: 3000, refundHeldMinor: 1000 }, { locale })
        expect(lineOf()).toContain(said)
      },
    )

    it('says both parts where together they are all of it, and never that all went back (#1412)', async () => {
      await openPaid({
        ...online,
        returned: 'given_back',
        refundedMinor: 5000,
        refundHeldMinor: 3000,
      })
      expect(lineOf()).toContain('€20.00 of €50.00 given back · €30.00 of €50.00 being given back')
      expect(lineOf()).not.toMatch(/Given back|Being given back/)
    })

    it('never says that money nobody knows the end of is being given back (#1412)', async () => {
      await openPaid({
        ...online,
        refundedMinor: 3000,
        refundHeldMinor: 1000,
        refundNotKnownMinor: 1000,
      })
      expect(lineOf()).toContain('€20.00 of €50.00 given back')
      expect(lineOf()).not.toContain('being given back')
      cleanup()
      await openPaid({
        ...online,
        returned: 'to_give_back',
        refundedMinor: 5000,
        refundHeldMinor: 5000,
        refundNotKnownMinor: 5000,
      })
      expect(lineOf()).not.toMatch(/given back/i)
      expect(screen.queryByTestId('rv-money-to-give-back')).toBeNull()
    })
  })

  it('shows a role that may not change it the line only', async () => {
    await openPaid({ ...PAID, returned: 'kept' }, { payRule: false })
    expect(screen.getByTestId('rv-money-line').textContent).toContain('Kept by the club')
    expect(screen.queryByTestId('rv-money-record')).toBeNull()
    expect(screen.getByTestId('rv-money-cant')).toBeTruthy()
  })

  it('asks what happens to the money inside Cancel, and will not cancel without an answer', async () => {
    const onCancel = vi.fn<OnCancel>()
    await openPaid(PAID, { onCancel })
    const user = userEvent.setup()
    await user.click(screen.getByTestId('rv-cancel'))
    const dialog = await screen.findByTestId('rv-cancel-dialog')
    expect(dialog.textContent).toContain('What happens to the')
    // Do is never disabled: pressed without an answer, the question says so and nothing is sent.
    await user.click(screen.getByTestId('rv-cancel-dialog-do'))
    expect(onCancel).not.toHaveBeenCalled()
    expect(await screen.findByText('Choose what happens to the money.')).toBeTruthy()
    await user.click(screen.getByTestId('rv-money-answer-to_give_back'))
    await user.click(screen.getByTestId('rv-cancel-dialog-do'))
    expect(onCancel).toHaveBeenCalledWith(
      'rv_one',
      'Ivanova',
      expect.any(Function),
      'to_give_back',
      expect.any(Function),
    )
  })

  it('does not ask once the money is answered for', async () => {
    const onCancel = vi.fn<OnCancel>()
    await openPaid({ ...PAID, returned: 'kept' }, { onCancel })
    const user = userEvent.setup()
    await user.click(screen.getByTestId('rv-cancel'))
    await screen.findByTestId('rv-cancel-dialog')
    expect(screen.queryByTestId('rv-money-question')).toBeNull()
    await user.click(screen.getByTestId('rv-cancel-dialog-do'))
    expect(onCancel).toHaveBeenCalledWith(
      'rv_one',
      'Ivanova',
      expect.any(Function),
      undefined,
      expect.any(Function),
    )
  })

  it('shows a part refund on the line, and asks about what is still held', async () => {
    const online = { ...PAID, amountMinor: 5000, method: 'online', refundedMinor: 2000 } as const
    await openPaid(online)
    expect(screen.getByTestId('rv-money-line').textContent).toMatch(
      /50\.00.*Online.*20\.00 of .*50\.00 given back/,
    )
    const user = userEvent.setup()
    await user.click(screen.getByTestId('rv-cancel'))
    expect((await screen.findByTestId('rv-money-question')).textContent).toMatch(/30\.00/)
  })

  it('shows a card dispute on money taken online with where and by when to answer it (#656)', async () => {
    const online = { ...PAID, method: 'online' } as const
    await openPaid({
      ...online,
      dispute: { state: 'open', provider: 'Stripe', due: { date: '2026-12-19', time: '10:00' } },
    })
    expect(screen.getByTestId('rv-money-dispute').textContent).toBe(
      'Card dispute: answer in Stripe by 19 December',
    )
    // The record itself is as it was: the line still reads the money.
    expect(screen.getByTestId('rv-money-line').textContent).toMatch(/30.*Online/)
  })

  it('words a dispute with no answer-by date, and one won or lost (#656)', async () => {
    const online = { ...PAID, method: 'online' } as const
    const cases = [
      [
        { state: 'open', provider: null, due: null },
        'Card dispute: answer in the payment provider',
      ],
      [{ state: 'won', provider: 'Stripe', due: null }, 'Dispute won: the club keeps the money.'],
      [
        { state: 'lost', provider: 'Stripe', due: null },
        'Dispute lost: the money went back to the guest’s bank. Ask your accountant whether a storno is needed.',
      ],
    ] as const
    for (const [dispute, text] of cases) {
      cleanup()
      await openPaid({ ...online, dispute })
      expect(screen.getByTestId('rv-money-dispute').textContent).toBe(text)
    }
  })

  it('asks about a prepayment being taken, and shows it with no Record button', async () => {
    await openPaid({ ...PAID, method: 'online', taking: true })
    expect(screen.getByTestId('rv-money-line').textContent).toMatch(/30.*Online.*Being taken/)
    const user = userEvent.setup()
    await user.click(screen.getByTestId('rv-cancel'))
    expect(await screen.findByTestId('rv-money-question')).toBeTruthy()
  })

  it('reads the sheet again when a cancel is refused for money that came on meanwhile', async () => {
    // The sheet was read before Confirm made the prepayment due: no question at first.
    const onCancel = vi.fn<OnCancel>((_id, _party, _done, _money, onAsked) => onAsked?.())
    await openPaid(null, { onCancel })
    const user = userEvent.setup()
    await user.click(screen.getByTestId('rv-cancel'))
    await screen.findByTestId('rv-cancel-dialog')
    expect(screen.queryByTestId('rv-money-question')).toBeNull()
    // The read after the refusal finds the money: the question shows, unanswered.
    vi.mocked(reservationDetailAction).mockResolvedValue({
      ok: true,
      frame: { ...frame, can: canOf({ tonight: true, manage: true, payRule: true }) },
      detail: { ...detail([]), money: { ...PAID, method: 'online', taking: true } },
    })
    await user.click(screen.getByTestId('rv-cancel-dialog-do'))
    expect(await screen.findByTestId('rv-money-question')).toBeTruthy()
    expect(screen.getByText('Choose what happens to the money.')).toBeTruthy()
    expect(screen.getByTestId('rv-cancel-dialog')).toBeTruthy()
  })
})

describe('the sheet, when the read gives no reservation (#1257)', () => {
  type Answer = Awaited<ReturnType<typeof reservationDetailAction>>

  // Every answer is a new object, as a server action's is once it has crossed to the browser.
  const good =
    (history = [line(1, true, 'Maria')]) =>
    () =>
      Promise.resolve<Answer>({ ok: true, frame, detail: detail(history) })
  const refused = () => Promise.resolve({ ok: false } as Answer)
  const gone = () => Promise.resolve<Answer>({ ok: true, frame, detail: null })
  const broke = () => Promise.resolve({ ok: false, error: 'failed' } as Answer)
  const offline = () => Promise.reject(new Error('no connection'))

  /** What every read from now on answers, the polls included. */
  let answers: () => Promise<Answer>
  const reads = () => vi.mocked(reservationDetailAction).mock.calls.length

  /** At least two more reads have come back and been drawn. */
  async function polled() {
    const before = reads()
    await waitFor(() => expect(reads()).toBeGreaterThanOrEqual(before + 3))
  }

  function open(first: () => Promise<Answer>) {
    answers = first
    vi.mocked(reservationDetailAction).mockImplementation(() => answers())
    renderWithIntl(
      <ReservationSheet
        frame={frame}
        reservationId="rv_one"
        writable
        busy={false}
        onEdit={vi.fn()}
        onCopy={vi.fn()}
        onNoShow={vi.fn()}
        onPutBack={vi.fn()}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        onDecline={vi.fn()}
        onDelete={vi.fn()}
        onArrive={null}
        onGuests={null}
        onFree={null}
        onChangeTables={null}
        onPayRule={vi.fn()}
        onClose={vi.fn()}
      />,
    )
  }

  const sheet = () => screen.getByTestId('rv-sheet')
  const heading = (name: string) => within(sheet()).getByRole('heading', { name })

  function expectNotGiven() {
    expect(heading("This can't be opened")).toBeTruthy()
    expect(within(sheet()).getByRole('alert').textContent).toBe(
      "It's no longer here, or this account has no access to it. Ask someone who can see it.",
    )
    expect(sheet().getAttribute('aria-busy')).toBe('false')
    expect(within(sheet()).queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(within(sheet()).queryByTestId('rv-sheet-body')).toBeNull()
    expect(within(sheet()).queryByTestId('rv-edit')).toBeNull()
  }

  it.each([
    ['the role may not open it', refused],
    ['it is not there', gone],
  ])('says it cannot be opened, with nothing to try again: %s', async (_why, given) => {
    open(given)
    expect(heading('Loading…')).toBeTruthy()
    expect(sheet().getAttribute('aria-busy')).toBe('true')
    await screen.findByRole('heading', { name: "This can't be opened" })
    expectNotGiven()
    await polled()
    expectNotGiven()
  })

  it.each([
    ['refused', refused],
    ['not there', gone],
  ])('says the same in place of a reservation on screen: %s', async (_why, given) => {
    open(good())
    await screen.findByTestId('rv-sheet-body')
    answers = given
    await screen.findByRole('alert')
    expectNotGiven()
  })

  it.each([
    ['the server broke', broke],
    ['no connection', offline],
  ])('says it could not load, with Try again: %s', async (_why, given) => {
    open(given)
    await screen.findByTestId('read-failed')
    expect(heading("Couldn't load this")).toBeTruthy()
    expect(sheet().getAttribute('aria-busy')).toBe('false')
    expect(screen.queryByText("This can't be opened")).toBeNull()

    // A poll that reads again does not turn the sheet back to "Loading…".
    let give: (answer: Answer) => void = () => {}
    const held = new Promise<Answer>((resolve) => (give = resolve))
    answers = () => held
    await polled()
    expect(heading("Couldn't load this")).toBeTruthy()

    // The tap does: the sheet is loading again, and busy.
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(heading('Loading…')).toBeTruthy()
    expect(sheet().getAttribute('aria-busy')).toBe('true')
    give({ ok: true, frame, detail: detail([]) })
    await screen.findByTestId('rv-sheet-body')
    expect(sheet().getAttribute('aria-busy')).toBe('false')
  })

  it('shows the reservation on the next good read, without a tap', async () => {
    open(broke)
    await screen.findByTestId('read-failed')
    answers = good()
    await screen.findByTestId('rv-sheet-body')
    expect(heading('Ivanova')).toBeTruthy()
    expect(screen.queryByTestId('rv-stale')).toBeNull()
  })

  it.each([
    ['the server broke', broke],
    ['no connection', offline],
  ])('keeps the reservation on screen: %s', async (_why, given) => {
    open(good())
    await screen.findByTestId('rv-sheet-body')
    answers = given
    await polled()
    expect(heading('Ivanova')).toBeTruthy()
    expect(screen.getByTestId('rv-sheet-body')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(sheet().getAttribute('aria-busy')).toBe('false')
  })

  it('still names only somebody else’s change after a broken read', async () => {
    open(good())
    await screen.findByTestId('rv-sheet-body')
    answers = broke
    await polled()
    answers = good([line(1, true, 'Maria'), line(2, true, 'Maria')])
    await polled()
    expect(screen.queryByTestId('rv-stale')).toBeNull()
    answers = broke
    await polled()
    answers = good([line(1, true, 'Maria'), line(2, true, 'Maria'), line(3, false, 'Petar')])
    await waitFor(() => expect(screen.getByTestId('rv-stale').textContent).toContain('Petar'))
  })
})

describe('the history of a prepayment (#1290)', () => {
  it('says why it ended under its line, and that Restro could not finish it', async () => {
    await openAndChange({
      ...line(2, true, 'Maria'),
      kind: 'reservation.prepayment',
      toState: 'released',
      provider: 'Stripe',
      because: { key: 'pw_access_removed', who: 'provider', provider: 'Stripe' },
    })
    expect((await screen.findByTestId('rv-history-why')).textContent).toBe(
      "Why (Stripe): Restro's access was removed",
    )
    cleanup()
    vi.mocked(reservationDetailAction).mockReset()
    await openAndChange({
      ...line(2, true, 'Maria'),
      kind: 'payment.not_ended',
      toState: 'held',
      provider: 'Stripe',
      notEnded: 'pn_account_unrecorded',
    })
    expect(
      await screen.findByText(
        /Prepayment: Restro couldn't close it by itself: no record of which account at Stripe/,
      ),
    ).toBeTruthy()
    expect(screen.queryByTestId('rv-history-why')).toBeNull()
  })
})
