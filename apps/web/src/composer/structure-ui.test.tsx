// @vitest-environment jsdom
// The Studio's Structure on a screen (brief S6; D88, D89, D90, D92, D129): the subtabs, the menu
// switcher, a section's layout toggle, which structure actions
// a venue made by hand and a venue with a till offer, the "Overrides to review" badge, renaming in
// place, Move up and Move down, and where the focus goes after "Rename". Delete asks nothing: its
// toast takes it back (composer-undo.test.tsx). The server actions and the navigation are the only
// fakes.
import { DragDropContext } from '@hello-pangea/dnd'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithIntl } from '@/test-utils'

import type { ComposerState, RenameTarget } from './composer-context'
import { ComposerSubtabs } from './composer-subtabs'
import { ItemPane } from './item-pane'
import { MenuBar } from './menu-bar'
import { SectionTree } from './section-tree'
import { makeTestState, type TestState, WithComposer } from './test-state'

const navigation = vi.hoisted(() => ({
  replace: vi.fn(),
  pathname: '/venues/vn_0123456789ABCDEFGHIJKL',
  search: '',
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: navigation.replace }),
  usePathname: () => navigation.pathname,
  useSearchParams: () => new URLSearchParams(navigation.search),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const VENUE = 'vn_0123456789ABCDEFGHIJKL'
const LIVE = 'nd_0000000000000000000001'
const BRUNCH = 'nd_0000000000000000000002'

beforeEach(() => {
  navigation.replace.mockReset()
  navigation.search = ''
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
})

/** The composer parts below `state`, in the drag-and-drop context they need. */
function inComposer(state: ComposerState, children: React.ReactNode) {
  return renderWithIntl(
    <WithComposer state={state}>
      <DragDropContext onDragEnd={() => {}}>{children}</DragDropContext>
    </WithComposer>,
    { locale: 'en' },
  )
}

/** The test state as a venue made by hand, or as one with a till (sections and items its own). */
function venue(kind: 'hand' | 'till', overrides: Partial<ComposerState> = {}): TestState {
  const state = makeTestState({ hasTill: kind === 'till', ...overrides })
  if (kind === 'hand') {
    // Everything on a venue made by hand is its own.
    for (const id of Object.keys(state.view.sections) as (keyof typeof state.view.sections)[]) {
      const section = state.view.sections[id]
      if (section)
        (state.view.sections as Record<string, typeof section>)[id] = {
          ...section,
          origin: 'owned',
        }
    }
    for (const id of Object.keys(state.view.items) as (keyof typeof state.view.items)[]) {
      const item = state.view.items[id]
      if (item) (state.view.items as Record<string, typeof item>)[id] = { ...item, origin: 'owned' }
    }
  }
  return state
}

describe('the subtabs, Structure and Design (D129)', () => {
  const structure = <p>the structure</p>
  const assign = vi.fn()

  beforeEach(() => {
    assign.mockReset()
    vi.stubGlobal('location', { ...window.location, assign })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('shows Structure', () => {
    renderWithIntl(<ComposerSubtabs venueId={VENUE} structure={structure} />, { locale: 'en' })
    expect(screen.getByRole('tab', { name: 'Structure' }).getAttribute('aria-selected')).toBe(
      'true',
    )
    expect(screen.getByText('the structure')).toBeTruthy()
  })

  it('opens the Design page from the Design subtab, with the open menu', async () => {
    navigation.search = 'tab=studio&menu=nd_x'
    renderWithIntl(<ComposerSubtabs venueId={VENUE} structure={structure} />, { locale: 'en' })
    await userEvent.click(screen.getByRole('tab', { name: 'Design' }))
    expect(assign).toHaveBeenCalledWith(`/venues/${VENUE}/design?menu=nd_x`)
  })
})

describe('the menu switcher', () => {
  const MENUS = [
    { id: LIVE, name: null, live: true },
    { id: BRUNCH, name: 'Brunch', live: false },
  ]
  function bar(overrides: Partial<Parameters<typeof MenuBar>[0]> = {}) {
    return renderWithIntl(
      <MenuBar venueId={VENUE} venueName="Club" menus={MENUS} currentId={LIVE} {...overrides} />,
      { locale: 'en' },
    )
  }

  it('lists the venue’s menus, the live one marked; a menu without a name is the venue’s', async () => {
    bar()
    await userEvent.click(screen.getByTestId('menu-switcher'))
    const options = screen.getAllByTestId('menu-option')
    expect(options.map((option) => option.textContent)).toEqual(['ClubOpens by default', 'Brunch'])
    expect(within(options[0] as HTMLElement).getByTestId('menu-live')).toBeTruthy()
  })

  it('opens another menu in the URL, leaving the old menu’s section and item behind', async () => {
    navigation.search = 'tab=studio&section=nd_s&item=nd_i'
    bar()
    await userEvent.click(screen.getByTestId('menu-switcher'))
    await userEvent.click(screen.getByRole('option', { name: 'Brunch' }))
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledTimes(1))
    const url = new URL(navigation.replace.mock.calls[0]?.[0] as string, 'http://x')
    expect(url.searchParams.get('menu')).toBe(BRUNCH)
    expect(url.searchParams.get('tab')).toBe('studio')
    expect(url.searchParams.has('section')).toBe(false)
    expect(url.searchParams.has('item')).toBe(false)
  })
})

describe('a section’s layout (D92)', () => {
  it('the toggle in the section’s header lays it out as a horizontal row, or back', async () => {
    const state = venue('till', { selection: undefined })
    state.selection = state.ids.beer
    inComposer(state, <ItemPane />)
    const toggle = screen.getByTestId('section-layout')
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await userEvent.click(toggle)
    expect(state.setSectionLayout).toHaveBeenCalledWith(state.ids.beer, 'horizontal')
  })

  it('a horizontal section shows as such in the tree and in its header, for till sections too', async () => {
    const state = venue('till')
    const beer = state.view.sections[state.ids.beer]
    if (!beer) throw new Error('the test view has Beer')
    ;(state.view.sections as Record<string, typeof beer>)[state.ids.beer] = {
      ...beer,
      layout: 'horizontal',
    }
    inComposer(state, <SectionTree />)
    const rows = screen.getAllByTestId('section-node')
    const beerRow = rows.find((row) => row.getAttribute('data-section-id') === state.ids.beer)
    expect(within(beerRow as HTMLElement).getByTestId('section-horizontal')).toBeTruthy()
    // Its menu offers the same toggle, checked.
    await userEvent.click(within(beerRow as HTMLElement).getByTestId('section-menu'))
    const item = await screen.findByTestId('section-layout-item')
    expect(item.getAttribute('aria-checked')).toBe('true')
    await userEvent.click(item)
    expect(state.setSectionLayout).toHaveBeenCalledWith(state.ids.beer, 'vertical')
  })
})

/** The row of an item in the open pane. */
function rowOf(itemId: string): HTMLElement {
  const row = screen
    .getAllByTestId('item-row')
    .find((candidate) => candidate.getAttribute('data-item-id') === itemId)
  if (row === undefined) throw new Error(`no row for ${itemId}`)
  return row
}

describe('what each kind of venue may do (D89, D90, D92)', () => {
  async function sectionMenu(state: TestState, sectionId: string) {
    state.selection = sectionId as TestState['selection']
    inComposer(state, <ItemPane />)
    await userEvent.click(
      within(screen.getByTestId('item-pane')).getAllByTestId('section-menu')[0] as HTMLElement,
    )
  }
  /** Opens the menu of an item of Beer (Lager or Stout), in the pane where its row is. */
  async function itemMenu(state: TestState, itemId: string) {
    state.selection = state.ids.beer
    inComposer(state, <ItemPane />)
    await userEvent.click(within(rowOf(itemId)).getByTestId('item-menu'))
  }

  it('a venue made by hand: rename and delete a section, rename and delete an item', async () => {
    const state = venue('hand')
    await sectionMenu(state, state.ids.cocktails)
    expect(await screen.findByTestId('section-rename')).toBeTruthy()
    await userEvent.click(screen.getByTestId('section-delete'))
    expect(state.deleteSection).toHaveBeenCalledWith(state.ids.cocktails)
  })

  it('a venue made by hand: an item is renamed in place and deleted from its menu', async () => {
    const state = venue('hand')
    await itemMenu(state, state.ids.lager)
    await userEvent.click(await screen.findByTestId('item-rename'))
    expect(state.startRename).toHaveBeenCalledWith({ kind: 'item', id: state.ids.lager })
    expect(within(rowOf(state.ids.lager)).getByTestId('item-rename-start')).toBeTruthy()
  })

  it('a venue made by hand: the item’s delete is one tap, with no question first', async () => {
    const state = venue('hand')
    await itemMenu(state, state.ids.lager)
    await userEvent.click(await screen.findByTestId('item-delete'))
    expect(state.deleteItem).toHaveBeenCalledWith(state.ids.lager)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('a venue with a till: a till section is renamed and hidden, never deleted', async () => {
    const state = venue('till')
    await sectionMenu(state, state.ids.beer)
    expect(await screen.findByTestId('section-rename')).toBeTruthy()
    expect(screen.queryByTestId('section-delete')).toBeNull()
  })

  it('a venue with a till: its own section can be deleted', async () => {
    const state = venue('till')
    const beer = state.view.sections[state.ids.beer]
    if (!beer) throw new Error('the test view has Beer')
    ;(state.view.sections as Record<string, typeof beer>)[state.ids.beer] = {
      ...beer,
      origin: 'owned',
    }
    await sectionMenu(state, state.ids.beer)
    expect(await screen.findByTestId('section-delete')).toBeTruthy()
  })

  it('a venue with a till: no item is renamed in place or deleted (its name is in the sheet)', async () => {
    const state = venue('till')
    await itemMenu(state, state.ids.lager)
    expect(await screen.findByRole('menuitem', { name: /^Open/ })).toBeTruthy()
    expect(screen.queryByTestId('item-rename')).toBeNull()
    expect(screen.queryByTestId('item-delete')).toBeNull()
    expect(screen.queryByTestId('item-rename-start')).toBeNull()
  })

  it('a member (no menu-edit rights, RR-70) reads Structure and is offered no edit control', async () => {
    const state = venue('hand', {
      canEdit: false,
      canCreateItem: false,
      canDelete: false,
      canMarkSoldOut: false,
    })
    state.selection = state.ids.beer
    const { container } = inComposer(
      state,
      <>
        <SectionTree />
        <ItemPane />
      </>,
    )
    // Everything is still there to read: the sections, the items, their names.
    expect(screen.getAllByTestId('section-node').length).toBeGreaterThan(0)
    expect(within(rowOf(state.ids.lager)).getByTestId('item-open')).toBeTruthy()
    // No control a member could only fail with (operational-screens.md, a role that may not act):
    // no section menu, switch, rename, tick, "New", or drag.
    for (const testId of [
      'section-menu',
      'section-layout',
      'section-rename-start',
      'item-rename-start',
      'item-select',
      'select-all',
      'new-item',
      'new-item-empty',
    ]) {
      expect(screen.queryAllByTestId(testId), testId).toHaveLength(0)
    }
    // The switches that say what guests see are there, and cannot be pressed (#1365).
    for (const control of screen.getAllByRole('switch')) {
      expect(control).toHaveProperty('disabled', true)
    }
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    expect(container.querySelectorAll('[data-rfd-drag-handle-draggable-id]')).toHaveLength(0)
    // The item's "…" menu only opens it (the sold-out mark is a right of its own).
    await userEvent.click(within(rowOf(state.ids.lager)).getByTestId('item-menu'))
    expect(screen.getAllByRole('menuitem')).toHaveLength(1)
    await userEvent.keyboard('{Escape}')
    // Opening an item to read it still works.
    await userEvent.click(within(rowOf(state.ids.lager)).getByTestId('item-open'))
    expect(state.openItem).toHaveBeenCalledWith(state.ids.lager)
  })

  it('a member is pointed at no drag, "Move to…" or "New" they do not have', () => {
    const member = { canEdit: false, canCreateItem: false, canDelete: false }
    const unsorted = venue('till', member)
    unsorted.selection = 'unsorted'
    const first = inComposer(unsorted, <ItemPane />)
    expect(screen.getByTestId('item-pane').textContent).toContain(
      'Items that are in no section yet.',
    )
    expect(screen.getByTestId('item-pane').textContent).not.toMatch(/Drag|Move to/)
    first.unmount()

    const empty = venue('hand', member)
    empty.view = { ...empty.view, placements: { ...empty.view.placements, [empty.ids.beer]: [] } }
    empty.selection = empty.ids.beer
    const second = inComposer(empty, <ItemPane />)
    expect(screen.getByTestId('item-list-empty').textContent).toContain(
      'An owner or admin puts items in this section.',
    )
    second.unmount()

    const none = venue('hand', member)
    none.view = { ...none.view, rootIds: [] }
    none.selection = null
    inComposer(none, <ItemPane />)
    expect(screen.getByTestId('pane-no-sections').textContent).toContain(
      'An owner or admin can create one.',
    )
  })

  it('someone who is not an owner or admin deletes nothing', async () => {
    const state = venue('hand', { canDelete: false })
    await sectionMenu(state, state.ids.cocktails)
    expect(await screen.findByTestId('section-rename')).toBeTruthy()
    expect(screen.queryByTestId('section-delete')).toBeNull()
  })
})

describe('renaming in place', () => {
  it('a section: the pencil starts it, Enter saves the new title', async () => {
    const state = venue('hand')
    state.selection = state.ids.beer
    const { rerender } = inComposer(state, <ItemPane />)
    await userEvent.click(screen.getByTestId('section-rename-start'))
    expect(state.startRename).toHaveBeenCalledWith({ kind: 'section', id: state.ids.beer })
    state.renaming = { kind: 'section', id: state.ids.beer }
    rerender(
      <WithComposer state={{ ...state }}>
        <DragDropContext onDragEnd={() => {}}>
          <ItemPane />
        </DragDropContext>
      </WithComposer>,
    )
    const input = screen.getByTestId('section-rename-field-input') as HTMLInputElement
    expect(input.value).toBe('Section a1')
    await userEvent.clear(input)
    await userEvent.type(input, 'Beers{Enter}')
    expect(state.renameSection).toHaveBeenCalledWith(state.ids.beer, 'Beers')
  })

  it('an item: Escape cancels, and an unchanged name saves nothing', async () => {
    const state = venue('hand', { renaming: null })
    state.renaming = { kind: 'item', id: state.ids.lager }
    state.selection = state.ids.beer
    inComposer(state, <ItemPane />)
    const input = within(rowOf(state.ids.lager)).getByTestId('item-rename-field-input')
    await userEvent.type(input, '{Enter}')
    expect(state.renameItem).not.toHaveBeenCalled()
    expect(state.startRename).toHaveBeenCalledWith(null)
    await userEvent.type(input, ' lager{Escape}')
    expect(state.renameItem).not.toHaveBeenCalled()
  })
})

describe('"Overrides to review" (V12)', () => {
  it('is a badge on the item with a stale override, and none on the others', () => {
    const state = venue('till')
    const lager = state.view.items[state.ids.lager]
    if (!lager) throw new Error('the test view has Lager')
    ;(state.view.items as Record<string, typeof lager>)[state.ids.lager] = {
      ...lager,
      reviewFields: ['name', 'description'],
    }
    state.selection = state.ids.beer
    inComposer(state, <ItemPane />)
    expect(within(rowOf(state.ids.stout)).queryByTestId('review-badge')).toBeNull()
    const badges = screen.getAllByTestId('review-badge')
    expect(badges).toHaveLength(1)
    expect(badges[0]?.getAttribute('data-count')).toBe('2')
    expect(badges[0]?.textContent).toBe('2 overrides to review')
  })
})

describe('Move up and Move down in the "…" menu (WCAG 2.5.7)', () => {
  /** Opens the menu of an item in the open pane. */
  async function openItemMenu(state: TestState, itemId: string) {
    inComposer(state, <ItemPane />)
    await userEvent.click(within(rowOf(itemId)).getByTestId('item-menu'))
    await screen.findByRole('menuitem', { name: /^Open/ })
  }

  it('an item in a list may go up or down, one place; the first has no Up, the last no Down', async () => {
    const state = venue('till')
    state.selection = state.ids.beer
    await openItemMenu(state, state.ids.lager)
    expect(screen.queryByTestId('item-move-up')).toBeNull()
    await userEvent.click(screen.getByTestId('item-move-down'))
    expect(state.moveItemDown).toHaveBeenCalledWith(state.ids.lager, state.ids.beer)
  })

  it('the last item has Up and no Down', async () => {
    const state = venue('till')
    state.selection = state.ids.beer
    await openItemMenu(state, state.ids.stout)
    expect(screen.queryByTestId('item-move-down')).toBeNull()
    await userEvent.click(screen.getByTestId('item-move-up'))
    expect(state.moveItemUp).toHaveBeenCalledWith(state.ids.stout, state.ids.beer)
  })

  it('a list of one has neither', async () => {
    const state = venue('till')
    state.selection = state.ids.classics
    await openItemMenu(state, state.ids.daiquiri)
    expect(screen.queryByTestId('item-move-up')).toBeNull()
    expect(screen.queryByTestId('item-move-down')).toBeNull()
  })

  it('Unsorted is in name order: no Up or Down there', async () => {
    const state = venue('till')
    state.selection = 'unsorted'
    await openItemMenu(state, state.ids.water)
    expect(screen.queryByTestId('item-move-up')).toBeNull()
    expect(screen.queryByTestId('item-move-down')).toBeNull()
  })

  it('a list filtered by tag has none either, as it cannot be dragged', async () => {
    const state = venue('till')
    state.selection = state.ids.beer
    state.tagFilter = new Set([state.ids.signature])
    for (const id of [state.ids.lager, state.ids.stout]) {
      const item = state.view.items[id]
      if (!item) throw new Error('the test view has Lager and Stout')
      ;(state.view.items as Record<string, typeof item>)[id] = {
        ...item,
        tags: [state.ids.signature],
      }
    }
    await openItemMenu(state, state.ids.stout)
    expect(screen.queryByTestId('item-move-up')).toBeNull()
  })

  it('a member sees neither: reading the menu changes nothing (RR-70)', async () => {
    const state = venue('till', { canEdit: false, canMarkSoldOut: false })
    state.selection = state.ids.beer
    await openItemMenu(state, state.ids.stout)
    expect(screen.queryByTestId('item-move-up')).toBeNull()
    expect(screen.queryByTestId('item-move-down')).toBeNull()
  })

  async function openSectionMenu(state: TestState, sectionId: string) {
    inComposer(state, <SectionTree />)
    const row = screen
      .getAllByTestId('section-node')
      .find((node) => node.getAttribute('data-section-id') === sectionId)
    await userEvent.click(
      within(row as HTMLElement).getAllByTestId('section-menu')[0] as HTMLElement,
    )
    await screen.findByTestId('section-rename')
  }

  it('the first section has Down and no Up', async () => {
    const state = venue('till')
    await openSectionMenu(state, state.ids.cocktails)
    expect(screen.queryByTestId('section-move-up')).toBeNull()
    await userEvent.click(screen.getByTestId('section-move-down'))
    expect(state.moveSectionDown).toHaveBeenCalledWith(state.ids.cocktails)
  })

  it('the last section has Up and no Down', async () => {
    const state = venue('till')
    await openSectionMenu(state, state.ids.beer)
    expect(screen.queryByTestId('section-move-down')).toBeNull()
    await userEvent.click(screen.getByTestId('section-move-up'))
    expect(state.moveSectionUp).toHaveBeenCalledWith(state.ids.beer)
  })

  it('a section alone under its parent has neither', async () => {
    const state = venue('till')
    state.expanded = new Set([state.ids.cocktails, state.ids.classics])
    await openSectionMenu(state, state.ids.classics)
    expect(screen.queryByTestId('section-move-up')).toBeNull()
    expect(screen.queryByTestId('section-move-down')).toBeNull()
  })
})

describe('"Rename" puts the cursor in the name field (S7)', () => {
  /** A composer whose `startRename` really shows the field, as the screen does. */
  function Harness({ base }: { base: TestState }) {
    const [renaming, setRenaming] = useState<RenameTarget | null>(null)
    const state: ComposerState = {
      ...base,
      renaming,
      startRename: setRenaming,
      // Saving a name ends the edit, as the screen's own does.
      renameSection: (id, title) => {
        base.renameSection(id, title)
        setRenaming(null)
      },
    }
    return (
      <WithComposer state={state}>
        <DragDropContext onDragEnd={() => {}}>
          <SectionTree />
          <ItemPane />
        </DragDropContext>
      </WithComposer>
    )
  }

  it('a section: after "…" › Rename the focus is in the title field, not back on the "…" button', async () => {
    const base = venue('hand')
    renderWithIntl(<Harness base={base} />, { locale: 'en' })
    const trigger = within(screen.getByTestId('item-pane')).getAllByTestId('section-menu')[0]
    await userEvent.click(trigger as HTMLElement)
    await userEvent.click(await screen.findByTestId('section-rename'))
    const input = await screen.findByTestId('section-rename-field-input')
    await waitFor(() => expect(document.activeElement).toBe(input))
    // Select-all and typing go to the field: Enter saves.
    await userEvent.keyboard('Beers{Enter}')
    expect(base.renameSection).toHaveBeenCalledWith(base.ids.cocktails, 'Beers')
    // The field closes: the focus goes to the pencil of the same header, not to the page's body.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('section-rename-start')),
    )
  })

  it('Escape closes the field and puts the focus back on the pencil too (WCAG 2.4.3)', async () => {
    const base = venue('hand')
    renderWithIntl(<Harness base={base} />, { locale: 'en' })
    await userEvent.click(screen.getByTestId('section-rename-start'))
    const input = await screen.findByTestId('section-rename-field-input')
    await waitFor(() => expect(document.activeElement).toBe(input))
    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('section-rename-start')),
    )
    expect(base.renameSection).not.toHaveBeenCalled()
  })

  it('an item made by hand: the same, in its row', async () => {
    const base = venue('hand')
    base.selection = base.ids.beer
    renderWithIntl(<Harness base={base} />, { locale: 'en' })
    await userEvent.click(within(rowOf(base.ids.lager)).getByTestId('item-menu'))
    await userEvent.click(await screen.findByTestId('item-rename'))
    const input = await screen.findByTestId('item-rename-field-input')
    await waitFor(() => expect(document.activeElement).toBe(input))
    // Escape: back to the pencil of the same row.
    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(rowOf(base.ids.lager)).getByTestId('item-rename-start'),
      ),
    )
  })
})
