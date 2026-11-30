// @vitest-environment jsdom
// The Studio's "Menu filters" card (brief SH-05b, D71; #462): the filters switch, the allergen line
// that has no switch (R6), the one Save button, the refusal that keeps the change, the read-only view
// for a person who may not change the venue, and that the services at the table are no longer here
// (they are Settings › Ordering's "For guests" card).

import type { GuestFeatures } from '@restro/core'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { saveGuestFeaturesAction } from '@/server/composer/guest-features-actions'
import { renderWithIntl } from '@/test-utils'

import { MenuFiltersCard } from './menu-filters-card'

vi.mock('@/server/composer/guest-features-actions', () => ({
  saveGuestFeaturesAction: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const VENUE = 'vn_0123456789ABCDEFGHIJKL'

/** Filters on, the table services as an owner left them: a save must carry them through. */
const FEATURES: GuestFeatures = {
  filters: true,
  call_waiter: { enabled: true, kinds: ['waiter', 'bill'] },
  bill: true,
  ordering: false,
  pay: false,
}

function setup({
  features = FEATURES,
  canEdit = true,
  locale = 'en',
}: {
  features?: GuestFeatures
  canEdit?: boolean
  locale?: 'en' | 'bg'
} = {}) {
  renderWithIntl(<MenuFiltersCard venueId={VENUE} features={features} canEdit={canEdit} />, {
    locale,
  })
}

const save = () => screen.getByRole('button', { name: 'Save' })
const filters = () => screen.getByRole('switch', { name: 'Filters (diet and tags)' })

beforeEach(() => {
  vi.mocked(saveGuestFeaturesAction).mockReset()
  vi.mocked(saveGuestFeaturesAction).mockResolvedValue({ ok: true })
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
})

describe('the menu filters card', () => {
  it('shows the saved switch, and the allergen line without a switch', () => {
    setup({ features: { ...FEATURES, filters: false } })
    expect(filters().getAttribute('aria-checked')).toBe('false')
    const allergens = screen.getByTestId('allergens-always')
    expect(allergens.textContent).toBe('Allergen information is always shown')
    expect(within(allergens).queryByRole('switch')).toBeNull()
  })

  it('keeps no copy of the services at the table: they are Ordering’s', () => {
    setup()
    expect(screen.getAllByRole('switch')).toHaveLength(1)
    expect(screen.queryByRole('checkbox')).toBeNull()
    for (const name of ['Call a waiter', 'Order from the phone', 'Pay from the phone']) {
      expect(screen.queryByText(name)).toBeNull()
    }
  })

  it('has nothing to save at first, something once the switch moves, and nothing when it moves back', async () => {
    setup()
    expect(save().hasAttribute('disabled')).toBe(true)
    await userEvent.click(filters())
    expect(filters().getAttribute('aria-checked')).toBe('false')
    expect(save().hasAttribute('disabled')).toBe(false)
    await userEvent.click(filters())
    expect(save().hasAttribute('disabled')).toBe(true)
  })

  it('saves the filters and sends the services as they are', async () => {
    setup()
    await userEvent.click(filters())
    await userEvent.click(save())
    await waitFor(() => expect(saveGuestFeaturesAction).toHaveBeenCalledTimes(1))
    expect(saveGuestFeaturesAction).toHaveBeenCalledWith({
      venueId: VENUE,
      features: { ...FEATURES, filters: false },
    })
    expect(toast.success).toHaveBeenCalledWith('Saved. Guests see it after the next publish')
  })

  it('says why a save was refused and keeps the change to try again', async () => {
    vi.mocked(saveGuestFeaturesAction).mockResolvedValue({ ok: false, error: 'forbidden' } as const)
    setup()
    await userEvent.click(filters())
    await userEvent.click(save())
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Only owners and admins can change guest features.'),
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(filters().getAttribute('aria-checked')).toBe('false')
    await waitFor(() => expect(save().hasAttribute('disabled')).toBe(false))
  })

  it('is read-only for a person who may not change the venue', () => {
    setup({ canEdit: false })
    expect(screen.getByText('Only owners and admins can change these.')).toBeTruthy()
    expect(filters().hasAttribute('disabled')).toBe(true)
    expect(save().hasAttribute('disabled')).toBe(true)
  })

  it('reads in Bulgarian', () => {
    setup({ locale: 'bg' })
    expect(screen.getByRole('heading', { name: 'Филтри на менюто' })).toBeTruthy()
    expect(screen.getByRole('switch', { name: 'Филтри (диета и етикети)' })).toBeTruthy()
  })
})
