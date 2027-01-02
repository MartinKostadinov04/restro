// @vitest-environment jsdom
// Which languages the Tags view writes (D218 point 8): every listed one, so a tag is translated
// before guests see the language. What it warns of (D220): only the ones guests see.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { renderWithIntl } from '@/test-utils'

import * as actions from './tag-actions'
import { TagsSubtab } from './tags-subtab'

// The view reads the address for "Translate" (#1374): nothing is asked here.
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('') }))
vi.mock('./tag-actions', () => ({
  createTagAction: vi.fn(),
  moveTagAction: vi.fn(),
  setTagArchivedAction: vi.fn(),
  setTagItemsAction: vi.fn(),
  updateTagAction: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/server/composer/guest-features-actions', () => ({ saveGuestFeaturesAction: vi.fn() }))
vi.mock('@/server/publish/actions', () => ({ previewDraftAction: vi.fn() }))
vi.mock('next-intl/server', () => ({
  getLocale: async () => 'en',
  getTranslations: async () => (key: string) => key,
}))
// The proof the page's reads ask for; who gets it is `composer/access`'s to say, not this test's.
vi.mock('@/server/composer/access', () => ({
  menuToShow: async () => ({}),
  menuKeysToShow: async () => listed.held,
}))
// The guest filter's switch is drawn for `venue.features`.
vi.mock('@/server/settings/rights', () => ({
  venueKeysShown: async (_venueId: string, keys: readonly string[]) =>
    keys.filter((key) => (listed.held as readonly string[]).includes(key)),
}))
vi.mock('@/server/db', () => ({ getPool: () => ({}) }))
vi.mock('@/server/till-label', () => ({
  loadTillLabels: async () => [],
  tillLabelOf: () => null,
}))
vi.mock('./studio-reads', () => ({
  studioMenus: async () => ({ menus: [], current: null }),
  studioDocument: vi.fn(),
}))
const TAG = 'tg_0123456789ABCDEFGHIJKL'
const KEY = `attr_${'a'.repeat(24)}`
const listed = vi.hoisted(() => ({
  attributes: [] as unknown[],
  waiting: [] as string[],
  headings: [] as unknown[],
  held: ['menu.tags_edit', 'menu.item_tags'],
}))
vi.mock('./attribute-actions', () => ({
  moveAttributeAction: vi.fn(),
  updateAttributeAction: vi.fn(async () => ({ ok: true })),
}))
vi.mock('./heading-actions', () => ({ translateHeadingAction: vi.fn() }))
// What they are made of is `headings-data.test.ts`'s to say.
vi.mock('./headings-data', async (original) => ({
  ...(await original<typeof import('./headings-data')>()),
  buildHeadingRows: () => listed.headings,
}))
vi.mock('@restro/core/apply', () => ({
  attributesWaiting: async () => new Set(listed.waiting),
  listAttributes: async () => listed.attributes,
  listOptionHeadings: async () => [],
  listTags: async () => [
    { id: TAG, label: { bg_BG: 'Фирмено' }, color: 'accent', archived: false },
  ],
}))

// German is on the venue's list and switched off for guests.
const venue = {
  id: 'vn_0123456789ABCDEFGHIJKL',
  name: 'Bar',
  defaultLocale: 'bg_BG',
  enabledLocales: ['bg_BG', 'de_DE'],
  timezone: 'Europe/Sofia',
  serviceDayEndsAt: '07:00',
  settings: { menu_languages: { shown: { bg_BG: true, de_DE: false }, from_till: [] } },
} as unknown as Parameters<typeof TagsSubtab>[0]['venue']

describe('a language guests do not see', () => {
  it('has its name field, and a name typed in it is saved', async () => {
    const user = userEvent.setup()
    renderWithIntl(await TagsSubtab({ tenantId: 'tn', venue }), { locale: 'en' })
    expect(screen.queryByTestId('tag-gap')).toBeNull()
    await user.click(screen.getByTestId('tag-names'))
    const panel = await screen.findByTestId('names-panel')
    const german = panel.querySelector('input[lang=de]') as HTMLInputElement
    expect(german).not.toBeNull()
    await user.type(german, 'Spezialität')
    await user.click(within(panel).getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(actions.updateTagAction).toHaveBeenCalledWith({
        venueId: venue.id,
        id: TAG,
        label: { bg_BG: 'Фирмено', de_DE: 'Spezialität' },
      }),
    )
  })

  it('is warned of once guests see it', async () => {
    const settings = { menu_languages: { shown: { bg_BG: true, de_DE: true }, from_till: [] } }
    const seen = { ...venue, settings } as typeof venue
    renderWithIntl(await TagsSubtab({ tenantId: 'tn', venue: seen }), {
      locale: 'en',
    })
    expect(within(screen.getByTestId('tag-row')).getByTestId('tag-gap').textContent).toBe(
      'Not translated into German',
    )
  })
})

describe('the venue’s attributes', () => {
  const attribute = { key: KEY, label: { bg_BG: 'Държава' }, guestsSee: true, sortKey: 'a' }

  it('stand under the tags, each list changed by its own permission', async () => {
    listed.attributes = [attribute]
    const view = renderWithIntl(await TagsSubtab({ tenantId: 'tn', venue }), {
      locale: 'en',
    })
    expect(screen.getByTestId('attribute-row').textContent).toContain('On 0 items')
    expect(screen.getByTestId('tag-pencil')).toBeTruthy()
    expect(screen.queryByTestId('attribute-pencil')).toBeNull()
    view.unmount()
    listed.held = ['menu.attributes_edit']
    renderWithIntl(await TagsSubtab({ tenantId: 'tn', venue }), { locale: 'en' })
    expect(screen.queryByTestId('tag-pencil')).toBeNull()
    expect(screen.getByTestId('attribute-pencil')).toBeTruthy()
  })

  it('say as the page opens that one waits for the next publish', async () => {
    listed.attributes = [{ ...attribute, guestsSee: false }]
    listed.waiting = [KEY]
    renderWithIntl(await TagsSubtab({ tenantId: 'tn', venue }), { locale: 'en' })
    expect(screen.getByTestId('attribute-after-publish').textContent).toBe(
      'Guests will see the change after you publish.',
    )
  })
})

describe('the headings from the POS', () => {
  const languages = ['bg_BG', 'de_DE']
  const heading = {
    words: 'Choose a bread',
    posText: { en_US: 'Choose a bread' },
    label: {},
    open: languages,
    lacking: languages,
    guestsRead: { bg_BG: 'Choose a bread', de_DE: 'Choose a bread' },
  }
  const show = async (held: string[]) => {
    listed.headings = [heading]
    listed.held = held
    return renderWithIntl(await TagsSubtab({ tenantId: 'tn', venue }), {
      locale: 'en',
    })
  }

  it('have a field for the languages the person may translate into', async () => {
    const user = userEvent.setup()
    for (const [held, langs] of [
      [['menu.item_options'], ['bg']],
      [['menu.item_translate'], ['de']],
      [
        ['menu.item_options', 'menu.item_translate'],
        ['bg', 'de'],
      ],
    ] as const) {
      const view = await show([...held])
      await user.click(screen.getByTestId('heading-names'))
      const fields = within(await screen.findByTestId('names-panel')).getAllByRole('textbox')
      expect(fields.map((field) => field.getAttribute('lang'))).toEqual(langs)
      view.unmount()
    }
  })

  it('are read only for somebody who may do neither, and tell what guests miss', async () => {
    await show(['menu.tags_edit', 'menu.attributes_edit'])
    expect(screen.queryByTestId('heading-names')?.closest('button') ?? null).toBeNull()
    const row = screen.getByTestId('heading-row')
    expect(row.textContent).toContain('Choose a bread')
    // German is not shown to guests yet.
    expect(within(row).getByTestId('tag-gap').textContent).toBe('Not translated into Bulgarian')
  })
})
