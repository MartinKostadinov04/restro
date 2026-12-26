// @vitest-environment jsdom
// The composer's ticks (brief S3-06, D217): the multi-select bar, the strip with "select all" and
// the ticks of the rows, which are there only where how several items are paid can be set.
import { DragDropContext } from '@hello-pangea/dnd'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'

import { renderWithIntl } from '@/test-utils'

import { ItemPane } from './item-pane'
import { ItemToolbar } from './item-toolbar'
import { SelectionBar } from './selection-bar'
import { makeTestState, WithComposer } from './test-state'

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

  it('is not there where how items are paid cannot be set, ticked or not', () => {
    const state = makeTestState()
    state.selected = new Set([state.ids.negroni])
    renderWithIntl(
      <WithComposer state={state}>
        <SelectionBar />
      </WithComposer>,
    )
    expect(screen.queryByTestId('selection-bar')).toBeNull()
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
  it('draws no tick on a row and no "select all", and keeps the drag handle', () => {
    renderWithIntl(
      <WithComposer state={makeTestState()}>
        <ItemToolbar visibleIds={[makeTestState().ids.negroni]} />
        <DragDropContext onDragEnd={() => undefined}>
          <ItemPane />
        </DragDropContext>
      </WithComposer>,
    )
    expect(screen.queryByTestId('item-select')).toBeNull()
    expect(screen.queryByTestId('select-all')).toBeNull()
    expect(screen.getAllByTestId('item-drag')).toHaveLength(2)
  })
})
