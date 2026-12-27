// @vitest-environment jsdom

// A group payment of the table, "Split the amount" (#544, D160 §3): the button beside Pay starts a
// share of the ticked lines, and from then on every phone of the table sees the same screen — what
// is held of the shared amount, what is left, how long it has, the QR code and the link for the
// others, and this phone's own part. The contract is the shell's: each state of the share and of
// this phone's part draws exactly one screen (`shareScenarios`), the card form is the page's slot,
// and nothing reads as paid before the server says `captured` (D72).

import { stringsFor } from '@restro/shell'
import { shareHold, shareScenarios, shareView } from '@restro/shell/testing'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  drawFace,
  type FakeHost,
  fakeHost,
  orderingView,
  payingOf,
  resetPage,
  SHARE_INVITE,
  tableBillOf,
  tableLine,
} from './test-kit'

vi.setConfig({ testTimeout: 15_000 })

beforeEach(resetPage)
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  document.body.style.overflow = ''
})

const enWords = stringsFor('en_US').services
const bgWords = stringsFor('bg_BG').services
const bg = bgWords.paying

/** A table where paying is on, the POS closes one bill with several cards, and tips are recorded. */
const base = () => ({
  tableBill: tableBillOf(),
  paying: payingOf(),
  ordering: { state: 'on' as const, tips: true, sharing: true },
})

/** Opens the pay sheet; with a share on the host, that is the share's own screen. */
function openPay(host: FakeHost, locale: 'en_US' | 'bg_BG' = 'en_US') {
  const page = drawFace(host, orderingView(locale))
  const title = (locale === 'bg_BG' ? bgWords : enWords).payTitle
  fireEvent.click(screen.getByRole('button', { name: title }))
  return { page, sheet: screen.getByRole('dialog', { name: title }) }
}

const screenOf = (sheet: HTMLElement) =>
  sheet.querySelector('[data-share-screen]')?.getAttribute('data-share-screen') ?? null

describe('starting a share', () => {
  it('offers "Split the amount" beside Pay once lines are ticked, and sends the lines as seen', async () => {
    const host = fakeHost({ ...base(), tableBill: tableBillOf([tableLine(1, 'Gin', 2450)]) })
    const { sheet } = openPay(host)
    const split = within(sheet).getByRole('button', { name: 'Split the amount' })
    expect(split.hasAttribute('disabled')).toBe(true)
    fireEvent.click(within(sheet).getByRole('checkbox'))
    expect(split.hasAttribute('disabled')).toBe(false)
    fireEvent.click(split)
    await waitFor(() => expect(host.of('share.start')).toHaveLength(1))
    const started = host.of('share.start')
    const lineId = `bn_${String(1).padStart(22, '0')}`
    expect(started[0]?.command.pick).toEqual({
      kind: 'lines',
      lines: [{ lineId, quantity: '1' }],
    })
    // Each line as this phone saw it travels with it, as a Pay's does (D111).
    expect(started[0]?.command.seen).toEqual([{ lineId, quantity: '1', amountMinor: 2450 }])
  })

  it('offers nothing to split where the POS cannot close one bill with several cards (D160 2.8)', () => {
    const { sheet } = openPay(fakeHost({ ...base(), ordering: { state: 'on', tips: true } }))
    expect(within(sheet).queryByRole('button', { name: 'Split the amount' })).toBeNull()
    expect(sheet.querySelector('[data-slot="pay.share"]')).toBeNull()
  })

  it('points a guest leaving early at their own items while the whole bill is picked (#1196)', () => {
    const twoLines = () => tableBillOf([tableLine(1, 'Gin', 2450), tableLine(2, 'Tonic', 450)])
    const hint = (sheet: HTMLElement) =>
      sheet.querySelector('[data-slot="pay.leaving_early"]')?.textContent ?? null
    const { sheet } = openPay(fakeHost({ ...base(), tableBill: twoLines() }))
    // Nothing ticked, then one of two lines: the guest is already picking their own items.
    expect(hint(sheet)).toBeNull()
    fireEvent.click(within(sheet).getAllByRole('checkbox')[0] as HTMLElement)
    expect(hint(sheet)).toBeNull()
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    expect(hint(sheet)).toBe(enWords.paying.share.leavingEarly)
    expect(hint(sheet)).toBe('Leaving before the others? Tick your items and pay them now.')
    cleanup()

    const inBg = openPay(fakeHost({ ...base(), tableBill: twoLines() }), 'bg_BG')
    fireEvent.click(within(inBg.sheet).getByRole('button', { name: bg.wholeBill }))
    expect(hint(inBg.sheet)).toBe(
      'Тръгвате преди останалите? Изберете своите артикули и ги платете сега.',
    )
    cleanup()

    // Where no split is offered, there is nothing to leave early from.
    const noSplit = openPay(
      fakeHost({ ...base(), tableBill: twoLines(), ordering: { state: 'on', tips: true } }),
    )
    fireEvent.click(within(noSplit.sheet).getByRole('button', { name: 'The whole bill' }))
    expect(hint(noSplit.sheet)).toBeNull()
    cleanup()

    // Once a split runs, every phone sees the share screen, which never carries the hint: the split
    // holds every line, so ticked lines would be refused.
    const running = openPay(fakeHost({ ...base(), share: shareView() }))
    expect(screenOf(running.sheet)).toBe('open')
    expect(hint(running.sheet)).toBeNull()
  })

  it('greys the split with the same reason as Pay while the phone is offline', () => {
    const { sheet } = openPay(fakeHost({ ...base(), offline: true }))
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    expect(
      within(sheet).getByRole('button', { name: 'Split the amount' }).hasAttribute('disabled'),
    ).toBe(true)
  })
})

describe('the share every phone sees', () => {
  it('shows what is held of the shared amount, what is left and how long it has', () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-11-25T23:21:00.000Z'))
    const { sheet } = openPay(fakeHost({ ...base(), share: shareView() }))
    expect(screenOf(sheet)).toBe('open')
    expect(within(sheet).getByText('Paying together')).toBeTruthy()
    expect(sheet.querySelector('[data-slot="share.progress"]')?.textContent).toContain(
      '€27.50 of €109.00 covered',
    )
    expect(sheet.querySelector('[data-slot="share.hold-note"]')?.textContent).toBe(
      'Reserved on your card, taken only when the bill is covered.',
    )
    expect(sheet.querySelector('[data-slot="share.time"]')?.textContent).toBe('9 min left')
    // The shared lines are the POS's own, marked as being paid, and no payer is ever named.
    const lines = sheet.querySelector('[data-slot="share.lines"]')?.textContent ?? ''
    expect(lines).toContain('House wine ×2 · €25.00 · Being paid')
    expect(lines).toContain('Mojito · €10.00 · Being paid')
  })

  it('shows the QR code and the link for the others, and nothing where the host has none', () => {
    const { sheet } = openPay(fakeHost({ ...base(), share: shareView() }))
    const invite = sheet.querySelector('[data-slot="share.invite"]')
    expect(invite?.textContent).toContain('Show the others')
    expect(sheet.querySelector('[data-slot="share.invite.qr"]')?.getAttribute('src')).toBe(
      SHARE_INVITE.qrImage,
    )
    expect(sheet.querySelector('[data-slot="share.invite.link"]')?.textContent).toBe(
      SHARE_INVITE.url,
    )
    cleanup()
    const bare = openPay(fakeHost({ ...base(), share: shareView() }, { invite: null }))
    expect(bare.sheet.querySelector('[data-slot="share.invite"]')).toBeNull()
  })

  it('counts the minutes down from the share’s own deadline, never by itself (D72)', () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-11-25T23:21:00.000Z'))
    const { sheet } = openPay(fakeHost({ ...base(), share: shareView() }))
    expect(sheet.querySelector('[data-slot="share.time"]')?.textContent).toBe('9 min left')
    vi.setSystemTime(Date.parse('2026-11-25T23:28:30.000Z'))
    act(() => void vi.advanceTimersByTime(16_000))
    expect(sheet.querySelector('[data-slot="share.time"]')?.textContent).toBe('2 min left')
    // Once the time is gone it reads as ending, never "1 min", and the share stays as the server
    // last sent it until the server lets the holds go (D72, #987 item 7).
    vi.setSystemTime(Date.parse('2026-11-25T23:31:00.000Z'))
    act(() => void vi.advanceTimersByTime(16_000))
    expect(sheet.querySelector('[data-slot="share.time"]')?.textContent).toBe(
      enWords.paying.share.timeUp,
    )
    expect(screenOf(sheet)).toBe('open')
  })
})

describe('taking a part', () => {
  it('takes the amount the guest types, with its tip, and sends it as the part', async () => {
    const host = fakeHost({ ...base(), share: shareView() })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Your part' }))
    const field = sheet.querySelector('[data-slot="share.amount"]') as HTMLInputElement
    fireEvent.change(field, { target: { value: '40' } })
    fireEvent.click(within(sheet).getByRole('button', { name: '10 %' }))
    const pay = within(sheet).getByRole('button', { name: 'Pay €44.00' })
    expect(pay.hasAttribute('disabled')).toBe(false)
    fireEvent.click(pay)
    await waitFor(() => expect(host.of('share.hold')).toHaveLength(1))
    expect(host.of('share.hold')[0]?.command).toMatchObject({
      paymentId: shareView().id,
      part: { kind: 'amount', minor: 4_000 },
      tipPercent: 10,
      tipMinor: null,
    })
  })

  it('starts the guest’s own tip at zero: nothing chosen, no tip in the part, none sent (D160 2.6)', async () => {
    const host = fakeHost({ ...base(), share: shareView() })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Your part' }))
    fireEvent.change(sheet.querySelector('[data-slot="share.amount"]') as HTMLInputElement, {
      target: { value: '40' },
    })
    // The tip row is offered, and none of its choices is on.
    const presets = Array.from(sheet.querySelectorAll('[data-slot="pay.tip.preset"]'))
    expect(presets.length).toBeGreaterThan(0)
    for (const preset of presets) expect(preset.getAttribute('aria-pressed')).toBe('false')
    // The part is the amount alone: the tip line reads zero and Pay asks for the amount only.
    const sums = Array.from(sheet.querySelectorAll('.ro-sum')).map((row) => row.textContent)
    expect(sums).toContain('Tip€0.00')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Pay €40.00' }))
    await waitFor(() => expect(host.of('share.hold')).toHaveLength(1))
    expect(host.of('share.hold')[0]?.command).toMatchObject({
      part: { kind: 'amount', minor: 4_000 },
      tipPercent: null,
      tipMinor: null,
    })
  })

  it('"The rest" is a tap, not a number: the field stays empty and the part is the rest', async () => {
    const host = fakeHost({ ...base(), share: shareView() })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Your part' }))
    const rest = sheet.querySelector('[data-slot="share.rest"]') as HTMLElement
    expect(rest.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(rest)
    expect(rest.getAttribute('aria-pressed')).toBe('true')
    expect((sheet.querySelector('[data-slot="share.amount"]') as HTMLInputElement).value).toBe('')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Pay €81.50' }))
    await waitFor(() => expect(host.of('share.hold')).toHaveLength(1))
    expect(host.of('share.hold')[0]?.command.part).toEqual({ kind: 'rest' })
  })

  it('greys Pay with the ticket’s words for a part the limits refuse (D160 2.12)', () => {
    const host = fakeHost({ ...base(), share: shareView() })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Your part' }))
    const field = sheet.querySelector('[data-slot="share.amount"]') as HTMLInputElement
    const blocked = () => sheet.querySelector('[data-slot="share.blocked"]')?.textContent ?? null
    const payDisabled = () =>
      (sheet.querySelector('[data-slot="share.hold"]') as HTMLButtonElement).disabled
    expect(payDisabled()).toBe(true)
    expect(blocked()).toBe(null) // nothing typed: the field says it, not a line of words
    fireEvent.change(field, { target: { value: '90' } })
    expect(blocked()).toBe('Only €81.50 is left to pay.')
    fireEvent.change(field, { target: { value: '0,20' } })
    expect(blocked()).toBe('The smallest card payment is €0.50.')
    fireEvent.change(field, { target: { value: '81,30' } })
    expect(blocked()).toBe('That would leave less than €0.50 for the others.')
    expect(payDisabled()).toBe(true)
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(host.of('share.hold')).toHaveLength(0)
  })

  it('words a refusal the server sent with the amount the server knows', async () => {
    const host = fakeHost({ ...base(), share: shareView() })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Your part' }))
    fireEvent.change(sheet.querySelector('[data-slot="share.amount"]') as HTMLInputElement, {
      target: { value: '40' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Pay €40.00' }))
    await waitFor(() => expect(host.of('share.hold')).toHaveLength(1))
    host.of('share.hold')[0]?.answer({ status: 'rejected', code: 'above_share' })
    await waitFor(() =>
      expect(sheet.querySelector('[data-slot="share.refusal"]')?.textContent).toBe(
        'Only €81.50 is left to pay.',
      ),
    )
  })

  it('words an above-the-share refusal with what is left as the server read it, not before the race (#987 item 7)', async () => {
    const host = fakeHost({ ...base(), share: shareView() })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Your part' }))
    fireEvent.change(sheet.querySelector('[data-slot="share.amount"]') as HTMLInputElement, {
      target: { value: '40' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Pay €40.00' }))
    await waitFor(() => expect(host.of('share.hold')).toHaveLength(1))
    // The phone saw €81.50 left; another phone took €61.50 meanwhile.
    host.of('share.hold')[0]?.answer({ status: 'rejected', code: 'above_share', leftMinor: 2_000 })
    await waitFor(() =>
      expect(sheet.querySelector('[data-slot="share.refusal"]')?.textContent).toBe(
        'Only €20.00 is left to pay.',
      ),
    )
  })

  it('tells the phone that lost the race for "The rest" that the others have it, not about the smallest card payment (#987 item 7)', async () => {
    const host = fakeHost({ ...base(), share: shareView() })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Your part' }))
    fireEvent.click(within(sheet).getByRole('button', { name: 'The rest' }))
    fireEvent.click(within(sheet).getByRole('button', { name: 'Pay €81.50' }))
    await waitFor(() => expect(host.of('share.hold')).toHaveLength(1))
    host.of('share.hold')[0]?.answer({ status: 'rejected', code: 'share_covered', leftMinor: 0 })
    await waitFor(() =>
      expect(sheet.querySelector('[data-slot="share.refusal"]')?.textContent).toBe(
        enWords.refusals.share_covered,
      ),
    )
    expect(sheet.querySelector('[data-slot="share.refusal"]')?.textContent).not.toContain('€0.50')
  })

  it('offers no tip row where the POS records no tip', () => {
    const host = fakeHost({
      ...base(),
      ordering: { state: 'on', tips: false, sharing: true },
      share: shareView(),
    })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Your part' }))
    expect(sheet.querySelector('[data-slot="pay.tip.row"]')).toBeNull()
  })

  it('gives a part back while the share still gathers, and not once it is covered', async () => {
    const host = fakeHost({
      ...base(),
      share: shareView({ mine: shareHold({ state: 'held', form: null }) }),
    })
    const { sheet, page } = openPay(host)
    expect(screenOf(sheet)).toBe('waiting')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Take my part back' }))
    await waitFor(() => expect(host.of('share.withdraw')).toHaveLength(1))
    host.of('share.withdraw')[0]?.answer()
    page.update({
      share: shareView({ state: 'closed', mine: shareHold({ state: 'held', form: null }) }),
    })
    expect(screenOf(sheet)).toBe('closing')
    expect(within(sheet).queryByRole('button', { name: 'Take my part back' })).toBeNull()
  })
})

/** One test each, so that a slow machine never runs all of them against one time limit. */
const scenarios = () => shareScenarios().map((scenario) => [scenario.name, scenario] as const)

describe('every state of the share', () => {
  it.each(scenarios())(
    'draws the one screen the ticket names, with the card form only while the card is awaited: %s',
    (_name, scenario) => {
      resetPage()
      const host = fakeHost({ ...base(), share: scenario.share })
      const { sheet } = openPay(host)
      expect(screenOf(sheet), scenario.name).toBe(scenario.screen)
      expect(
        host.forms.filter((form) => form.mounted),
        scenario.name,
      ).toHaveLength(scenario.slot ? 1 : 0)
      // "Paid" and the payment number: a captured part of this phone's, never anything else.
      const number = sheet.querySelector('[data-slot="share.number"]')?.textContent ?? null
      expect(number, scenario.name).toBe(scenario.paid ? shareView().number : null)
      if (scenario.end !== undefined) {
        expect(
          sheet.querySelector('[data-share-screen]')?.getAttribute('data-share-end'),
          scenario.name,
        ).toBe(scenario.end)
        expect(sheet.querySelector('[data-slot="share.again"]') !== null, scenario.name).toBe(
          scenario.again === true,
        )
      }
    },
  )

  it('says nothing was charged on every ending, and offers a fresh start only after a bill change', () => {
    const ended = (reason: string) =>
      fakeHost({ ...base(), share: shareView({ state: 'released', reason }) })
    for (const reason of ['cancelled', 'withdrawn', 'bad_weather']) {
      resetPage()
      const { sheet } = openPay(ended(reason))
      expect(within(sheet).getByText('Nothing was charged.'), reason).toBeTruthy()
      cleanup()
    }
    // Time ran out has its own line (#1186), read from the live strings.
    resetPage()
    const { sheet: expired } = openPay(ended('expired'))
    expect(within(expired).getByText(enWords.paying.share.expired)).toBeTruthy()
    cleanup()
    resetPage()
    const host = ended('bill_changed')
    const { sheet } = openPay(host)
    expect(within(sheet).getByText('The bill changed. Nothing was charged.')).toBeTruthy()
    fireEvent.click(within(sheet).getByRole('button', { name: 'Start again' }))
    expect(host.shareDismissed()).toBe(1)
  })

  it('says each card taken is being refunded when the share ended after some were taken, never "Paid" (D202, #1068)', () => {
    for (const mine of [null, shareHold({ state: 'captured', form: null })]) {
      resetPage()
      const host = fakeHost({
        ...base(),
        share: shareView({ state: 'released', reason: 'share_refunded', mine }),
      })
      const { sheet } = openPay(host)
      expect(screenOf(sheet)).toBe('ended')
      expect(
        within(sheet).getByText(
          'Paying together has ended and the bill is still open. Every card that paid is being refunded in full.',
        ),
      ).toBeTruthy()
      expect(within(sheet).queryByText('Nothing was charged.')).toBeNull()
      expect(within(sheet).queryByText('Paid')).toBeNull()
      cleanup()
    }
  })

  it.each([
    [
      'failed',
      'refund_failed',
      'Your card was charged, and we couldn’t refund it. Please ask the staff to give the money back.',
    ],
    [
      'has no known end',
      'refund_unknown',
      'Your card was charged. We couldn’t confirm whether it was refunded. Please ask the staff.',
    ],
  ])('tells only the guest whose refund %s to ask the staff (#1290)', (_, reason, failed) => {
    for (const [state, share] of [
      ['captured', { state: 'released', reason: 'share_refunded' }],
      ['releasing', { state: 'released', reason: 'no_receipt' }],
    ] as const) {
      resetPage()
      const mine = shareHold({ state, reason, form: null })
      const { sheet } = openPay(fakeHost({ ...base(), share: shareView({ ...share, mine }) }))
      expect(screenOf(sheet), state).toBe('ended')
      expect(within(sheet).getByText(failed), state).toBeTruthy()
      expect(within(sheet).getByRole('button', { name: 'Call a waiter' })).toBeTruthy()
      expect(within(sheet).getByRole('button', { name: 'Back to the bill' })).toBeTruthy()
      expect(within(sheet).queryByRole('button', { name: 'Start again' })).toBeNull()
      expect(within(sheet).queryByText('Nothing was charged.')).toBeNull()
      cleanup()
    }
    for (const mine of [null, shareHold({ state: 'captured', form: null })]) {
      resetPage()
      const share = shareView({ state: 'released', reason: 'share_refunded', mine })
      const { sheet } = openPay(fakeHost({ ...base(), share }))
      expect(within(sheet).queryByText(failed)).toBeNull()
      cleanup()
    }
  })

  it('says one card did not go through while the share takes parts again (D202, #1068)', () => {
    resetPage()
    const short = fakeHost({ ...base(), share: shareView({ reason: 'share_short' }) })
    const { sheet } = openPay(short)
    expect(screenOf(sheet)).toBe('open')
    expect(sheet.querySelector('[data-slot="share.short"]')?.textContent).toBe(
      'One card didn’t go through; the other cards have paid. Pay what’s left to finish.',
    )
    cleanup()
    resetPage()
    const plain = openPay(fakeHost({ ...base(), share: shareView() })).sheet
    expect(plain.querySelector('[data-slot="share.short"]')).toBeNull()
  })

  it('"Back to the bill" asks the host to forget the share, never the face alone (D72)', () => {
    const host = fakeHost({
      ...base(),
      share: shareView({
        state: 'captured',
        mine: shareHold({ state: 'captured', form: null, amountMinor: 4_250, tipMinor: 250 }),
      }),
    })
    const { sheet } = openPay(host)
    expect(screenOf(sheet)).toBe('paid')
    expect(within(sheet).getByText('Paid')).toBeTruthy()
    expect(sheet.querySelector('[data-slot="share.number"]')?.textContent).toBe(shareView().number)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Back to the bill' }))
    expect(host.shareDismissed()).toBe(1)
    // The share is still the host's: the face did not close the screen by itself.
    expect(screenOf(sheet)).toBe('paid')
  })
})

describe('going back to the bill while the share gathers (#987 item 5)', () => {
  it('shows the bill with "Back to paying together", which brings the share back', () => {
    const host = fakeHost({ ...base(), share: shareView() })
    const { sheet } = openPay(host)
    expect(screenOf(sheet)).toBe('open')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Back to the bill' }))
    // The share is set aside on this phone only; the host forgets nothing.
    expect(host.shareDismissed()).toBe(0)
    expect(screenOf(sheet)).toBeNull()
    const back = within(sheet).getByRole('button', { name: 'Back to paying together' })
    expect(back.getAttribute('data-slot')).toBe('pay.share.return')
    expect(document.activeElement).toBe(back)
    // The bill offers no second share while this one is on.
    expect(within(sheet).queryByRole('button', { name: 'Split the amount' })).toBeNull()
    fireEvent.click(back)
    expect(screenOf(sheet)).toBe('open')
  })

  it('brings the share back by itself once it moves', () => {
    const host = fakeHost({ ...base(), share: shareView() })
    const { sheet, page } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Back to the bill' }))
    expect(screenOf(sheet)).toBeNull()
    // More parts held, still gathering: still aside.
    page.update({ share: shareView({ state: 'awaiting_guest', heldMinor: 5_000 }) })
    expect(screenOf(sheet)).toBeNull()
    // Covered: the share's own screen comes back.
    page.update({ share: shareView({ state: 'closed' }) })
    expect(screenOf(sheet)).toBe('closing')
  })
})

describe('in Bulgarian', () => {
  it.each(scenarios())(
    'says every screen in Bulgarian, with nothing left in English: %s',
    (_name, scenario) => {
      const said: Record<string, string> = {
        open: bg.share.title,
        preparing: bg.preparing,
        card: bg.total,
        waiting: bg.share.waiting,
        releasing: bg.share.releasing,
        closing: bg.share.closing,
        paid: bg.paid,
        settled: bg.share.settled,
        checking: bg.checkingTitle,
        ended: bg.share.nothingCharged,
        // €42.50, this guest's own charge with its tip (#1290).
        charged: 'Картата ви е таксувана с 42,50',
      }
      const host = fakeHost({ ...base(), share: scenario.share })
      const { sheet } = openPay(host, 'bg_BG')
      const text = sheet.textContent ?? ''
      const want =
        scenario.end === 'bill_changed'
          ? bg.share.billChanged
          : scenario.end === 'refunded'
            ? bg.share.refunded
            : scenario.end === 'refund_failed'
              ? bg.share.refundFailed
              : scenario.end === 'refund_unknown'
                ? bg.share.refundUnknown
                : scenario.end === 'not_charged'
                  ? bg.ended.no_receipt
                  : scenario.end === 'paying_paused'
                    ? bg.ended.paying_paused
                    : scenario.share.mine?.stopped === 'checking'
                      ? 'Плащането ви се проверява'
                      : said[scenario.screen]
      expect(text, `${scenario.name}: ${want}`).toContain(want)
      // The share's own words are Bulgarian throughout: no English screen slipped in.
      expect(text, scenario.name).not.toContain('Paying together')
      expect(text, scenario.name).not.toContain('Nothing was charged')
    },
  )

  it('fits the longest Bulgarian words of the taking screen, the invite and every refusal', () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-11-25T23:21:00.000Z'))
    const host = fakeHost({ ...base(), share: shareView() })
    const { sheet } = openPay(host, 'bg_BG')
    expect(within(sheet).getByRole('button', { name: 'Твоята част' })).toBeTruthy()
    fireEvent.click(within(sheet).getByRole('button', { name: 'Твоята част' }))
    expect(within(sheet).getByRole('button', { name: 'Останалото' })).toBeTruthy()
    expect(sheet.querySelector('[data-slot="share.invite"]')?.textContent).toContain(
      bg.share.invite,
    )
    const field = sheet.querySelector('[data-slot="share.amount"]') as HTMLInputElement
    const blocked = () => sheet.querySelector('[data-slot="share.blocked"]')?.textContent ?? ''
    fireEvent.change(field, { target: { value: '90' } })
    expect(blocked()).toContain('Остават само')
    fireEvent.change(field, { target: { value: '0,20' } })
    expect(blocked()).toContain('Най-малкото плащане с карта е')
    fireEvent.change(field, { target: { value: '81,30' } })
    expect(blocked()).toContain('Така ще остане по-малко от')
    // Nothing is cut: every drawn line of the share has its words.
    for (const slot of [
      'share.progress',
      'share.hold-note',
      'share.time',
      'share.lines',
      'share.hold',
    ]) {
      expect(
        (sheet.querySelector(`[data-slot="${slot}"]`)?.textContent ?? '').length,
        slot,
      ).toBeGreaterThan(0)
    }
  })
})
