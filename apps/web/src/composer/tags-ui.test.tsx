// @vitest-environment jsdom
// The composer's ticks (brief S3-06, #1450): the multi-select bar with "Move to…" and, where pay
// first can take effect, "Payment mode…"; the strip with "select all" and the ticks of the rows.
import { DragDropContext } from '@hello-pangea/dnd'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'

import { renderWithIntl } from '@/test-utils'

import { ItemPane } from './item-pane'
import { ItemToolbar } from './item-toolbar'
import { SelectionBar } from './selection-bar'
import { makeTestState, WithComposer } from './test-state'
import { listedSections } from './truth'

describe('the multi-select bar', () => {
  it('is not there until something is selected', () => {
    renderWithIntl(
      <WithComposer state={makeTestState()}>
        <SelectionBar />
      </WithComposer>,
    )
    expect(screen.queryByTestId('selection-bar')).toBeNull()
  })

  it('counts the selection and clears it', async () => {
    const state = makeTestState({ payFirstDefault: 'on_bill' })
    state.selected = new Set([state.ids.negroni, state.ids.spritz])
    renderWithIntl(
      <WithComposer state={state}>
        <SelectionBar />
      </WithComposer>,
    )
    expect(screen.getByTestId('selection-count').textContent).toBe('2 items selected')
    await userEvent.click(screen.getByTestId('clear-selection'))
    expect(state.clearSelection).toHaveBeenCalledTimes(1)
  })

  it('offers moving, and no payment mode, where how items are paid cannot be set', () => {
    const state = makeTestState()
    state.selected = new Set([state.ids.negroni])
    renderWithIntl(
      <WithComposer state={state}>
        <SelectionBar />
      </WithComposer>,
    )
    expect(screen.getByTestId('move-selected').textContent).toBe('Move to…')
    expect(screen.queryByTestId('payment-mode')).toBeNull()
  })

  it('is not there for a person who may not move items, ticked or not', () => {
    const state = makeTestState({ can: () => false, payFirstDefault: 'on_bill' })
    state.selected = new Set([state.ids.negroni])
    renderWithIntl(
      <WithComposer state={state}>
        <SelectionBar />
        <ItemToolbar visibleIds={[state.ids.negroni]} />
      </WithComposer>,
    )
    expect(screen.queryByTestId('selection-bar')).toBeNull()
    expect(screen.queryByTestId('select-all')).toBeNull()
  })

  it('lists every section but the open one, then Unsorted, and moves to the one picked', async () => {
    const state = makeTestState()
    state.selected = new Set([state.ids.negroni, state.ids.spritz])
    renderWithIntl(
      <WithComposer state={state}>
        <SelectionBar />
      </WithComposer>,
    )
    const places = listedSections(state.view).filter(({ id }) => id !== state.ids.cocktails)
    await userEvent.click(screen.getByTestId('move-selected'))
    const listed = await screen.findAllByTestId('move-target')
    expect(listed).toHaveLength(places.length)
    await userEvent.click(listed[0] as HTMLElement)
    expect(state.moveSelectedTo).toHaveBeenCalledWith(places[0]?.id)
    await userEvent.click(screen.getByTestId('move-selected'))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Move to Unsorted' }))
    expect(state.moveSelectedTo).toHaveBeenCalledWith(null)
  })

  it('has no "Move to Unsorted" for items that are unsorted', async () => {
    const state = makeTestState({ selection: 'unsorted' })
    state.selected = new Set([state.ids.negroni])
    renderWithIntl(
      <WithComposer state={state}>
        <SelectionBar />
      </WithComposer>,
    )
    await userEvent.click(screen.getByTestId('move-selected'))
    await screen.findAllByTestId('move-target')
    expect(screen.queryByRole('menuitem', { name: 'Move to Unsorted' })).toBeNull()
  })

  it('sets the payment mode of the whole selection in one call', async () => {
    const state = makeTestState({ payFirstDefault: 'on_bill' })
    const picked = [state.ids.negroni, state.ids.spritz]
    state.selected = new Set(picked)
    renderWithIntl(
      <WithComposer state={state}>
        <SelectionBar />
      </WithComposer>,
    )
    await userEvent.click(screen.getByTestId('payment-mode'))
    expect(await screen.findByTestId('payment-mode-option-same')).toBeTruthy()
    expect(screen.getByTestId('payment-mode-option-same').textContent).toBe(
      'Same as the venue (On the bill)',
    )
    await userEvent.click(screen.getByTestId('payment-mode-option-pay_first'))
    expect(state.setPaymentMode).toHaveBeenCalledWith(picked, 'pay_first')
  })

  it('“Same as the venue” takes the mode away from the whole selection', async () => {
    const state = makeTestState({ payFirstDefault: 'pay_first' })
    state.selected = new Set([state.ids.negroni])
    renderWithIntl(
      <WithComposer state={state}>
        <SelectionBar />
      </WithComposer>,
    )
    await userEvent.click(screen.getByTestId('payment-mode'))
    await userEvent.click(await screen.findByTestId('payment-mode-option-same'))
    expect(state.setPaymentMode).toHaveBeenCalledWith([state.ids.negroni], null)
  })
})

describe('select all', () => {
  it('selects all the items the list shows, and unselects them when all are selected', async () => {
    const state = makeTestState({ payFirstDefault: 'on_bill' })
    const shown = [state.ids.negroni, state.ids.spritz]
    renderWithIntl(
      <WithComposer state={state}>
        <ItemToolbar visibleIds={shown} />
      </WithComposer>,
    )
    await userEvent.click(screen.getByTestId('select-all'))
    expect(state.selectItems).toHaveBeenCalledWith(shown, true)
  })

  it('unselects when every shown item is selected already; some are “mixed”', async () => {
    const state = makeTestState({ payFirstDefault: 'on_bill' })
    const shown = [state.ids.negroni, state.ids.spritz]
    state.selected = new Set(shown)
    const { unmount } = renderWithIntl(
      <WithComposer state={state}>
        <ItemToolbar visibleIds={shown} />
      </WithComposer>,
    )
    const checkbox = screen.getByTestId('select-all') as HTMLInputElement
    expect(checkbox.checked).toBe(true)
    await userEvent.click(checkbox)
    expect(state.selectItems).toHaveBeenCalledWith(shown, false)
    unmount()

    const partial = makeTestState({ payFirstDefault: 'on_bill' })
    partial.selected = new Set([partial.ids.negroni])
    renderWithIntl(
      <WithComposer state={partial}>
        <ItemToolbar visibleIds={[partial.ids.negroni, partial.ids.spritz]} />
      </WithComposer>,
    )
    const some = screen.getByTestId('select-all') as HTMLInputElement
    expect(some.checked).toBe(false)
    expect(some.indeterminate).toBe(true)
  })
})

describe('the item list', () => {
  function pane(state: ReturnType<typeof makeTestState>) {
    return renderWithIntl(
      <WithComposer state={state}>
        <DragDropContext onDragEnd={() => undefined}>
          <ItemPane />
        </DragDropContext>
      </WithComposer>,
    )
  }

  it('gives each row a checkbox and no chips', () => {
    const state = makeTestState({ payFirstDefault: 'on_bill' })
    pane(state)
    expect(screen.getAllByTestId('item-select')).toHaveLength(2)
    expect(screen.queryByTestId('tag-chip')).toBeNull()
    expect(screen.queryByTestId('dietary-chip')).toBeNull()
  })

  it('ticks a row with its checkbox', async () => {
    const state = makeTestState({ payFirstDefault: 'on_bill' })
    pane(state)
    await userEvent.click(screen.getAllByTestId('item-select')[1] as HTMLElement)
    expect(state.toggleSelected).toHaveBeenCalledWith(state.ids.spritz)
  })
})

describe('where how items are paid cannot be set', () => {
  it('draws the ticks and "select all" all the same: the items can still be moved (#1450)', () => {
    renderWithIntl(
      <WithComposer state={makeTestState()}>
        <ItemToolbar visibleIds={[makeTestState().ids.negroni]} />
        <DragDropContext onDragEnd={() => undefined}>
          <ItemPane />
        </DragDropContext>
      </WithComposer>,
    )
    // The pane draws its own strip beside the one above.
    expect(screen.getAllByTestId('item-select')).toHaveLength(2)
    expect(screen.getAllByTestId('select-all')).toHaveLength(2)
    expect(screen.getAllByTestId('item-drag')).toHaveLength(2)
  })
})
