// @vitest-environment jsdom
// The Undo toast of the Studio (docs/guides/operational-screens.md → Undo; S2): the Composer
// itself, with the server actions as spies. Each change says what happened in a toast with Undo,
// and Undo sends the inverse through the same server action (so through `apply()`), only while the
// thing still stands as the change left it. A server refresh is shown by giving the Composer the
// view the server would send.
import { act, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithIntl } from '@/test-utils'

import { Composer } from './composer'
import { makeTestView } from './test-view'
import type { ComposerView } from './view-model'

const actions = vi.hoisted(() => {
  const ok = () => vi.fn(async (_input: unknown) => ({ ok: true as const }))
  return {
    placeItemAction: ok(),
    moveSectionAction: ok(),
    setItemHiddenAction: ok(),
    setSectionHiddenAction: ok(),
    renameItemAction: ok(),
    renameSectionAction: ok(),
    deleteItemAction: ok(),
    deleteSectionAction: ok(),
    restoreItemAction: ok(),
    restoreSectionAction: ok(),
    createItemAction: ok(),
    createSectionAction: ok(),
    setSectionLayoutAction: ok(),
    setItemsSoldOutAction: ok(),
    moveTagAction: ok(),
  }
})
vi.mock('./actions', () => actions)
vi.mock('./sold-out-actions', () => ({ setItemsSoldOutAction: actions.setItemsSoldOutAction }))
vi.mock('./tag-actions', () => ({ moveTagAction: actions.moveTagAction }))
vi.mock('./payment-mode-actions', () => ({}))
vi.mock('@/server/item-sheet/actions', () => ({}))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() },
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/venues/vn_0123456789ABCDEFGHIJKL',
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({ venueId: 'vn_0123456789ABCDEFGHIJKL' }),
}))

const VENUE = 'vn_0123456789ABCDEFGHIJKL'

/** The view of a venue made by hand: everything is its own. */
function handMade() {
  const { view, ids } = makeTestView()
  const items = Object.fromEntries(
    Object.entries(view.items).map(([id, item]) => [id, { ...item, origin: 'owned' as const }]),
  )
  const sections = Object.fromEntries(
    Object.entries(view.sections).map(([id, section]) => [
      id,
      { ...section, origin: 'owned' as const },
    ]),
  )
  return { view: { ...view, items, sections } as ComposerView, ids }
}

function screenOf(view: ComposerView, menu: string, hasTill = false) {
  return (
    <Composer
      venueId={VENUE}
      menuId={menu as never}
      view={view}
      defaultLocale="en_US"
      enabledLocales={['en_US']}
      shownLocales={['en_US']}
      currency="EUR"
      canEdit
      canMarkSoldOut
      canCreateItem={!hasTill}
      hasTill={hasTill}
      canDelete
      payFirstDefault={null}
    />
  )
}

/** The Undo of the last toast with this words: its id, and what pressing it does. */
function undoOf(text: string): { id: string; press: () => Promise<void> } {
  const calls = vi.mocked(toast.success).mock.calls.filter(([said]) => said === text)
  const call = calls.at(-1)
  if (!call) throw new Error(`no toast says "${text}"`)
  const options = call[1] as { id: string; action: { label: string; onClick: () => void } }
  expect(options.action.label).toBe('Undo')
  return { id: options.id, press: () => act(async () => options.action.onClick()) }
}

const rowOf = (itemId: string) =>
  screen
    .getAllByTestId('item-row')
    .find((row) => row.getAttribute('data-item-id') === itemId) as HTMLElement

beforeEach(() => {
  vi.clearAllMocks()
})

describe('hide and show', () => {
  it('says it is hidden from the next publish, with Undo, and Undo shows the item again', async () => {
    const { view, ids } = handMade()
    const screen_ = renderWithIntl(screenOf(view, ids.menu), { locale: 'en' })
    await userEvent.click(within(rowOf(ids.negroni)).getByTestId('item-visible'))
    expect(actions.setItemHiddenAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      menuId: ids.menu,
      itemId: ids.negroni,
      hidden: true,
    })
    const undo = undoOf('“Negroni” is hidden from the next publish')
    // One toast per thing and kind of change: a second tap updates it, never stacks another.
    expect(undo.id).toBe(`hide:${ids.negroni}`)

    // The server has hidden it: the view it sends shows that.
    const hiddenView = {
      ...view,
      items: { ...view.items, [ids.negroni]: { ...view.items[ids.negroni], hiddenBy: 'builder' } },
    } as ComposerView
    screen_.rerender(screenOf(hiddenView, ids.menu))
    await undo.press()
    expect(actions.setItemHiddenAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      menuId: ids.menu,
      itemId: ids.negroni,
      hidden: false,
    })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it.each([
    ['setting', 'alone'],
    ['builder', 'also'],
  ] as const)(
    'shows with one press an item its ordering setting hides, hidden by %s; Undo restores it (#1370)',
    async (hiddenBy, setting) => {
      const { view, ids } = handMade()
      const item = view.items[ids.negroni] as ComposerView['items'][keyof ComposerView['items']]
      const stored = {
        ...view,
        items: {
          ...view.items,
          [ids.negroni]: {
            ...item,
            hiddenBy,
            hiddenBySetting: true,
            shown: false,
            ownShown: false,
          },
        },
      } as ComposerView
      const screen_ = renderWithIntl(screenOf(stored, ids.menu), { locale: 'en' })
      const toggle = within(rowOf(ids.negroni)).getByTestId('item-visible')
      expect(toggle.getAttribute('aria-checked')).toBe('false')
      await userEvent.click(toggle)
      const target = { venueId: VENUE, menuId: ids.menu, itemId: ids.negroni }
      expect(actions.setItemHiddenAction).toHaveBeenLastCalledWith({ ...target, hidden: false })

      screen_.rerender(screenOf(view, ids.menu))
      await undoOf('“Negroni” is shown from the next publish').press()
      expect(actions.setItemHiddenAction).toHaveBeenLastCalledWith({
        ...target,
        hidden: true,
        setting,
      })
    },
  )

  it('refuses the Undo when the item has changed since, and writes nothing', async () => {
    const { view, ids } = handMade()
    renderWithIntl(screenOf(view, ids.menu), { locale: 'en' })
    await userEvent.click(within(rowOf(ids.negroni)).getByTestId('item-visible'))
    const undo = undoOf('“Negroni” is hidden from the next publish')
    // The view still shows it as shown: someone showed it again meanwhile.
    vi.mocked(actions.setItemHiddenAction).mockClear()
    await undo.press()
    expect(actions.setItemHiddenAction).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringContaining('This has changed since'),
      expect.objectContaining({ closeButton: true, duration: Number.POSITIVE_INFINITY }),
    )
  })

  it('a section: says it is hidden from the next publish, and Undo shows it again', async () => {
    const { view, ids } = handMade()
    const rendered = renderWithIntl(screenOf(view, ids.menu), { locale: 'en' })
    await userEvent.click(screen.getByTestId('section-visible'))
    expect(actions.setSectionHiddenAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      menuId: ids.menu,
      sectionId: ids.cocktails,
      hidden: true,
    })
    const undo = undoOf('“Section a0” is hidden from the next publish')
    expect(undo.id).toBe(`hide:${ids.cocktails}`)
    rendered.rerender(
      screenOf(
        {
          ...view,
          sections: {
            ...view.sections,
            [ids.cocktails]: { ...view.sections[ids.cocktails], hidden: true },
          },
        } as ComposerView,
        ids.menu,
      ),
    )
    await undo.press()
    expect(actions.setSectionHiddenAction).toHaveBeenLastCalledWith(
      expect.objectContaining({ sectionId: ids.cocktails, hidden: false }),
    )
  })
})

describe('reordering', () => {
  it('Move up says "Order changed", and Undo puts the item back with the key it had', async () => {
    const { view, ids } = handMade()
    const rendered = renderWithIntl(screenOf(view, ids.menu), { locale: 'en' })
    await userEvent.click(within(rowOf(ids.spritz)).getByTestId('item-menu'))
    await userEvent.click(await screen.findByTestId('item-move-up'))
    const call = vi.mocked(actions.placeItemAction).mock.calls.at(-1)?.[0] as {
      keys: { id: string; key: string }[]
    }
    expect(call).toMatchObject({
      itemId: ids.spritz,
      fromSectionId: ids.cocktails,
      toSectionId: ids.cocktails,
    })
    const key = call.keys.find((entry) => entry.id === ids.spritz)?.key
    expect(key && key < 'a0').toBe(true)
    const undo = undoOf('Order changed')
    rendered.rerender(
      screenOf(
        {
          ...view,
          placements: {
            ...view.placements,
            [ids.cocktails]: [
              { itemId: ids.spritz, sortKey: key as string },
              { itemId: ids.negroni, sortKey: 'a0' },
            ],
          },
        } as ComposerView,
        ids.menu,
      ),
    )
    await undo.press()
    expect(actions.placeItemAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      menuId: ids.menu,
      itemId: ids.spritz,
      fromSectionId: ids.cocktails,
      toSectionId: ids.cocktails,
      keys: [{ id: ids.spritz, key: 'a1' }],
    })
  })

  it('Move down on a section writes one step among its siblings, with an Undo', async () => {
    const { view, ids } = handMade()
    renderWithIntl(screenOf(view, ids.menu), { locale: 'en' })
    const node = screen
      .getAllByTestId('section-node')
      .find((row) => row.getAttribute('data-section-id') === ids.cocktails) as HTMLElement
    await userEvent.click(within(node).getAllByTestId('section-menu')[0] as HTMLElement)
    await userEvent.click(await screen.findByTestId('section-move-down'))
    expect(actions.moveSectionAction).toHaveBeenLastCalledWith(
      expect.objectContaining({ sectionId: ids.cocktails, parentId: null }),
    )
    expect(undoOf('Order changed').id).toBe(`move:${ids.cocktails}`)
  })

  it('moving an item to another section names where it went', async () => {
    const { view, ids } = handMade()
    renderWithIntl(screenOf(view, ids.menu), { locale: 'en' })
    await userEvent.click(within(rowOf(ids.negroni)).getByTestId('item-menu'))
    await userEvent.click(await screen.findByText('Move to…'))
    await userEvent.click(
      (await screen.findAllByTestId('move-target')).find((target) =>
        target.textContent?.includes('Section a1'),
      ) as HTMLElement,
    )
    expect(actions.placeItemAction).toHaveBeenLastCalledWith(
      expect.objectContaining({
        itemId: ids.negroni,
        fromSectionId: ids.cocktails,
        toSectionId: ids.beer,
      }),
    )
    const undo = undoOf('“Negroni” moved to “Section a1”')
    expect(undo.id).toBe(`move:${ids.negroni}`)
  })
})

describe('rename', () => {
  it('says what it was renamed to, and Undo writes the name it had', async () => {
    const { view, ids } = handMade()
    const rendered = renderWithIntl(screenOf(view, ids.menu), { locale: 'en' })
    await userEvent.click(within(rowOf(ids.negroni)).getByTestId('item-rename-start'))
    await userEvent.keyboard('Boulevardier{Enter}')
    expect(actions.renameItemAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      menuId: ids.menu,
      itemId: ids.negroni,
      name: { en_US: 'Boulevardier' },
    })
    const undo = undoOf('Renamed to “Boulevardier”')
    rendered.rerender(
      screenOf(
        {
          ...view,
          items: {
            ...view.items,
            [ids.negroni]: { ...view.items[ids.negroni], name: 'Boulevardier' },
          },
        } as ComposerView,
        ids.menu,
      ),
    )
    await undo.press()
    expect(actions.renameItemAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      menuId: ids.menu,
      itemId: ids.negroni,
      name: { en_US: 'Negroni' },
    })
  })
})

describe('the Undo of a rename puts back what was stored', () => {
  it('a name shown from another language: Undo clears this language, it does not copy the text', async () => {
    const { view, ids } = handMade()
    const shown = {
      ...view,
      items: {
        ...view.items,
        [ids.negroni]: { ...view.items[ids.negroni], nameFromOtherLanguage: true },
      },
    } as ComposerView
    const rendered = renderWithIntl(screenOf(shown, ids.menu), { locale: 'en' })
    await userEvent.click(within(rowOf(ids.negroni)).getByTestId('item-rename-start'))
    await userEvent.keyboard('Boulevardier{Enter}')
    const undo = undoOf('Renamed to “Boulevardier”')
    rendered.rerender(
      screenOf(
        {
          ...view,
          items: {
            ...view.items,
            [ids.negroni]: { ...view.items[ids.negroni], name: 'Boulevardier' },
          },
        } as ComposerView,
        ids.menu,
      ),
    )
    await undo.press()
    expect(actions.renameItemAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      menuId: ids.menu,
      itemId: ids.negroni,
      name: {},
      clear: ['en_US'],
    })
  })

  it('a section: the same', async () => {
    const { view, ids } = handMade()
    const shown = {
      ...view,
      sections: {
        ...view.sections,
        [ids.cocktails]: { ...view.sections[ids.cocktails], titleFromOtherLanguage: true },
      },
    } as ComposerView
    const rendered = renderWithIntl(screenOf(shown, ids.menu), { locale: 'en' })
    await userEvent.click(screen.getByTestId('section-rename-start'))
    await userEvent.keyboard('Drinks{Enter}')
    const undo = undoOf('Renamed to “Drinks”')
    rendered.rerender(
      screenOf(
        {
          ...view,
          sections: {
            ...view.sections,
            [ids.cocktails]: { ...view.sections[ids.cocktails], title: 'Drinks' },
          },
        } as ComposerView,
        ids.menu,
      ),
    )
    await undo.press()
    expect(actions.renameSectionAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      menuId: ids.menu,
      sectionId: ids.cocktails,
      title: {},
      clear: ['en_US'],
    })
  })
})

describe('delete asks nothing and can be taken back', () => {
  it('an item: no dialog, "Item deleted", and Undo restores it', async () => {
    const { view, ids } = handMade()
    const rendered = renderWithIntl(screenOf(view, ids.menu), { locale: 'en' })
    await userEvent.click(within(rowOf(ids.spritz)).getByTestId('item-menu'))
    await userEvent.click(await screen.findByTestId('item-delete'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(actions.deleteItemAction).toHaveBeenCalledWith({
      venueId: VENUE,
      menuId: ids.menu,
      itemId: ids.spritz,
    })
    const undo = undoOf('Item deleted')
    expect(undo.id).toBe(`delete:${ids.spritz}`)
    // Not gone yet as far as the view is concerned: nothing to take back, so nothing is written.
    const { [ids.spritz]: _gone, ...items } = view.items
    rendered.rerender(
      screenOf(
        {
          ...view,
          items,
          placements: {
            ...view.placements,
            [ids.cocktails]: [{ itemId: ids.negroni, sortKey: 'a0' }],
          },
        } as ComposerView,
        ids.menu,
      ),
    )
    await undo.press()
    expect(actions.restoreItemAction).toHaveBeenCalledWith({
      venueId: VENUE,
      menuId: ids.menu,
      itemId: ids.spritz,
      hidden: false,
    })
  })

  it('a section: says where its items went, and Undo restores it with its sections and placements', async () => {
    const { view, ids } = handMade()
    const rendered = renderWithIntl(screenOf(view, ids.menu), { locale: 'en' })
    const node = screen
      .getAllByTestId('section-node')
      .find((row) => row.getAttribute('data-section-id') === ids.cocktails) as HTMLElement
    await userEvent.click(within(node).getAllByTestId('section-menu')[0] as HTMLElement)
    await userEvent.click(await screen.findByTestId('section-delete'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(actions.deleteSectionAction).toHaveBeenCalledWith({
      venueId: VENUE,
      menuId: ids.menu,
      sectionId: ids.cocktails,
    })
    const undo = undoOf('“Section a0” deleted, its items are in Unsorted')
    const {
      [ids.cocktails]: _a,
      [ids.classics]: _b,
      [ids.stirred]: _c,
      ...sections
    } = view.sections
    rendered.rerender(
      screenOf({ ...view, sections, rootIds: [ids.beer] } as ComposerView, ids.menu),
    )
    await undo.press()
    expect(actions.restoreSectionAction).toHaveBeenCalledWith({
      venueId: VENUE,
      menuId: ids.menu,
      sections: [
        { id: ids.cocktails, hidden: false },
        { id: ids.classics, hidden: false },
        { id: ids.stirred, hidden: false },
      ],
      parentId: null,
      placements: [
        { itemId: ids.negroni, sectionId: ids.cocktails, sortKey: 'a0' },
        { itemId: ids.spritz, sectionId: ids.cocktails, sortKey: 'a1' },
        { itemId: ids.daiquiri, sectionId: ids.classics, sortKey: 'a0' },
      ],
    })
  })
})

describe('sold out', () => {
  it('"Sold out tonight" from the row menu says so, and Undo puts the item back on sale', async () => {
    const { view, ids } = handMade()
    const rendered = renderWithIntl(screenOf(view, ids.menu), { locale: 'en' })
    await userEvent.click(within(rowOf(ids.negroni)).getByTestId('item-menu'))
    await userEvent.click(await screen.findByTestId('item-mark-sold-out'))
    expect(actions.setItemsSoldOutAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      itemIds: [ids.negroni],
      soldOut: true,
    })
    const undo = undoOf('“Negroni” is off the guest menu within about 15 seconds')
    rendered.rerender(
      screenOf(
        {
          ...view,
          items: {
            ...view.items,
            [ids.negroni]: { ...view.items[ids.negroni], soldOutTonight: true },
          },
        } as ComposerView,
        ids.menu,
      ),
    )
    await undo.press()
    expect(actions.setItemsSoldOutAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      itemIds: [ids.negroni],
      soldOut: false,
    })
  })
})

describe('when the write fails', () => {
  it('says why and offers no Undo', async () => {
    const { view, ids } = handMade()
    actions.setItemHiddenAction.mockResolvedValueOnce({ ok: false, error: 'failed' } as never)
    renderWithIntl(screenOf(view, ids.menu), { locale: 'en' })
    await userEvent.click(within(rowOf(ids.negroni)).getByTestId('item-visible'))
    expect(toast.error).toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })
})
