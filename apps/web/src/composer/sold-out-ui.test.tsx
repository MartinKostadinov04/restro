// @vitest-environment jsdom
// The sold-out screens of the composer (brief S3-08, D46): the badge on a row, the toggle in its
// menu, the "Sold out (N)" chip and its list, and sold out tonight on the item panel. Rule 5 shows
// in what is missing: an item barsy has off sale has no "Back on sale" anywhere.

import { DragDropContext } from '@hello-pangea/dnd'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { canOf } from '@/lib/held'

import { renderWithIntl } from '@/test-utils'

import { ItemPane } from './item-pane'
import { ItemPanelNow } from './item-panel-now'
import { SoldOutChip, soldOutTonightIds } from './sold-out-chip'
import { allBut, makeTestState, WithComposer } from './test-state'
import type { ComposerItem } from './view-model'

type State = ReturnType<typeof makeTestState>

/** The test view with Negroni marked sold out tonight and Spritz off sale in barsy. */
function stateWith(overrides: Record<string, Partial<ComposerItem>> = {}): State {
  const state = makeTestState()
  const items = { ...state.view.items }
  for (const [id, change] of Object.entries(overrides)) {
    items[id as keyof typeof items] = {
      ...(items[id as keyof typeof items] as ComposerItem),
      ...change,
    }
  }
  state.view = { ...state.view, items }
  return state
}

function pane(state: State) {
  return renderWithIntl(
    <WithComposer state={state}>
      <DragDropContext onDragEnd={() => undefined}>
        <ItemPane />
      </DragDropContext>
    </WithComposer>,
  )
}

const rowOf = (name: string) => {
  const found = screen
    .getAllByTestId('item-row')
    .find((row) => within(row).queryByTestId('item-open')?.textContent === name)
  if (!found) throw new Error(`no row for ${name}`)
  return found
}

describe('an item row', () => {
  it('says why under the marked row only, and under the item barsy has off sale', () => {
    const state = makeTestState()
    const change = (id: typeof state.ids.negroni, patch: Partial<ComposerItem>) => {
      const items = state.view.items as Record<string, ComposerItem>
      items[id] = { ...(items[id] as ComposerItem), ...patch }
    }
    change(state.ids.negroni, { soldOutTonight: true })
    change(state.ids.spritz, { offSale: 'till' })
    pane(state)
    const reasonOf = (name: string) => within(rowOf(name)).getByTestId('item-reason').textContent
    expect(reasonOf('Negroni')).toContain('Sold out tonight')
    expect(reasonOf('Spritz')).toContain('Not on sale in barsy')
  })

  it('has "Sold out tonight" in its menu, which marks that one item', async () => {
    const state = makeTestState()
    pane(state)
    await userEvent.click(within(rowOf('Negroni')).getByTestId('item-menu'))
    await userEvent.click(await screen.findByTestId('item-mark-sold-out'))
    expect(state.setSoldOut).toHaveBeenCalledWith([state.ids.negroni], true)
  })

  it('offers "Back on sale" instead on a marked row, which removes the mark', async () => {
    const state = stateWith({})
    state.view = {
      ...state.view,
      items: {
        ...state.view.items,
        [state.ids.negroni]: {
          ...(state.view.items[state.ids.negroni] as ComposerItem),
          soldOutTonight: true,
        },
      },
    }
    pane(state)
    await userEvent.click(within(rowOf('Negroni')).getByTestId('item-menu'))
    expect(screen.queryByTestId('item-mark-sold-out')).toBeNull()
    await userEvent.click(await screen.findByTestId('item-unmark-sold-out'))
    expect(state.setSoldOut).toHaveBeenCalledWith([state.ids.negroni], false)
  })

  it('has no sold-out control at all for an item barsy has off sale (rule 5)', async () => {
    const state = makeTestState()
    state.view = {
      ...state.view,
      items: {
        ...state.view.items,
        [state.ids.negroni]: {
          ...(state.view.items[state.ids.negroni] as ComposerItem),
          offSale: 'till',
        },
      },
    }
    pane(state)
    await userEvent.click(within(rowOf('Negroni')).getByTestId('item-menu'))
    await screen.findByRole('menuitem', { name: /open negroni/i })
    expect(screen.queryByTestId('item-mark-sold-out')).toBeNull()
    expect(screen.queryByTestId('item-unmark-sold-out')).toBeNull()
    expect(screen.queryByText('Back on sale')).toBeNull()
  })

  it('has no sold-out control for someone who is not an owner or admin', async () => {
    const state = makeTestState({ can: canOf(allBut('menu.item_sold_out')) })
    pane(state)
    await userEvent.click(within(rowOf('Negroni')).getByTestId('item-menu'))
    await screen.findByRole('menuitem', { name: /open negroni/i })
    expect(screen.queryByTestId('item-mark-sold-out')).toBeNull()
  })
})

describe('the "Sold out (N)" chip and its list', () => {
  function marked(...names: ('negroni' | 'spritz' | 'lager')[]): State {
    const state = makeTestState()
    const items = { ...state.view.items }
    for (const name of names) {
      const id = state.ids[name]
      items[id] = { ...(items[id] as ComposerItem), soldOutTonight: true }
    }
    state.view = { ...state.view, items }
    return state
  }

  it('is not there until something is marked', () => {
    const { container } = renderWithIntl(
      <WithComposer state={makeTestState()}>
        <SoldOutChip />
      </WithComposer>,
    )
    expect(container.textContent).toBe('')
  })

  it("counts every marked item of the menu, not only this section's, and lists them by name", async () => {
    const state = marked('negroni', 'lager')
    renderWithIntl(
      <WithComposer state={state}>
        <SoldOutChip />
      </WithComposer>,
    )
    const chip = screen.getByTestId('sold-out-chip')
    expect(chip.textContent).toBe('Sold out (2)')
    await userEvent.click(chip)
    const entries = await screen.findAllByTestId('sold-out-entry')
    expect(entries.map((entry) => within(entry).getAllByRole('button')[0]?.textContent)).toEqual([
      'Lager',
      'Negroni',
    ])
  })

  it('puts an item back on sale from the list (the mark only)', async () => {
    const state = marked('negroni')
    renderWithIntl(
      <WithComposer state={state}>
        <SoldOutChip />
      </WithComposer>,
      { locale: 'bg' },
    )
    expect(screen.getByTestId('sold-out-chip').textContent).toBe('Изчерпани (1)')
    await userEvent.click(screen.getByTestId('sold-out-chip'))
    await userEvent.click(await screen.findByTestId('sold-out-entry-unmark'))
    expect(state.setSoldOut).toHaveBeenCalledWith([state.ids.negroni], false)
  })

  it('shows the list to a person who may not change it, without the buttons', async () => {
    const state = marked('negroni')
    state.can = canOf(allBut('menu.item_sold_out'))
    renderWithIntl(
      <WithComposer state={state}>
        <SoldOutChip />
      </WithComposer>,
    )
    await userEvent.click(screen.getByTestId('sold-out-chip'))
    expect(await screen.findAllByTestId('sold-out-entry')).toHaveLength(1)
    expect(screen.queryByTestId('sold-out-entry-unmark')).toBeNull()
  })

  it('leaves out an item barsy has off sale, with or without a stale mark', () => {
    const state = marked('negroni', 'spritz')
    state.view = {
      ...state.view,
      items: {
        ...state.view.items,
        [state.ids.spritz]: {
          ...(state.view.items[state.ids.spritz] as ComposerItem),
          offSale: 'till',
          soldOutTonight: true,
        },
      },
    }
    expect(soldOutTonightIds(state.view)).toEqual([state.ids.negroni])
  })

  it('is not in the head of a section: it sits beside the tabs, for the whole menu', () => {
    pane(marked('negroni'))
    expect(screen.queryByTestId('sold-out-chip')).toBeNull()
  })
})

describe('sold out tonight on the item panel', () => {
  const panel = (state: State, locale: 'en' | 'bg' = 'en') =>
    renderWithIntl(
      <WithComposer state={state}>
        <ItemPanelNow itemId={state.ids.negroni} />
      </WithComposer>,
      { locale },
    )

  it('marks an item on sale, saying what it does', async () => {
    const state = stateWith({})
    panel(state)
    expect(screen.getByTestId('sale-note').textContent).toMatch(/ends by itself/)
    await userEvent.click(screen.getByRole('button', { name: 'Sold out tonight' }))
    expect(state.setSoldOut).toHaveBeenCalledWith([state.ids.negroni], true)
    expect(screen.queryByTestId('sale-unmark')).toBeNull()
  })

  it('puts a marked item back on sale', async () => {
    const state = stateWith({})
    const items = state.view.items as Record<string, ComposerItem>
    items[state.ids.negroni] = {
      ...(items[state.ids.negroni] as ComposerItem),
      soldOutTonight: true,
    }
    panel(state)
    await userEvent.click(screen.getByTestId('sale-unmark'))
    expect(state.setSoldOut).toHaveBeenCalledWith([state.ids.negroni], false)
    expect(screen.queryByTestId('sale-mark')).toBeNull()
  })

  it('has NO button for an item the POS or another setting has off sale (rule 5)', () => {
    for (const offSale of ['till', 'other'] as const) {
      const state = stateWith({})
      const items = state.view.items as Record<string, ComposerItem>
      items[state.ids.negroni] = { ...(items[state.ids.negroni] as ComposerItem), offSale }
      const view = panel(state)
      expect(screen.queryByTestId('sale-mark')).toBeNull()
      expect(screen.queryByTestId('sale-unmark')).toBeNull()
      expect(screen.getByTestId('sale-note').textContent).toMatch(/taken this off sale/)
      view.unmount()
    }
  })

  it('has no button for someone who may not mark', () => {
    const state = stateWith({})
    state.can = canOf(allBut('menu.item_sold_out'))
    panel(state)
    expect(screen.queryByTestId('sale-mark')).toBeNull()
  })
})
