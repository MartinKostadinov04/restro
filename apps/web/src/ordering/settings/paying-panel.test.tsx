// @vitest-environment jsdom
import type { LegalDetails } from '@restro/core'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  disconnectPayingAction,
  finishConnectionAction,
  saveLegalDetailsAction,
  savePayFirstAction,
  savePayingAction,
  startConnectionAction,
  tickPayingCheckAction,
} from '@/server/settings/paying-actions'
import type { PayingView } from '@/server/settings/paying-view'
import { renderWithIntl } from '@/test-utils'

import messages from '../../../messages/en.json'
import { PayingPanel } from './paying-panel'

vi.mock('@/server/settings/paying-actions', () => ({
  disconnectPayingAction: vi.fn(),
  finishConnectionAction: vi.fn(),
  savePayFirstAction: vi.fn(),
  saveLegalDetailsAction: vi.fn(),
  savePayingAction: vi.fn(),
  startConnectionAction: vi.fn(),
  tickPayingCheckAction: vi.fn(),
}))
vi.mock('@/lib/auth-client', () => ({ authClient: { signIn: { email: vi.fn() } } }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() },
}))
const replace = vi.fn()
const refresh = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace, refresh }),
  usePathname: () => '/venues/vn_0000000000000000000001',
}))

const VENUE = 'vn_0000000000000000000001'
const LEGAL: LegalDetails = {
  name: 'Club Nights EOOD',
  eik: '123456789',
  address: 'Sofia, 1 Example Street',
  privacyUrl: 'https://club.example/privacy',
}
const OK = { ok: true, details: {} } as const

/** A view of a connected account whose card checks are all missing, as the loader would send it. */
function view(overrides: Partial<PayingView> = {}): PayingView {
  // `missing` in an override names the failing checks; the server adds the details while unsaved.
  const failing = (
    overrides.missing ?? ['cardPayments', 'cardTypeInTill', 'paymentTables', 'receiptEmailsOff']
  ).filter((check) => check !== 'legalDetails')
  const legal = overrides.legal ?? null
  const passed = (check: PayingView['checks'][number]['check']) => !failing.includes(check)
  return {
    venueId: VENUE,
    state: 'connected',
    accountName: 'Club Nights',
    checks: [
      { check: 'cardPayments', passed: passed('cardPayments'), source: 'provider' },
      { check: 'cardTypeInTill', passed: passed('cardTypeInTill'), source: 'owner' },
      { check: 'paymentTables', passed: passed('paymentTables'), source: 'venue' },
      { check: 'receiptEmailsOff', passed: passed('receiptEmailsOff'), source: 'owner' },
    ],
    payingOn: false,
    lostReason: null,
    canConnect: true,
    canMinimum: overrides.canConnect ?? true,
    canLegal: overrides.canConnect ?? true,
    canPayFirst: overrides.canConnect ?? true,
    minCardMinor: null,
    providerMinimumMinor: 50,
    currency: 'EUR',
    provider: 'Testpay',
    source: 'Testtill',
    tips: false,
    payFirst: null,
    email: 'owner@example.com',
    // A venue without song requests by default: the two lines about them (#883) are drawn only for
    // one that takes them, so the tests that want them say so.
    songRequests: false,
    publicDetailsNeeded: false,
    barsWithoutPaymentTable: [],
    ...overrides,
    legal,
    missing: legal === null ? [...failing, 'legalDetails'] : failing,
  }
}

beforeEach(() => {
  for (const action of [
    disconnectPayingAction,
    finishConnectionAction,
    savePayFirstAction,
    saveLegalDetailsAction,
    savePayingAction,
    startConnectionAction,
    tickPayingCheckAction,
  ]) {
    vi.mocked(action).mockReset()
  }
  vi.mocked(disconnectPayingAction).mockResolvedValue(OK)
  vi.mocked(savePayingAction).mockResolvedValue(OK)
  vi.mocked(saveLegalDetailsAction).mockResolvedValue(OK)
  vi.mocked(savePayFirstAction).mockResolvedValue(OK)
  vi.mocked(tickPayingCheckAction).mockResolvedValue(OK)
  vi.mocked(finishConnectionAction).mockResolvedValue({ ...OK, ready: false })
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
  replace.mockReset()
  refresh.mockReset()
})

describe('Settings › Paying', () => {
  it('offers Connect and the provider’s lede before anything is connected', () => {
    renderWithIntl(
      <PayingPanel view={view({ state: null, accountName: null })} connection={undefined} />,
    )
    expect(screen.getByRole('button', { name: 'Connect Testpay' })).toBeTruthy()
    expect(screen.getByText(/Guests pay their bill by card/).textContent).toContain('Testpay')
    // The account comes first in the missing list.
    expect(
      within(screen.getByTestId('paying-missing')).getAllByRole('listitem')[0]?.textContent,
    ).toBe('Connect Testpay')
  })

  it('shows the provider’s own requirements as one line, never the raw words', () => {
    renderWithIntl(<PayingPanel view={view()} connection={undefined} />)
    const card = screen.getByTestId('paying-missing-card')
    expect(card.textContent).toContain('Testpay still needs details from you.')
    expect(card.textContent).not.toContain('business details')
    expect(within(card).getByRole('button', { name: 'Continue in Testpay' })).toBeTruthy()
  })

  it('sends the owner to the provider’s form from Connect', async () => {
    vi.mocked(startConnectionAction).mockResolvedValue({ ok: false, error: 'payments_off' })
    const user = userEvent.setup()
    renderWithIntl(<PayingPanel view={view({ state: null })} connection={undefined} />)
    await user.click(screen.getByRole('button', { name: 'Connect Testpay' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Card payments are not switched on in this environment.',
        expect.anything(),
      ),
    )
    expect(startConnectionAction).toHaveBeenCalledWith({ venueId: VENUE })
  })

  it('ticks a check at once with Undo, and takes it back', async () => {
    const user = userEvent.setup()
    renderWithIntl(<PayingPanel view={view()} connection={undefined} />)
    await user.click(
      screen.getByRole('checkbox', { name: 'I chose the card payment type in Testtill' }),
    )
    await waitFor(() =>
      expect(tickPayingCheckAction).toHaveBeenCalledWith({
        venueId: VENUE,
        check: 'cardTypeInTill',
        done: true,
      }),
    )
    const toasted = vi.mocked(toast.success).mock.calls[0]
    expect(toasted?.[0]).toBe('Saved')
    const options = toasted?.[1] as { action: { onClick: () => void } } | undefined
    options?.action.onClick()
    await waitFor(() =>
      expect(tickPayingCheckAction).toHaveBeenLastCalledWith({
        venueId: VENUE,
        check: 'cardTypeInTill',
        done: false,
      }),
    )
  })

  describe('the owner ticks wait for an account (#1129)', () => {
    const TILL = 'I chose the card payment type in Testtill'
    const EMAILS = "I turned off Testpay's emails to guests about successful payments"
    const AFTER = 'You can tick this once Testpay is connected.'

    it('shows both ticks disabled, each read with the connect hint, while there is no account', () => {
      renderWithIntl(
        <PayingPanel view={view({ state: null, accountName: null })} connection={undefined} />,
      )
      for (const name of [TILL, EMAILS]) {
        const box = screen.getByRole('checkbox', { name })
        expect(box.hasAttribute('disabled')).toBe(true)
        const hint = document.getElementById(box.getAttribute('aria-describedby') ?? '')
        expect(hint?.textContent).toBe(AFTER)
      }
    })

    it('says only the connect hint under the emails tick while there is no account, song requests or not', () => {
      renderWithIntl(
        <PayingPanel
          view={view({ state: null, accountName: null, songRequests: true })}
          connection={undefined}
        />,
      )
      const item = screen.getByTestId('paying-missing-receiptEmailsOff')
      expect(item.textContent).toContain(AFTER)
      expect(item.textContent).not.toContain('Song requests are the exception')
    })

    it.each(['connecting', 'connected', 'lost_access', 'disconnected'] as const)(
      'makes both ticks ordinary once an account row exists (%s)',
      (state) => {
        renderWithIntl(<PayingPanel view={view({ state })} connection={undefined} />)
        for (const name of [TILL, EMAILS]) {
          const box = screen.getByRole('checkbox', { name })
          expect(box.hasAttribute('disabled')).toBe(false)
          expect(box.getAttribute('aria-describedby')).toBeNull()
        }
        expect(screen.queryByText(AFTER)).toBeNull()
      },
    )

    it('words a refusal for a missing account with its own sentence, not the generic one', async () => {
      vi.mocked(tickPayingCheckAction).mockResolvedValue({ ok: false, error: 'account_missing' })
      const user = userEvent.setup()
      renderWithIntl(<PayingPanel view={view()} connection={undefined} />)
      await user.click(screen.getByRole('checkbox', { name: TILL }))
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          'Connect a payment provider first.',
          expect.anything(),
        ),
      )
    })
  })

  it('says, per bar, that it has no payment table yet, with the same words as the Table manager', () => {
    renderWithIntl(
      <PayingPanel
        view={view({ barsWithoutPaymentTable: ['Roof bar', null] })}
        connection={undefined}
      />,
    )
    expect(screen.getAllByTestId('paying-missing-bar').map((line) => line.textContent)).toEqual([
      'Roof bar: no payment table yet. Tag one of its tables Payment.',
      'No bar: no payment table yet. Tag one of its tables Payment.',
    ])
  })

  it('links the payment-table item to the Table manager', () => {
    renderWithIntl(<PayingPanel view={view()} connection={undefined} />)
    const link = screen.getByRole('link', { name: 'Go to the Table manager' })
    expect(link.getAttribute('href')).toBe(`/venues/${VENUE}/tables`)
  })

  it('lists the details as one missing check until they are saved, then not', () => {
    const { rerender } = renderWithIntl(<PayingPanel view={view()} connection={undefined} />)
    expect(screen.getByTestId('paying-missing-details')).toBeTruthy()
    rerender(<PayingPanel view={view({ legal: LEGAL })} connection={undefined} />)
    expect(screen.queryByTestId('paying-missing-details')).toBeNull()
  })

  it('says card payments are on, with no missing list, when everything passes', () => {
    renderWithIntl(
      <PayingPanel
        view={view({ payingOn: true, missing: [], legal: LEGAL, tips: true })}
        connection={undefined}
      />,
    )
    expect(screen.getByTestId('paying-on').textContent).toBe('Card payments are on.')
    expect(screen.queryByTestId('paying-missing')).toBeNull()
    expect(screen.getByTestId('paying-tips').textContent).toContain('Guests can add a tip.')
  })

  it('offers Reconnect, not dismissible, on lost access, and a restricted account words it', () => {
    const { rerender } = renderWithIntl(
      <PayingPanel
        view={view({ state: 'lost_access', lostReason: 'access_removed' })}
        connection={undefined}
      />,
    )
    expect(screen.getByTestId('paying-lost').textContent).toContain('Restro lost access')
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy()
    rerender(
      <PayingPanel
        view={view({ state: 'lost_access', lostReason: 'account_restricted' })}
        connection={undefined}
      />,
    )
    expect(screen.getByTestId('paying-lost').textContent).toContain("can't take card payments")
  })

  it('reads the account back on return and says what happened', async () => {
    renderWithIntl(<PayingPanel view={view()} connection="return" />)
    await waitFor(() => expect(finishConnectionAction).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Testpay still needs a few details. Continue when you're ready.",
      ),
    )
    expect(replace).toHaveBeenCalledWith(expect.stringContaining('section=paying'))
    expect(refresh).toHaveBeenCalled()
  })

  it('says the form timed out on a refresh and offers to continue', () => {
    renderWithIntl(<PayingPanel view={view({ state: 'connecting' })} connection="refresh" />)
    expect(screen.getByTestId('paying-connecting').textContent).toContain('form timed out')
    expect(screen.getByRole('button', { name: 'Continue in Testpay' })).toBeTruthy()
  })

  it('drops ?connection=refresh from the address once it has said so', async () => {
    renderWithIntl(<PayingPanel view={view({ state: 'connecting' })} connection="refresh" />)
    await waitFor(() =>
      expect(replace).toHaveBeenCalledWith(expect.stringContaining('section=paying')),
    )
    expect(replace.mock.calls[0]?.[0]).not.toContain('connection=')
    expect(screen.getByTestId('paying-connecting').textContent).toContain('form timed out')
  })

  it('stops the details fields at their stored lengths and strips spaces from a pasted ЕИК', async () => {
    const user = userEvent.setup()
    renderWithIntl(<PayingPanel view={view()} connection={undefined} />)
    expect(screen.getByLabelText('Legal name').getAttribute('maxlength')).toBe('200')
    expect(screen.getByLabelText('Registered address').getAttribute('maxlength')).toBe('300')
    expect(screen.getByLabelText('Privacy notice link').getAttribute('maxlength')).toBe('500')
    await user.type(screen.getByLabelText('Legal name'), LEGAL.name)
    await user.type(screen.getByLabelText('ЕИК (company number)'), '123 456 789')
    await user.type(screen.getByLabelText('Registered address'), LEGAL.address)
    await user.type(screen.getByLabelText('Privacy notice link'), LEGAL.privacyUrl)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(saveLegalDetailsAction).toHaveBeenCalledWith({
        venueId: VENUE,
        legalDetails: LEGAL,
      }),
    )
  })

  it('disconnects only after the dialog', async () => {
    vi.mocked(disconnectPayingAction).mockResolvedValue(OK)
    const user = userEvent.setup()
    renderWithIntl(<PayingPanel view={view()} connection={undefined} />)
    await user.click(screen.getByTestId('paying-account-menu'))
    await user.click(await screen.findByRole('menuitem', { name: 'Disconnect…' }))
    expect(screen.getByRole('dialog').textContent).toContain('Disconnect Testpay?')
    expect(disconnectPayingAction).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(disconnectPayingAction).toHaveBeenCalledWith({ venueId: VENUE }))
  })

  /** Presses Disconnect and confirms it, with the server refusing as given. */
  async function refusedDisconnect(locale: 'en' | 'bg', details?: Record<string, unknown>) {
    vi.mocked(disconnectPayingAction).mockResolvedValue({
      ok: false,
      error: 'payment_in_flight',
      ...(details === undefined ? {} : { details }),
    } as never)
    const user = userEvent.setup()
    renderWithIntl(<PayingPanel view={view()} connection={undefined} />, { locale })
    await user.click(screen.getByTestId('paying-account-menu'))
    await user.click(
      await screen.findByRole('menuitem', { name: locale === 'bg' ? /^Прекъсни/ : 'Disconnect…' }),
    )
    await user.click(screen.getByTestId('paying-disconnect-confirm'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce())
    return vi.mocked(toast.error).mock.calls[0]?.[0]
  }

  const table = { what: 'table', label: '7', numbered: true, releasing: false }
  it.each([
    ['en', table, 'Table 7'],
    ['en', { ...table, label: 'Terrace', numbered: false }, 'Terrace'],
    ['en', { ...table, releasing: true }, 'Table 7, a card hold is still being released'],
    ['en', { what: 'prepayment' }, 'a prepayment for a booking'],
    ['en', { what: 'song_request' }, 'a song request'],
    ['bg', table, 'Маса 7'],
    ['bg', { ...table, label: 'Terrace', numbered: false }, 'Terrace'],
    ['bg', { ...table, releasing: true }, 'Маса 7, задържана сума още се освобождава'],
    ['bg', { what: 'prepayment' }, 'предплащане за резервация'],
    ['bg', { what: 'song_request' }, 'музикална заявка'],
  ] as const)('a refused Disconnect names what is open (%s, %o)', async (locale, open, what) => {
    expect(await refusedDisconnect(locale, open)).toBe(
      locale === 'bg'
        ? `В това заведение има незавършено плащане с карта: ${what}. Прекъснете, щом то приключи.`
        : `A card payment at this venue is still open: ${what}. Disconnect once it has ended.`,
    )
  })

  it.each([
    ['nothing', undefined],
    ['a refund, which never holds Disconnect back', { what: 'refund' }],
    ['a table without its name', { what: 'table' }],
  ])('a refused Disconnect that names %s says only that the change failed', async (_, details) => {
    expect(await refusedDisconnect('en', details)).toBe(messages.ownerSettings.err.failed)
  })

  it('edits the smallest card payment in place and refuses below the provider’s minimum', async () => {
    const user = userEvent.setup()
    renderWithIntl(<PayingPanel view={view()} connection={undefined} />)
    expect(screen.getByTestId('paying-min-value').textContent).toBe("€0.50 (Testpay's minimum)")
    await user.click(screen.getByTestId('paying-min-edit'))
    const input = screen.getByLabelText('Smallest card payment')
    await user.clear(input)
    await user.type(input, '0.20{Enter}')
    expect(screen.getByRole('alert').textContent).toBe("Can't be below €0.50, Testpay's minimum.")
    expect(savePayingAction).not.toHaveBeenCalled()
    await user.clear(input)
    await user.type(input, '1001{Enter}')
    expect(screen.getByRole('alert').textContent).toBe("Can't be above €1,000.00.")
    await user.clear(input)
    await user.type(input, '5{Enter}')
    await waitFor(() =>
      expect(savePayingAction).toHaveBeenCalledWith({
        venueId: VENUE,
        changes: { minCardMinor: 500 },
      }),
    )
  })

  it('saves a changed smallest card payment when the field is left, once, with Undo (#1128)', async () => {
    const user = userEvent.setup()
    renderWithIntl(<PayingPanel view={view()} connection={undefined} />)
    await user.click(screen.getByTestId('paying-min-edit'))
    const input = screen.getByRole('textbox', { name: 'Smallest card payment' })
    await user.clear(input)
    await user.type(input, '5')
    await user.tab()
    await waitFor(() => expect(savePayingAction).toHaveBeenCalledTimes(1))
    expect(savePayingAction).toHaveBeenCalledWith({
      venueId: VENUE,
      changes: { minCardMinor: 500 },
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    const options = vi.mocked(toast.success).mock.calls[0]?.[1] as
      | { action: { onClick: () => void } }
      | undefined
    options?.action.onClick()
    await waitFor(() =>
      expect(savePayingAction).toHaveBeenLastCalledWith({
        venueId: VENUE,
        changes: { minCardMinor: view().minCardMinor },
      }),
    )
  })

  it('saves once when Enter answers: the blur of the closing field is no second save', async () => {
    const user = userEvent.setup()
    renderWithIntl(<PayingPanel view={view()} connection={undefined} />)
    await user.click(screen.getByTestId('paying-min-edit'))
    const input = screen.getByRole('textbox', { name: 'Smallest card payment' })
    await user.clear(input)
    await user.type(input, '5{Enter}')
    await user.tab()
    await waitFor(() => expect(savePayingAction).toHaveBeenCalledTimes(1))
  })

  it('closes an unchanged smallest card payment on leaving, saving nothing', async () => {
    const user = userEvent.setup()
    renderWithIntl(<PayingPanel view={view()} connection={undefined} />)
    await user.click(screen.getByTestId('paying-min-edit'))
    await user.tab()
    expect(savePayingAction).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox', { name: 'Smallest card payment' })).toBeNull()
  })

  it('cancels with Escape: the typed amount is dropped, never saved by the blur after it', async () => {
    const user = userEvent.setup()
    renderWithIntl(<PayingPanel view={view()} connection={undefined} />)
    await user.click(screen.getByTestId('paying-min-edit'))
    const input = screen.getByRole('textbox', { name: 'Smallest card payment' })
    await user.clear(input)
    await user.type(input, '9{Escape}')
    await user.tab()
    expect(savePayingAction).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox', { name: 'Smallest card payment' })).toBeNull()
    expect(screen.getByTestId('paying-min-value').textContent).toBe("€0.50 (Testpay's minimum)")
  })

  it('keeps what was typed, with its problem, when the field is left with a bad amount', async () => {
    const user = userEvent.setup()
    renderWithIntl(<PayingPanel view={view()} connection={undefined} />)
    await user.click(screen.getByTestId('paying-min-edit'))
    const input = screen.getByRole('textbox', { name: 'Smallest card payment' })
    await user.clear(input)
    await user.type(input, '0.20')
    await user.tab()
    expect(savePayingAction).not.toHaveBeenCalled()
    expect(
      (screen.getByRole('textbox', { name: 'Smallest card payment' }) as HTMLInputElement).value,
    ).toBe('0.20')
    expect(screen.getByRole('alert').textContent).toBe("Can't be below €0.50, Testpay's minimum.")
  })

  it('keeps the details form unsaved until all four are filled, then saves them with Undo', async () => {
    const user = userEvent.setup()
    renderWithIntl(<PayingPanel view={view()} connection={undefined} />)
    const save = screen.getByRole('button', { name: 'Save' })
    expect(save.hasAttribute('disabled')).toBe(true)
    await user.type(screen.getByLabelText('Legal name'), LEGAL.name)
    expect(screen.getByText('Unsaved')).toBeTruthy()
    await user.type(screen.getByLabelText('ЕИК (company number)'), '12345')
    await user.type(screen.getByLabelText('Privacy notice link'), 'http://club.example')
    await user.click(save)
    expect(saveLegalDetailsAction).not.toHaveBeenCalled()
    expect(screen.getByText('ЕИК is 9 or 13 digits.')).toBeTruthy()
    expect(screen.getByText('Enter a full link starting with https://.')).toBeTruthy()
    expect(screen.getByText('Fill this in to turn card payments on.')).toBeTruthy()
    await user.clear(screen.getByLabelText('ЕИК (company number)'))
    await user.type(screen.getByLabelText('ЕИК (company number)'), LEGAL.eik)
    await user.type(screen.getByLabelText('Registered address'), LEGAL.address)
    await user.clear(screen.getByLabelText('Privacy notice link'))
    await user.type(screen.getByLabelText('Privacy notice link'), LEGAL.privacyUrl)
    await user.click(save)
    await waitFor(() =>
      expect(saveLegalDetailsAction).toHaveBeenCalledWith({
        venueId: VENUE,
        legalDetails: LEGAL,
      }),
    )
  })

  it.each([
    ['canMinimum', ['paying-min-edit']],
    ['canLegal', []],
  ] as const)('with only %s shows no line saying it is read-only', (one, present) => {
    renderWithIntl(
      <PayingPanel
        view={view({ canConnect: false, [one]: true, legal: LEGAL })}
        connection={undefined}
      />,
    )
    expect(screen.queryByTestId('paying-readonly')).toBeNull()
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    expect(screen.queryByTestId('paying-min-edit') !== null).toBe(present.length > 0)
    expect(screen.queryAllByRole('button').length).toBe(1)
  })

  it('is read-only without the right: no buttons, ticks or inputs, and says so', () => {
    renderWithIntl(
      <PayingPanel view={view({ canConnect: false, legal: LEGAL })} connection={undefined} />,
    )
    expect(screen.getByTestId('paying-readonly').textContent).toBe(
      "Your role doesn't include changing these. Ask someone whose role does.",
    )
    expect(screen.queryAllByRole('button')).toHaveLength(0)
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    expect(screen.queryAllByRole('textbox')).toHaveLength(0)
    expect(screen.getByTestId('paying-legal').textContent).toContain(LEGAL.eik)
    expect(screen.getByTestId('paying-missing-cardTypeInTill').textContent).toBe(
      'I chose the card payment type in Testtill',
    )
  })

  it('words the tips line when the POS cannot record a tip', () => {
    renderWithIntl(<PayingPanel view={view()} connection={undefined} />)
    expect(screen.getByTestId('paying-tips').textContent).toBe(
      "Tips aren't offered: Testtill can't put a tip on the same receipt yet.",
    )
  })

  describe('the Pay first card (#216)', () => {
    const card = { itemMode: 'on_bill', applies: true, overrides: 0 } as const

    it('is not drawn where pay first cannot take effect', () => {
      renderWithIntl(<PayingPanel view={view({ payFirst: null })} connection={undefined} />)
      expect(screen.queryByTestId('paying-pay-first')).toBeNull()
    })

    it('shows the venue default picked and the switch on, with nothing about areas yet', () => {
      renderWithIntl(<PayingPanel view={view({ payFirst: card })} connection={undefined} />)
      const section = screen.getByTestId('paying-pay-first')
      expect(
        (within(section).getByTestId('paying-pf-mode-on_bill') as HTMLInputElement).checked,
      ).toBe(true)
      expect(within(section).getByRole('switch').getAttribute('aria-checked')).toBe('true')
      expect(screen.queryByTestId('paying-pf-overrides')).toBeNull()
      expect(screen.queryByTestId('paying-pf-off-d')).toBeNull()
    })

    it('saves the item default at once, with Undo that puts the previous one back', async () => {
      const user = userEvent.setup()
      renderWithIntl(<PayingPanel view={view({ payFirst: card })} connection={undefined} />)
      await user.click(screen.getByTestId('paying-pf-mode-pay_first'))
      await waitFor(() =>
        expect(savePayFirstAction).toHaveBeenCalledWith({
          venueId: VENUE,
          change: { itemMode: 'pay_first' },
        }),
      )
      const toasted = vi.mocked(toast.success).mock.calls[0]
      expect(toasted?.[0]).toBe('Items without their own choice: Pay first')
      const options = toasted?.[1] as { action: { onClick: () => void } } | undefined
      options?.action.onClick()
      await waitFor(() =>
        expect(savePayFirstAction).toHaveBeenLastCalledWith({
          venueId: VENUE,
          change: { itemMode: 'on_bill' },
        }),
      )
    })

    it('shows the chosen mode and switch before the server answers, and rolls back a refusal', async () => {
      let answer: (value: { ok: false; error: string }) => void = () => {}
      vi.mocked(savePayFirstAction).mockImplementation(
        () => new Promise((resolve) => (answer = resolve)),
      )
      const user = userEvent.setup()
      renderWithIntl(<PayingPanel view={view({ payFirst: card })} connection={undefined} />)
      const mode = screen.getByTestId('paying-pf-mode-pay_first') as HTMLInputElement
      await user.click(mode)
      expect(mode.checked).toBe(true)
      answer({ ok: false, error: 'permission_denied' })
      await waitFor(() => expect(mode.checked).toBe(false))
      expect((screen.getByTestId('paying-pf-mode-on_bill') as HTMLInputElement).checked).toBe(true)
      expect(toast.error).toHaveBeenCalled()

      vi.mocked(savePayFirstAction).mockImplementation(
        () => new Promise((resolve) => (answer = resolve)),
      )
      const applies = within(screen.getByTestId('paying-pay-first')).getByRole('switch')
      // The refusal above rolls back the mode before its transition has settled, and every
      // control is disabled while a save is pending, so a click sent in that gap does nothing
      // and the switch stays on. Wait for the gap to close rather than for a fast machine.
      await waitFor(() => expect(applies.hasAttribute('disabled')).toBe(false))
      await user.click(applies)
      expect(applies.getAttribute('aria-checked')).toBe('false')
      expect(screen.getByTestId('paying-pf-off-d')).toBeTruthy()
      answer({ ok: false, error: 'permission_denied' })
      await waitFor(() => expect(applies.getAttribute('aria-checked')).toBe('true'))
    })

    it('saves the switch at once, with Undo, and says what off means', async () => {
      const user = userEvent.setup()
      renderWithIntl(<PayingPanel view={view({ payFirst: card })} connection={undefined} />)
      await user.click(within(screen.getByTestId('paying-pay-first')).getByRole('switch'))
      await waitFor(() =>
        expect(savePayFirstAction).toHaveBeenCalledWith({
          venueId: VENUE,
          change: { applies: false },
        }),
      )
      expect(vi.mocked(toast.success).mock.calls[0]?.[0]).toBe('Everything is ordered on the bill')
      const options = vi.mocked(toast.success).mock.calls[0]?.[1] as
        | { action: { onClick: () => void } }
        | undefined
      options?.action.onClick()
      await waitFor(() =>
        expect(savePayFirstAction).toHaveBeenLastCalledWith({
          venueId: VENUE,
          change: { applies: true },
        }),
      )
    })

    it('shows the consequence line when off and counts the areas and tables that differ', () => {
      renderWithIntl(
        <PayingPanel
          view={view({ payFirst: { itemMode: 'pay_first', applies: false, overrides: 3 } })}
          connection={undefined}
        />,
      )
      expect(screen.getByTestId('paying-pf-off-d').textContent).toContain('Table manager')
      const overrides = screen.getByTestId('paying-pf-overrides')
      expect(overrides.textContent).toContain('3 areas and tables have their own choice.')
      expect(
        within(overrides)
          .getByRole('link', { name: 'Go to the Table manager' })
          .getAttribute('href'),
      ).toBe(`/venues/${VENUE}/tables`)
    })

    it('is text only without the right: no radios, no switch', () => {
      renderWithIntl(
        <PayingPanel
          view={view({ canConnect: false, payFirst: { ...card, overrides: 1 } })}
          connection={undefined}
        />,
      )
      const section = screen.getByTestId('paying-pay-first')
      expect(within(section).queryAllByRole('radio')).toHaveLength(0)
      expect(within(section).queryAllByRole('switch')).toHaveLength(0)
      expect(screen.getByTestId('paying-pf-mode-text').textContent).toContain('On the bill')
      expect(screen.getByTestId('paying-pf-applies-text').textContent).toBe(
        'On, guests pay when they order',
      )
    })
  })
  // #883 (D189): the two lines this screen says about song requests. Neither is a readiness check:
  // the hint says nothing new about the tick it sits under, and the public-details tick is a note
  // the owner gives, which nothing waits on and nothing can read back from the provider.
  describe('song requests on the Paying screen (#883)', () => {
    const songs = (overrides: Partial<PayingView> = {}) =>
      view({ songRequests: true, publicDetailsNeeded: true, ...overrides })
    const EMAILS = "I turned off Testpay's emails to guests about successful payments"
    const PUBLIC = "I completed the venue's public details in Testpay"
    const EXCEPTION =
      'Song requests are the exception: a guest who leaves an email when paying for one still gets an email from Testpay confirming the payment.'

    it('says nothing about them at a venue that does not take them', () => {
      renderWithIntl(<PayingPanel view={view()} connection={undefined} />)
      expect(screen.getByTestId('paying-missing-receiptEmailsOff').textContent).not.toContain(
        'Song requests',
      )
      expect(screen.queryByTestId('paying-song-note')).toBeNull()
      expect(screen.queryByRole('checkbox', { name: PUBLIC })).toBeNull()
    })

    it('tells the owner of the exception under the emails tick, and reads it with the tick', () => {
      renderWithIntl(<PayingPanel view={songs()} connection={undefined} />)
      const item = screen.getByTestId('paying-missing-receiptEmailsOff')
      expect(item.textContent).toContain(EXCEPTION)
      // The hint is read with the checkbox, not left as a line beside it.
      const box = within(item).getByRole('checkbox', { name: EMAILS })
      const described = box.getAttribute('aria-describedby') ?? ''
      expect(document.getElementById(described)?.textContent).toBe(EXCEPTION)
      // The tick itself is unchanged: it still ticks what it always did.
      expect(within(item).getAllByRole('checkbox')).toHaveLength(1)
    })

    // Its own card, under its own heading: the checklist says what is needed *before card payments
    // can start*, and this tick holds nothing back, so it must not be read as one of those lines.
    it('keeps the public-details tick out of the checklist, in a card of its own', () => {
      renderWithIntl(<PayingPanel view={songs()} connection={undefined} />)
      const items = [...screen.getByTestId('paying-missing').querySelectorAll('li')].map((li) =>
        li.getAttribute('data-testid'),
      )
      expect(items).toEqual([
        'paying-missing-card',
        'paying-missing-cardTypeInTill',
        'paying-missing-tables',
        'paying-missing-receiptEmailsOff',
        'paying-missing-details',
      ])
      const card = screen.getByTestId('paying-song-note')
      expect(within(card).getByRole('heading', { level: 3 }).textContent).toBe(
        'Song request emails',
      )
      expect(card.contains(screen.getByTestId('paying-missing'))).toBe(false)
      const item = screen.getByTestId('paying-song-public')
      const box = within(item).getByRole('checkbox', { name: PUBLIC })
      const hint = document.getElementById(box.getAttribute('aria-describedby') ?? '')
      expect(hint?.textContent).toBe(
        'All four are needed: legal business name, support address, support email and a privacy policy link. If any is missing, a guest who leaves an email when paying for a song request gets no email confirming the payment.',
      )
    })

    it('ticks it like its neighbours, under its own name', async () => {
      const user = userEvent.setup()
      renderWithIntl(<PayingPanel view={songs()} connection={undefined} />)
      await user.click(screen.getByRole('checkbox', { name: PUBLIC }))
      await waitFor(() =>
        expect(tickPayingCheckAction).toHaveBeenCalledWith({
          venueId: VENUE,
          check: 'publicDetails',
          done: true,
        }),
      )
    })

    // When to ask at all is the server's call (`needsPublicDetails`, tested beside the view); what
    // this screen owes is drawing the card on its answer and nothing else.
    it('draws no card where the server does not ask for them', () => {
      renderWithIntl(
        <PayingPanel view={songs({ publicDetailsNeeded: false })} connection={undefined} />,
      )
      expect(screen.queryByTestId('paying-song-note')).toBeNull()
      expect(screen.queryByRole('checkbox', { name: PUBLIC })).toBeNull()
    })

    it('still stands once card payments are on: it is no part of readiness', () => {
      renderWithIntl(
        <PayingPanel view={songs({ payingOn: true, legal: LEGAL })} connection={undefined} />,
      )
      // Nothing is missing, so the checklist is not drawn at all — and the note still is.
      expect(screen.queryByTestId('paying-missing')).toBeNull()
      expect(screen.getByTestId('paying-song-public')).toBeTruthy()
      expect(screen.getByTestId('paying-on')).toBeTruthy()
    })

    it('reads as plain text, hint and all, without the right to connect payments', () => {
      renderWithIntl(<PayingPanel view={songs({ canConnect: false })} connection={undefined} />)
      const item = screen.getByTestId('paying-song-public')
      expect(within(item).queryAllByRole('checkbox')).toHaveLength(0)
      expect(item.textContent).toContain(PUBLIC)
      expect(item.textContent).toContain('privacy policy link')
    })

    // The POS's own receipt is a different thing and the Tips line names it, so this reads the two
    // lines #883 adds and not the whole screen.
    it('never calls it a receipt in either of its own lines (Н-18 чл. 7а, D189 point 3a)', () => {
      renderWithIntl(<PayingPanel view={songs()} connection={undefined} />)
      const mine = [
        screen.getByTestId('paying-missing-receiptEmailsOff'),
        screen.getByTestId('paying-song-note'),
      ]
      for (const item of mine) {
        const read = (item.textContent ?? '').toLowerCase()
        expect(read).toContain('confirming the payment')
        expect(read).not.toContain('receipt')
        expect(read).not.toContain('разписка')
        expect(read).not.toContain('касова бележка')
      }
    })
  })
})
