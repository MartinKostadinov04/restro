// @vitest-environment jsdom

// Paying from the bill (#45, #114, D127): the lines are the POS's own, the guest ticks them, the tip
// starts at none and is only offered where the POS records one, Pay sends the ticked lines as the
// phone saw them, and the screens that follow are this phone's payment state: the card form is the
// page's (a slot), "Paid" is only a captured payment, and a failure never says it.

import { stringsFor } from '@restro/shell'
import {
  PAID_LINES,
  PAYING_LEGAL,
  payingBill,
  payingView,
  payScenarios,
  RECEIPT_LOOK,
  recordSaving,
} from '@restro/shell/testing'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  drawFace,
  type FakeHost,
  fakeHost,
  orderingView,
  orderOf,
  payingOf,
  paymentOf,
  resetPage,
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

const bn = (n: number) => `bn_${String(n).padStart(22, '0')}`

/** Opens the pay sheet on a table bill of €12.50 and €10.00. */
function openPay(host: FakeHost) {
  const page = drawFace(host)
  fireEvent.click(screen.getByRole('button', { name: 'Pay' }))
  return { page, sheet: screen.getByRole('dialog', { name: 'Pay' }) }
}
const base = () => ({
  tableBill: tableBillOf(),
  paying: payingOf(),
  ordering: { state: 'on' as const, tips: true },
})
const payButton = (sheet: HTMLElement, name: RegExp | string) =>
  within(sheet).getByRole('button', { name })

describe('choosing', () => {
  it('shows the POS lines with nothing ticked, nothing tipped, and Pay greyed with its reason', () => {
    const { sheet } = openPay(fakeHost(base()))
    expect(within(sheet).getByText('What are you paying for?')).toBeTruthy()
    expect(within(sheet).getByText(/House wine · €12\.50/)).toBeTruthy()
    for (const box of within(sheet).getAllByRole('checkbox') as HTMLInputElement[]) {
      expect(box.checked).toBe(false)
    }
    for (const preset of sheet.querySelectorAll('[data-slot="pay.tip.preset"]')) {
      expect(preset.getAttribute('aria-pressed')).toBe('false')
    }
    expect(payButton(sheet, /^Pay /).hasAttribute('disabled')).toBe(true)
    expect(within(sheet).getByText('Choose at least one line.')).toBeTruthy()
  })

  it('ticks lines, adds up the preview and rounds the 5, 10 and 15 % presets half-up', () => {
    const host = fakeHost({
      ...base(),
      tableBill: tableBillOf([tableLine(1, 'Gin', 2450)]),
    })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    expect(within(sheet).getByRole('button', { name: 'Pay €24.50' })).toBeTruthy()
    fireEvent.click(within(sheet).getByRole('button', { name: '15 %' }))
    expect(within(sheet).getByRole('button', { name: 'Pay €28.18' })).toBeTruthy() // 3,675 → 3,68
    fireEvent.click(within(sheet).getByRole('button', { name: '15 %' })) // tapping it again clears it
    expect(within(sheet).getByRole('button', { name: 'Pay €24.50' })).toBeTruthy()
    fireEvent.click(within(sheet).getByRole('button', { name: '5 %' }))
    expect(within(sheet).getByRole('button', { name: 'Pay €25.73' })).toBeTruthy() // 1,225 → 1,23
  })

  it('offers no tip where the POS cannot record one', () => {
    const { sheet } = openPay(fakeHost({ ...base(), ordering: { state: 'on', tips: false } }))
    expect(sheet.querySelector('[data-slot="pay.tip.row"]')).toBeNull()
    expect(within(sheet).queryByText('Tip: goes to the venue')).toBeNull()
  })

  it('greys a line in a payment that is not final, without a tick', () => {
    const host = fakeHost({
      ...base(),
      tableBill: tableBillOf([
        tableLine(1, 'Wine', 900),
        tableLine(2, 'Gin', 700, { beingPaid: true }),
      ]),
    })
    const { sheet } = openPay(host)
    expect(within(sheet).getAllByRole('checkbox')).toHaveLength(1)
    expect(within(sheet).getByText(/Gin · €7\.00 · Being paid/)).toBeTruthy()
  })

  it('greys Pay below the smallest card payment, measured on the lines plus the tip', () => {
    const host = fakeHost({ ...base(), tableBill: tableBillOf([tableLine(1, 'Sweet', 30)]) })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('checkbox'))
    expect(payButton(sheet, /^Pay /).hasAttribute('disabled')).toBe(true)
    expect(
      within(sheet).getByText('Card payments start at €0.50. Add an item or ask your waiter.'),
    ).toBeTruthy()
  })

  it('shows "Prepaid at booking" as the amount only, off the lines before the tip (D181)', () => {
    const host = fakeHost({
      ...base(),
      tableBill: tableBillOf([tableLine(1, 'Gin', 3000), tableLine(2, 'Wine', 1500)], {
        prepaidMinor: 2000,
        prepaidOffBill: true,
      }),
    })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    const row = sheet.querySelector('[data-slot="pay.prepaid"]')
    expect(row?.textContent).toBe('Prepaid at booking-€20.00')
    fireEvent.click(within(sheet).getByRole('button', { name: '10 %' }))
    // €45.00 less €20.00, plus 10 % of the lines (€4.50).
    expect(within(sheet).getByRole('button', { name: 'Pay €29.50' })).toBeTruthy()
  })

  it('draws no prepaid row where the host does not take it off, or the lines are worth less', () => {
    const notOff = fakeHost({
      ...base(),
      tableBill: tableBillOf(undefined, { prepaidMinor: 2000 }),
    })
    const first = openPay(notOff)
    fireEvent.click(within(first.sheet).getByRole('button', { name: 'The whole bill' }))
    expect(first.sheet.querySelector('[data-slot="pay.prepaid"]')).toBeNull()
    cleanup()
    const tooLittle = fakeHost({
      ...base(),
      tableBill: tableBillOf([tableLine(1, 'Gin', 1500)], {
        prepaidMinor: 2000,
        prepaidOffBill: true,
      }),
    })
    const second = openPay(tooLittle)
    fireEvent.click(within(second.sheet).getByRole('button', { name: 'The whole bill' }))
    expect(second.sheet.querySelector('[data-slot="pay.prepaid"]')).toBeNull()
    expect(within(second.sheet).getByRole('button', { name: 'Pay €15.00' })).toBeTruthy()
  })

  it('has no Pay entry while paying is off at the venue (#346), and a calm line while it is paused', () => {
    drawFace(fakeHost({ ...base(), paying: payingOf({ state: 'off' }) }))
    // The header's card icon leads nowhere when paying is off, so it is not drawn.
    expect(screen.queryByRole('button', { name: 'Pay' })).toBeNull()
    expect(document.querySelector('[data-slot="menu.pay"]')).toBeNull()
    cleanup()
    const paused = openPay(fakeHost({ ...base(), paying: payingOf({ state: 'paused' }) }))
    expect(
      within(paused.sheet).getByText('Card payments are paused right now. Ask your waiter.'),
    ).toBeTruthy()
    expect(payButton(paused.sheet, /^Pay /).hasAttribute('disabled')).toBe(true)
  })

  it('greys Pay while ordering is paused, whatever paying says, with the pause’s own line (D120)', async () => {
    // The server pauses paying with ordering (a venue or table pause) but the face does not lean
    // on it: `ordering.state` alone greys Pay, so a host that says only that is held to it too.
    const host = fakeHost({
      ...base(),
      ordering: { state: 'paused', tips: true },
    })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    expect(payButton(sheet, /^Pay /).hasAttribute('disabled')).toBe(true)
    expect(within(sheet).getByText(stringsFor('en_US').services.orderingPaused)).toBeTruthy()
    fireEvent.click(payButton(sheet, /^Pay /))
    await act(async () => {})
    expect(host.of('pay.start')).toHaveLength(0)
    // The bill and the choices stay: the table can pay once ordering is back.
    expect(within(sheet).getAllByRole('checkbox').length).toBeGreaterThan(0)
  })

  it('lets Pay go again when ordering is back (D120)', () => {
    const host = fakeHost({ ...base(), ordering: { state: 'paused', tips: true } })
    const { page, sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    expect(payButton(sheet, /^Pay /).hasAttribute('disabled')).toBe(true)
    page.update({ ordering: { state: 'on', tips: true } })
    expect(payButton(sheet, /^Pay /).hasAttribute('disabled')).toBe(false)
    expect(sheet.querySelector('[data-slot="pay.blocked"]')).toBeNull()
  })

  it('names who processes the payment, and the law lines', () => {
    const { sheet } = openPay(
      fakeHost({
        ...base(),
        location: { state: 'held', prompt: 'none', consent: 'allowed', venueName: 'Club X' },
      }),
    )
    expect(
      within(sheet).getByText('Prices in EUR incl. VAT. Complaints and refunds: the venue.'),
    ).toBeTruthy()
    expect(
      within(sheet).getByText('Payment processed by The processor for Club X EOOD.'),
    ).toBeTruthy()
  })

  it('links the legal details and the privacy notice, in English and in Bulgarian (#198)', () => {
    for (const locale of ['en_US', 'bg_BG'] as const) {
      const w = stringsFor(locale).services.paying
      cleanup()
      resetPage()
      drawFace(fakeHost(base()), orderingView(locale))
      fireEvent.click(document.querySelector('[data-slot="menu.pay"]') as HTMLElement)
      const sheet = screen.getByRole('dialog')
      const legal = sheet.querySelector('[data-slot="pay.legal"]') as HTMLElement
      expect(sheet.textContent).toContain(w.legalProcessor('The processor', PAYING_LEGAL.name))
      expect(legal.querySelector('summary')?.textContent).toBe(w.legalDetailsLink)
      expect(legal.textContent).toContain(PAYING_LEGAL.name)
      expect(legal.textContent).toContain(w.legalEik(PAYING_LEGAL.eik))
      expect(legal.textContent).toContain(PAYING_LEGAL.address)
      // The venue's own notice, then Restro's notice and terms in the guest's language (#812).
      const own = stringsFor(locale).legal
      const [privacy, restroPrivacy, terms] = [
        ...legal.querySelectorAll('a'),
      ] as HTMLAnchorElement[]
      expect(privacy?.textContent).toBe(own.venuePrivacy)
      expect(privacy?.getAttribute('href')).toBe(PAYING_LEGAL.privacyUrl)
      const suffix = locale === 'en_US' ? '?lang=en' : ''
      expect(restroPrivacy?.textContent).toBe(own.privacy)
      expect(restroPrivacy?.getAttribute('href')).toBe(`/legal/privacy${suffix}`)
      expect(terms?.textContent).toBe(own.terms)
      expect(terms?.getAttribute('href')).toBe(`/legal/terms${suffix}`)
      expect(legal.querySelectorAll('a')).toHaveLength(3)
    }
  })

  it("names the venue's public code in Restro's privacy link, never in the terms (#1136)", () => {
    const { sheet } = openPay(fakeHost(base(), { venue: 'abcdefgh2345' }))
    const legal = sheet.querySelector('[data-slot="pay.legal"]') as HTMLElement
    expect([...legal.querySelectorAll('a')].map((link) => link.getAttribute('href'))).toEqual([
      PAYING_LEGAL.privacyUrl,
      '/legal/privacy?venue=abcdefgh2345&lang=en',
      '/legal/terms?lang=en',
    ])
  })

  it('draws neither the processor line nor the links while the host sends no legal details', () => {
    const { sheet } = openPay(fakeHost({ ...base(), paying: payingOf({ legal: null }) }))
    expect(sheet.querySelector('[data-slot="pay.legal"]')).toBeNull()
    expect(sheet.textContent).not.toContain('Payment processed by')
  })

  it('carries the processor line and both links on the card screen too (#198, log 1.6)', () => {
    const { sheet } = openPay(fakeHost({ ...base(), payment: paymentOf() }))
    expect(sheet.querySelector('[data-pay-screen="card"]')).not.toBeNull()
    const legal = sheet.querySelector('[data-slot="pay.legal"]') as HTMLElement
    expect(sheet.textContent).toContain(
      `Payment processed by The processor for ${PAYING_LEGAL.name}.`,
    )
    expect(legal.querySelector('summary')?.textContent).toBe('About the venue')
    expect(legal.textContent).toContain(PAYING_LEGAL.address)
    expect(legal.querySelector('a')?.getAttribute('href')).toBe(PAYING_LEGAL.privacyUrl)
    cleanup()
    resetPage()
    const bare = openPay(
      fakeHost({ ...base(), paying: payingOf({ legal: null }), payment: paymentOf() }),
    )
    expect(bare.sheet.querySelector('[data-pay-screen="card"]')).not.toBeNull()
    expect(bare.sheet.querySelector('[data-slot="pay.legal"]')).toBeNull()
    expect(bare.sheet.textContent).not.toContain('Payment processed by')
  })
})

describe('Pay', () => {
  it('sends pay.start with each ticked line as the phone saw it, and the tip as a percent', async () => {
    const host = fakeHost(base())
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    fireEvent.click(within(sheet).getByRole('button', { name: '10 %' }))
    fireEvent.click(payButton(sheet, 'Pay €24.75'))
    await waitFor(() => expect(host.of('pay.start')).toHaveLength(1))
    expect(host.of('pay.start')[0]?.command).toMatchObject({
      kind: 'pay.start',
      pick: {
        kind: 'lines',
        lines: [
          { lineId: bn(1), quantity: '1' },
          { lineId: bn(2), quantity: '1' },
        ],
      },
      seen: [
        { lineId: bn(1), quantity: '1', amountMinor: 1250 },
        { lineId: bn(2), quantity: '1', amountMinor: 1000 },
      ],
      tipPercent: 10,
      tipMinor: null,
    })
  })

  it('sends an amount tip as an amount, and no tip as neither', async () => {
    const host = fakeHost(base())
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getAllByRole('checkbox')[0] as HTMLElement)
    fireEvent.change(within(sheet).getByLabelText('Other amount'), { target: { value: '1,50' } })
    fireEvent.click(payButton(sheet, 'Pay €14.00'))
    await waitFor(() => expect(host.of('pay.start')).toHaveLength(1))
    expect(host.of('pay.start')[0]?.command).toMatchObject({ tipMinor: 150, tipPercent: null })
  })

  it('words a refusal by its code and shows no success of its own', async () => {
    const host = fakeHost(base())
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    fireEvent.click(payButton(sheet, 'Pay €22.50'))
    await waitFor(() => expect(host.of('pay.start')).toHaveLength(1))
    await act(async () =>
      host.of('pay.start')[0]?.answer({ status: 'rejected', code: 'bill_changed' }),
    )
    expect(within(sheet).getByText('Your bill changed since you opened it.')).toBeTruthy()
    expect(sheet.textContent).not.toContain('Paid')
    // The ticks stay: nothing cleared them, the bill did not change under them.
    expect((within(sheet).getAllByRole('checkbox')[0] as HTMLInputElement).checked).toBe(true)
  })

  it('asks first when the same amount was paid in the last 15 minutes', async () => {
    const host = fakeHost({
      ...base(),
      paying: payingOf({ recent: { amountMinor: 2250, agoSeconds: 240 } }),
    })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    fireEvent.click(payButton(sheet, 'Pay €22.50'))
    expect(within(sheet).getByText('Same amount as 4 minutes ago. Pay again?')).toBeTruthy()
    expect(host.of('pay.start')).toHaveLength(0)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Back' }))
    expect(host.of('pay.start')).toHaveLength(0)
    fireEvent.click(payButton(sheet, 'Pay €22.50'))
    fireEvent.click(within(sheet).getByRole('button', { name: 'Yes, pay' }))
    await waitFor(() => expect(host.of('pay.start')).toHaveLength(1))
  })

  it("keeps a friend's new sent order from clearing a tick, and clears one whose line changed", () => {
    const host = fakeHost(base())
    const { page, sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    page.update({
      tableBill: tableBillOf([
        tableLine(1, 'House wine', 1250),
        tableLine(2, 'Mojito', 1000),
        tableLine(3, 'Gin', 800),
      ]),
    })
    const boxes = within(screen.getByRole('dialog', { name: 'Pay' })).getAllByRole(
      'checkbox',
    ) as HTMLInputElement[]
    expect(boxes.map((box) => box.checked)).toEqual([true, true, false])
    page.update({
      tableBill: tableBillOf([tableLine(1, 'House wine', 1250), tableLine(2, 'Mojito', 1200)]),
    })
    const after = within(screen.getByRole('dialog', { name: 'Pay' })).getAllByRole(
      'checkbox',
    ) as HTMLInputElement[]
    expect(after.map((box) => box.checked)).toEqual([true, false])
  })
})

describe('the answer after "Allow location" (#1343)', () => {
  const S = stringsFor('en_US').services
  const asking = {
    state: 'held',
    prompt: 'consent',
    consent: 'unknown',
    venueName: 'Club X',
    privacyUrl: null,
  } as const

  /** A Pay the host keeps for the location check, answered after Allow with `code`. */
  async function payThenAllow(code: string | null) {
    const host = fakeHost(base())
    const { page, sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    fireEvent.click(payButton(sheet, /^Pay /))
    await waitFor(() => expect(host.of('pay.start')).toHaveLength(1))
    page.update({ location: asking })
    const call = host.of('pay.start')[0]
    await act(async () => call?.answer({ status: 'rejected', code: 'location_needed' }))
    expect(within(sheet).queryByRole('alert')).toBeNull()
    host.allowAnswers({
      actionId: call?.command.actionId ?? '',
      status: code === null ? 'accepted' : 'rejected',
      message: null,
      ref: null,
      code,
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: S.locationAllow }))
      // The host's screen changes before its answer is back, as the client's does.
      if (code === 'location_failed') page.update({ location: { ...asking, prompt: 'failed' } })
    })
    expect(host.located).toEqual(['allow'])
    return { sheet }
  }

  it('keeps the line where the host asks nothing (after "Not now")', async () => {
    const host = fakeHost({ ...base(), location: { ...asking, prompt: 'none' } })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    fireEvent.click(payButton(sheet, /^Pay /))
    await waitFor(() => expect(host.of('pay.start')).toHaveLength(1))
    await act(async () =>
      host.of('pay.start')[0]?.answer({ status: 'rejected', code: 'location_needed' }),
    )
    expect(within(sheet).getByRole('alert')).toBeTruthy()
  })

  it('words a waiting payment’s refusal in the Pay sheet', async () => {
    const { sheet } = await payThenAllow('ordering_paused')
    expect(within(sheet).getByRole('alert').textContent).toBe(S.refusals.ordering_paused)
  })

  it.each(['location_needed', 'location_failed', null])(
    'writes no refusal line for %s after Allow',
    async (code) => {
      const { sheet } = await payThenAllow(code)
      expect(within(sheet).queryByRole('alert')).toBeNull()
    },
  )

  it('writes no line behind the location sheet for a first answer of location_failed', async () => {
    const host = fakeHost({ ...base(), location: { ...asking, prompt: 'failed' } })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    fireEvent.click(payButton(sheet, /^Pay /))
    await waitFor(() => expect(host.of('pay.start')).toHaveLength(1))
    await act(async () =>
      host.of('pay.start')[0]?.answer({ status: 'rejected', code: 'location_failed' }),
    )
    expect(within(sheet).queryByRole('alert')).toBeNull()
  })
})

describe("this phone's payment", () => {
  const screens = (host: FakeHost) => {
    drawFace(host)
    fireEvent.click(screen.getByRole('button', { name: 'Pay' }))
    return screen.getByRole('dialog', { name: 'Pay' })
  }

  it('says "Preparing your bill…" with Pay later until the card form is ready', () => {
    const sheet = screens(
      fakeHost({
        ...base(),
        payment: paymentOf({ state: 'requested', form: null, amountMinor: null }),
      }),
    )
    expect(within(sheet).getByText('Preparing your bill…')).toBeTruthy()
    expect(within(sheet).getByRole('button', { name: 'Pay later' })).toBeTruthy()
  })

  it("places the form slot with the face's label while the card is awaited, once", () => {
    const host = fakeHost({ ...base(), payment: paymentOf() })
    const { page, sheet } = openPay(host)
    expect(within(sheet).getByText(/House wine · €12\.50/)).toBeTruthy()
    expect(host.forms).toHaveLength(1)
    expect(host.forms[0]).toMatchObject({ label: 'Confirm €22.50', mounted: true })
    expect(sheet.querySelector('[data-slot="pay.form"]')).toBe(host.forms[0]?.target)
    // The poll brings a new state: the form stays mounted, it is not made again.
    page.update({ payment: paymentOf({ tipMinor: 0 }) })
    expect(host.forms).toHaveLength(1)
    expect(host.forms[0]?.mounted).toBe(true)
  })

  it('takes the form away when the card is held, and shows one waiting state', () => {
    const host = fakeHost({ ...base(), payment: paymentOf() })
    const { page } = openPay(host)
    page.update({ payment: paymentOf({ state: 'held', form: null }) })
    expect(host.forms[0]?.mounted).toBe(false)
    for (const state of ['held', 'queued', 'isolated', 'checked', 'closed'] as const) {
      page.update({ payment: paymentOf({ state, form: null }) })
      const sheet = screen.getByRole('dialog', { name: 'Pay' })
      expect(within(sheet).getByText('Processing your payment…'), state).toBeTruthy()
      expect(within(sheet).queryByRole('button', { name: 'Pay later' }), state).toBeNull()
    }
  })

  it('sends pay.cancel from Pay later and goes back to the bill when it is accepted', async () => {
    const host = fakeHost({ ...base(), payment: paymentOf() })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Pay later' }))
    await waitFor(() => expect(host.of('pay.cancel')).toHaveLength(1))
    await act(async () => host.of('pay.cancel')[0]?.answer())
    expect(host.dismissed()).toBe(1)
  })

  it('stays on the payment when the cancel is too late', async () => {
    const host = fakeHost({ ...base(), payment: paymentOf() })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Pay later' }))
    await waitFor(() => expect(host.of('pay.cancel')).toHaveLength(1))
    await act(async () =>
      host.of('pay.cancel')[0]?.answer({ status: 'rejected', code: 'too_late' }),
    )
    expect(
      within(sheet).getByText('Too late to cancel: the payment is being processed.'),
    ).toBeTruthy()
    expect(host.dismissed()).toBe(0)
  })

  it('says Paid only for a captured payment, with the number, the lines and the receipt line', () => {
    const host = fakeHost({ ...base(), payment: paymentOf({ state: 'closed', form: null }) })
    const { page } = openPay(host)
    expect(screen.queryByText('Paid')).toBeNull()
    page.update({
      payment: paymentOf({ state: 'captured', form: null, tipMinor: 250, amountMinor: 2500 }),
    })
    const sheet = screen.getByRole('dialog', { name: 'Pay' })
    expect(within(sheet).getByText('Paid')).toBeTruthy()
    expect(sheet.querySelector('[data-slot="pay.number"]')?.textContent).toBe('K7Q4M')
    expect(
      within(sheet).getByText('Show this number to your waiter. Your waiter brings your receipt.'),
    ).toBeTruthy()
    expect(sheet.textContent).toContain('Tip€2.50')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Back to the bill' }))
    expect(host.dismissed()).toBe(1)
  })

  it('shows one calm screen when the venue is checking the payment, never asking to pay twice', () => {
    for (const state of ['unconfirmed', 'stranded', 'capture_failed'] as const) {
      const host = fakeHost({ ...base(), payment: paymentOf({ state, form: null }) })
      const { sheet } = openPay(host)
      expect(within(sheet).getByText('The venue is checking the payment'), state).toBeTruthy()
      expect(
        within(sheet).getByText(
          'You don’t need to do anything. If you have a question, call a waiter.',
        ),
        state,
      ).toBeTruthy()
      expect(within(sheet).queryByRole('button', { name: 'Pay again' }), state).toBeNull()
      expect(sheet.textContent).not.toMatch(/captured|stranded|unconfirmed/)
      cleanup()
    }
  })

  it('words each end with nothing charged, offering Pay again only where it is safe', () => {
    const cases: [string | null, string, boolean][] = [
      ['busy', 'Paying in the app is busy, try again in a minute or call a waiter.', true],
      [
        'check_failed',
        'Your bill changed just before paying. Nothing was charged. Check the bill and try again.',
        true,
      ],
      [
        'bill_changed',
        'Your bill changed just before paying. Nothing was charged. Check the bill and try again.',
        true,
      ],
      ['expired', 'Your time ran out. Nothing was charged.', true],
      [
        'paying_paused',
        'Card payments are paused right now. Nothing was charged. Ask your waiter.',
        false,
      ],
      [
        'isolate_refused',
        'We couldn’t prepare this payment. Nothing was charged. Ask your waiter.',
        false,
      ],
      [
        'not_on_till',
        'The payment wasn’t completed. Nothing was charged. Any amount your bank reserved will be released.',
        true,
      ],
      [
        'item_unavailable',
        'Something ran out, so nothing was sent and nothing was charged. Pay for the rest when you’re ready.',
        false,
      ],
      [
        'enter_refused',
        'We couldn’t send this order. Nothing was charged. Please call a waiter.',
        false,
      ],
      ['cancelled', 'Payment cancelled. Nothing was charged.', false],
      ['paying_not_offered', 'Ask your waiter to pay.', false],
      [
        'below_minimum',
        'Card payments start at €0.50. Nothing was charged. Add an item or ask your waiter.',
        false,
      ],
    ]
    for (const [reason, words, again] of cases) {
      const host = fakeHost({
        ...base(),
        payment: paymentOf({ state: 'released', reason, form: null }),
      })
      const { sheet } = openPay(host)
      expect(within(sheet).getByText(words), String(reason)).toBeTruthy()
      expect(
        within(sheet).queryByRole('button', { name: 'Pay again' }) !== null,
        String(reason),
      ).toBe(again)
      expect(within(sheet).getByRole('button', { name: 'Back to the bill' })).toBeTruthy()
      cleanup()
    }
  })

  it('words a pay-first sent order ended "No receipt" as ordered and not charged, and a bill payment as not completed', () => {
    const first = fakeHost({
      ...base(),
      payment: paymentOf({
        state: 'released',
        reason: 'no_receipt',
        mode: 'pay_first',
        form: null,
      }),
    })
    const { sheet } = openPay(first)
    expect(
      within(sheet).getByText(
        'Nothing was charged. Your order went through, and your waiter will take the payment.',
      ),
    ).toBeTruthy()
    expect(within(sheet).queryByRole('button', { name: 'Pay again' })).toBeNull()
    cleanup()
    const bill = fakeHost({
      ...base(),
      payment: paymentOf({ state: 'released', reason: 'no_receipt', mode: 'bill', form: null }),
    })
    expect(
      within(openPay(bill).sheet).getByText(
        'The payment wasn’t completed. Nothing was charged. Any amount your bank reserved will be released.',
      ),
    ).toBeTruthy()
  })

  it('offers Call a waiter on the failure screens where the venue takes calls', async () => {
    const host = fakeHost({
      ...base(),
      payment: paymentOf({ state: 'released', reason: 'busy', form: null }),
    })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Call a waiter' }))
    await waitFor(() => expect(host.of('service.request')).toHaveLength(1))
    expect(host.of('service.request')[0]?.command).toMatchObject({ request: 'waiter' })
  })
})

describe('the review of #195 (D127)', () => {
  const greyed = (n: number) =>
    tableBillOf([
      tableLine(1, 'House wine', 1250, { beingPaid: n >= 1 }),
      tableLine(2, 'Mojito', 1000, { beingPaid: n >= 1 }),
    ])

  it('"Pay again" goes back to choosing with the ticks kept, and Pay takes the guarded path', async () => {
    const host = fakeHost(base())
    const { page, sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    fireEvent.click(payButton(sheet, 'Pay €22.50'))
    await waitFor(() => expect(host.of('pay.start')).toHaveLength(1))
    await act(async () => host.of('pay.start')[0]?.answer())
    // The payment runs: the server marks its own lines being paid (it must not empty the ticks).
    page.update({ tableBill: greyed(1), payment: paymentOf({ state: 'held', form: null }) })
    page.update({ payment: paymentOf({ state: 'released', reason: 'busy', form: null }) })
    fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Pay' })).getByRole('button', {
        name: 'Pay again',
      }),
    )
    expect(host.dismissed()).toBe(1)
    // It sent nothing itself.
    expect(host.of('pay.start')).toHaveLength(1)
    // The host drops the payment and the lines are free again.
    page.update({ tableBill: greyed(0), payment: null })
    const back = screen.getByRole('dialog', { name: 'Pay' })
    const boxes = within(back).getAllByRole('checkbox') as HTMLInputElement[]
    expect(boxes.map((box) => box.checked)).toEqual([true, true])
    fireEvent.click(payButton(back, 'Pay €22.50'))
    await waitFor(() => expect(host.of('pay.start')).toHaveLength(2))
    expect(host.of('pay.start')[1]?.command.pick).toEqual({
      kind: 'lines',
      lines: [
        { lineId: bn(1), quantity: '1' },
        { lineId: bn(2), quantity: '1' },
      ],
    })
  })

  it('never sends a tip where none is offered, however it was chosen before', async () => {
    const host = fakeHost(base())
    const { page, sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    fireEvent.click(within(sheet).getByRole('button', { name: '10 %' }))
    page.update({ ordering: { state: 'on', tips: false } })
    const after = screen.getByRole('dialog', { name: 'Pay' })
    expect(after.querySelector('[data-slot="pay.tip.row"]')).toBeNull()
    fireEvent.click(payButton(after, 'Pay €22.50'))
    await waitFor(() => expect(host.of('pay.start')).toHaveLength(1))
    expect(host.of('pay.start')[0]?.command).toMatchObject({ tipPercent: null, tipMinor: null })
  })

  it('words the venue\'s smallest payment and "too many tries" from the shell\'s one helper', async () => {
    const host = fakeHost({ ...base(), paying: payingOf({ minCardMinor: 100 }) })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    fireEvent.click(payButton(sheet, 'Pay €22.50'))
    await waitFor(() => expect(host.of('pay.start')).toHaveLength(1))
    await act(async () =>
      host.of('pay.start')[0]?.answer({ status: 'rejected', code: 'below_minimum' }),
    )
    expect(
      within(sheet).getByText('Card payments start at €1.00. Add an item or ask your waiter.'),
    ).toBeTruthy()
    fireEvent.click(payButton(sheet, 'Pay €22.50'))
    await waitFor(() => expect(host.of('pay.start')).toHaveLength(2))
    await act(async () =>
      host.of('pay.start')[1]?.answer({ status: 'rejected', code: 'rate_limited' }),
    )
    expect(within(sheet).getByText('Too many tries. Wait a moment and try again.')).toBeTruthy()
  })

  it('names the venue on the processor line from the paying state, never "for ."', () => {
    const { sheet } = openPay(fakeHost({ ...base(), paying: payingOf({ venueName: 'Club X' }) }))
    expect(
      within(sheet).getByText('Payment processed by The processor for Club X EOOD.'),
    ).toBeTruthy()
  })

  it('says why the bill is hidden without a location pass, with Allow location and Call a waiter', () => {
    const host = fakeHost({
      location: { state: 'needed', prompt: 'none', consent: 'unknown', venueName: 'Club X' },
      tableBill: null,
      paying: payingOf(),
    })
    const { sheet } = openPay(host)
    expect(within(sheet).getByText('The bill shows only at the table')).toBeTruthy()
    expect(within(sheet).getByRole('button', { name: 'Call a waiter' })).toBeTruthy()
    expect(sheet.querySelector('[data-slot="pay.start"]')).toBeNull()
  })

  it('draws the table on the Paid screen', () => {
    const host = fakeHost({ ...base(), payment: paymentOf({ state: 'captured', form: null }) })
    drawFace(host, undefined, { tableLabel: '12' })
    fireEvent.click(screen.getByRole('button', { name: 'Pay' }))
    const sheet = screen.getByRole('dialog', { name: 'Pay' })
    expect(sheet.querySelector('[data-slot="pay.table"]')?.textContent).toBe('Table 12')
  })

  it('offers Call a waiter on the card screen too', async () => {
    const host = fakeHost({ ...base(), payment: paymentOf() })
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Call a waiter' }))
    await waitFor(() => expect(host.of('service.request')).toHaveLength(1))
  })

  it("gives the card form the guest's language and the failure words", () => {
    const host = fakeHost({ ...base(), payment: paymentOf() })
    openPay(host)
    expect(host.forms[0]).toMatchObject({ locale: 'en' })
    expect(host.forms[0]?.failedText).toBe(
      'The card form didn’t load. Try again or ask your waiter.',
    )
  })
})

describe('every stage of a payment (the contract every face passes)', () => {
  for (const scenario of payScenarios()) {
    it(`draws ${scenario.name}: the slot ${scenario.slot ? 'is' : 'is not'} mounted, Paid ${scenario.paid ? 'shows' : 'does not show'}`, () => {
      const host = fakeHost({
        tableBill: payingBill(),
        paying: payingView(),
        payment: scenario.payment,
      })
      drawFace(host)
      fireEvent.click(screen.getByRole('button', { name: 'Pay' }))
      const sheet = screen.getByRole('dialog', { name: 'Pay' })
      expect(sheet.querySelector('[data-pay-screen]')?.getAttribute('data-pay-screen')).toBe(
        scenario.screen,
      )
      expect(host.forms.length).toBe(scenario.slot ? 1 : 0)
      expect(sheet.querySelector('[data-slot="pay.number"]') !== null).toBe(scenario.paid)
      expect(sheet.textContent).not.toMatch(
        /\b(isolated|queued|stranded|capture_failed|unconfirmed|entered)\b/,
      )
    })
  }
})

describe('paid in the app (#197, D127 1.2)', () => {
  it('draws the sitting’s paid lines greyed under "Paid in the app" on the pay sheet, naming no payer', () => {
    const host = fakeHost({
      ...base(),
      tableBill: tableBillOf(undefined, { paidLines: PAID_LINES }),
    })
    const { sheet } = openPay(host)
    const section = sheet.querySelector('[data-slot="bill.paid"]')
    expect(section?.querySelector('h4')?.textContent).toBe('Paid in the app')
    const rows = [...(section?.querySelectorAll('li') ?? [])]
    expect(rows.map((row) => row.textContent)).toEqual([
      'Gin & tonic ×2 · €18.00',
      'Nachos · €9.00',
    ])
    for (const row of rows) {
      expect(row.hasAttribute('data-paid-in-app')).toBe(true)
      // Greyed: nothing to tick.
      expect(row.querySelector('input')).toBeNull()
    }
    // The ticks are the open lines' only.
    expect(within(sheet).getAllByRole('checkbox')).toHaveLength(2)
  })

  it('draws them on the bill as well, even when nothing is left to pay', () => {
    const host = fakeHost({
      tableBill: tableBillOf([], { paidLines: PAID_LINES }),
      paying: payingOf(),
      ordering: { state: 'on' as const, tips: true },
    })
    drawFace(host)
    fireEvent.click(screen.getByRole('button', { name: 'Your table’s bill' }))
    const bill = screen.getByRole('dialog', { name: 'Your table’s bill' })
    expect(bill.querySelector('[data-slot="bill.paid"]')?.textContent).toContain('Nachos · €9.00')
  })

  it('names each paid line in the guest’s language, and "Other item" where it has no name', () => {
    const host = fakeHost({
      ...base(),
      tableBill: tableBillOf(undefined, {
        paidLines: [
          { name: { en_US: 'Gin & tonic', bg_BG: 'Джин тоник' }, quantity: '2', amountMinor: 1800 },
          { name: null, quantity: '1', amountMinor: 900 },
        ],
      }),
    })
    drawFace(host, orderingView('bg_BG'))
    fireEvent.click(document.querySelector('[data-slot="menu.pay"]') as HTMLElement)
    const rows = [
      ...(screen.getByRole('dialog').querySelectorAll('[data-slot="bill.paid"] li') ?? []),
    ]
    expect(rows[0]?.textContent).toContain('Джин тоник ×2')
    expect(rows[1]?.textContent).toContain('Друг артикул')
  })

  it('when everything is paid, shows the paid lines alone: no choosing, no totals, no Pay', () => {
    const host = fakeHost({
      ...base(),
      tableBill: tableBillOf([], { paidLines: PAID_LINES, owedMinor: 0, totalMinor: 0 }),
    })
    const { sheet } = openPay(host)
    expect(sheet.querySelector('[data-slot="bill.paid"]')).not.toBeNull()
    expect(sheet.textContent).not.toContain('What are you paying for?')
    expect(sheet.querySelector('[data-slot="pay.start"]')).toBeNull()
    expect(sheet.querySelector('[data-slot="pay.whole"]')).toBeNull()
    expect(sheet.querySelector('[data-slot="pay.tip.row"]')).toBeNull()
    expect(sheet.textContent).not.toContain('Left to pay')
  })

  it('shows the choosing as usual while a line is still free to pay', () => {
    const { sheet } = openPay(
      fakeHost({ ...base(), tableBill: tableBillOf(undefined, { paidLines: PAID_LINES }) }),
    )
    expect(sheet.textContent).toContain('What are you paying for?')
    expect(sheet.querySelector('[data-slot="pay.start"]')).not.toBeNull()
  })

  it('leaves "Nothing has been ordered yet" off the bill once lines were paid in the app', () => {
    const host = fakeHost({
      tableBill: tableBillOf([], { paidLines: PAID_LINES }),
      paying: payingOf(),
      ordering: { state: 'on' as const, tips: true },
    })
    drawFace(host)
    fireEvent.click(screen.getByRole('button', { name: 'Your table’s bill' }))
    const bill = screen.getByRole('dialog', { name: 'Your table’s bill' })
    expect(bill.querySelector('.ro-empty')).toBeNull()
    expect(bill.querySelector('[data-slot="bill.paid"]')).not.toBeNull()
  })

  it('draws nothing for a bill with no paid lines', () => {
    const { sheet } = openPay(fakeHost(base()))
    expect(sheet.querySelector('[data-slot="bill.paid"]')).toBeNull()
    expect(sheet.textContent).not.toContain('Paid in the app')
  })
})

describe('the Payment confirmation (#197, D127 1.4)', () => {
  const paid = () =>
    fakeHost({
      ...base(),
      payment: paymentOf({
        state: 'captured',
        form: null,
        tipMinor: 250,
        amountMinor: 2500,
        paidAt: '2026-10-29T19:42:00.000Z',
      }),
    })

  it('is offered on the Paid screen, and only there', () => {
    const { sheet } = openPay(paid())
    expect(within(sheet).getByRole('button', { name: 'Payment confirmation' })).toBeTruthy()
    cleanup()
    for (const scenario of payScenarios().filter((s) => s.screen !== 'paid')) {
      const host = fakeHost({ ...base(), payment: scenario.payment })
      const { sheet: other } = openPay(host)
      expect(other.querySelector('[data-slot="pay.confirmation.toggle"]'), scenario.name).toBeNull()
      cleanup()
    }
  })

  it('shows the venue, the time on its clock, the lines, tip, total, "Paid by card" and the number', () => {
    const { sheet } = openPay(paid())
    fireEvent.click(within(sheet).getByRole('button', { name: 'Payment confirmation' }))
    const page = sheet.querySelector('[data-slot="pay.confirmation"]') as HTMLElement
    expect(within(page).getByText('Payment confirmation')).toBeTruthy()
    expect(page.querySelector('[data-slot="pay.confirmation.venue"]')?.textContent).toBe('Club X')
    // 19:42 UTC is 21:42 in Sofia.
    expect(page.querySelector('[data-slot="pay.confirmation.when"]')?.textContent).toContain('9:42')
    expect(page.textContent).toContain('House wine · €12.50')
    expect(page.textContent).toContain('Tip€2.50')
    expect(page.textContent).toContain('Total€25.00')
    expect(page.textContent).toContain('Paid by card')
    expect(page.textContent).toContain('Payment number: K7Q4M')
    expect(page.querySelector('[data-slot="pay.confirmation.note"]')?.textContent).toBe(
      'This is not your receipt. Your waiter brings the venue’s receipt.',
    )
    expect(within(page).getByRole('button', { name: 'Save' })).toBeTruthy()
  })

  it('does not look like a receipt: no tax header, VAT, receipt number, QR code, link or fiscal word', () => {
    const { sheet } = openPay(paid())
    fireEvent.click(within(sheet).getByRole('button', { name: 'Payment confirmation' }))
    const page = sheet.querySelector('[data-slot="pay.confirmation"]') as HTMLElement
    for (const pattern of RECEIPT_LOOK) {
      expect(page.textContent ?? '', String(pattern)).not.toMatch(pattern)
    }
    expect(page.querySelector('a, img, canvas, svg, iframe')).toBeNull()
  })

  it('says the same in Bulgarian, with no "бон" and no "фискал"', () => {
    drawFace(paid(), orderingView('bg_BG'))
    fireEvent.click(document.querySelector('[data-slot="menu.pay"]') as HTMLElement)
    const sheet = screen.getByRole('dialog')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Потвърждение за плащане' }))
    const confirmation = sheet.querySelector('[data-slot="pay.confirmation"]') as HTMLElement
    expect(confirmation.textContent).toContain('Платено с карта')
    expect(confirmation.textContent).toContain('Номер на плащането: K7Q4M')
    expect(confirmation.textContent).toContain(
      'Това не е касова бележка. Касовата бележка за плащането ви носи сервитьорът.',
    )
    expect(confirmation.textContent).toContain('Запази')
    for (const pattern of RECEIPT_LOOK) expect(confirmation.textContent ?? '').not.toMatch(pattern)
    expect(sheet.textContent).not.toMatch(/(?<!\p{L})бон/u)
  })

  it('saves an image on the phone through a blob file and sends nothing', async () => {
    const record = recordSaving()
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    try {
      const host = paid()
      const { sheet } = openPay(host)
      fireEvent.click(within(sheet).getByRole('button', { name: 'Payment confirmation' }))
      // The image is drawn as the page opens, before any tap on Save.
      expect(record.images).toHaveLength(1)
      fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(record.downloads).toHaveLength(1))
      expect(record.downloads[0]).toEqual({ href: 'blob:test/1', name: 'payment-K7Q4M.png' })
      expect(record.images).toHaveLength(1)
      // No server link: nothing was fetched and no command went to the host.
      expect(fetch).not.toHaveBeenCalled()
      expect(host.of('pay.start')).toHaveLength(0)
      // The link is revoked soon (the shell's test holds the time), never kept.
      expect(record.made).toEqual(['blob:test/1'])
    } finally {
      record.restore()
      vi.unstubAllGlobals()
    }
  })

  it('says one line when a Save fails, and no success line either way', async () => {
    const record = recordSaving()
    const broken = HTMLCanvasElement.prototype as unknown as Record<string, unknown>
    broken.toBlob = (done: (blob: Blob | null) => void) => done(null)
    try {
      const { sheet } = openPay(paid())
      fireEvent.click(within(sheet).getByRole('button', { name: 'Payment confirmation' }))
      fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }))
      await waitFor(() =>
        expect(sheet.querySelector('[data-slot="pay.confirmation.failed"]')?.textContent).toBe(
          'Couldn’t save. Try again.',
        ),
      )
      expect(record.downloads).toHaveLength(0)
      expect(sheet.textContent).not.toMatch(/saved/i)
    } finally {
      record.restore()
    }
  })

  it('opens with the focus on its heading, names itself in aria-controls, and closes with "Back"', () => {
    const { sheet } = openPay(paid())
    const toggle = within(sheet).getByRole('button', { name: 'Payment confirmation' })
    expect(toggle.getAttribute('aria-controls')).toBe('ro-pay-confirmation')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    const page = sheet.querySelector('#ro-pay-confirmation') as HTMLElement
    expect(page).not.toBeNull()
    expect(document.activeElement).toBe(page.querySelector('h3'))
    // "Back" is the first control of the card; it closes it and the focus returns to the opener.
    const close = page.querySelector('[data-slot="pay.confirmation.close"]') as HTMLElement
    expect(close.textContent).toBe('Back')
    expect(page.firstElementChild).toBe(close)
    fireEvent.click(close)
    expect(sheet.querySelector('#ro-pay-confirmation')).toBeNull()
    expect(document.activeElement).toBe(
      sheet.querySelector('[data-slot="pay.confirmation.toggle"]'),
    )
  })
})

describe('the venue’s electronic receipt (#186, D127)', () => {
  const withReceipt = () => ({ ...base(), paying: payingOf({ electronicReceipt: true }) })
  const field = (sheet: HTMLElement) =>
    sheet.querySelector<HTMLInputElement>('[data-slot="pay.receipt.email"]')

  it('draws the email field only where the host offers it, under the guide’s words', () => {
    const { sheet } = openPay(fakeHost(withReceipt()))
    const input = field(sheet)
    expect(input?.type).toBe('email')
    expect(within(sheet).getByLabelText('Receipt by email (optional)')).toBe(input)
    expect(input?.value).toBe('')
    cleanup()
    const off = openPay(fakeHost(base())).sheet
    expect(field(off)).toBeNull()
    expect(off.textContent).not.toContain('Receipt by email')
  })

  it('sends the typed address with Pay, nothing when it is empty, and greys Pay for a bad one', async () => {
    const host = fakeHost(withReceipt())
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    fireEvent.click(payButton(sheet, 'Pay €22.50'))
    await waitFor(() => expect(host.of('pay.start')).toHaveLength(1))
    expect('receiptEmail' in (host.of('pay.start')[0]?.command ?? {})).toBe(false)
    await act(async () =>
      host.of('pay.start')[0]?.answer({ status: 'rejected', code: 'bill_changed' }),
    )

    fireEvent.change(field(sheet) as HTMLElement, { target: { value: 'ana@' } })
    expect(field(sheet)?.getAttribute('aria-invalid')).toBe('true')
    // The reason is on the screen and the field points at it.
    const help = sheet.querySelector('[data-slot="pay.blocked"]')
    expect(help?.textContent).toBe('Check the email address')
    expect(field(sheet)?.getAttribute('aria-describedby')).toBe(help?.id)
    expect(payButton(sheet, 'Pay €22.50').hasAttribute('disabled')).toBe(true)

    fireEvent.change(field(sheet) as HTMLElement, { target: { value: ' ana@example.com ' } })
    expect(field(sheet)?.getAttribute('aria-invalid')).toBe('false')
    fireEvent.click(payButton(sheet, 'Pay €22.50'))
    await waitFor(() => expect(host.of('pay.start')).toHaveLength(2))
    expect(host.of('pay.start')[1]?.command).toMatchObject({ receiptEmail: 'ana@example.com' })
  })

  it('never sends an address where none is offered', async () => {
    const host = fakeHost(base())
    const { sheet } = openPay(host)
    fireEvent.click(within(sheet).getByRole('button', { name: 'The whole bill' }))
    fireEvent.click(payButton(sheet, 'Pay €22.50'))
    await waitFor(() => expect(host.of('pay.start')).toHaveLength(1))
    expect('receiptEmail' in (host.of('pay.start')[0]?.command ?? {})).toBe(false)
  })

  const paid = (receiptEmailed: 'sent' | 'requested' | null, receiptEmail: string | null) => ({
    ...base(),
    payment: paymentOf({
      state: 'captured',
      form: null,
      tipMinor: 250,
      amountMinor: 2500,
      paidAt: '2026-10-29T19:42:00.000Z',
      receiptEmailed,
      receiptEmail,
    }),
  })

  it('says on the Paid screen what went out: sent, requested, or the waiter’s paper', () => {
    const { sheet } = openPay(fakeHost(paid('sent', 'ana@example.com')))
    expect(sheet.querySelector('[data-slot="pay.receipt.line"]')?.textContent).toBe(
      'Show this number to your waiter. Your receipt was sent to ana@example.com.',
    )
    cleanup()
    const requested = openPay(fakeHost(paid('requested', 'ana@example.com'))).sheet
    expect(requested.querySelector('[data-slot="pay.receipt.line"]')?.textContent).toBe(
      'Show this number to your waiter. Your receipt was requested to ana@example.com.',
    )
    cleanup()
    const paper = openPay(fakeHost(paid(null, null))).sheet
    expect(paper.querySelector('[data-slot="pay.receipt.line"]')?.textContent).toBe(
      'Show this number to your waiter. Your waiter brings your receipt.',
    )
  })

  it('says it on the confirmation page too, never looking like a receipt', () => {
    for (const [kind, expected] of [
      ['sent', 'This is not your receipt. Your receipt was sent to ana@example.com.'],
      ['requested', 'This is not your receipt. Your receipt was requested to ana@example.com.'],
    ] as const) {
      const { sheet } = openPay(fakeHost(paid(kind, 'ana@example.com')))
      fireEvent.click(within(sheet).getByRole('button', { name: 'Payment confirmation' }))
      const note = sheet.querySelector('[data-slot="pay.confirmation.note"]')?.textContent ?? ''
      expect(note).toBe(expected)
      for (const pattern of RECEIPT_LOOK) expect(note).not.toMatch(pattern)
      cleanup()
    }
  })
})

describe('a payment that has not settled while its sheet is closed (#293, DA-24)', () => {
  const w = stringsFor('en_US').services
  const line = () => document.querySelector('[data-slot="menu.pay_progress"]')

  it('says so in a slim line at the top of the menu, and a tap opens the payment', () => {
    const host = fakeHost({
      tableBill: tableBillOf(),
      paying: payingOf(),
      payment: paymentOf({ state: 'held', form: null }),
    })
    drawFace(host)
    // The guest closed the browser or came back from a redirect: no sheet is open, and the menu
    // alone used to show nothing of the payment.
    expect(line()?.textContent).toBe(w.paying.inProgress)
    fireEvent.click(line() as Element)
    expect(screen.getByRole('dialog', { name: 'Pay' })).toBeTruthy()
    // While the sheet is open the line goes: the payment's own screen speaks there.
    expect(line()).toBeNull()
  })

  it('opens the bag for a pay-first sent order, where that payment’s screens live', () => {
    const host = fakeHost({
      order: orderOf(),
      ordering: { state: 'on', notesAndOptions: true, payFirst: 'on' },
      paying: payingOf(),
      payment: paymentOf({ mode: 'pay_first', state: 'queued', form: null }),
    })
    drawFace(host)
    fireEvent.click(line() as Element)
    expect(screen.getByRole('dialog', { name: 'Your bag' })).toBeTruthy()
  })

  it('goes once the payment has settled, and is never there without one', () => {
    const page = drawFace(
      fakeHost({
        tableBill: tableBillOf(),
        paying: payingOf(),
        payment: paymentOf({ state: 'held', form: null }),
      }),
    )
    expect(line()).not.toBeNull()
    page.update({ payment: paymentOf({ state: 'captured', form: null, amountMinor: 2250 }) })
    expect(line()).toBeNull()
    page.update({ payment: null })
    expect(line()).toBeNull()
  })
})

describe('the 11-18 screen review (lane 3 S1, S14)', () => {
  it('says there is nothing to pay on an empty bill, with the way back to the menu, never "Pay €0.00"', async () => {
    const host = fakeHost({ ...base(), tableBill: tableBillOf([]) })
    const { sheet } = openPay(host)
    expect(sheet.querySelector('[data-slot="pay.empty"]')?.textContent).toContain(
      'Nothing to pay yet',
    )
    expect(within(sheet).queryByRole('button', { name: /^Pay/ })).toBeNull()
    expect(within(sheet).queryByRole('checkbox')).toBeNull()
    fireEvent.click(within(sheet).getByRole('button', { name: 'Back to the menu' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('opens from the bill’s "Pay €22.50" with the whole bill ticked and Pay ready for that amount', () => {
    drawFace(fakeHost(base()))
    fireEvent.click(screen.getByRole('button', { name: 'Your table’s bill' }))
    const bill = screen.getByRole('dialog', { name: 'Your table’s bill' })
    fireEvent.click(within(bill).getByRole('button', { name: /^Pay/ }))
    const sheet = screen.getByRole('dialog', { name: 'Pay' })
    for (const box of within(sheet).getAllByRole('checkbox') as HTMLInputElement[]) {
      expect(box.checked).toBe(true)
    }
    expect(payButton(sheet, 'Pay €22.50').hasAttribute('disabled')).toBe(false)
  })

  it('says nothing is to pay only on a complete reading: a failed or offline one keeps its own line (D72, D121)', () => {
    const failed = openPay(
      fakeHost({ ...base(), tableBill: tableBillOf([], { complete: false }) }),
    ).sheet
    expect(failed.querySelector('[data-slot="pay.empty"]')).toBeNull()
    expect(failed.querySelector('[data-slot="pay.blocked"]')?.textContent).toBe(
      'We can’t read the bill right now. We keep trying.',
    )
    expect(failed.textContent).not.toContain('Nothing to pay yet')
    cleanup()
    resetPage()
    const offline = openPay(
      fakeHost({ ...base(), tableBill: tableBillOf([]), offline: true }),
    ).sheet
    expect(offline.querySelector('[data-slot="pay.empty"]')).toBeNull()
    expect(offline.querySelector('[data-slot="pay.blocked"]')?.textContent).toBe(
      'Weak connection. Nothing new was sent yet, we keep trying.',
    )
    cleanup()
    resetPage()
    const none = openPay(fakeHost({ ...base(), tableBill: null, offline: true })).sheet
    expect(none.querySelector('[data-slot="pay.offline"]')?.textContent).toBe(
      'Weak connection. Nothing new was sent yet, we keep trying.',
    )
    expect(none.textContent).not.toContain('Nothing to pay yet')
  })

  it('leaves a line another phone is paying unticked when it opens from the bill’s Pay', () => {
    drawFace(
      fakeHost({
        ...base(),
        tableBill: tableBillOf([
          tableLine(1, 'Wine', 900),
          tableLine(2, 'Gin', 700, { beingPaid: true }),
        ]),
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Your table’s bill' }))
    const bill = screen.getByRole('dialog', { name: 'Your table’s bill' })
    fireEvent.click(within(bill).getByRole('button', { name: /^Pay/ }))
    const sheet = screen.getByRole('dialog', { name: 'Pay' })
    // The one free line is ticked; the Gin has no box, and Pay covers the Wine alone.
    const boxes = within(sheet).getAllByRole('checkbox') as HTMLInputElement[]
    expect(boxes.map((box) => box.checked)).toEqual([true])
    expect(payButton(sheet, 'Pay €9.00').hasAttribute('disabled')).toBe(false)
  })

  it('ticks nothing when the pay sheet opens any other way', () => {
    const { sheet } = openPay(fakeHost(base()))
    for (const box of within(sheet).getAllByRole('checkbox') as HTMLInputElement[]) {
      expect(box.checked).toBe(false)
    }
  })

  it('draws the second step’s Tip row only where a tip can be set or was, and its button says Confirm', () => {
    const noTips = fakeHost({
      ...base(),
      ordering: { state: 'on', tips: false },
      payment: paymentOf(),
    })
    const { sheet } = openPay(noTips)
    expect(sheet.textContent).not.toContain('Tip€')
    expect(noTips.forms[0]).toMatchObject({ label: 'Confirm €22.50' })
    cleanup()
    resetPage()
    const tipped = openPay(fakeHost({ ...base(), payment: paymentOf({ tipMinor: 250 }) }))
    expect(tipped.sheet.textContent).toContain('Tip€2.50')
  })
})

describe("paying a linked group's bill (#542, D160 §2)", () => {
  const w = stringsFor('en_US').services.paying
  const wine = tableLine(1, 'House wine', 1250)
  const mojito = tableLine(2, 'Mojito', 1000)
  const beer = tableLine(3, 'Beer', 500)
  /** Table 7 (this phone's: wine, mojito) and table 4 (beer), one party. */
  const group = (options: { paysAcross?: boolean; fourRead?: boolean } = {}) => {
    const own = tableBillOf([wine, mojito])
    const other = tableBillOf([beer])
    const read = options.fourRead ?? true
    return {
      ...base(),
      tableBill: own,
      tableGroup: {
        complete: read,
        totalMinor: 2750,
        paidMinor: 0,
        owedMinor: 2750,
        paysAcross: options.paysAcross ?? true,
        tables: [
          {
            label: '4',
            own: false,
            complete: read,
            totalMinor: 500,
            paidMinor: 0,
            owedMinor: 500,
            parts: other.parts,
            paidLines: [],
          },
          {
            label: '7',
            own: true,
            complete: true,
            totalMinor: 2250,
            paidMinor: 0,
            owedMinor: 2250,
            parts: own.parts,
            paidLines: [],
          },
        ],
      },
    }
  }
  const tableAt = (sheet: HTMLElement, index: number) =>
    sheet.querySelectorAll<HTMLElement>('[data-slot="pay.group.table"]')[index] as HTMLElement

  it('pays the whole group: every member table under its heading, one Pay over all their lines', async () => {
    const host = fakeHost(group())
    const { sheet } = openPay(host)
    expect(
      [...sheet.querySelectorAll('[data-slot="pay.group.table"] header')].map((h) => h.textContent),
    ).toEqual(['Table 4', `Table 7${w.yourTable}`])
    fireEvent.click(payButton(sheet, 'The whole bill'))
    for (const box of within(sheet).getAllByRole('checkbox') as HTMLInputElement[]) {
      expect(box.checked).toBe(true)
    }
    fireEvent.click(payButton(sheet, 'Pay €27.50'))
    await waitFor(() => expect(host.of('pay.start')).toHaveLength(1))
    // Every member's lines, as the phone saw them: one payment over both tables.
    expect(host.of('pay.start')[0]?.command).toMatchObject({
      pick: {
        kind: 'lines',
        lines: [{ lineId: beer.id }, { lineId: wine.id }, { lineId: mojito.id }],
      },
      seen: [
        { lineId: beer.id, amountMinor: 500 },
        { lineId: wine.id, amountMinor: 1250 },
        { lineId: mojito.id, amountMinor: 1000 },
      ],
    })
  })

  it('marks one scope pressed: the whole bill alone once everything is ticked', () => {
    const { sheet } = openPay(fakeHost(group()))
    const pressed = () =>
      [...sheet.querySelectorAll('[data-design-part="pay.scope"]')].map((button) =>
        button.getAttribute('aria-pressed'),
      )
    expect(pressed()).toEqual(['false', 'false', 'false'])
    fireEvent.click(payButton(sheet, 'The whole bill'))
    expect(pressed()).toEqual(['true', 'false', 'false'])
    // Un-ticking table 4 leaves table 7 as the one fully ticked table.
    fireEvent.click(within(tableAt(sheet, 0)).getByRole('button', { name: w.wholeTable }))
    expect(pressed()).toEqual(['false', 'false', 'true'])
  })

  it("ticks one table's lines with Whole table, and leaves the other table's ticks alone", () => {
    const { sheet } = openPay(fakeHost(group()))
    const four = tableAt(sheet, 0)
    const seven = tableAt(sheet, 1)
    fireEvent.click(within(seven).getAllByRole('checkbox')[0] as HTMLInputElement)
    fireEvent.click(within(four).getByRole('button', { name: w.wholeTable }))
    expect((within(four).getByRole('checkbox') as HTMLInputElement).checked).toBe(true)
    expect(
      within(four).getByRole('button', { name: w.wholeTable }).getAttribute('aria-pressed'),
    ).toBe('true')
    expect(
      (within(seven).getAllByRole('checkbox') as HTMLInputElement[]).map((box) => box.checked),
    ).toEqual([true, false])
    expect(payButton(sheet, 'Pay €17.50')).toBeTruthy()
    fireEvent.click(within(four).getByRole('button', { name: w.wholeTable }))
    expect((within(four).getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
    expect(payButton(sheet, 'Pay €12.50')).toBeTruthy()
  })

  it("holds back a table that can't be read now: its lines untickable, Try again, Call a waiter, no whole bill", () => {
    const host = fakeHost(group({ fourRead: false }))
    const { sheet } = openPay(host)
    const four = tableAt(sheet, 0)
    expect(within(four).queryByRole('checkbox')).toBeNull()
    expect(within(four).getByText(/Beer · €5\.00/)).toBeTruthy()
    expect(within(four).queryByRole('button', { name: w.wholeTable })).toBeNull()
    expect(within(four).getByText(w.tableNotRead)).toBeTruthy()
    expect(within(four).getByRole('button', { name: /call a waiter/i })).toBeTruthy()
    fireEvent.click(within(four).getByRole('button', { name: 'Try again' }))
    expect(host.refreshed()).toBe(1)
    expect(payButton(sheet, 'The whole bill').hasAttribute('disabled')).toBe(true)
    // This table's own lines still pay.
    expect(within(tableAt(sheet, 1)).getAllByRole('checkbox')).toHaveLength(2)
  })

  it('pays its own table where the POS takes one table at a time, and says so in one line', () => {
    const { sheet } = openPay(fakeHost(group({ paysAcross: false })))
    expect(sheet.querySelector('[data-slot="pay.one_table"]')?.textContent).toBe(w.oneTableAtATime)
    expect(sheet.querySelector('[data-slot="pay.group.table"]')).toBeNull()
    fireEvent.click(payButton(sheet, 'The whole bill'))
    expect(payButton(sheet, 'Pay €22.50')).toBeTruthy()
  })
})
