// @vitest-environment jsdom
// The venue's attributes in the Studio's Tags view (#1447): what the list says of each, the three
// changes with the Undo of each, and what somebody without the permission sees.
import type { AttributeKey, Locale } from '@restro/core'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithIntl } from '@/test-utils'

import { moveAttributeAction, updateAttributeAction } from './attribute-actions'
import type { AttributeRow } from './attributes-data'
import { AttributesSection } from './attributes-section'

vi.mock('./attribute-actions', () => ({
  moveAttributeAction: vi.fn(),
  updateAttributeAction: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))

const VENUE = 'vn_0123456789ABCDEFGHIJKL'
const key = (letter: string) => `attr_${letter.repeat(24)}` as AttributeKey
const COUNTRY: AttributeRow = {
  key: key('a'),
  label: { bg_BG: 'Държава', en_US: 'Country' },
  guestsSee: true,
  items: 3,
  afterPublish: false,
}
const GRAPE: AttributeRow = {
  key: key('b'),
  label: { bg_BG: 'Сорт' },
  guestsSee: true,
  items: 1,
  afterPublish: false,
}
const SUPPLIER: AttributeRow = {
  key: key('c'),
  label: { bg_BG: 'Доставчик' },
  guestsSee: false,
  items: 0,
  afterPublish: false,
}

beforeEach(() => {
  vi.mocked(updateAttributeAction).mockReset().mockResolvedValue({ ok: true })
  vi.mocked(moveAttributeAction).mockReset().mockResolvedValue({ ok: true })
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
})

function setup(
  attributes: readonly AttributeRow[] = [COUNTRY, GRAPE, SUPPLIER],
  { canEdit = true, locale = 'en' as 'en' | 'bg' } = {},
) {
  const languages: readonly Locale[] = ['bg_BG', 'en_US']
  const view = (rows: readonly AttributeRow[]) => (
    <AttributesSection
      venueId={VENUE}
      attributes={rows}
      locales={languages}
      shownLocales={languages}
      canEdit={canEdit}
    />
  )
  const { rerender } = renderWithIntl(view(attributes), { locale })
  return {
    user: userEvent.setup(),
    serverNow: (rows: readonly AttributeRow[]) => rerender(view(rows)),
  }
}

const rows = () => screen.getAllByTestId('attribute-row')
const detail = () => screen.getByTestId('attribute-detail')

async function undo() {
  const [, options] = vi.mocked(toast.success).mock.calls.at(-1) as unknown as [
    string,
    { action: { label: string; onClick: () => void } },
  ]
  expect(options.action.label).toBe('Undo')
  options.action.onClick()
}

describe('the list', () => {
  it('says how many items have each, in the venue’s order', () => {
    setup()
    expect(rows().map((row) => within(row).getByTestId('attribute-pick').textContent)).toEqual([
      'CountryOn 3 items',
      'СортOn 1 itemNot translated into English',
      // Staff alone see it: nothing of it is missing for guests.
      'ДоставчикOn 0 items',
    ])
  })

  it('says how an attribute is made while there is none', () => {
    setup([])
    expect(screen.getByTestId('attributes-empty').textContent).toBe(
      'To make an attribute, fill in the menu from a file and choose “New attribute” for a column.',
    )
    expect(screen.queryByTestId('attribute-detail')).toBeNull()
  })

  it('tells which guests miss the chosen one', async () => {
    const { user } = setup()
    expect(within(detail()).queryByTestId('tag-gap')).toBeNull()
    await user.click(within(rows()[1] as HTMLElement).getByTestId('attribute-pick'))
    expect(within(detail()).getByTestId('tag-gap').textContent).toBe(
      "Guests who read in English don't see this attribute.",
    )
  })
})

describe('a change', () => {
  it('renames in the language on screen, and Undo gives the name back', async () => {
    const { user, serverNow } = setup()
    await user.click(screen.getByTestId('attribute-pencil'))
    const field = screen.getByRole('textbox', { name: 'Name of Country' })
    await user.clear(field)
    await user.type(field, 'Origin{Enter}')
    const label = { bg_BG: 'Държава', en_US: 'Origin' }
    await waitFor(() =>
      expect(updateAttributeAction).toHaveBeenCalledWith({
        venueId: VENUE,
        key: COUNTRY.key,
        label: { en_US: 'Origin' },
      }),
    )
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    serverNow([{ ...COUNTRY, label }, GRAPE, SUPPLIER])
    await undo()
    await waitFor(() =>
      expect(updateAttributeAction).toHaveBeenLastCalledWith({
        venueId: VENUE,
        key: COUNTRY.key,
        label: { en_US: 'Country' },
      }),
    )
  })

  it('sends only the languages that change, never one taken off the venue’s list', async () => {
    const label = { bg_BG: 'Държава', en_US: 'Country', de_DE: 'Land' }
    const { user, serverNow } = setup([{ ...COUNTRY, label }, GRAPE])
    await user.click(screen.getByTestId('attribute-names'))
    const panel = await screen.findByTestId('names-panel')
    await user.clear(panel.querySelector('input[lang=en]') as HTMLInputElement)
    await user.click(within(panel).getByRole('button', { name: 'Save' }))
    const sent = { venueId: VENUE, key: COUNTRY.key }
    await waitFor(() =>
      expect(updateAttributeAction).toHaveBeenCalledWith({ ...sent, label: { en_US: '' } }),
    )
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    // Somebody else renamed it in Bulgarian meanwhile: the Undo is about the English name alone.
    serverNow([{ ...COUNTRY, label: { bg_BG: 'Произход', de_DE: 'Land' } }, GRAPE])
    await undo()
    await waitFor(() =>
      expect(updateAttributeAction).toHaveBeenLastCalledWith({
        ...sent,
        label: { en_US: 'Country' },
      }),
    )
  })

  it('translates in the panel of names', async () => {
    const { user } = setup()
    await user.click(within(rows()[1] as HTMLElement).getByTestId('attribute-pick'))
    await user.click(screen.getByTestId('attribute-names'))
    const panel = await screen.findByTestId('names-panel')
    const english = panel.querySelector('input[lang=en]') as HTMLInputElement
    expect(english.maxLength).toBe(40)
    await user.type(english, 'Grape')
    await user.click(within(panel).getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(updateAttributeAction).toHaveBeenCalledWith({
        venueId: VENUE,
        key: GRAPE.key,
        label: { en_US: 'Grape' },
      }),
    )
  })

  it('of who sees it says that guests get it with the next publish, until it is undone', async () => {
    const { user, serverNow } = setup()
    expect(screen.getByTestId('attribute-after-publish').textContent).toBe('')
    await user.click(screen.getByRole('button', { name: 'Only staff see it' }))
    await waitFor(() =>
      expect(updateAttributeAction).toHaveBeenCalledWith({
        venueId: VENUE,
        key: COUNTRY.key,
        guestsSee: false,
      }),
    )
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    serverNow([{ ...COUNTRY, guestsSee: false, afterPublish: true }, GRAPE, SUPPLIER])
    expect(screen.getByTestId('attribute-after-publish').textContent).toBe(
      'Guests will see the change after you publish.',
    )
    await undo()
    await waitFor(() =>
      expect(updateAttributeAction).toHaveBeenLastCalledWith({
        venueId: VENUE,
        key: COUNTRY.key,
        guestsSee: true,
      }),
    )
    serverNow([COUNTRY, GRAPE, SUPPLIER])
    await waitFor(() => expect(screen.getByTestId('attribute-after-publish').textContent).toBe(''))
  })

  it('that waits for the next publish is said on a page just opened, and goes with it', () => {
    const { serverNow } = setup([{ ...COUNTRY, guestsSee: false, afterPublish: true }])
    expect(screen.getByTestId('attribute-after-publish').textContent).toBe(
      'Guests will see the change after you publish.',
    )
    serverNow([{ ...COUNTRY, guestsSee: false }])
    expect(screen.getByTestId('attribute-after-publish').textContent).toBe('')
  })

  it('of the order is made from the menu, and Undo puts it back', async () => {
    const { user, serverNow } = setup()
    await user.click(within(rows()[2] as HTMLElement).getByTestId('attribute-menu'))
    expect(screen.queryByTestId('attribute-move-down')).toBeNull()
    await user.click(await screen.findByTestId('attribute-move-up'))
    await waitFor(() =>
      expect(moveAttributeAction).toHaveBeenCalledWith({
        venueId: VENUE,
        key: SUPPLIER.key,
        beforeKey: GRAPE.key,
      }),
    )
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    serverNow([COUNTRY, SUPPLIER, GRAPE])
    await undo()
    await waitFor(() =>
      expect(moveAttributeAction).toHaveBeenLastCalledWith({
        venueId: VENUE,
        key: SUPPLIER.key,
        beforeKey: null,
      }),
    )
  })

  it('that somebody else changed since is not undone', async () => {
    const { user, serverNow } = setup()
    await user.click(screen.getByRole('button', { name: 'Only staff see it' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    serverNow([COUNTRY, GRAPE, SUPPLIER])
    await undo()
    expect(updateAttributeAction).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('the server refused is rolled back and told', async () => {
    vi.mocked(updateAttributeAction).mockResolvedValue({ ok: false, error: 'not_allowed' })
    const { user } = setup()
    await user.click(screen.getByRole('button', { name: 'Only staff see it' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe(
      "Your role doesn't include this. Ask someone whose role does.",
    )
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Guests see it' }).getAttribute('aria-pressed'),
      ).toBe('true'),
    )
  })
})

it('a name another attribute has is told in words of its own', async () => {
  vi.mocked(updateAttributeAction).mockResolvedValue({ ok: false, error: 'attribute_name_taken' })
  const { user } = setup()
  await user.click(screen.getByTestId('attribute-pencil'))
  const field = screen.getByRole('textbox', { name: 'Name of Country' })
  await user.clear(field)
  await user.type(field, 'Grape{Enter}')
  await waitFor(() =>
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe(
      "There's already an attribute with that name. Choose another name.",
    ),
  )
})

it('somebody without the permission reads it and gets no control', () => {
  setup([COUNTRY, GRAPE], { canEdit: false })
  expect(within(detail()).getByText('Guests see it')).toBeTruthy()
  for (const id of ['attribute-pencil', 'attribute-menu', 'attribute-names'])
    expect(screen.queryByTestId(id)).toBeNull()
  expect(screen.queryByRole('button', { name: 'Only staff see it' })).toBeNull()
})
