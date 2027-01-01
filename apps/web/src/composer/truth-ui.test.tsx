// @vitest-environment jsdom
// The Studio's switches and the fold on a screen (#1365, D217): the reason under a row, "Back on
// sale" from the row, the sections the POS dropped, and the sold-out button beside the tabs. The
// server actions and the navigation are the only fakes.
import type { NodeId } from '@restro/core'
import { act, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithIntl } from '@/test-utils'

import * as actions from './actions'
import { moveSectionAction, setItemHiddenAction } from './actions'
import { Composer } from './composer'
import { ComposerSubtabs } from './composer-subtabs'
import * as soldOut from './sold-out-actions'
import { allBut } from './test-state'
import { makeTestView } from './test-view'
import type { ComposerItem, ComposerSection, ComposerView } from './view-model'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/venues/vn_0123456789ABCDEFGHIJKL',
  useSearchParams: () => new URLSearchParams(''),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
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
const GONE = [{ code: 'link_deleted' as const, severity: 'block_node' as const }]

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

const dropped = (view: ComposerView, ...ids: NodeId[]) =>
  ids.reduce((now, id) => withItem(now, id, { issues: GONE, ownShown: false }), view)

interface Rights {
  readonly canEdit?: boolean
  readonly canMarkSoldOut?: boolean
}

function screenOf(view: ComposerView, { canEdit = true, canMarkSoldOut = true }: Rights = {}) {
  return (
    <Composer
      venueId={VENUE}
      menuId={view.menuId}
      view={view}
      defaultLocale="en_US"
      enabledLocales={['en_US']}
      shownLocales={['en_US']}
      currency="EUR"
      held={
        canEdit
          ? allBut('menu.item_add', ...(canMarkSoldOut ? [] : (['menu.item_sold_out'] as const)))
          : canMarkSoldOut
            ? ['menu.item_sold_out']
            : []
      }
      hasTill
      payFirstDefault={null}
    />
  )
}

const show = (view: ComposerView, rights?: Rights) =>
  renderWithIntl(screenOf(view, rights), { locale: 'en' })

const rowOf = (itemId: string) =>
  screen
    .getAllByTestId('item-row')
    .find((row) => row.getAttribute('data-item-id') === itemId) as HTMLElement

const switchOf = (itemId: string) => within(rowOf(itemId)).getByTestId('item-visible')

const sectionNodes = () =>
  screen.queryAllByTestId('section-node').map((node) => node.getAttribute('data-section-id'))

const till = () => makeTestView().view.tillLabel

beforeEach(() => {
  vi.clearAllMocks()
})

describe('an item’s row', () => {
  it('is off and blocked with its reason under the name, the stored choice untouched', () => {
    const { view, ids } = makeTestView()
    show(dropped(view, ids.negroni))
    expect(switchOf(ids.negroni)).toHaveProperty('disabled', true)
    expect(switchOf(ids.negroni).getAttribute('aria-checked')).toBe('false')
    expect(within(rowOf(ids.negroni)).getByTestId('item-reason').textContent).toBe(
      `No longer in ${till()}`,
    )
    expect(setItemHiddenAction).not.toHaveBeenCalled()
  })

  it('says nothing under an item the owner hid, and the switch can be pressed', () => {
    const { view, ids } = makeTestView()
    show(withItem(view, ids.negroni, { hiddenBy: 'builder', ownShown: false }))
    expect(switchOf(ids.negroni)).toHaveProperty('disabled', false)
    expect(within(rowOf(ids.negroni)).queryByTestId('item-reason')).toBeNull()
  })

  it('puts a sold-out item back on sale from the row in one press, with Undo', async () => {
    const { view, ids } = makeTestView()
    show(withItem(view, ids.negroni, { soldOutTonight: true }))
    expect(switchOf(ids.negroni)).toHaveProperty('disabled', true)
    await userEvent.click(within(rowOf(ids.negroni)).getByTestId('item-back-on-sale'))
    expect(soldOut.setItemsSoldOutAction).toHaveBeenCalledWith({
      venueId: VENUE,
      itemIds: [ids.negroni],
      soldOut: false,
    })
    expect(vi.mocked(toast.success).mock.calls.at(-1)?.[0]).toBe(
      '“Negroni” is back within about 15 seconds',
    )
  })

  it('keeps focus in the row when "Back on sale" is pressed with Enter', async () => {
    // The action never answers, so the row stays as the press left it.
    vi.mocked(soldOut.setItemsSoldOutAction).mockImplementationOnce(() => new Promise(() => {}))
    const { view, ids } = makeTestView()
    show(withItem(view, ids.negroni, { soldOutTonight: true }))
    within(rowOf(ids.negroni)).getByTestId('item-back-on-sale').focus()
    await userEvent.keyboard('{Enter}')
    expect(within(rowOf(ids.negroni)).queryByTestId('item-back-on-sale')).toBeNull()
    expect(document.activeElement).toBe(switchOf(ids.negroni))
  })

  it('keeps the sold-out button for a person who may mark but not edit', () => {
    const { view, ids } = makeTestView()
    show(withItem(view, ids.negroni, { soldOutTonight: true }), { canEdit: false })
    expect(switchOf(ids.spritz)).toHaveProperty('disabled', true)
    expect(within(rowOf(ids.negroni)).getByTestId('item-back-on-sale')).toBeTruthy()
  })

  it('offers no sold-out action on an item the till took off sale', async () => {
    const { view, ids } = makeTestView()
    show(withItem(view, ids.negroni, { offSale: 'till' }))
    expect(switchOf(ids.negroni)).toHaveProperty('disabled', true)
    await userEvent.click(within(rowOf(ids.negroni)).getByTestId('item-menu'))
    expect(screen.queryByTestId('item-mark-sold-out')).toBeNull()
  })

  it('shows a new item from the till in one press, and Undo makes it new again', async () => {
    const { view, ids } = makeTestView()
    const held = withItem(view, ids.negroni, { hiddenBy: 'new_from_till', ownShown: false })
    const rendered = show(held)
    expect(within(rowOf(ids.negroni)).getByTestId('item-reason').textContent).toBe(
      `New from ${till()}, hidden until you show it`,
    )
    await userEvent.click(switchOf(ids.negroni))
    expect(setItemHiddenAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      menuId: view.menuId,
      itemId: ids.negroni,
      hidden: false,
    })
    const call = vi.mocked(toast.success).mock.calls.at(-1)
    rendered.rerender(screenOf(view))
    await act(async () =>
      ((call as unknown[])[1] as { action: { onClick: () => void } }).action.onClick(),
    )
    expect(setItemHiddenAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      menuId: view.menuId,
      itemId: ids.negroni,
      hidden: true,
      held: true,
    })
  })
})

describe('the sections the till dropped', () => {
  const cocktailsGone = () => {
    const { view, ids } = makeTestView()
    return { view: dropped(view, ids.negroni, ids.spritz, ids.daiquiri), ids }
  }

  it('fold closed at the end of the list, and the page opens on the first one still there', () => {
    const { view, ids } = cocktailsGone()
    show(view)
    expect(sectionNodes()).toEqual([ids.beer])
    expect(screen.getByTestId('gone-fold').getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryAllByTestId('gone-section')).toHaveLength(0)
    expect(screen.getByTestId('item-pane').getAttribute('data-pane')).toBe(ids.beer)
  })

  it('opens one: no handle, no reason under its items, and the head says it once', async () => {
    const { view, ids } = cocktailsGone()
    show(view)
    await userEvent.click(screen.getByTestId('gone-fold'))
    const [first] = screen.getAllByTestId('gone-section')
    expect(first?.querySelector('[data-rfd-drag-handle-draggable-id]')).toBeNull()
    await userEvent.click(within(first as HTMLElement).getByTestId('section-select'))
    expect(screen.getByTestId('section-line').textContent).toContain(
      `Nothing in this section is in ${till()} any more`,
    )
    expect(screen.getByTestId('section-visible')).toHaveProperty('disabled', true)
    expect(screen.queryByTestId('item-reason')).toBeNull()
    expect(switchOf(ids.negroni)).toHaveProperty('disabled', true)
  })

  it('can still be moved themselves, and take nothing new', async () => {
    const { view } = cocktailsGone()
    show(view)
    await userEvent.click(screen.getByTestId('gone-fold'))
    const [first] = screen.getAllByTestId('gone-section')
    await userEvent.click(within(first as HTMLElement).getByTestId('section-menu'))
    expect(await screen.findByText('Move to…')).toBeTruthy()
    expect(screen.queryByText('New section inside')).toBeNull()
    expect(screen.queryByTestId('section-move-down')).toBeNull()
  })

  it('are not offered to move an item to', async () => {
    const { view, ids } = cocktailsGone()
    show(view)
    await userEvent.click(within(rowOf(ids.lager)).getByTestId('item-menu'))
    await userEvent.click(await screen.findByText('Move to…'))
    expect(screen.queryAllByTestId('move-target')).toHaveLength(0)
  })

  it('opens on the fold when every section is gone and nothing is unsorted', () => {
    const { view, ids } = cocktailsGone()
    const all = { ...dropped(view, ids.lager, ids.stout), unsortedIds: [] }
    show(all)
    expect(screen.getByTestId('gone-fold').getAttribute('aria-expanded')).toBe('true')
    expect(screen.queryByTestId('item-pane')).toBeNull()
  })

  it('are stepped over by Move down, keeping their place', async () => {
    const { view, ids } = makeTestView()
    // Beer is between two sections and gone: Cocktails moves past the third.
    const third = 'nd_0000000000000000000009' as NodeId
    const three: ComposerView = {
      ...dropped(view, ids.lager, ids.stout),
      rootIds: [ids.cocktails, ids.beer, third],
      sections: {
        ...view.sections,
        [third]: {
          ...(view.sections[ids.stirred] as ComposerSection),
          id: third,
          parentId: null,
          sortKey: 'a2',
        },
      },
      placements: { ...view.placements, [third]: [] },
    }
    show(three)
    const node = screen.getAllByTestId('section-node')[0] as HTMLElement
    await userEvent.click(within(node).getAllByTestId('section-menu')[0] as HTMLElement)
    await userEvent.click(await screen.findByTestId('section-move-down'))
    const sent = vi.mocked(moveSectionAction).mock.calls.at(-1)?.[0] as {
      keys: { id: string; key: string }[]
    }
    expect(sent.keys.map((entry) => entry.id)).toEqual([ids.cocktails])
    expect((sent.keys[0]?.key ?? '') > 'a2').toBe(true)
    expect(actions.moveSectionAction).toHaveBeenCalledTimes(1)
  })
})

describe('a section under a hidden one', () => {
  it('reads as off, cannot be pressed, and names the one above', async () => {
    const { view, ids } = makeTestView()
    show(withSection(view, ids.cocktails, { hidden: true, ownShown: false }))
    const classics = screen
      .getAllByTestId('section-node')
      .find((node) => node.getAttribute('data-section-id') === ids.classics) as HTMLElement
    await userEvent.click(within(classics).getAllByTestId('section-select')[0] as HTMLElement)
    expect(screen.getByTestId('section-visible')).toHaveProperty('disabled', true)
    expect(screen.getByTestId('section-visible').getAttribute('aria-checked')).toBe('false')
    expect(screen.getByTestId('section-line').textContent).toBe(
      'Hidden from guests because “Section a0” is hidden. Show that section first.',
    )
  })
})

describe('sold out, beside the tabs', () => {
  const inTabs = (view: ComposerView) =>
    renderWithIntl(<ComposerSubtabs venueId={VENUE} view="structure" content={screenOf(view)} />, {
      locale: 'en',
    })

  it('counts the whole menu and lives in the tab row, not in a section', async () => {
    const { view, ids } = makeTestView()
    inTabs(withItem(view, ids.lager, { soldOutTonight: true }))
    const chip = await screen.findByTestId('sold-out-chip')
    expect(chip.textContent).toBe('Sold out (1)')
    expect(screen.getByTestId('composer').contains(chip)).toBe(false)
  })

  it('is not there when nothing is sold out', () => {
    inTabs(makeTestView().view)
    expect(screen.queryByTestId('sold-out-chip')).toBeNull()
  })
})
