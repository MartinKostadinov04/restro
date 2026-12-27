// @vitest-environment jsdom
// What is left to finish and a section's name in every language (#1366, D217): the line under a
// section's head and the narrowing, the panel and its Undo, and where the focus goes when a
// control removes itself. The server actions and the navigation are the only fakes.
import type { Locale, LocalizedText, NodeId } from '@restro/core'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithIntl } from '@/test-utils'

import en from '../../messages/en.json'

import { renameSectionAction, undoSectionNamesAction } from './actions'
import { Composer } from './composer'
import { makeTestView } from './test-view'
import type { ComposerIssue, ComposerItem, ComposerSection, ComposerView } from './view-model'

const phone = vi.hoisted(() => ({ on: false }))
const address = vi.hoisted(() => ({ query: '' }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => phone.on }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/venues/vn_0123456789ABCDEFGHIJKL',
  useSearchParams: () => new URLSearchParams(address.query),
}))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() },
}))
vi.mock('./actions', async () => {
  const ok = () => vi.fn(async () => ({ ok: true }))
  return {
    createItemAction: ok(),
    createSectionAction: ok(),
    deleteItemAction: ok(),
    deleteSectionAction: ok(),
    moveSectionAction: ok(),
    placeItemAction: ok(),
    renameItemAction: ok(),
    renameSectionAction: ok(),
    undoSectionNamesAction: ok(),
    restoreItemAction: ok(),
    restoreSectionAction: ok(),
    setItemHiddenAction: ok(),
    setSectionHiddenAction: ok(),
    setSectionLayoutAction: ok(),
  }
})
vi.mock('./sold-out-actions', () => ({
  setItemsSoldOutAction: vi.fn(async () => ({ ok: true })),
}))

const VENUE = 'vn_0123456789ABCDEFGHIJKL'
const LOCALES: readonly Locale[] = ['en_US', 'bg_BG', 'de_DE']

const allergens: ComposerIssue = { code: 'V4', severity: 'block_node', fieldKey: 'allergens' }
const untranslated = (locale: Locale): ComposerIssue => ({
  code: 'V7',
  severity: 'warning',
  fieldKey: 'name',
  locale,
})

function withItem(view: ComposerView, id: NodeId, change: Partial<ComposerItem>): ComposerView {
  return {
    ...view,
    items: { ...view.items, [id]: { ...(view.items[id] as ComposerItem), ...change } },
  }
}

function withSection(
  view: ComposerView,
  id: NodeId,
  change: Partial<ComposerSection>,
): ComposerView {
  return {
    ...view,
    sections: { ...view.sections, [id]: { ...(view.sections[id] as ComposerSection), ...change } },
  }
}

/** Cocktails: Negroni without allergens, Spritz with a changed name and no German. */
function unfinished() {
  const made = makeTestView()
  const { ids } = made
  let view = withItem(made.view, ids.negroni, { issues: [allergens] })
  view = withItem(view, ids.spritz, {
    reviewFields: ['name'],
    issues: [untranslated('de_DE')],
  })
  view = withSection(view, ids.cocktails, {
    names: { own: {}, pos: { en_US: 'Cocktails', bg_BG: 'Коктейли', de_DE: 'Cocktails' } },
  })
  return { view, ids }
}

function screenOf(
  view: ComposerView,
  {
    canEdit = true,
    locales = LOCALES,
    shownLocales = locales,
    hasTill = true,
    defaultLocale = 'en_US',
  }: {
    defaultLocale?: Locale
    canEdit?: boolean
    locales?: readonly Locale[]
    shownLocales?: readonly Locale[]
    hasTill?: boolean
  } = {},
) {
  return (
    <Composer
      venueId={VENUE}
      menuId={view.menuId}
      view={view}
      defaultLocale={defaultLocale}
      enabledLocales={locales}
      shownLocales={shownLocales}
      currency="EUR"
      canEdit={canEdit}
      canMarkSoldOut={canEdit}
      canCreateItem={false}
      hasTill={hasTill}
      canDelete={canEdit}
      payFirstDefault={null}
    />
  )
}

const show = (view: ComposerView, options?: Parameters<typeof screenOf>[1]) =>
  renderWithIntl(screenOf(view, options), { locale: 'en' })

const links = () => screen.queryAllByTestId('finish-kind')
const link = (kind: string) =>
  links().find((node) => node.getAttribute('data-kind') === kind) as HTMLElement
const rows = () =>
  screen.queryAllByTestId('item-row').map((row) => row.getAttribute('data-item-id'))
const openSection = (id: NodeId) =>
  userEvent.click(
    within(
      screen
        .getAllByTestId('section-node')
        .find((node) => node.getAttribute('data-section-id') === id) as HTMLElement,
    ).getAllByTestId('section-select')[0] as HTMLElement,
  )
const sectionMenu = () => within(screen.getByTestId('item-pane')).getByTestId('section-menu')
const draggable = () =>
  screen
    .getAllByTestId('item-row')
    .some((row) => row.querySelector('[data-rfd-drag-handle-draggable-id]') !== null)

beforeEach(() => {
  vi.clearAllMocks()
  phone.on = false
  address.query = ''
  window.history.replaceState(null, '', '/')
})

describe('the line under a section’s head', () => {
  it('counts the items and each kind that occurs, the changed text first', () => {
    const { view } = unfinished()
    show(view)
    expect(screen.getByTestId('finish-count').textContent).toBe('2 items · To finish:')
    expect(links().map((node) => node.textContent)).toEqual([
      `1 with text changed in ${view.tillLabel}`,
      '1 without allergens',
      '1 without German',
    ])
  })

  it('counts the items with no name in the main language, first among the languages (D218)', () => {
    const { view, ids } = unfinished()
    show(withItem(view, ids.negroni, { issues: [untranslated('en_US')] }))
    expect(links().map((node) => node.textContent)).toEqual([
      `1 with text changed in ${view.tillLabel}`,
      '1 without English',
      '1 without German',
    ])
  })

  it('says only the count where nothing is left, and no line for no items', async () => {
    const { view, ids } = makeTestView()
    show(view)
    expect(screen.getByTestId('finish-count').textContent).toBe('2 items')
    await openSection(ids.classics)
    await openSection(ids.stirred)
    expect(screen.queryByTestId('finish-line')).toBeNull()
  })

  it('narrows to the items of the pressed kind, with no dragging and no Up or Down', async () => {
    const { view, ids } = unfinished()
    show(view)
    expect(draggable()).toBe(true)
    await userEvent.click(link('allergens'))
    expect(rows()).toEqual([ids.negroni])
    expect(link('allergens').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('finish-showing').textContent).toContain('Showing 1 of 2')
    expect(draggable()).toBe(false)
    for (const handle of screen.getAllByTestId('item-drag')) expect(handle.hidden).toBe(true)
    await userEvent.click(screen.getByTestId('item-menu'))
    await screen.findByTestId('item-open-sheet').catch(() => undefined)
    expect(screen.queryByTestId('item-move-down')).toBeNull()
    await userEvent.keyboard('{Escape}')
    await userEvent.click(link('allergens'))
    expect(rows()).toEqual([ids.negroni, ids.spritz])
    expect(screen.queryByTestId('finish-showing')).toBeNull()
  })

  it('gives the focus to the kind’s link when “Clear filter” goes', async () => {
    const { view } = unfinished()
    show(view)
    await userEvent.click(link('allergens'))
    await userEvent.click(screen.getByTestId('finish-clear'))
    expect(document.activeElement).toBe(link('allergens'))
  })

  it('does not remember the narrowing across sections', async () => {
    const { view, ids } = unfinished()
    show(view)
    await userEvent.click(link('allergens'))
    await openSection(ids.beer)
    expect(screen.queryByTestId('finish-showing')).toBeNull()
    await openSection(ids.cocktails)
    expect(rows()).toEqual([ids.negroni, ids.spritz])
  })

  it('says so when the last one is finished, and hands the focus on as the link goes', async () => {
    const { view, ids } = unfinished()
    const shown = show(view)
    await userEvent.click(link('allergens'))
    shown.rerender(screenOf(withItem(view, ids.negroni, { issues: [] })))
    expect(screen.getByTestId('finish-done').textContent).toBe('Nothing left to finish here.')
    // No item of that kind is left, so its link goes (the focus was on it).
    expect(link('allergens')).toBeUndefined()
    expect(document.activeElement).toBe(link('changed'))
    expect(screen.getByTestId('finish-showing').textContent).toContain('Showing 0 of 2')
    await userEvent.click(screen.getByTestId('finish-clear'))
    expect(screen.queryByTestId('finish-done')).toBeNull()
  })

  it('is not drawn for a section the POS dropped', async () => {
    const { view, ids } = unfinished()
    const gone: ComposerIssue[] = [{ code: 'link_deleted', severity: 'block_node' }]
    const dropped = withSection(view, ids.cocktails, { origin: 'till' })
    // Every item inside it, and inside its sub-sections, is gone from the POS.
    show(
      Object.values(view.placements)
        .flat()
        .reduce((now, placed) => withItem(now, placed.itemId, { issues: gone }), dropped),
    )
    await userEvent.click(screen.getByTestId('gone-fold'))
    await userEvent.click(
      within(screen.getAllByTestId('gone-section')[0] as HTMLElement).getAllByTestId(
        'section-select',
      )[0] as HTMLElement,
    )
    expect(screen.queryByTestId('finish-line')).toBeNull()
  })

  it('lets a person who may not edit narrow the list, and offers no names', async () => {
    const { view, ids } = unfinished()
    show(withSection(view, ids.cocktails, { names: { own: {}, pos: { en_US: 'Cocktails' } } }), {
      canEdit: false,
    })
    await userEvent.click(link('allergens'))
    expect(rows()).toEqual([ids.negroni])
    expect(screen.queryByTestId('finish-title')).toBeNull()
    expect(screen.queryByTestId('section-menu')).toBeNull()
  })
})

describe('the price on a phone', () => {
  it('stands under the name, in the part that opens the item', () => {
    phone.on = true
    const { view } = makeTestView()
    show(view)
    const open = screen.getAllByTestId('item-open')[0] as HTMLElement
    expect(within(open).getByTestId('item-price').textContent).toBe('€8.50')
    // The button is still called by the item's name; the price describes it.
    const labelled = open.getAttribute('aria-labelledby') as string
    expect(document.getElementById(labelled)?.textContent).toBe('Negroni')
    expect(screen.getByRole('button', { name: 'Negroni' })).toBe(open)
  })
})

describe('a section’s name in every language', () => {
  /** Beer made by hand: named in English only. */
  function handMade() {
    const { view, ids } = makeTestView()
    return {
      ids,
      view: withSection(view, ids.cocktails, { names: { own: { en_US: 'Cocktails' }, pos: {} } }),
    }
  }

  const field = (name: RegExp) => screen.getByRole('textbox', { name }) as HTMLInputElement

  const hints = () => screen.queryAllByTestId('name-hint').map((hint) => hint.textContent)

  async function openFromMenu() {
    await userEvent.click(sectionMenu())
    await userEvent.click(await screen.findByTestId('section-names'))
    await screen.findByTestId('names-panel')
  }

  it('is offered only where the menu has more than one language', async () => {
    const { view } = handMade()
    show(view, { locales: ['en_US'] })
    await userEvent.click(sectionMenu())
    expect(screen.queryByTestId('section-names')).toBeNull()
  })

  it('has one field per language, the main one marked, and saves only what changed', async () => {
    const { view, ids } = handMade()
    show(view)
    await openFromMenu()
    expect(screen.getAllByRole('textbox')).toHaveLength(3)
    expect(field(/English.*\(main\)/).value).toBe('Cocktails')
    expect(hints()).toEqual([
      'Guests in Bulgarian now see “Cocktails”.',
      'Guests in German now see “Cocktails”.',
    ])
    const save = screen.getByRole('button', { name: 'Save' })
    expect(save).toHaveProperty('disabled', true)
    await userEvent.type(field(/German/), 'Getränke')
    await userEvent.click(save)
    expect(renameSectionAction).toHaveBeenCalledWith({
      venueId: VENUE,
      menuId: view.menuId,
      sectionId: ids.cocktails,
      title: { de_DE: 'Getränke' },
      loaded: { own: { en_US: 'Cocktails' }, pos: {} },
    })
    await waitFor(() => expect(screen.queryByTestId('names-panel')).toBeNull())
    expect(document.activeElement).toBe(sectionMenu())
  })

  it('brings every name back with one Undo', async () => {
    const { view, ids } = handMade()
    const named = withSection(view, ids.cocktails, {
      names: { own: { en_US: 'Cocktails', bg_BG: 'Коктейли' }, pos: {} },
    })
    const shown = show(named)
    await openFromMenu()
    await userEvent.clear(field(/Bulgarian/))
    await userEvent.type(field(/German/), 'Getränke')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    // The server's view catches up, as a refresh would bring it.
    shown.rerender(
      screenOf(
        withSection(view, ids.cocktails, {
          names: { own: { en_US: 'Cocktails', de_DE: 'Getränke' }, pos: {} },
        }),
      ),
    )
    const [text, options] = vi.mocked(toast.success).mock.calls[0] as unknown as [
      string,
      { action: { label: string; onClick: () => void } },
    ]
    expect([text, options.action.label]).toEqual(['Saved', 'Undo'])
    options.action.onClick()
    await waitFor(() => expect(renameSectionAction).toHaveBeenCalledTimes(2))
    expect(renameSectionAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      menuId: view.menuId,
      sectionId: ids.cocktails,
      title: { bg_BG: 'Коктейли' },
      clear: ['de_DE'],
      // The Undo is checked against what the Save wrote.
      loaded: { own: { en_US: 'Cocktails', de_DE: 'Getränke' }, pos: {} },
    })
  })

  it('shows the POS’s name where ours is empty, and says it again to drop ours', async () => {
    const { view, ids } = handMade()
    show(
      withSection(view, ids.cocktails, {
        names: { own: { en_US: 'Our cocktails' }, pos: { en_US: 'COCKTAILS' } },
      }),
    )
    await openFromMenu()
    expect(field(/English/).placeholder).toBe('COCKTAILS')
    await userEvent.clear(field(/English/))
    expect(hints()).toContain(`Left empty, guests see the name from ${view.tillLabel}: COCKTAILS.`)
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(renameSectionAction).toHaveBeenCalledWith(
      expect.objectContaining({ title: { en_US: 'COCKTAILS' } }),
    )
  })

  it('does not save the main name empty', async () => {
    const { view } = handMade()
    show(view)
    await openFromMenu()
    await userEvent.clear(field(/English/))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(field(/English/).validity.valid).toBe(false)
    expect(renameSectionAction).not.toHaveBeenCalled()
  })

  it('refuses a save over a name changed meanwhile, then saves over the new one (#1370)', async () => {
    vi.mocked(renameSectionAction).mockResolvedValueOnce({ ok: false, error: 'stale' })
    const { view, ids } = handMade()
    const shown = show(view)
    await openFromMenu()
    await userEvent.type(field(/German/), 'Getränke')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(vi.mocked(toast.error).mock.calls.at(-1)?.[0]).toBe(en.itemSheet.panel.staleSave)
    // The server's view catches up: somebody renamed it in English and Bulgarian.
    const theirs = { en_US: 'Long drinks', bg_BG: 'Дълги' }
    shown.rerender(screenOf(withSection(view, ids.cocktails, { names: { own: theirs, pos: {} } })))
    await waitFor(() => expect(field(/English/).value).toBe('Long drinks'))
    expect(field(/German/).value).toBe('Getränke')
    expect(screen.getByRole('button', { name: 'Discard' })).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(renameSectionAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      menuId: view.menuId,
      sectionId: ids.cocktails,
      title: { de_DE: 'Getränke' },
      loaded: { own: theirs, pos: {} },
    })
  })

  /** The refusal said last: it stays until closed, and this is what takes it away. */
  function refusalSaid(): string {
    const [message, options] = vi.mocked(toast.error).mock.calls.at(-1) as unknown as [
      string,
      { id: string; duration: number; closeButton: boolean },
    ]
    expect(message).toBe(en.itemSheet.panel.staleSave)
    expect(options).toMatchObject({ duration: Number.POSITIVE_INFINITY, closeButton: true })
    expect(options.id).toBeTruthy()
    return options.id
  }
  const taken = (id: string) => vi.mocked(toast.dismiss).mock.calls.some(([one]) => one === id)

  it('keeps a row’s refusal until the rename succeeds, not until it is tried again (#1370)', async () => {
    vi.mocked(renameSectionAction)
      .mockResolvedValueOnce({ ok: false, error: 'stale' })
      .mockResolvedValueOnce({ ok: false, error: 'stale' })
    show(handMade().view)
    await userEvent.click(screen.getByTestId('section-rename-start'))
    await userEvent.keyboard('Drinks{Enter}')
    await screen.findByTestId('section-rename-field-input')
    const id = refusalSaid()
    // The name typed leaves the list once the refused write is over.
    await waitFor(() => expect(document.body.textContent).not.toContain('Drinks'))
    await userEvent.click(screen.getByRole('button', { name: 'Save the name' }))
    await screen.findByTestId('section-rename-field-input')
    expect(refusalSaid()).toBe(id)
    expect(taken(id)).toBe(false)
    await userEvent.click(screen.getByRole('button', { name: 'Save the name' }))
    await waitFor(() => expect(taken(id)).toBe(true))
  })

  it('takes a row’s refusal away when what was typed is discarded (#1370)', async () => {
    vi.mocked(renameSectionAction).mockResolvedValueOnce({ ok: false, error: 'stale' })
    show(handMade().view)
    await userEvent.click(screen.getByTestId('section-rename-start'))
    await userEvent.keyboard('Drinks{Enter}')
    await screen.findByTestId('section-rename-field-input')
    const id = refusalSaid()
    expect(taken(id)).toBe(false)
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect(taken(id)).toBe(true)
  })

  it.each(['Discard', 'Save'])('takes the panel’s refusal away on %s (#1370)', async (way) => {
    vi.mocked(renameSectionAction).mockResolvedValueOnce({ ok: false, error: 'stale' })
    show(handMade().view)
    await openFromMenu()
    await userEvent.type(field(/German/), 'Getränke')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    const id = refusalSaid()
    expect(taken(id)).toBe(false)
    await userEvent.click(screen.getByRole('button', { name: way }))
    await waitFor(() => expect(taken(id)).toBe(true))
  })

  it('refuses again where the name changed again after one refusal (#1370)', async () => {
    vi.mocked(renameSectionAction)
      .mockResolvedValueOnce({ ok: false, error: 'stale' })
      .mockResolvedValueOnce({ ok: false, error: 'stale' })
    const { view, ids } = handMade()
    const shown = show(view)
    const theirs = (de_DE: string) => ({ own: { en_US: 'Long drinks', de_DE }, pos: {} })
    const outside = (names: ReturnType<typeof theirs>) =>
      shown.rerender(screenOf(withSection(view, ids.cocktails, { names })))
    await openFromMenu()
    await userEvent.type(field(/German/), 'Getränke')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    outside(theirs('Longdrinks'))
    await waitFor(() => expect(field(/English/).value).toBe('Long drinks'))
    // Somebody writes German again before the second Save: the screen has not been told of it.
    outside(theirs('Mixgetränke'))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(renameSectionAction).toHaveBeenLastCalledWith(
      expect.objectContaining({ loaded: theirs('Longdrinks') }),
    )
  })

  it('refuses a rename in the row again where the name changed again (#1370)', async () => {
    vi.mocked(renameSectionAction).mockResolvedValueOnce({ ok: false, error: 'stale' })
    const { view, ids } = handMade()
    const shown = show(view)
    const theirs = (en_US: string) => ({ own: { en_US }, pos: {} })
    const outside = (names: ReturnType<typeof theirs>) =>
      shown.rerender(screenOf(withSection(view, ids.cocktails, { names })))
    await userEvent.click(screen.getByTestId('section-rename-start'))
    await userEvent.keyboard('Drinks{Enter}')
    await screen.findByTestId('section-rename-field-input')
    outside(theirs('Long drinks'))
    outside(theirs('Mixed drinks'))
    await userEvent.click(screen.getByRole('button', { name: 'Save the name' }))
    expect(renameSectionAction).toHaveBeenLastCalledWith(
      expect.objectContaining({ loaded: theirs('Long drinks') }),
    )
  })

  it('refuses a rename in the row the same way, keeping the field and what was typed (#1370)', async () => {
    vi.mocked(renameSectionAction).mockResolvedValueOnce({ ok: false, error: 'stale' })
    const { view, ids } = handMade()
    const shown = show(view)
    await userEvent.click(screen.getByTestId('section-rename-start'))
    await userEvent.keyboard('Drinks{Enter}')
    const input = (await screen.findByTestId('section-rename-field-input')) as HTMLInputElement
    expect(input.value).toBe('Drinks')
    expect(vi.mocked(toast.error).mock.calls.at(-1)?.[0]).toBe(en.itemSheet.panel.staleSave)
    expect(screen.getByRole('button', { name: 'Discard' })).toBeTruthy()
    const theirs = { en_US: 'Long drinks' }
    shown.rerender(screenOf(withSection(view, ids.cocktails, { names: { own: theirs, pos: {} } })))
    await userEvent.click(screen.getByRole('button', { name: 'Save the name' }))
    expect(renameSectionAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      menuId: view.menuId,
      sectionId: ids.cocktails,
      title: { en_US: 'Drinks' },
      loaded: { own: theirs, pos: {} },
    })
  })

  it('keeps the focus in the field after “Use that name” (#1370)', async () => {
    const { view, ids } = handMade()
    const names = { own: { en_US: 'Ours' }, pos: { en_US: 'THEIRS' } }
    show(withSection(view, ids.cocktails, { names }))
    await openFromMenu()
    await userEvent.click(screen.getByRole('button', { name: 'Use that name' }))
    expect(field(/English/).value).toBe('')
    expect(document.activeElement).toBe(field(/English/))
  })

  it('keeps what was typed when the save fails', async () => {
    vi.mocked(renameSectionAction).mockResolvedValueOnce({ ok: false, error: 'failed' })
    const { view } = handMade()
    show(view)
    await openFromMenu()
    await userEvent.type(field(/German/), 'Getränke')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(field(/German/).value).toBe('Getränke')
  })

  it('says nothing about guests while the section has no name at all', async () => {
    const { view, ids } = handMade()
    show(withSection(view, ids.cocktails, { names: { own: {}, pos: {} } }))
    await openFromMenu()
    expect(hints()).toEqual([])
    await userEvent.type(field(/English/), 'Cocktails')
    expect(hints()).toHaveLength(2)
  })

  describe('where the POS changed its name after ours was written (#1370)', () => {
    const names = {
      own: { en_US: 'Our cocktails', de_DE: 'Unsere' },
      pos: { en_US: 'NEW COCKTAILS', de_DE: 'NEUE' },
      stale: ['en_US', 'de_DE'] as const,
    }
    const marked = () => {
      const { view, ids } = handMade()
      return { view: withSection(view, ids.cocktails, { names }), ids }
    }
    const loaded = { own: names.own, pos: names.pos }

    it('asks once per language, and Save sends what was answered', async () => {
      const { view, ids } = marked()
      show(view)
      await openFromMenu()
      expect(screen.getAllByRole('button', { name: 'Keep it' })).toHaveLength(2)
      await userEvent.click(screen.getAllByRole('button', { name: 'Keep it' })[0] as HTMLElement)
      await userEvent.click(screen.getAllByRole('button', { name: 'Use it' })[1] as HTMLElement)
      expect(field(/German/).value).toBe('')
      expect(renameSectionAction).not.toHaveBeenCalled()
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(renameSectionAction).toHaveBeenCalledWith({
        venueId: VENUE,
        menuId: view.menuId,
        sectionId: ids.cocktails,
        title: {},
        loaded,
        keep: ['en_US'],
        take: ['de_DE'],
      })
    })

    it('takes an answer back with the steps the save gave', async () => {
      const steps = [
        {
          fieldKey: 'title',
          layer: 'override' as const,
          before: { en_US: 'Our cocktails' },
          beforeBasis: { en_US: 'OLD' },
          after: { en_US: 'Our cocktails' },
        },
      ]
      vi.mocked(renameSectionAction).mockResolvedValueOnce({ ok: true, undo: steps })
      const { view, ids } = marked()
      show(view)
      await openFromMenu()
      await userEvent.click(screen.getAllByRole('button', { name: 'Keep it' })[0] as HTMLElement)
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(toast.success).toHaveBeenCalled())
      const [, options] = vi.mocked(toast.success).mock.calls.at(-1) as unknown as [
        string,
        { action: { onClick: () => void } },
      ]
      options.action.onClick()
      await waitFor(() =>
        expect(undoSectionNamesAction).toHaveBeenCalledWith({
          venueId: VENUE,
          menuId: view.menuId,
          sectionId: ids.cocktails,
          steps,
        }),
      )
    })

    it('keeps an answer through a refusal, and takes a name typed back as not typed', async () => {
      vi.mocked(renameSectionAction).mockResolvedValueOnce({ ok: false, error: 'stale' })
      const { view, ids } = marked()
      const shown = show(view)
      await openFromMenu()
      await userEvent.type(field(/English/), 's{Backspace}')
      await userEvent.click(screen.getAllByRole('button', { name: 'Keep it' })[1] as HTMLElement)
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(toast.error).toHaveBeenCalled())
      const theirs = {
        ...names,
        own: { ...names.own, en_US: 'Theirs' },
        pos: { ...names.pos, de_DE: 'NEUER' },
      }
      shown.rerender(screenOf(withSection(view, ids.cocktails, { names: theirs })))
      await waitFor(() => expect(field(/English/).value).toBe('Theirs'))
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(renameSectionAction).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: {}, keep: ['de_DE'], take: [] }),
      )
    })

    const lost = (own: LocalizedText, pos: LocalizedText) => {
      const { view, ids } = handMade()
      const gone = { own, pos, stale: ['en_US'] as const }
      return { view: withSection(view, ids.cocktails, { names: gone }), ids }
    }

    it('saves the only answer where the POS has lost the main name', async () => {
      const { view } = lost({ en_US: 'Ours', de_DE: 'Unsere' }, {})
      show(view)
      await openFromMenu()
      await userEvent.click(screen.getByRole('button', { name: "Take barsy's" }))
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(renameSectionAction).toHaveBeenCalledWith(expect.objectContaining({ take: ['en_US'] }))
    })

    it('offers no answer that would leave the section with no name at all', async () => {
      const { view } = lost({ en_US: 'Ours' }, {})
      show(view)
      await openFromMenu()
      expect(screen.getByText('barsy has no text in this language now.')).toBeTruthy()
      expect(screen.queryByRole('button', { name: "Take barsy's" })).toBeNull()
    })

    it('says under an empty language what guests see once the POS’s name is taken', async () => {
      const { view, ids } = handMade()
      const bulgarian = {
        own: { bg_BG: 'Бири' },
        pos: { bg_BG: 'Наливна бира' },
        stale: ['bg_BG'] as const,
      }
      show(withSection(view, ids.cocktails, { names: bulgarian }), {
        locales: ['bg_BG', 'de_DE'],
        defaultLocale: 'bg_BG',
      })
      await openFromMenu()
      await userEvent.click(screen.getByRole('button', { name: 'Use it' }))
      expect(hints()).toContain('Guests in German now see “Наливна бира”.')
    })

    it('asks about a language the menu no longer lists, so its mark has a way out', async () => {
      const { view } = marked()
      show(view, { locales: ['en_US'] })
      await openFromMenu()
      expect(screen.getAllByRole('button', { name: 'Keep it' })).toHaveLength(2)
    })

    it('is offered in a menu of one language too, so the mark has a way out', async () => {
      const { view } = marked()
      show(view, { locales: ['en_US'] })
      await openFromMenu()
      expect(screen.getAllByRole('textbox')).toHaveLength(1)
    })
  })

  it('asks before a close drops what was typed, and keeps it on “Keep editing”', async () => {
    const { view, ids } = handMade()
    show(withSection(view, ids.cocktails, { names: { own: { en_US: 'Cocktails' }, pos: {} } }))
    await openFromMenu()
    await userEvent.type(field(/German/), 'Getränke')
    await userEvent.keyboard('{Escape}')
    await userEvent.click(await screen.findByRole('button', { name: 'Keep editing' }))
    expect(field(/German/).value).toBe('Getränke')
    await userEvent.click(
      within(screen.getByTestId('names-panel')).getByRole('button', { name: 'Close' }),
    )
    await userEvent.click(await screen.findByRole('button', { name: 'Leave without saving' }))
    await waitFor(() => expect(screen.queryByTestId('names-panel')).toBeNull())
    expect(renameSectionAction).not.toHaveBeenCalled()
  })

  it('closes at once on Cancel, and on Escape with nothing typed', async () => {
    const { view, ids } = handMade()
    show(withSection(view, ids.cocktails, { names: { own: { en_US: 'Cocktails' }, pos: {} } }))
    await openFromMenu()
    await userEvent.type(field(/German/), 'Getränke')
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByTestId('names-panel')).toBeNull())
    await openFromMenu()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByTestId('names-panel')).toBeNull())
    expect(screen.queryByRole('button', { name: 'Keep editing' })).toBeNull()
  })

  it('offers no Undo for a save that gave the section its first main name', async () => {
    const { view, ids } = handMade()
    show(withSection(view, ids.cocktails, { names: { own: {}, pos: {} } }))
    await openFromMenu()
    await userEvent.type(field(/English/), 'Cocktails')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const [text, options] = vi.mocked(toast.success).mock.calls.at(-1) as [string, object]
    expect(text).toBe('Saved')
    expect(options).not.toHaveProperty('action')
  })

  it('saves a title that has no main name, and gives the main name added an Undo (#1373)', async () => {
    const { view, ids } = handMade()
    const names = (own: LocalizedText) =>
      withSection(view, ids.cocktails, { names: { own, pos: {} } })
    const shown = show(names({ bg_BG: 'Коктели' }))
    await openFromMenu()
    // The one name it has is corrected in place: the empty main field stops nothing.
    await userEvent.type(field(/Bulgarian/), '{Backspace}{Backspace}йли')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(renameSectionAction).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: { bg_BG: 'Коктейли' } }),
      ),
    )
    await waitFor(() => expect(screen.queryByTestId('names-panel')).toBeNull())

    shown.rerender(screenOf(names({ bg_BG: 'Коктейли' })))
    vi.mocked(toast.success).mockClear()
    await openFromMenu()
    await userEvent.type(field(/English/), 'Cocktails')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    shown.rerender(screenOf(names({ bg_BG: 'Коктейли', en_US: 'Cocktails' })))
    const [, options] = vi.mocked(toast.success).mock.calls[0] as unknown as [
      string,
      { action: { label: string; onClick: () => void } },
    ]
    expect(options.action.label).toBe('Undo')
    vi.mocked(renameSectionAction).mockClear()
    options.action.onClick()
    await waitFor(() =>
      expect(renameSectionAction).toHaveBeenCalledWith({
        venueId: VENUE,
        menuId: view.menuId,
        sectionId: ids.cocktails,
        title: {},
        clear: ['en_US'],
        loaded: { own: { bg_BG: 'Коктейли', en_US: 'Cocktails' }, pos: {} },
      }),
    )
  })

  it('ends the line with the languages that have no title, and opens the same panel', async () => {
    const { view, ids } = handMade()
    const shown = show(view)
    expect(screen.getByTestId('finish-title').textContent).toBe('Title without 2 languages')
    shown.rerender(
      screenOf(
        withSection(view, ids.cocktails, {
          names: { own: { en_US: 'Cocktails', bg_BG: 'Коктейли' }, pos: {} },
        }),
      ),
    )
    expect(screen.getByTestId('finish-title').textContent).toBe('Title without German')
    await userEvent.click(screen.getByTestId('finish-title'))
    await userEvent.type(
      within(await screen.findByTestId('names-panel')).getByRole('textbox', { name: /German/ }),
      'Getränke',
    )
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    // The link went with the language filled in: the focus is on the section's "…".
    await waitFor(() => expect(document.activeElement).toBe(sectionMenu()))
  })

  it('asks for no title in a language guests do not see, and still offers its field (D218)', async () => {
    const { view } = handMade()
    show(view, { shownLocales: ['en_US', 'bg_BG'] })
    expect(screen.getByTestId('finish-title').textContent).toBe('Title without Bulgarian')
    await openFromMenu()
    expect(field(/German/).value).toBe('')
  })

  it('gives the focus back to the link when the panel it opened is cancelled', async () => {
    const { view } = handMade()
    show(view)
    await userEvent.click(screen.getByTestId('finish-title'))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('finish-title')))
  })

  it('writes nothing for the POS’s own name typed as ours', async () => {
    const { view, ids } = handMade()
    show(
      withSection(view, ids.cocktails, {
        names: { own: { en_US: 'Cocktails' }, pos: { de_DE: 'Getränke' } },
      }),
    )
    await openFromMenu()
    await userEvent.type(field(/German/), 'Getränke')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByTestId('names-panel')).toBeNull())
    expect(renameSectionAction).not.toHaveBeenCalled()
  })

  it('puts no “Title without” on a section with no items', async () => {
    const { view, ids } = handMade()
    show(withSection(view, ids.stirred, { names: { own: {}, pos: {} } }))
    await openSection(ids.classics)
    await openSection(ids.stirred)
    expect(screen.queryByTestId('finish-line')).toBeNull()
    expect(screen.queryByTestId('finish-title')).toBeNull()
  })
})

describe('renaming a hand-made item from its row', () => {
  function byHand() {
    const { view, ids } = makeTestView()
    return { ids, view: withItem(view, ids.negroni, { origin: 'owned' }) }
  }
  const row = () => screen.getAllByTestId('item-row')[0] as HTMLElement
  const more = () => within(row()).getByTestId('item-menu')

  async function renameFromMenu() {
    await userEvent.click(more())
    await userEvent.click(await screen.findByTestId('item-rename'))
    return (await screen.findByTestId('item-rename-field-input')) as HTMLInputElement
  }

  it('has no pencil on a phone, and “…” still offers Rename', async () => {
    phone.on = true
    show(byHand().view, { hasTill: false })
    expect(within(row()).queryByTestId('item-rename-start')).toBeNull()
    await userEvent.click(more())
    expect(await screen.findByTestId('item-rename')).toBeTruthy()
  })

  it('keeps the pencil on a computer', () => {
    show(byHand().view, { hasTill: false })
    expect(within(row()).getByTestId('item-rename-start')).toBeTruthy()
  })

  it.each([
    ['saved', 'Americano{Enter}'],
    ['cancelled', '{Escape}'],
  ])('gives the focus back to “…” on a phone after the name is %s', async (_, keys) => {
    phone.on = true
    show(byHand().view, { hasTill: false })
    await userEvent.type(await renameFromMenu(), keys)
    await waitFor(() => expect(screen.queryByTestId('item-rename-field')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(more()))
  })
})

describe('arriving from "Translate" in the venue’s settings (#1374)', () => {
  const arrive = (query: string) => {
    address.query = query
    window.history.replaceState(null, '', `/?${query}`)
  }
  /** Spritz has no German, and German is off: the view carries it apart from the badges. */
  const hiddenGerman = () => {
    const { view, ids } = makeTestView()
    return {
      ids,
      view: withSection(
        withItem(view, ids.spritz, { hiddenGaps: [untranslated('de_DE')] }),
        ids.cocktails,
        { names: { own: { en_US: 'Cocktails', bg_BG: 'Коктейли' }, pos: {} } },
      ),
    }
  }
  const shownOnly = { shownLocales: ['en_US', 'bg_BG'] as const }

  it('says nothing of a language guests do not see until it is asked for', () => {
    const { view } = hiddenGerman()
    show(view, shownOnly)
    expect(screen.getByTestId('finish-count').textContent).toBe('2 items')
    expect(links()).toEqual([])
  })

  it('opens the section narrowed by that language, says how many, and uses the address once', () => {
    const { view, ids } = hiddenGerman()
    arrive(`section=${ids.cocktails}&untranslated=de_DE`)
    show(view, shownOnly)
    expect(rows()).toEqual([ids.spritz])
    expect(screen.getByTestId('finish-showing').textContent).toContain(
      'Showing 1 of 2 · 1 without German',
    )
    // The line itself is as it was: German is not one of the languages guests see.
    expect(screen.getByTestId('finish-count').textContent).toBe('2 items')
    expect(links()).toEqual([])
    expect(window.location.search).toBe(`?section=${ids.cocktails}`)
  })

  it('leaves the status as it was for a language guests see', () => {
    const { view, ids } = unfinished()
    arrive(`section=${ids.cocktails}&untranslated=de_DE`)
    show(view)
    expect(rows()).toEqual([ids.spritz])
    expect(screen.getByTestId('finish-showing').textContent).not.toContain('without German')
    expect(link('translation:de_DE').getAttribute('aria-pressed')).toBe('true')
  })

  it('opens the names panel on the empty field of that language', async () => {
    const { view, ids } = hiddenGerman()
    arrive(`section=${ids.cocktails}&names=1&untranslated=de_DE`)
    show(view, shownOnly)
    const panel = await screen.findByTestId('names-panel')
    await waitFor(() => expect(document.activeElement).toBe(within(panel).getByLabelText('German')))
    expect(window.location.search).toBe(`?section=${ids.cocktails}`)
  })

  it('opens no panel for a person who may not edit', () => {
    const { view, ids } = hiddenGerman()
    arrive(`section=${ids.cocktails}&names=1&untranslated=de_DE`)
    show(view, { ...shownOnly, canEdit: false })
    expect(screen.queryByTestId('names-panel')).toBeNull()
  })

  it('takes a language the venue does not list for nothing', () => {
    const { view, ids } = hiddenGerman()
    arrive(`section=${ids.cocktails}&untranslated=xx_XX`)
    show(view, shownOnly)
    expect(screen.queryByTestId('finish-showing')).toBeNull()
  })

  // The composer shows the first section for one that is gone. Nothing asked for that one.
  const GONE = 'nd_0000000000000000000000'

  it('opens no names panel for a section that is gone, and uses the address once', () => {
    const { view } = hiddenGerman()
    arrive(`section=${GONE}&names=1&untranslated=de_DE`)
    show(view, shownOnly)
    expect(screen.queryByTestId('names-panel')).toBeNull()
    expect(window.location.search).toBe(`?section=${GONE}`)
  })

  it('does not narrow the list for a section that is gone', () => {
    const { view } = hiddenGerman()
    arrive(`section=${GONE}&untranslated=de_DE`)
    show(view, shownOnly)
    expect(screen.queryByTestId('finish-showing')).toBeNull()
    expect(window.location.search).toBe(`?section=${GONE}`)
  })

  it('narrows the items in no section when the address names them', () => {
    const { view, ids } = hiddenGerman()
    arrive('section=unsorted&untranslated=de_DE')
    show(withItem(view, ids.water, { hiddenGaps: [untranslated('de_DE')] }), shownOnly)
    expect(rows()).toEqual([ids.water])
    expect(screen.getByTestId('finish-showing').textContent).toContain('without German')
    expect(window.location.search).toBe('?section=unsorted')
  })
})
