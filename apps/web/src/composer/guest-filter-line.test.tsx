// @vitest-environment jsdom
// The guests' filter line on top of the Tags view (D217): the switch that saves at once with Undo,
// what it does now, the allergen line that has no switch (R6), the refusal that puts the switch back
// and the read-only view.

import type { GuestFeatures } from '@restro/core'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { saveGuestFeaturesAction } from '@/server/composer/guest-features-actions'
import { renderWithIntl } from '@/test-utils'

import { GuestFilterLine } from './guest-filter-line'

vi.mock('@/server/composer/guest-features-actions', () => ({
  saveGuestFeaturesAction: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))

const VENUE = 'vn_0123456789ABCDEFGHIJKL'

/** Filters on, the table services as an owner left them: a save must carry them through. */
const FEATURES: GuestFeatures = {
  filters: true,
  call_waiter: { enabled: true, kinds: ['waiter', 'bill'] },
  bill: true,
  ordering: false,
  pay: false,
}

const onTry = vi.fn()

function setup({
  features = FEATURES,
  canEdit = true,
  locale = 'en',
}: {
  features?: GuestFeatures
  canEdit?: boolean
  locale?: 'en' | 'bg'
} = {}) {
  renderWithIntl(
    <GuestFilterLine venueId={VENUE} features={features} canEdit={canEdit} onTry={onTry} />,
    { locale },
  )
}

const filters = () =>
  screen.getByRole('switch', { name: 'Guests can filter the menu by tags and diet' })

beforeEach(() => {
  vi.mocked(saveGuestFeaturesAction).mockReset()
  vi.mocked(saveGuestFeaturesAction).mockResolvedValue({ ok: true })
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
})

describe('the guests’ filter line', () => {
  it('shows the saved switch, and the allergen line without a switch', () => {
    setup({ features: { ...FEATURES, filters: false } })
    expect(filters().getAttribute('aria-checked')).toBe('false')
    const allergens = screen.getByTestId('allergens-always')
    expect(allergens.textContent).toBe('Allergen information is always shown')
    expect(within(allergens).queryByRole('switch')).toBeNull()
  })

  it('offers to try the filter only while it is on, and says what off means', async () => {
    setup({ features: { ...FEATURES, filters: false } })
    expect(screen.queryByTestId('filter-try')).toBeNull()
    expect(
      screen.getByText('Off: guests see the tags next to items but get no filter.'),
    ).toBeTruthy()
    await userEvent.click(filters())
    await userEvent.click(await screen.findByTestId('filter-try'))
    expect(onTry).toHaveBeenCalledTimes(1)
  })

  it('keeps no copy of the services at the table: they are Ordering’s', () => {
    setup()
    expect(screen.getAllByRole('switch')).toHaveLength(1)
    expect(screen.queryByRole('checkbox')).toBeNull()
    for (const name of ['Call a waiter', 'Order from the phone', 'Pay from the phone']) {
      expect(screen.queryByText(name)).toBeNull()
    }
  })

  it('has no Save button and writes nothing until the switch moves', () => {
    setup()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(saveGuestFeaturesAction).not.toHaveBeenCalled()
  })

  it('saves the filters at once, sends the services as they are, and the toast says so with Undo', async () => {
    setup()
    await userEvent.click(filters())
    expect(filters().getAttribute('aria-checked')).toBe('false')
    await waitFor(() => expect(saveGuestFeaturesAction).toHaveBeenCalledTimes(1))
    expect(saveGuestFeaturesAction).toHaveBeenCalledWith({
      venueId: VENUE,
      features: { ...FEATURES, filters: false },
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    const [words, options] = vi.mocked(toast.success).mock.calls[0] ?? []
    expect(words).toBe('Saved. Guests see it after the next publish')
    expect(options?.action).toMatchObject({ label: 'Undo' })
  })

  it('puts the filters back, without a new Undo, when Undo is pressed', async () => {
    setup()
    await userEvent.click(filters())
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    const action = vi.mocked(toast.success).mock.calls[0]?.[1]?.action as unknown as {
      onClick: () => void
    }
    action.onClick()
    await waitFor(() => expect(saveGuestFeaturesAction).toHaveBeenCalledTimes(2))
    expect(saveGuestFeaturesAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      features: { ...FEATURES, filters: true },
    })
    await waitFor(() => expect(filters().getAttribute('aria-checked')).toBe('true'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2))
    expect(vi.mocked(toast.success).mock.calls[1]?.[1]?.action).toBeUndefined()
  })

  it('says why a save was refused in the error toast that stays, and puts the switch back', async () => {
    vi.mocked(saveGuestFeaturesAction).mockResolvedValue({ ok: false, error: 'forbidden' } as const)
    setup()
    await userEvent.click(filters())
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Your role doesn't include this. Ask someone whose role does.",
        { duration: Number.POSITIVE_INFINITY, closeButton: true },
      ),
    )
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(filters().getAttribute('aria-checked')).toBe('true'))
  })

  it('is read-only for a person who may not change the venue', () => {
    setup({ canEdit: false })
    expect(
      screen.getByText("Your role doesn't include changing these. Ask someone whose role does."),
    ).toBeTruthy()
    expect(filters().hasAttribute('disabled')).toBe(true)
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })

  it('reads in Bulgarian', () => {
    setup({ locale: 'bg' })
    expect(
      screen.getByRole('switch', { name: 'Гостите могат да филтрират менюто по тагове и диета' }),
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Виж как изглежда за гостите' })).toBeTruthy()
  })
})
