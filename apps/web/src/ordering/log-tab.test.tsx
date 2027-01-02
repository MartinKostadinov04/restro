// @vitest-environment jsdom
// The Log's chain (#1290) on the screen: a stop says how many payments it ended and unfolds them,
// an ended payment says why and leads back, and the line it leads to is brought into sight with
// the keyboard on it. The words are `log-sentence.test.ts`'s.
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Frame, LogLineView, LogView } from '@/server/tonight/night-view'
import { canOf } from '@/service/tonight-asks'
import { renderWithIntl } from '@/test-utils'

import en from '../../messages/en.json'
import { LogTab } from './log-tab'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/venues/vn_1/tonight',
  useSearchParams: () => new URLSearchParams('view=log'),
  unstable_rethrow: vi.fn(),
}))
const actions = vi.hoisted(() => ({ log: vi.fn(), ended: vi.fn(), detail: vi.fn() }))
vi.mock('@/server/tonight/night-actions', () => ({
  logAction: actions.log,
  logEndedAction: actions.ended,
}))
vi.mock('./payment-sheet', () => ({
  PaymentSheet: ({ paymentId }: { paymentId: string }) => <div>sheet of {paymentId}</div>,
}))
vi.mock('./sent-sheet', () => ({ SentOrderSheet: () => null }))
vi.mock('./log-export', () => ({ LogExport: () => null }))

const DAY = '2026-10-26'
const line = (fields: Partial<LogLineView>): LogLineView => ({
  seq: 1,
  time: '23:10',
  kind: 'sitting.opened',
  table: null,
  numbered: true,
  sentOrderId: null,
  reference: null,
  state: null,
  reason: null,
  answer: null,
  by: { who: { kind: 'restro' }, telegram: false },
  scope: null,
  cause: null,
  alertTitle: null,
  guard: null,
  setting: [],
  subject: null,
  heldCount: null,
  codeCount: null,
  amountMinor: null,
  paymentState: null,
  paymentReason: null,
  accessRefused: false,
  paymentAnswer: null,
  provider: null,
  disputeState: null,
  refundFailed: false,
  stornoUndone: false,
  refundSeenUndone: false,
  paymentId: null,
  sentOrdersOfDay: null,
  openBills: null,
  endedEarly: false,
  outsideHours: false,
  reservationStatus: null,
  songStatus: null,
  songGreeting: null,
  songReason: null,
  callKinds: [],
  callUndone: false,
  ...fields,
})
const cause = (ended: NonNullable<LogLineView['stop']>['ended'], seq = 5): LogLineView =>
  line({
    seq,
    time: '23:05',
    kind: 'payment_account.removed',
    accountRemoved: { closed: false, earlier: false },
    provider: 'Stripe',
    stop: { kind: 'access_removed', payingPaused: false, ended },
  })
const payment = (id: string, seq: number, over: Partial<LogLineView> = {}): LogLineView =>
  line({
    seq,
    kind: 'payment.state',
    table: '7',
    paymentId: id,
    paymentState: 'not_charged',
    ...over,
  })
const why = (day = DAY) => ({
  seq: 5,
  kind: 'access_removed' as const,
  provider: 'Stripe',
  day,
  when: '23:05',
})

const frame = {
  venueId: 'vn_1',
  source: 'barsy',
  currency: 'EUR',
  device: false,
  asks: false,
  can: canOf(['payments.see']),
  canConnect: false,
  canExport: false,
  canDownload: false,
  timezone: 'Europe/Sofia',
  today: '2026-10-28',
  dayEndsAt: '07:00',
  now: '2026-10-28T12:00:00.000Z',
} as unknown as Frame
const view = (rows: readonly LogLineView[]): LogView => ({
  day: DAY,
  today: false,
  rows,
  hasMore: false,
  days: [DAY],
})
const draw = (rows: readonly LogLineView[], entry: number | null = null) =>
  renderWithIntl(<LogTab initial={view(rows)} frame={frame} mark={null} entry={entry} />)
const rowOf = (seq: number) => document.getElementById(`log-${seq}`) as HTMLElement

beforeEach(() => {
  for (const each of Object.values(actions)) each.mockReset()
  Element.prototype.scrollIntoView = vi.fn()
})

describe('a stop in the Log', () => {
  it('unfolds the payments it ended, by keyboard, and opens one', async () => {
    actions.ended.mockResolvedValue({
      ok: true,
      rows: [payment('py_2', 9, { date: '27 October' }), payment('py_1', 8)],
    })
    draw([cause({ total: 2, notCharged: 2, unknown: 0, charged: 0 })])
    const row = within(rowOf(5))
    expect(row.getByText(/2 payments were closed by Restro/)).toBeTruthy()
    expect(row.getByText('not charged: 2')).toBeTruthy()
    expect(row.queryByTestId('log-ended-list')).toBeNull()

    const user = userEvent.setup()
    const toggle = row.getByRole('button', { name: 'Show the steps' })
    toggle.focus()
    await user.keyboard('{Enter}')
    const lines = await row.findAllByTestId('log-ended-line')
    expect(lines).toHaveLength(2)
    expect(actions.ended).toHaveBeenCalledWith({ venueId: 'vn_1', seq: 5 })
    expect(lines[0]?.textContent).toContain('27 October')
    // The count stays on the line while its payments show.
    expect(row.getByText(/2 payments were closed by Restro/)).toBeTruthy()
    within(lines[1] as HTMLElement)
      .getByRole('button')
      .focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByText('sheet of py_1')).toBeTruthy()
  })

  it('that ended none has no count and nothing to unfold', () => {
    draw([cause(null)])
    expect(screen.queryByTestId('log-stop-ended')).toBeNull()
    expect(screen.queryByTestId('log-steps-toggle')).toBeNull()
  })

  it('says when its payments did not load, and tries again', async () => {
    actions.ended.mockRejectedValueOnce(new Error('offline'))
    actions.ended.mockResolvedValue({ ok: true, rows: [payment('py_1', 8)] })
    draw([cause({ total: 1, notCharged: 1, unknown: 0, charged: 0 })])
    const user = userEvent.setup()
    await user.click(screen.getByTestId('log-steps-toggle'))
    await user.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await screen.findAllByTestId('log-ended-line')).toHaveLength(1)
  })

  /** One payment a stop ended with no word on its money, before and after the word came. */
  const unsure = [cause({ total: 1, notCharged: 0, unknown: 1, charged: 0 })]
  const known = [cause({ total: 1, notCharged: 0, unknown: 0, charged: 1 })]
  const table = (name: string) => ({ ok: true, rows: [payment('py_1', 8, { table: name })] })
  /** A new read of the Log, as when anything moved: here by typing in the search. */
  const readAgain = async (rows: readonly LogLineView[]) => {
    actions.log.mockResolvedValue({ ok: true, log: view(rows) })
    await userEvent.setup().type(screen.getByLabelText(en.tonight.lg_search), 'a')
  }

  it('reads its payments again when one moves to another part, the total as before', async () => {
    actions.ended.mockResolvedValueOnce(table('7')).mockResolvedValueOnce(table('8'))
    draw(unsure)
    await userEvent.setup().click(screen.getByTestId('log-steps-toggle'))
    expect((await screen.findByTestId('log-ended-line')).textContent).toContain('Table 7')
    await readAgain(known)
    expect(await screen.findByText('charged after all: 1')).toBeTruthy()
    await waitFor(() =>
      expect(screen.getByTestId('log-ended-line').textContent).toContain('Table 8'),
    )
    expect(actions.ended).toHaveBeenCalledTimes(2)
  })

  it('never puts an older answer in place of a newer one', async () => {
    let older: (result: unknown) => void = () => {}
    actions.ended
      .mockReturnValueOnce(
        new Promise((resolve) => {
          older = resolve
        }),
      )
      .mockResolvedValueOnce(table('8'))
    draw(unsure)
    await userEvent.setup().click(screen.getByTestId('log-steps-toggle'))
    await readAgain(known)
    expect((await screen.findByTestId('log-ended-line')).textContent).toContain('Table 8')
    await act(async () => older(table('7')))
    expect(screen.getByTestId('log-ended-line').textContent).toContain('Table 8')
  })
})

describe('why a payment ended', () => {
  it('leads to its stop on the same night: in sight, unfolded, with the keyboard on it', async () => {
    const rows = [
      payment('py_1', 8, { why: why() }),
      cause({ total: 1, notCharged: 1, unknown: 0, charged: 0 }),
    ]
    actions.log.mockResolvedValue({ ok: true, log: view(rows) })
    actions.ended.mockResolvedValue({ ok: true, rows: [payment('py_1', 8)] })
    draw(rows)
    const link = screen.getByRole('link', { name: "Why: Restro's access was removed, 23:05" })
    link.focus()
    await userEvent.setup().keyboard('{Enter}')
    await waitFor(() => expect(document.activeElement).toBe(rowOf(5)))
    expect(await within(rowOf(5)).findAllByTestId('log-ended-line')).toHaveLength(1)
    // The list reads down to it, however far back it is.
    await waitFor(() =>
      expect(actions.log).toHaveBeenCalledWith(expect.objectContaining({ day: DAY, reach: 5 })),
    )
  })

  it('clears the search and the Kind that would hide its stop', async () => {
    const ending = payment('py_1', 8, { why: why() })
    const stop = cause({ total: 1, notCharged: 1, unknown: 0, charged: 0 })
    // The stop is found only where nothing narrows the list.
    actions.log.mockImplementation(async (input: { search: string; group?: string }) => ({
      ok: true,
      log: view(input.search === '' && input.group === undefined ? [ending, stop] : [ending]),
    }))
    actions.ended.mockResolvedValue({ ok: true, rows: [payment('py_1', 8)] })
    draw([ending])
    const user = userEvent.setup()
    const search = screen.getByLabelText(en.tonight.lg_search)
    await user.type(search, '7')
    await user.click(screen.getByTestId('kind-button'))
    await user.click(await screen.findByTestId('kind-money'))
    await waitFor(() =>
      expect(actions.log).toHaveBeenLastCalledWith(
        expect.objectContaining({ search: '7', group: 'money' }),
      ),
    )
    await user.click(screen.getByTestId('log-why'))
    await waitFor(() => expect(document.activeElement).toBe(rowOf(5)))
    expect((search as HTMLInputElement).value).toBe('')
    expect(actions.log).toHaveBeenLastCalledWith(expect.objectContaining({ search: '', reach: 5 }))
    expect(actions.log.mock.lastCall?.[0]).not.toHaveProperty('group')
  })

  it("leads to the stop's own night when that is another", () => {
    draw([payment('py_1', 8, { why: why('2026-10-25') })])
    expect(screen.getByTestId('log-why').getAttribute('href')).toBe(
      '/venues/vn_1/tonight?view=log&day=2026-10-25&entry=5',
    )
  })

  it('opens the page on the line its address names', async () => {
    actions.ended.mockResolvedValue({ ok: true, rows: [payment('py_1', 8)] })
    draw([payment('py_1', 8), cause({ total: 1, notCharged: 1, unknown: 0, charged: 0 })], 5)
    await waitFor(() => expect(document.activeElement).toBe(rowOf(5)))
    expect(await within(rowOf(5)).findAllByTestId('log-ended-line')).toHaveLength(1)
  })

  it('is on every step that says one, and on none that does not', async () => {
    draw([
      payment('py_1', 9, { paymentState: 'charged' }),
      payment('py_1', 8, { why: why() }),
      payment('py_2', 7),
    ])
    expect(screen.queryByTestId('log-why')).toBeNull()
    await userEvent.setup().click(screen.getByTestId('log-steps-toggle'))
    expect(within(screen.getByTestId('log-step')).getByTestId('log-why')).toBeTruthy()
  })
})

describe('how a payment ended, on its line (#1290)', () => {
  it('is said under the sentence, as text and no link', () => {
    draw([
      payment('py_1', 4, {
        paymentState: 'released',
        because: { key: 'pw_restro_paused', who: 'restro', provider: 'Stripe' },
        parts: [{ amountMinor: 1200, state: 'captured', refundFailed: true }],
      }),
      payment('py_2', 3, { paymentState: 'captured' }),
    ])
    const ending = within(rowOf(4)).getByTestId('log-ending')
    expect(ending.textContent).toContain('Why (Restro): Restro paused card payments')
    expect(ending.textContent).toContain("charged, the refund didn't go through")
    expect(ending.querySelector('a, button')).toBeNull()
    expect(within(rowOf(3)).queryByTestId('log-ending')).toBeNull()
  })

  it('is a line of its own for a payment that is stuck, and no line where it has no word', () => {
    const paidFor = { of: 'table', song: null, paymentNumber: 'AB3CD' } as const
    draw([
      payment('py_1', 4, {
        kind: 'payment.team_told',
        paidFor,
        stuck: { kind: 'not_moving', state: 'held' },
      }),
      payment('py_2', 3, {
        kind: 'payment.team_told',
        paidFor,
        stuck: { kind: 'not_moving', state: 'a_new_state' },
      }),
    ])
    expect(rowOf(4).textContent).toContain("last state “on hold”. Restro's team was told")
    expect(rowOf(3)).toBeNull()
  })
})
