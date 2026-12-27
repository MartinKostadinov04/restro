// @vitest-environment jsdom
import { MAX_IMAGE_BYTES } from '@restro/core'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as actions from '@/server/item-sheet/actions'
import type { SaveItemInput, SheetImage } from '@/server/item-sheet/types'
import { renderWithIntl } from '@/test-utils'

import { ItemSheet } from './item-sheet'
import { sheetData } from './item-sheet-test-data'
import * as upload from './item-sheet-upload'
import type { FinishGap } from './to-finish'

vi.mock('@/server/item-sheet/actions', () => ({
  loadItemSheetAction: vi.fn(),
  loadItemHistoryAction: vi.fn(),
  saveItemAction: vi.fn(),
  undoItemSaveAction: vi.fn(),
}))
vi.mock('./item-sheet-upload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./item-sheet-upload')>()),
  uploadImage: vi.fn(),
}))
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }),
}))
vi.mock('next/navigation', () => ({ useParams: () => ({ venueId: 'vn_x' }) }))

const A = vi.mocked(actions)
const U = vi.mocked(upload.uploadImage)
const ITEM = 'nd_0123456789ABCDEFGHIJKL'
const NEW = 'as_NEWNEWNEWNEWNEWNEWNEWN'

const image: SheetImage = {
  assetId: 'as_0123456789ABCDEFGHIJKL',
  url: 'https://files.example/photo.png?sig=1',
  width: 640,
  height: 480,
  contentType: 'image/png',
  alt: { bg_BG: 'Чаша Негрони' },
  focal: null,
  provenance: 'owned',
  canRemove: true,
}

const created: string[] = []
const revoked: string[] = []

beforeEach(() => {
  vi.clearAllMocks()
  created.length = 0
  revoked.length = 0
  URL.createObjectURL = vi.fn(() => {
    created.push(`blob:${created.length + 1}`)
    return created[created.length - 1] as string
  })
  URL.revokeObjectURL = vi.fn((url: string) => void revoked.push(url))
  A.loadItemHistoryAction.mockResolvedValue({ entries: [], nextBefore: null })
  U.mockResolvedValue({ ok: true, assetId: NEW })
})

function Host(props: Partial<Parameters<typeof ItemSheet>[0]>) {
  const [open, setOpen] = useState(true)
  return <ItemSheet itemId={ITEM} venueId="vn_x" open={open} onOpenChange={setOpen} {...props} />
}

async function open(
  withImage: SheetImage | null = null,
  props: Partial<Parameters<typeof ItemSheet>[0]> = {},
  over: Parameters<typeof sheetData>[0] = {},
) {
  const data = sheetData({ image: withImage, ...over })
  A.loadItemSheetAction.mockResolvedValue(data)
  A.saveItemAction.mockResolvedValue({ ok: true, data, undo: [] })
  const view = renderWithIntl(<Host {...props} />)
  await screen.findByTestId('item-panel')
  return view
}

const pick = (file: File) =>
  fireEvent.change(screen.getByTestId('photo-input'), { target: { files: [file] } })
const png = (size = 100) => new File([new Uint8Array(size)], 'photo.png', { type: 'image/png' })
const press = (name: string) => userEvent.click(screen.getByRole('button', { name }))
const details = () => press('Description and focus')
const sentImage = (n = 0) =>
  (A.saveItemAction.mock.calls[n]![0] as { input: SaveItemInput }).input.edits.find(
    (edit) => edit.fieldKey === 'image',
  )
const picture = () => screen.queryByTestId('item-image') as HTMLImageElement | null
const box = { left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0 }

describe('the photo waits for the panel’s Save (#1371)', () => {
  it('shows a chosen file from the browser and sends nothing until Save', async () => {
    await open()
    expect(screen.getByText('JPEG, PNG or WebP, up to 10 MB')).toBeTruthy()
    pick(png())
    await waitFor(() => expect(picture()?.src).toBe('blob:1'))
    expect(U).not.toHaveBeenCalled()
    expect(A.saveItemAction).not.toHaveBeenCalled()
    await press('Save')
    await waitFor(() => expect(A.saveItemAction).toHaveBeenCalledTimes(1))
    expect(U).toHaveBeenCalledTimes(1)
    expect(sentImage()).toEqual({
      kind: 'value',
      fieldKey: 'image',
      value: { asset_id: NEW, alt: {}, focal: null },
    })
    await waitFor(() => expect(revoked).toContain('blob:1'))
  })

  it('takes a dropped file', async () => {
    await open()
    fireEvent.drop(screen.getByTestId('photo-drop'), { dataTransfer: { files: [png()] } })
    await waitFor(() => expect(picture()?.src).toBe('blob:1'))
  })

  it('releases the browser’s copy when the file is replaced, discarded or the panel closes', async () => {
    const view = await open()
    pick(png())
    await waitFor(() => expect(created).toHaveLength(1))
    pick(png(5))
    await waitFor(() => expect(revoked).toEqual(['blob:1']))
    await press('Discard')
    await waitFor(() => expect(revoked).toEqual(['blob:1', 'blob:2']))
    pick(png())
    await waitFor(() => expect(created).toHaveLength(3))
    view.unmount()
    expect(revoked).toContain('blob:3')
  })

  it.each([
    [
      'a file over 10 MB',
      new File([new Uint8Array(MAX_IMAGE_BYTES + 1)], 'big.png', { type: 'image/png' }),
      'The photo is over 10 MB. Choose a smaller one.',
    ],
    [
      'an SVG',
      new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' }),
      'This file does not work. Choose a JPEG, PNG or WebP.',
    ],
  ])('refuses %s as it is chosen', async (_label, file, message) => {
    await open()
    pick(file)
    expect((await screen.findByTestId('upload-error')).textContent).toBe(message)
    expect(picture()).toBeNull()
    expect(screen.queryByTestId('item-panel-bar')).toBeNull()
  })

  it('cannot be saved twice while the file goes up, and asks nothing on close', async () => {
    let finish: (value: upload.UploadOutcome) => void = () => undefined
    U.mockImplementation((_file, options) => {
      options?.onProgress?.(0.4)
      return new Promise((resolve) => {
        finish = resolve
      })
    })
    await open()
    pick(png())
    const given = vi.spyOn(window.history, 'back')
    await press('Save')
    expect(await screen.findByText('Uploading…')).toBeTruthy()
    // The Back guard stands while the file goes up.
    expect(given).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    await userEvent.click(
      within(screen.getByTestId('item-sheet')).getByRole('button', { name: 'Close' }),
    )
    expect(screen.queryByTestId('item-panel-leave')).toBeNull()
    expect(screen.getByTestId('item-sheet')).toBeTruthy()
    act(() => window.history.back())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByTestId('item-panel-leave')).toBeNull()
    expect(screen.getByTestId('item-sheet')).toBeTruthy()
    act(() => finish({ ok: true, assetId: NEW }))
    await waitFor(() => expect(A.saveItemAction).toHaveBeenCalledTimes(1))
  })

  it('keeps the failure of an upload on screen until one succeeds, and saves nothing', async () => {
    U.mockResolvedValueOnce({ ok: false, error: 'corrupt' })
    await open()
    pick(png())
    await press('Save')
    expect((await screen.findByTestId('upload-error')).textContent).toBe('The file looks damaged.')
    expect(A.saveItemAction).not.toHaveBeenCalled()
    let finish: (value: upload.UploadOutcome) => void = () => undefined
    U.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    await press('Save')
    expect(screen.getByTestId('upload-error')).toBeTruthy()
    act(() => finish({ ok: true, assetId: NEW }))
    await waitFor(() => expect(screen.queryByTestId('upload-error')).toBeNull())
  })

  it('does not send the file again after a refused save', async () => {
    await open()
    A.saveItemAction.mockResolvedValueOnce({ ok: false, error: 'failed' })
    pick(png())
    await press('Save')
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    await press('Save')
    await waitFor(() => expect(A.saveItemAction).toHaveBeenCalledTimes(2))
    expect(U).toHaveBeenCalledTimes(1)
  })

  it('sends the file again when the server no longer has the upload', async () => {
    await open()
    A.saveItemAction.mockResolvedValueOnce({
      ok: false,
      error: 'asset_not_found',
      fieldKey: 'image',
    })
    pick(png())
    await press('Save')
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    await press('Save')
    await waitFor(() => expect(A.saveItemAction).toHaveBeenCalledTimes(2))
    expect(U).toHaveBeenCalledTimes(2)
  })

  it('takes our photo off only at Save', async () => {
    await open(image)
    await press('Remove')
    expect(picture()).toBeNull()
    expect(A.saveItemAction).not.toHaveBeenCalled()
    await press('Save')
    await waitFor(() =>
      expect(sentImage()).toEqual({ kind: 'value', fieldKey: 'image', value: null }),
    )
  })

  it('the POS’s photo that comes back reads only until the removal is saved', async () => {
    await open({ ...image, under: { ...image, assetId: 'as_pos', alt: { en_US: 'From the POS' } } })
    await press('Remove')
    await details()
    const box = screen.getByRole('textbox', { name: 'Photo description English' })
    expect((box as HTMLInputElement).readOnly).toBe(true)
    expect(screen.queryByTestId('focal-picker')).toBeNull()
  })

  it('offers no Remove for the POS’s photo', async () => {
    await open({ ...image, provenance: 'till', canRemove: false })
    expect(screen.getByText(/comes from barsy/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
  })

  it('types one description, in the panel’s language, and saves it with the rest', async () => {
    await open(image)
    expect(picture()?.alt).toBe('Чаша Негрони')
    await details()
    expect(screen.getByText('Read out to a guest who cannot see the photo.')).toBeTruthy()
    const box = screen.getByRole('textbox', { name: 'Photo description English' })
    await userEvent.type(box, 'A glass')
    expect(screen.queryByRole('textbox', { name: 'Photo description Bulgarian' })).toBeNull()
    await press('Save')
    await waitFor(() => expect(A.saveItemAction).toHaveBeenCalledTimes(1))
    expect(sentImage()).toMatchObject({
      value: { alt: { bg_BG: 'Чаша Негрони', en_US: 'A glass' } },
    })
  })

  it('sets the focus with a press and the arrow keys, and says where it is', async () => {
    await open(image)
    await details()
    const picker = screen.getByTestId('focal-picker')
    vi.spyOn(picker, 'getBoundingClientRect').mockReturnValue({ ...box, toJSON: () => ({}) })
    fireEvent.click(picker, { clientX: 50, clientY: 50, detail: 1 })
    expect(screen.getByTestId('focal-marker').style.left).toBe('25%')
    fireEvent.keyDown(picker, { key: 'ArrowRight' })
    expect(screen.getByTestId('focal-marker').style.left).toBe('30%')
    expect(screen.getByTestId('focal-said').textContent).toBe(
      'Focus: 30% from the left, 50% from the top',
    )
    await press('Save')
    await waitFor(() => expect(sentImage()).toMatchObject({ value: { focal: { x: 0.3, y: 0.5 } } }))
  })

  it('says where the focus is in Bulgarian too', async () => {
    A.loadItemSheetAction.mockResolvedValue(sheetData({ image }))
    renderWithIntl(<Host />, { locale: 'bg' })
    await screen.findByTestId('item-panel')
    await press('Описание и фокус')
    fireEvent.keyDown(screen.getByTestId('focal-picker'), { key: 'ArrowRight' })
    expect(screen.getByTestId('focal-said').textContent).toBe('Фокус: 55% отляво, 50% отгоре')
  })

  it('read-only: the photo and its description read, and nothing can be changed', async () => {
    await open(image, { readOnly: true })
    await details()
    expect(screen.queryByTestId('photo-input')).toBeNull()
    expect(screen.queryByTestId('focal-picker')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
    const box = screen.getByRole('textbox', { name: 'Photo description English' })
    expect((box as HTMLInputElement).readOnly).toBe(true)
  })
})

describe('"To finish" on the panel (#1371)', () => {
  const gaps: FinishGap[] = [
    { kind: 'allergens', field: 'allergens' },
    { kind: 'translation:en_US', field: 'name' },
  ]
  const lines = () => screen.queryAllByTestId('finish-gap')

  it('is not there with nothing to finish', async () => {
    await open()
    expect(screen.queryByTestId('panel-finish')).toBeNull()
  })

  it('a line lands on its field in its language, and is ticked once the change waits', async () => {
    const still = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: query.includes('reduced-motion'),
          media: query,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }) as unknown as MediaQueryList,
    )
    const scrolled = vi.fn()
    Element.prototype.scrollIntoView = scrolled
    await open(null, { toFinish: gaps })
    expect(lines().map((line) => line.textContent)).toEqual([
      'No allergens filled in',
      'No English name',
    ])
    await userEvent.click(lines()[1] as HTMLElement)
    const name = screen.getByRole('textbox', { name: 'Name English' })
    await waitFor(() => expect(document.activeElement).toBe(name))
    expect(scrolled).toHaveBeenLastCalledWith({ block: 'center', behavior: 'auto' })
    await userEvent.type(name, 'Negroni')
    expect(lines()[1]?.getAttribute('data-done')).toBe('true')
    expect(lines()[1]?.textContent).toContain('Done')
    expect(lines()[0]?.getAttribute('data-done')).toBe('false')
    still.mockRestore()
  })

  it('opens on the first line of the kind the list is narrowed to', async () => {
    await open(null, { toFinish: gaps, jumpTo: 'translation:en_US' })
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Name English' })),
    )
  })
})

describe('an upload that stalls (#1405)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  /** The panel's Save goes through the real upload, over a request that never says anything. */
  async function stalled() {
    const real = await vi.importActual<typeof upload>('./item-sheet-upload')
    const request = {
      open: vi.fn(),
      send: vi.fn(),
      abort: vi.fn(() => request.onabort?.()),
      upload: {},
      onabort: undefined as (() => void) | undefined,
    }
    U.mockImplementationOnce((file, options) =>
      real.uploadImage(file, {
        ...options,
        createRequest: () => request as unknown as XMLHttpRequest,
      }),
    )
    const view = await open(image)
    await details()
    await userEvent.type(
      screen.getByRole('textbox', { name: 'Photo description English' }),
      'A glass',
    )
    pick(png())
    vi.useFakeTimers({ shouldAdvanceTime: true })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(request.send).toHaveBeenCalled()
    return { view, request }
  }

  it('says the connection dropped, keeps what was typed, lets the panel close and saves again', async () => {
    await stalled()
    act(() => void vi.advanceTimersByTime(30_000))
    vi.useRealTimers()
    expect((await screen.findByTestId('upload-error')).textContent).toBe(
      'The connection dropped. Try again.',
    )
    expect(screen.queryByText('Uploading…')).toBeNull()
    expect(A.saveItemAction).not.toHaveBeenCalled()
    const described = screen.getByRole('textbox', { name: 'Photo description English' })
    expect((described as HTMLInputElement).value).toBe('A glass')
    await userEvent.click(
      within(screen.getByTestId('item-sheet')).getByRole('button', { name: 'Close' }),
    )
    const question = await screen.findByTestId('item-panel-leave')
    await userEvent.click(within(question).getByRole('button', { name: 'Stay' }))
    await press('Save')
    await waitFor(() => expect(A.saveItemAction).toHaveBeenCalledTimes(1))
    expect(sentImage()).toMatchObject({ value: { asset_id: NEW, alt: { en_US: 'A glass' } } })
    await waitFor(() => expect(screen.queryByTestId('upload-error')).toBeNull())
  })

  it('stops the upload, and writes nothing, when the panel goes away', async () => {
    const { view, request } = await stalled()
    view.unmount()
    expect(request.abort).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(A.saveItemAction).not.toHaveBeenCalled()
  })
})
