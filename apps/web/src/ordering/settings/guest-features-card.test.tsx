// @vitest-environment jsdom
// Settings › Ordering › "For guests" (#462): the card's states as the Studio's card had them (as
// saved, the request kinds, the notes for what is not connected, the privacy notice link, read-only
// for a person who may not change the venue), now saving at once with Undo, and a refusal as the
// error toast that names the fix. The action is mocked: what reaches the database is
// `guest-features-publish.test.ts`'s (core).
import type { GuestFeatures } from '@restro/core'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { saveGuestFeaturesAction } from '@/server/composer/guest-features-actions'
import { renderWithIntl } from '@/test-utils'

import en from '../../../messages/en.json'
import { type GuestConnections, GuestFeaturesCard, type PrivacyNotice } from './guest-features-card'

vi.mock('@/server/composer/guest-features-actions', () => ({
  saveGuestFeaturesAction: vi.fn(),
}))
vi.mock('@/lib/auth-client', () => ({ authClient: { signIn: { email: vi.fn() } } }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() },
}))

const VENUE = 'vn_0123456789ABCDEFGHIJKL'
/** The legal details' form on Settings › Ordering, where the privacy notice link is set. */
const LEGAL_FORM = `/venues/${VENUE}/ordering/settings?section=ordering#ord-legal`
const SAVED = 'Saved. Guests see it after the next publish'

/** Filters on, every service off: what a venue has until it chooses. */
const FEATURES: GuestFeatures = {
  filters: true,
  call_waiter: { enabled: false, kinds: [] },
  bill: false,
  ordering: false,
  pay: false,
}

function setup({
  features = FEATURES,
  canEdit = true,
  privacy = { onFile: true, href: LEGAL_FORM },
  connections = { pos: false, card: false },
  locale = 'en',
}: {
  features?: GuestFeatures
  canEdit?: boolean
  privacy?: PrivacyNotice
  connections?: GuestConnections
  locale?: 'en' | 'bg'
} = {}) {
  renderWithIntl(
    <GuestFeaturesCard
      venueId={VENUE}
      email="owner@example.com"
      features={features}
      canEdit={canEdit}
      privacy={privacy}
      connections={connections}
    />,
    { locale },
  )
}

const switchNamed = (name: string) => screen.getByRole('switch', { name })
const checkboxNamed = (name: string) => screen.getByRole('checkbox', { name })
/** The Undo button the success toast carries, as the toast mock was given it. */
const undoOf = () => {
  const [, options] = vi.mocked(toast.success).mock.calls[0] ?? []
  return (options as unknown as { action: { onClick: () => void } }).action
}

beforeEach(() => {
  vi.mocked(saveGuestFeaturesAction).mockReset()
  vi.mocked(saveGuestFeaturesAction).mockResolvedValue({ ok: true })
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
})

describe('the "For guests" card', () => {
  it('has its title, and the four services as saved, without the menu filters', () => {
    setup({ features: { ...FEATURES, bill: true, pay: true } })
    expect(screen.getByRole('heading', { name: 'For guests' })).toBeTruthy()
    expect(switchNamed('Call a waiter').getAttribute('aria-checked')).toBe('false')
    expect(switchNamed("Show the table's bill").getAttribute('aria-checked')).toBe('true')
    expect(switchNamed('Order from the phone').getAttribute('aria-checked')).toBe('false')
    expect(switchNamed('Pay from the phone').getAttribute('aria-checked')).toBe('true')
    // The filters are the Studio's; the card has no Save button either: a switch saves at once.
    expect(screen.queryByRole('switch', { name: /filters/i })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.queryByTestId('guest-features-read-only')).toBeNull()
  })

  it('saves a switch at once, with the whole set, and says so with Undo, which puts it back', async () => {
    setup()
    await userEvent.click(switchNamed("Show the table's bill"))
    await waitFor(() => expect(saveGuestFeaturesAction).toHaveBeenCalledTimes(1))
    expect(saveGuestFeaturesAction).toHaveBeenCalledWith({
      venueId: VENUE,
      features: { ...FEATURES, bill: true },
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(vi.mocked(toast.success).mock.calls[0]?.[0]).toBe(SAVED)

    undoOf().onClick()
    await waitFor(() => expect(saveGuestFeaturesAction).toHaveBeenCalledTimes(2))
    expect(saveGuestFeaturesAction).toHaveBeenLastCalledWith({ venueId: VENUE, features: FEATURES })
  })

  it('ticks every kind but the card terminal when "Call a waiter" goes on, "Waiter" fixed on, and saves them', async () => {
    setup()
    await userEvent.click(switchNamed('Call a waiter'))
    await waitFor(() => expect(saveGuestFeaturesAction).toHaveBeenCalledTimes(1))
    expect(saveGuestFeaturesAction).toHaveBeenCalledWith({
      venueId: VENUE,
      features: {
        ...FEATURES,
        call_waiter: {
          enabled: true,
          kinds: ['waiter', 'bill', 'ice', 'water', 'glasses', 'clean_table'],
        },
      },
    })
  })

  it('shows the kinds with "Waiter" fixed on, the others free only while the call is on', () => {
    setup({
      features: { ...FEATURES, call_waiter: { enabled: true, kinds: ['waiter', 'ice'] } },
    })
    expect(checkboxNamed('Waiter').getAttribute('aria-checked')).toBe('true')
    expect(checkboxNamed('Waiter').hasAttribute('disabled')).toBe(true)
    expect(checkboxNamed('Ice').getAttribute('aria-checked')).toBe('true')
    expect(checkboxNamed('Water').getAttribute('aria-checked')).toBe('false')
    expect(checkboxNamed('Water').hasAttribute('disabled')).toBe(false)
    cleanup()
    setup()
    expect(checkboxNamed('Water').hasAttribute('disabled')).toBe(true)
  })

  it('keeps the request kinds in the order of the vocabulary, saving each tick at once', async () => {
    setup({
      features: { ...FEATURES, call_waiter: { enabled: true, kinds: ['waiter', 'ice'] } },
    })
    await userEvent.click(checkboxNamed('Card terminal'))
    await waitFor(() => expect(saveGuestFeaturesAction).toHaveBeenCalledTimes(1))
    expect(saveGuestFeaturesAction).toHaveBeenCalledWith(
      expect.objectContaining({
        features: expect.objectContaining({
          call_waiter: { enabled: true, kinds: ['waiter', 'ice', 'terminal'] },
        }),
      }),
    )
  })

  // What each switch really waits for (Martin, 11-09): the bill and ordering wait for the venue's
  // POS, paying waits for card payments, and calling a waiter waits for nothing: it is Restro's own.
  it('tells the owner what the bill, ordering and paying wait for, and says nothing under the call', () => {
    setup()
    expect(screen.getAllByText("Guests see this once the venue's POS is connected")).toHaveLength(2)
    expect(
      screen.getByText('Guests see this once card payments are connected for the venue'),
    ).toBeTruthy()
  })

  it('shows a note only for the part that is not connected (walk P3)', () => {
    const posNote = "Guests see this once the venue's POS is connected"
    const cardNote = 'Guests see this once card payments are connected for the venue'
    setup({ connections: { pos: true, card: true } })
    expect(screen.queryAllByText(posNote)).toHaveLength(0)
    expect(screen.queryAllByText(cardNote)).toHaveLength(0)
    cleanup()
    setup({ connections: { pos: true, card: false } })
    expect(screen.queryAllByText(posNote)).toHaveLength(0)
    expect(screen.queryAllByText(cardNote)).toHaveLength(1)
  })

  describe('a refusal', () => {
    it('says that Ordering is off and who switches it on, and Undo is not offered', async () => {
      vi.mocked(saveGuestFeaturesAction).mockResolvedValue({
        ok: false,
        error: 'ordering_off',
      } as const)
      setup()
      await userEvent.click(switchNamed('Pay from the phone'))
      await waitFor(() => expect(toast.error).toHaveBeenCalled())
      expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe(
        'Ordering is off for this venue. If the venue has access to it, someone whose role includes switching modules can switch it on in Venue settings › General › Modules.',
      )
      expect(toast.success).not.toHaveBeenCalled()
      // The switch is back where it was saved (the optimistic value ends with the failed save).
      await waitFor(() =>
        expect(switchNamed('Pay from the phone').getAttribute('aria-checked')).toBe('false'),
      )
    })

    it('names the missing privacy notice link', async () => {
      vi.mocked(saveGuestFeaturesAction).mockResolvedValue({
        ok: false,
        error: 'privacy_missing',
      } as const)
      setup()
      await userEvent.click(switchNamed('Order from the phone'))
      await waitFor(() => expect(toast.error).toHaveBeenCalled())
      expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe(
        "Add the venue's privacy notice link in Settings › Ordering first.",
      )
      expect(toast.success).not.toHaveBeenCalled()
    })

    it('says only owners and admins change these, when the action refuses the person', async () => {
      vi.mocked(saveGuestFeaturesAction).mockResolvedValue({
        ok: false,
        error: 'forbidden',
      } as const)
      setup()
      await userEvent.click(switchNamed('Call a waiter'))
      await waitFor(() => expect(toast.error).toHaveBeenCalled())
      expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe(
        "Your role doesn't include this. Ask someone whose role does.",
      )
    })
  })

  describe('the privacy notice link (RR-O44)', () => {
    it('keeps ordering off until the venue has the link, and says where to add it', () => {
      setup({ privacy: { onFile: false, href: LEGAL_FORM } })
      expect(switchNamed('Order from the phone').hasAttribute('disabled')).toBe(true)
      const line = screen.getByTestId('feature-ordering-privacy')
      expect(line.textContent).toContain('privacy notice link')
      expect(within(line).getByRole('link').getAttribute('href')).toBe(LEGAL_FORM)
    })

    it('leaves ordering that is already on as it is, and can be turned off', () => {
      setup({
        features: { ...FEATURES, ordering: true },
        privacy: { onFile: false, href: LEGAL_FORM },
      })
      const ordering = switchNamed('Order from the phone')
      expect(ordering.getAttribute('aria-checked')).toBe('true')
      expect(ordering.hasAttribute('disabled')).toBe(false)
      // Said once, at the top of Settings › Ordering, not again under the switch.
      expect(screen.queryByTestId('feature-ordering-privacy')).toBeNull()
    })

    it('shows no line once the link is on file', () => {
      setup()
      expect(switchNamed('Order from the phone').hasAttribute('disabled')).toBe(false)
      expect(screen.queryByTestId('feature-ordering-privacy')).toBeNull()
    })

    it('says it in Bulgarian', () => {
      setup({ privacy: { onFile: false, href: LEGAL_FORM }, locale: 'bg' })
      expect(screen.getByTestId('feature-ordering-privacy').textContent).toContain(
        'политиката за поверителност',
      )
    })
  })

  it('is read-only for a person who may not change the venue', () => {
    setup({ canEdit: false, features: { ...FEATURES, call_waiter: { enabled: true, kinds: [] } } })
    expect(screen.getByTestId('guest-features-read-only').textContent).toBe(
      "Your role doesn't include changing these. Ask someone whose role does.",
    )
    for (const name of [
      'Call a waiter',
      "Show the table's bill",
      'Order from the phone',
      'Pay from the phone',
    ]) {
      expect(switchNamed(name).hasAttribute('disabled')).toBe(true)
    }
    expect(checkboxNamed('Ice').hasAttribute('disabled')).toBe(true)
    expect(saveGuestFeaturesAction).not.toHaveBeenCalled()
  })

  it('reads in Bulgarian', () => {
    setup({ locale: 'bg' })
    expect(screen.getByRole('heading', { name: 'За гостите' })).toBeTruthy()
    expect(screen.getByRole('switch', { name: 'Повикване на сервитьор' })).toBeTruthy()
    expect(screen.getByRole('switch', { name: 'Поръчка от телефона' })).toBeTruthy()
  })
})

// **Why a switch cannot be used, to a screen reader too (#997).** The line that explains it renders
// only while the switch cannot be used, so a reader who cannot see it hears "switch, dimmed" and
// nothing else: the explanation is missing exactly when it is the only thing worth hearing. The
// switch names it, because `aria-describedby` belongs on the control and not on the text.
describe('why a guest service cannot be turned on yet (#997)', () => {
  /** What a screen reader would read after the switch's own name. */
  const describedBy = (control: HTMLElement) => {
    const id = control.getAttribute('aria-describedby')
    return id === null ? null : (document.getElementById(id)?.textContent ?? null)
  }

  // The privacy notice line is a reason of its own, and until #1003 it had no id for the switch
  // to name: a reader heard neither why ordering was dimmed nor what to do about it.
  it('names the privacy line too, after the till line, while both are shown', () => {
    setup({
      connections: { pos: false, card: false },
      privacy: { onFile: false, href: LEGAL_FORM },
    })
    const control = screen.getByTestId('feature-ordering')
    const named = (control.getAttribute('aria-describedby') ?? '').split(' ')
    expect(named).toHaveLength(2)
    expect(document.getElementById(named[0] ?? '')?.textContent).toBe(en.ownerSettings.gf_needs_pos)
    expect(document.getElementById(named[1] ?? '')).toBe(
      screen.getByTestId('feature-ordering-privacy'),
    )
  })

  it('names the privacy line alone where the till is connected', () => {
    setup({ connections: { pos: true, card: true }, privacy: { onFile: false, href: LEGAL_FORM } })
    const control = screen.getByTestId('feature-ordering')
    expect(document.getElementById(control.getAttribute('aria-describedby') ?? '')).toBe(
      screen.getByTestId('feature-ordering-privacy'),
    )
  })

  it('names the till line on the bill and ordering switches, and the card line on paying', () => {
    setup({ connections: { pos: false, card: false } })
    expect(describedBy(screen.getByTestId('feature-bill'))).toBe(en.ownerSettings.gf_needs_pos)
    expect(describedBy(screen.getByTestId('feature-ordering'))).toBe(en.ownerSettings.gf_needs_pos)
    expect(describedBy(screen.getByTestId('feature-pay'))).toBe(en.ownerSettings.gf_needs_card)
  })

  // And where there is nothing in the way, nothing to read: the switch keeps its label alone.
  it('names nothing once the venue is connected and the switches can be used', () => {
    setup({ connections: { pos: true, card: true } })
    expect(screen.getByTestId('feature-bill').getAttribute('aria-describedby')).toBeNull()
    expect(screen.getByTestId('feature-ordering').getAttribute('aria-describedby')).toBeNull()
    expect(screen.getByTestId('feature-pay').getAttribute('aria-describedby')).toBeNull()
  })
})
