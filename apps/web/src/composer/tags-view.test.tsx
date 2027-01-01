// @vitest-environment jsdom
// The Studio's Tags view (D217): the tags, the chosen tag and its items, "Add items", and the Undo
// of each single write. The writes are server actions, replaced by spies.
import type { GuestFeatures, Locale, LocalizedText } from '@restro/core'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithIntl } from '@/test-utils'

import * as actions from './tag-actions'
import { makeTagsData } from './tags-test-data'
import { TagsView } from './tags-view'

const address = vi.hoisted(() => ({ query: '' }))
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(address.query) }))
vi.mock('./tag-actions', () => ({
  createTagAction: vi.fn(),
  moveTagAction: vi.fn(),
  setTagArchivedAction: vi.fn(),
  setTagItemsAction: vi.fn(),
  updateTagAction: vi.fn(),
}))
vi.mock('@/server/composer/guest-features-actions', () => ({ saveGuestFeaturesAction: vi.fn() }))
vi.mock('@/server/publish/actions', () => ({ previewDraftAction: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))

const VENUE = 'vn_0123456789ABCDEFGHIJKL'
const FEATURES: GuestFeatures = {
  filters: true,
  call_waiter: { enabled: false, kinds: ['waiter'] },
  bill: false,
  ordering: false,
  pay: false,
}

beforeEach(() => {
  address.query = ''
  window.history.replaceState(null, '', '/')
  for (const spy of Object.values(actions)) {
    vi.mocked(spy as typeof actions.createTagAction)
      .mockReset()
      .mockResolvedValue({ ok: true })
  }
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
})

function setup({
  canEdit = true,
  made = makeTagsData(),
  locale = 'en',
  languages = ['bg_BG', 'en_US'],
  shown = languages,
}: {
  canEdit?: boolean
  made?: ReturnType<typeof makeTagsData>
  locale?: 'en' | 'bg'
  languages?: readonly Locale[]
  /** The languages guests see. */
  shown?: readonly Locale[]
} = {}) {
  const user = userEvent.setup()
  const view = (data: typeof made.data) => (
    <TagsView
      venueId={VENUE}
      menuId={made.view.menuId}
      data={data}
      locales={languages}
      shownLocales={shown}
      canEdit={canEdit}
      canAssign={canEdit}
      features={FEATURES}
      canSwitchFilter={canEdit}
    />
  )
  const { rerender } = renderWithIntl(view(made.data), { locale })
  /** What the server sends after a write. */
  const serverNow = (data: typeof made.data) => rerender(view(data))
  return { user, serverNow, ...made }
}

const detail = () => screen.getByTestId('tag-detail')
const row = (name: string) =>
  screen
    .getAllByTestId('tag-row')
    .find((node) => within(node).queryByText(name) !== null) as HTMLElement

/** The Undo of the last toast. */
function undo() {
  const options = vi.mocked(toast.success).mock.calls.at(-1)?.[1]
  const action = options?.action as unknown as { onClick: () => void }
  action.onClick()
}

describe('a tag without a name in a language of the menu (D220)', () => {
  /** The first tag with this name, over the others, which have every name. */
  function withLabel(label: LocalizedText, archived = false) {
    const made = makeTagsData()
    const [first, ...rest] = made.data.tags
    if (!first) throw new Error('no tag')
    const every = { bg_BG: 'Б', en_US: 'E', de_DE: 'D', fr_FR: 'F' }
    const tags = [
      { ...first, label, archived },
      ...rest.map((tag) => ({ ...tag, label: { ...every, ...tag.label } })),
    ]
    return { ...made, data: { ...made.data, tags } }
  }
  const gaps = () => screen.queryAllByTestId('tag-gap').map((node) => node.textContent)
  const four = ['bg_BG', 'en_US', 'de_DE', 'fr_FR'] as const

  it('warns on its line, and in the chosen tag says who does not see it', () => {
    setup({ made: withLabel({ bg_BG: 'Люто' }) })
    const [line, ...others] = screen.getAllByTestId('tag-row')
    expect(within(line as HTMLElement).getByTestId('tag-gap').textContent).toBe(
      'Not translated into English',
    )
    for (const other of others) expect(within(other).queryByTestId('tag-gap')).toBeNull()
    expect(within(detail()).getByTestId('tag-gap').textContent).toBe(
      "Guests who read in English don't see this tag.",
    )
  })

  it('names every language it lacks, in Bulgarian, to a person who may only read too', () => {
    setup({ made: withLabel({ bg_BG: 'Люто' }), locale: 'bg', languages: four, canEdit: false })
    expect(gaps()).toEqual([
      'Няма превод на английски, немски и френски',
      'Гостите, които четат на английски, немски и френски, не виждат този таг.',
    ])
  })

  it('says it in the picker of a phone, and the picker itself shows the name alone', async () => {
    const { user } = setup({ made: withLabel({ bg_BG: 'Люто' }) })
    expect(screen.getByTestId('tag-select').textContent).toBe('Люто (1)')
    screen.getByTestId('tag-select').focus()
    await user.keyboard('{Enter}')
    const [first, second] = await screen.findAllByRole('option')
    expect(first?.textContent).toBe('Люто (1)Not translated into English')
    expect(within(second as HTMLElement).queryByTestId('tag-gap')).toBeNull()
  })

  it('is there in a menu of one language for a tag named only in a language that was removed', () => {
    setup({ made: withLabel({ en_US: 'Hot' }), languages: ['bg_BG'] })
    expect(gaps()).toEqual([
      'Not translated into Bulgarian',
      "Guests who read in Bulgarian don't see this tag.",
    ])
  })

  it('goes when the name shown is saved as it is, for a tag spelled the same in both', async () => {
    // Held open, as below: the new name is there while it is saving.
    let saved = () => {}
    vi.mocked(actions.updateTagAction).mockImplementationOnce(
      () => new Promise((resolve) => (saved = () => resolve({ ok: true }))),
    )
    const { user, ids } = setup({ made: withLabel({ en_US: 'BBQ' }), languages: ['bg_BG'] })
    expect(gaps()).toHaveLength(2)
    await user.click(screen.getByTestId('tag-pencil'))
    expect((screen.getByTestId('tag-rename-input') as HTMLInputElement).value).toBe('BBQ')
    await user.click(screen.getByTestId('tag-rename-save'))
    await waitFor(() => expect(gaps()).toEqual([]))
    expect(actions.updateTagAction).toHaveBeenCalledWith({
      venueId: VENUE,
      id: ids.signature,
      // Not the removed language's: the server takes names in the languages on the list alone.
      label: { bg_BG: 'BBQ' },
    })
    saved()
  })

  it('is renamed and undone without the name it has in a language that was removed', async () => {
    const { user, data, ids, serverNow } = setup({
      made: withLabel({ bg_BG: 'Веган', en_US: 'Vegan', de_DE: 'Veganes' }),
    })
    await user.click(screen.getByTestId('tag-pencil'))
    const field = screen.getByTestId('tag-rename-input')
    await user.clear(field)
    await user.type(field, 'Plant based{Enter}')
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const label = { bg_BG: 'Веган', en_US: 'Plant based', de_DE: 'Veganes' }
    const tags = data.tags.map((tag) => (tag.id === ids.signature ? { ...tag, label } : tag))
    serverNow({ ...data, tags })
    undo()
    await waitFor(() => expect(actions.updateTagAction).toHaveBeenCalledTimes(2))
    const labels = vi.mocked(actions.updateTagAction).mock.calls.map(([sent]) => sent)
    expect(labels).toMatchObject([
      { label: { bg_BG: 'Веган', en_US: 'Plant based' } },
      { label: { bg_BG: 'Веган', en_US: 'Vegan' } },
    ])
    expect(JSON.stringify(labels)).not.toContain('de_DE')
  })

  it('has nothing to write when a name in the language on screen is saved unchanged', async () => {
    const { user } = setup({ made: withLabel({ bg_BG: 'Люто', en_US: 'Hot' }) })
    await user.click(screen.getByTestId('tag-pencil'))
    await user.click(screen.getByTestId('tag-rename-save'))
    await waitFor(() => expect(screen.queryByTestId('tag-rename')).toBeNull())
    expect(actions.updateTagAction).not.toHaveBeenCalled()
  })

  it('goes with the name that was missing', async () => {
    // Held open: the props of this test never change, so the new name is there while it is saving.
    let saved = () => {}
    vi.mocked(actions.updateTagAction).mockImplementationOnce(
      () => new Promise((resolve) => (saved = () => resolve({ ok: true }))),
    )
    const { user } = setup({ made: withLabel({ bg_BG: 'Люто' }) })
    expect(gaps()).toHaveLength(2)
    await user.click(screen.getByTestId('tag-names'))
    const panel = await screen.findByTestId('names-panel')
    await user.type(panel.querySelector('input[lang=en]') as HTMLInputElement, 'Hot')
    await user.click(within(panel).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(gaps()).toEqual([]))
    saved()
  })

  it.each([
    ['a tag with every name', { bg_BG: 'Люто', en_US: 'Hot' }, false, undefined, undefined],
    ['an archived tag', { bg_BG: 'Люто' }, true, undefined, undefined],
    ['a tag with a name in the only language', { bg_BG: 'Люто' }, false, ['bg_BG'], undefined],
    ['a language guests do not see yet', { bg_BG: 'Люто' }, false, ['bg_BG', 'de_DE'], ['bg_BG']],
  ] as const)('is not there for %s', async (_name, label, archived, languages, shown) => {
    const { user } = setup({ made: withLabel(label, archived), languages, shown })
    if (archived) {
      await user.click(screen.getByTestId('tag-archived-fold'))
      const line = within(screen.getByTestId('tag-archived-list')).getByText('Люто')
      await user.click(line)
      expect(within(detail()).getByRole('heading', { level: 2 }).textContent).toBe('Люто')
    }
    expect(gaps()).toEqual([])
  })
})

describe('the list of tags', () => {
  it('names a tag that has no name in the main language, never an empty line (D218)', () => {
    const made = makeTagsData()
    const [first] = made.data.tags
    if (!first) throw new Error('no tag')
    const data = {
      ...made.data,
      tags: [{ ...first, label: { en_US: 'Only English' } }, ...made.data.tags.slice(1)],
    }
    setup({ made: { ...made, data }, locale: 'bg' })
    expect(screen.getAllByTestId('tag-row')[0]?.textContent).toContain('Only English')
    expect(within(detail()).getByRole('heading', { level: 2 }).textContent).toBe('Only English')
  })

  it('lists the tags in order with how many items hold each, the archived ones in a closed fold', async () => {
    const { user } = setup()
    const rows = screen.getAllByTestId('tag-row')
    expect(rows.map((node) => within(node).getByTestId('tag-chip').textContent)).toEqual([
      'Signature',
      'Spicy',
      'Local',
    ])
    expect(within(rows[0] as HTMLElement).getByText('1 item')).toBeTruthy()
    expect(screen.queryByTestId('tag-archived-list')).toBeNull()
    await user.click(screen.getByTestId('tag-archived-fold'))
    expect(within(screen.getByTestId('tag-archived-list')).getByText('Old')).toBeTruthy()
  })

  it('says so when there is no tag, and offers "New tag"', () => {
    const made = makeTagsData()
    setup({ made: { ...made, data: { ...made.data, tags: [] } } })
    expect(screen.getByTestId('tags-empty').textContent).toBe('No tags yet')
    expect(screen.getByTestId('tag-new')).toBeTruthy()
    expect(screen.queryByTestId('tag-detail')).toBeNull()
  })

  it('creates a tag with its name in the main language, without an Undo', async () => {
    const { user } = setup()
    await user.click(screen.getByTestId('tag-new'))
    await user.type(screen.getByRole('textbox', { name: 'Tag name' }), 'Веган{Enter}')
    await waitFor(() => expect(actions.createTagAction).toHaveBeenCalledTimes(1))
    expect(actions.createTagAction).toHaveBeenCalledWith({
      venueId: VENUE,
      id: expect.stringMatching(/^tg_/),
      label: { bg_BG: 'Веган' },
      color: expect.any(String),
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(vi.mocked(toast.success).mock.calls[0]?.[0]).toBe('The tag “Веган” is created')
    expect(vi.mocked(toast.success).mock.calls[0]?.[1]?.action).toBeUndefined()
  })

  it('leaves the name field with Escape, focus back on "New tag", nothing written', async () => {
    const { user } = setup()
    await user.click(screen.getByTestId('tag-new'))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('tag-new')))
    expect(actions.createTagAction).not.toHaveBeenCalled()
  })

  it('moves a tag from its "…" menu and takes the move back (WCAG 2.5.7)', async () => {
    const { user, ids } = setup()
    await user.click(within(row('Signature')).getByTestId('tag-menu'))
    expect(screen.queryByTestId('tag-move-up')).toBeNull()
    await user.click(await screen.findByTestId('tag-move-down'))
    await waitFor(() => expect(actions.moveTagAction).toHaveBeenCalledTimes(1))
    expect(actions.moveTagAction).toHaveBeenCalledWith({
      venueId: VENUE,
      id: ids.signature,
      beforeId: ids.local,
    })
  })

  it('archives a tag with Undo, and focus stays on something named', async () => {
    const { user, ids } = setup()
    await user.click(within(row('Spicy')).getByTestId('tag-menu'))
    await user.click(await screen.findByTestId('tag-archive'))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(vi.mocked(toast.success).mock.calls[0]?.[0]).toBe('“Spicy” is archived')
    expect(actions.setTagArchivedAction).toHaveBeenCalledWith({
      venueId: VENUE,
      id: ids.spicy,
      archived: true,
    })
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
  })

  it('says of an archived tag that guests do not see it, and offers no items to add', async () => {
    const { user } = setup()
    await user.click(screen.getByTestId('tag-archived-fold'))
    await user.click(within(screen.getByTestId('tag-archived-row')).getByTestId('tag-pick'))
    expect(within(detail()).getByText(/guests don't see it/)).toBeTruthy()
    expect(screen.queryByTestId('tag-add-items')).toBeNull()
    // Its items are kept, and none can be taken off: the Undo of that would be refused.
    expect(within(detail()).queryByRole('button', { name: /Remove the tag/ })).toBeNull()
    expect(within(detail()).getByTestId('tag-items-heading').textContent).toBe(
      'Items with this tag (1)',
    )
  })
})

describe('the chosen tag', () => {
  it('renames in place with the keyboard, with Undo, and focus goes back to the pencil', async () => {
    const { user, ids } = setup()
    await user.click(screen.getByTestId('tag-pencil'))
    const field = screen.getByTestId('tag-rename-input')
    await user.clear(field)
    await user.type(field, 'House{Enter}')
    await waitFor(() => expect(actions.updateTagAction).toHaveBeenCalledTimes(1))
    expect(actions.updateTagAction).toHaveBeenCalledWith({
      venueId: VENUE,
      id: ids.signature,
      label: { bg_BG: 'Signature', en_US: 'House' },
    })
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('tag-pencil')))
  })

  it('renames from the row’s menu, the field keeping the focus', async () => {
    const { user } = setup()
    await user.click(within(row('Spicy')).getByTestId('tag-menu'))
    await user.click(await screen.findByTestId('tag-rename-item'))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('tag-rename-input')))
  })

  it('recolours with one tap, and Undo puts the colour back', async () => {
    const { user, ids, data, serverNow } = setup()
    await user.click(screen.getByRole('button', { name: 'Grey' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(actions.updateTagAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      id: ids.signature,
      color: 'muted',
    })
    serverNow({
      ...data,
      tags: data.tags.map((tag) => (tag.id === ids.signature ? { ...tag, color: 'muted' } : tag)),
    })
    undo()
    await waitFor(() => expect(actions.updateTagAction).toHaveBeenCalledTimes(2))
    expect(actions.updateTagAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      id: ids.signature,
      color: 'accent',
    })
  })

  it('undoes a new name although the server gives its languages back in another order', async () => {
    const { user, ids, data, serverNow } = setup()
    await user.click(screen.getByTestId('tag-pencil'))
    const field = screen.getByTestId('tag-rename-input')
    await user.clear(field)
    await user.type(field, 'House{Enter}')
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    serverNow({
      ...data,
      tags: data.tags.map((tag) =>
        tag.id === ids.signature ? { ...tag, label: { en_US: 'House', bg_BG: 'Signature' } } : tag,
      ),
    })
    undo()
    await waitFor(() => expect(actions.updateTagAction).toHaveBeenCalledTimes(2))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('says when a tag has no items yet', async () => {
    const made = makeTagsData()
    const items = Object.fromEntries(
      Object.entries(made.data.items).map(([id, item]) => [id, { ...item, tags: [] }]),
    )
    setup({ made: { ...made, data: { ...made.data, items } } })
    expect(within(detail()).getByText('No items have this tag yet.')).toBeTruthy()
  })

  it('shows the name in the other language and opens the names panel', async () => {
    const { user } = setup()
    expect(within(detail()).getByText('In Bulgarian: Signature')).toBeTruthy()
    await user.click(screen.getByTestId('tag-names'))
    expect(screen.getByTestId('names-panel')).toBeTruthy()
  })

  it.each(['en', 'bg'] as const)(
    'promises no other name for an empty field in %s (D220)',
    async (locale) => {
      const { user } = setup({ locale })
      await user.click(screen.getByTestId('tag-names'))
      const panel = await screen.findByTestId('names-panel')
      // The name stands in its fields only: no line says that guests see it in place of a missing one.
      expect(within(panel).getAllByDisplayValue('Signature')).not.toHaveLength(0)
      expect(panel.textContent).not.toContain('Signature')
    },
  )

  it('takes the tag off an item with one tap and Undo, focus moving on', async () => {
    const made = makeTagsData()
    const { user, ids } = setup({ made })
    const off = screen.getByRole('button', { name: 'Remove the tag from Negroni' })
    await user.click(off)
    await waitFor(() => expect(actions.setTagItemsAction).toHaveBeenCalledTimes(1))
    expect(actions.setTagItemsAction).toHaveBeenCalledWith({
      venueId: VENUE,
      tagId: ids.signature,
      add: [],
      remove: [ids.negroni],
    })
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
    expect(vi.mocked(toast.success).mock.calls[0]?.[0]).toBe('The tag is removed from “Negroni”')
  })

  it('has no control for a person who may not change the menu', () => {
    setup({ canEdit: false })
    for (const id of ['tag-new', 'tag-menu', 'tag-pencil', 'tag-add-items', 'tag-names']) {
      expect(screen.queryByTestId(id)).toBeNull()
    }
    expect(screen.queryByRole('button', { name: 'Grey' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Remove the tag/ })).toBeNull()
    expect(screen.getByRole('switch').hasAttribute('disabled')).toBe(true)
    expect(within(detail()).getByText('Negroni')).toBeTruthy()
  })
})

describe('"Add items"', () => {
  const open = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByTestId('tag-add-items'))
    return screen.getByTestId('add-items-sheet')
  }
  const box = (sheet: HTMLElement, name: string | RegExp) =>
    within(sheet).getByRole('checkbox', { name })

  it('ticks a whole section, the items the search hides too, and saves once', async () => {
    const { user, ids } = setup()
    const sheet = await open(user)
    expect(box(sheet, 'Negroni').getAttribute('aria-checked')).toBe('true')
    expect(box(sheet, /Section a1/).getAttribute('aria-checked')).toBe('false')
    await user.type(within(sheet).getByRole('searchbox'), 'lag')
    await user.click(box(sheet, /Section a1/))
    await user.clear(within(sheet).getByRole('searchbox'))
    expect(box(sheet, 'Stout').getAttribute('aria-checked')).toBe('true')
    await user.click(box(sheet, 'Negroni'))
    await user.click(within(sheet).getByTestId('add-items-save'))
    await waitFor(() => expect(actions.setTagItemsAction).toHaveBeenCalledTimes(1))
    expect(actions.setTagItemsAction).toHaveBeenCalledWith({
      venueId: VENUE,
      tagId: ids.signature,
      add: [ids.lager, ids.stout],
      remove: [ids.negroni],
    })
    await waitFor(() => expect(screen.queryByTestId('add-items-sheet')).toBeNull())
  })

  it('shows a part-ticked section as mixed, with "n of m"', async () => {
    const { user } = setup()
    const sheet = await open(user)
    const section = box(sheet, /^Section a0\s*1 of 2$/)
    expect(section.getAttribute('aria-checked')).toBe('mixed')
  })

  it('offers Undo for what it saved, writing the opposite change', async () => {
    const { user, ids, data, serverNow } = setup()
    const sheet = await open(user)
    await user.click(box(sheet, 'Lager'))
    await user.click(within(sheet).getByTestId('add-items-save'))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const lager = data.items[ids.lager] as NonNullable<(typeof data.items)[typeof ids.lager]>
    serverNow({
      ...data,
      items: { ...data.items, [ids.lager]: { ...lager, tags: [...lager.tags, ids.signature] } },
    })
    undo()
    await waitFor(() => expect(actions.setTagItemsAction).toHaveBeenCalledTimes(2))
    expect(actions.setTagItemsAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      tagId: ids.signature,
      add: [],
      remove: [ids.lager],
    })
  })

  it('writes nothing on Cancel, and returns the focus to "Add items"', async () => {
    const { user } = setup()
    const sheet = await open(user)
    await user.click(box(sheet, 'Lager'))
    await user.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    expect(actions.setTagItemsAction).not.toHaveBeenCalled()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('tag-add-items')))
  })

  it('offers Save only once something changed, and says it is unsaved', async () => {
    const { user } = setup()
    const sheet = await open(user)
    const save = within(sheet).getByTestId('add-items-save')
    expect(save.hasAttribute('disabled')).toBe(true)
    expect(within(sheet).queryByText('Unsaved')).toBeNull()
    await user.click(box(sheet, 'Lager'))
    expect(save.hasAttribute('disabled')).toBe(false)
    expect(within(sheet).getByText('Unsaved')).toBeTruthy()
    // Ticked back: nothing to save again.
    await user.click(box(sheet, 'Lager'))
    expect(save.hasAttribute('disabled')).toBe(true)
  })

  it.each([
    ['Escape', async (user: ReturnType<typeof userEvent.setup>) => user.keyboard('{Escape}')],
    [
      'the X',
      async (user: ReturnType<typeof userEvent.setup>) =>
        user.click(
          within(screen.getByTestId('add-items-sheet')).getByRole('button', { name: 'Close' }),
        ),
    ],
  ])('asks before %s loses the ticks', async (_, close) => {
    const { user } = setup()
    const sheet = await open(user)
    await user.click(box(sheet, 'Lager'))
    await close(user)
    const ask = await screen.findByTestId('add-items-leave')
    expect(ask.textContent).toContain('Leave without saving?')
    expect(ask.textContent).toContain('What you typed here is lost.')
    await user.click(within(ask).getByRole('button', { name: 'Keep editing' }))
    expect(box(screen.getByTestId('add-items-sheet'), 'Lager').getAttribute('aria-checked')).toBe(
      'true',
    )
    await close(user)
    await user.click(
      within(await screen.findByTestId('add-items-leave')).getByRole('button', {
        name: 'Leave without saving',
      }),
    )
    await waitFor(() => expect(screen.queryByTestId('add-items-sheet')).toBeNull())
    expect(actions.setTagItemsAction).not.toHaveBeenCalled()
  })

  it('has the page’s own leave warning while there are ticks to lose', async () => {
    const { user } = setup()
    const sheet = await open(user)
    const leaving = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
    expect(leaving()).toBe(false)
    await user.click(box(sheet, 'Lager'))
    expect(leaving()).toBe(true)
  })

  it('keeps the ticks when the save fails', async () => {
    vi.mocked(actions.setTagItemsAction).mockResolvedValue({ ok: false, error: 'failed' })
    const { user } = setup()
    const sheet = await open(user)
    await user.click(box(sheet, 'Lager'))
    await user.click(within(sheet).getByTestId('add-items-save'))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(box(screen.getByTestId('add-items-sheet'), 'Lager').getAttribute('aria-checked')).toBe(
      'true',
    )
  })
})

describe('arriving from "Translate" in the venue’s settings (#1374)', () => {
  it('chooses the tag and opens its names on that language, once', async () => {
    const made = makeTagsData()
    const tag = made.data.tags.filter((one) => !one.archived).at(-1)
    if (!tag) throw new Error('no tag')
    address.query = `sub=tags&tag=${tag.id}&untranslated=en_US`
    window.history.replaceState(null, '', `/?${address.query}`)
    setup({ made })
    const panel = await screen.findByTestId('names-panel')
    const field = within(panel).getByLabelText('English') as HTMLInputElement
    await waitFor(() => expect(document.activeElement).toBe(field))
    expect(field.value).toBe(tag.label.en_US ?? '')
    expect(window.location.search).toBe('?sub=tags')
  })
})
