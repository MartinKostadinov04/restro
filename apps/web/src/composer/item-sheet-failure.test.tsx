// @vitest-environment jsdom
// The panel's failure message on the real Toaster (#1369): Sonner removes a dismissed toast a
// moment later, taking with it a message shown again under its id, which a mock cannot show.
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { Toaster } from '@/components/ui/sonner'
import * as actions from '@/server/item-sheet/actions'
import { renderWithIntl } from '@/test-utils'

import { ItemSheet } from './item-sheet'
import { sheetData } from './item-sheet-test-data'

vi.mock('@/server/item-sheet/actions', () => ({
  loadItemSheetAction: vi.fn(),
  loadItemHistoryAction: vi.fn(),
  saveItemAction: vi.fn(),
  undoItemSaveAction: vi.fn(),
  setItemImageAction: vi.fn(),
  removeItemImageAction: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useParams: () => ({ venueId: 'vn_fromroute' }) }))

const A = vi.mocked(actions)
const FAILED = 'Saving failed. Try again.'
/** Longer than Sonner takes to remove a dismissed toast. */
const removal = () => act(() => new Promise((resolve) => setTimeout(resolve, 500)))

beforeEach(() => {
  vi.clearAllMocks()
})

describe('the message of a failed Save', () => {
  it('stays while Save keeps failing, as one, and goes with a good Save', async () => {
    A.loadItemSheetAction.mockResolvedValue(sheetData({ title: 'Негрони' }))
    A.saveItemAction.mockResolvedValue({ ok: false, error: 'failed' })
    renderWithIntl(
      <>
        <ItemSheet itemId="nd_0123456789ABCDEFGHIJKL" venueId="vn_x" />
        <Toaster />
      </>,
    )
    await screen.findByTestId('item-panel')
    await userEvent.type(screen.getAllByRole('textbox')[0]!, ' Grande')
    const save = () => userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await save()
    await screen.findByText(FAILED)
    await save()
    await waitFor(() => expect(A.saveItemAction).toHaveBeenCalledTimes(2))
    await removal()
    expect(screen.getAllByText(FAILED)).toHaveLength(1)

    A.saveItemAction.mockResolvedValue({ ok: true, data: sheetData({ title: 'Негрони' }) })
    await save()
    await waitFor(() => expect(screen.queryByText(FAILED)).toBeNull())
  })
})
