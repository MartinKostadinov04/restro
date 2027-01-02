// @vitest-environment jsdom
import { act, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as actions from '@/server/item-sheet/actions'
import type { SaveItemInput } from '@/server/item-sheet/types'
import { renderWithIntl } from '@/test-utils'

import { ItemSheet } from './item-sheet'
import { sheetData } from './item-sheet-test-data'
import { useBackGuard } from './use-back-guard'

// The sheet talks to the server through these actions; the tests answer for them.
vi.mock('@/server/item-sheet/actions', () => ({
  loadItemSheetAction: vi.fn(),
  loadItemHistoryAction: vi.fn(),
  saveItemAction: vi.fn(),
  undoItemSaveAction: vi.fn(),
}))
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }),
}))
vi.mock('next/navigation', () => ({ useParams: () => ({ venueId: 'vn_fromroute' }) }))

const A = vi.mocked(actions)

/** The one argument of the n-th save. */
const saved = (n: number) =>
  A.saveItemAction.mock.calls[n]![0] as { target: unknown; itemId: string; input: SaveItemInput }

const ITEM = 'nd_0123456789ABCDEFGHIJKL'

beforeEach(() => {
  vi.clearAllMocks()
  A.loadItemHistoryAction.mockResolvedValue({ entries: [], nextBefore: null })
})

describe('ItemSheet on a phone', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const asPhone = () =>
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: true,
          media: query,
          onchange: null,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          addListener: () => undefined,
          removeListener: () => undefined,
          dispatchEvent: () => false,
        }) as MediaQueryList,
    )

  it('is a drawer below the phone breakpoint, with the same one page', async () => {
    asPhone()
    A.loadItemSheetAction.mockResolvedValue(sheetData({ title: 'Негрони' }))
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" />)
    await screen.findByTestId('item-panel')
    expect(screen.getByTestId('item-sheet').getAttribute('data-slot')).toBe('drawer-content')
    expect(screen.queryAllByRole('tab')).toEqual([])
  })

  it('has a close button that closes it and returns focus to where it was opened from', async () => {
    asPhone()
    A.loadItemSheetAction.mockResolvedValue(sheetData({ title: 'Негрони' }))
    function Host() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Opener
          </button>
          <ItemSheet itemId={ITEM} venueId="vn_x" open={open} onOpenChange={setOpen} />
        </>
      )
    }
    const user = userEvent.setup()
    renderWithIntl(<Host />)
    const opener = screen.getByRole('button', { name: 'Opener' })
    opener.focus()
    await user.keyboard('{Enter}')
    await screen.findByTestId('item-sheet-title')
    await user.click(
      within(screen.getByTestId('item-sheet')).getByRole('button', { name: 'Close' }),
    )
    await waitFor(() => expect(screen.queryByTestId('item-sheet')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(opener))
  })
})

type Data = ReturnType<typeof sheetData>
type Cell = Data['translations'][number]['cells']['en_US']

const cell = (text: string | null, more: Partial<NonNullable<Cell>> = {}): NonNullable<Cell> => ({
  text,
  provenance: text === null ? 'none' : 'owned',
  ourText: text,
  editable: true,
  missing: text === null,
  review: false,
  ...more,
})

const row = (
  fieldKey: 'name' | 'description',
  bg: Cell,
  en: Cell,
): Data['translations'][number] => ({
  fieldKey,
  definition: sheetData().fields.find((field) => field.key === fieldKey)?.definition as never,
  cells: { bg_BG: bg as never, en_US: en as never },
})

const item = (overrides: Parameters<typeof sheetData>[0] = {}) =>
  sheetData({
    title: 'Негрони',
    translations: [
      row('name', cell('Негрони'), cell('Negroni')),
      row('description', cell(null), cell(null)),
    ],
    ...overrides,
  })

const field = (key: string) => document.querySelector(`[data-panel-field="${key}"]`) as HTMLElement
const bar = () => screen.queryByTestId('item-panel-bar')
const save = () => userEvent.click(screen.getByRole('button', { name: 'Save' }))
/** The failure message is shown before the panel has drawn itself without its saving state. */
const idle = () =>
  waitFor(() =>
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(
      false,
    ),
  )
const fold = (name: RegExp) => userEvent.click(screen.getByRole('button', { name }))

async function open(data: Data = item(), props: Partial<Parameters<typeof ItemSheet>[0]> = {}) {
  A.loadItemSheetAction.mockResolvedValue(data)
  const view = renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" {...props} />)
  await screen.findByTestId('item-panel')
  return view
}

/** The panel opened and closed as the composer does it. */
function Host() {
  const [shown, setShown] = useState(true)
  return <ItemSheet itemId={ITEM} venueId="vn_x" open={shown} onOpenChange={setShown} />
}

async function openHosted() {
  A.loadItemSheetAction.mockResolvedValue(item())
  renderWithIntl(<Host />)
  await screen.findByTestId('item-panel')
  await userEvent.type(screen.getByRole('textbox', { name: 'Name English' }), ' Grande')
}

const closeKey = () =>
  userEvent.click(within(screen.getByTestId('item-sheet')).getByRole('button', { name: 'Close' }))

describe('ItemSheet', () => {
  it('is one page with no tabs: name, place and the fields, each from the top', async () => {
    await open(item(), { place: 'Drinks › Cocktails' })
    expect(screen.getByTestId('item-sheet-title').textContent).toBe('Негрони')
    expect(screen.getByText('Drinks › Cocktails')).toBeTruthy()
    expect(screen.queryAllByRole('tab')).toEqual([])
    expect(screen.queryByText('From barsy')).toBeNull()
    for (const key of ['name', 'description', 'price', 'allergens', 'dietary', 'tags']) {
      expect(field(key), key).toBeTruthy()
    }
    expect(bar()).toBeNull()
  })

  it('reads in the menu the composer has open (S6), and the venue of the route', async () => {
    const MENU = 'nd_menu000000000000000000'
    A.loadItemSheetAction.mockResolvedValue(item())
    const first = renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" menuId={MENU} />)
    await screen.findByTestId('item-panel')
    expect(A.loadItemSheetAction).toHaveBeenCalledWith({
      target: { venueId: 'vn_x', menuId: MENU },
      itemId: ITEM,
    })
    first.unmount()
    renderWithIntl(<ItemSheet itemId={ITEM} />)
    await screen.findByTestId('item-panel')
    expect(A.loadItemSheetAction).toHaveBeenLastCalledWith({ target: 'vn_fromroute', itemId: ITEM })
  })

  it('says when the item is not there; a failed load offers another try', async () => {
    A.loadItemSheetAction.mockResolvedValueOnce(null)
    const first = renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" />)
    expect((await screen.findByTestId('item-sheet-problem')).textContent).toBe(
      'This item could not be found in this venue.',
    )
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    first.unmount()
    A.loadItemSheetAction.mockRejectedValueOnce(new Error('boom')).mockResolvedValue(item())
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" />)
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    await screen.findByTestId('item-panel')
  })

  it('does not load anything while closed', () => {
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" open={false} />)
    expect(A.loadItemSheetAction).not.toHaveBeenCalled()
  })

  it('saves everything typed as one change, with one Undo for all of it', async () => {
    const data = item()
    await open(data)
    A.saveItemAction.mockResolvedValue({
      ok: true,
      data: item({ revision: 4 }),
      undo: [{ marker: 1 } as never],
    })
    A.undoItemSaveAction.mockResolvedValue({ ok: true, data })
    const name = screen.getByRole('textbox', { name: 'Name English' })
    await userEvent.clear(name)
    await userEvent.type(name, 'Old Negroni')
    await userEvent.type(within(field('description')).getByRole('textbox'), 'Горчив')
    await userEvent.click(within(field('allergens')).getByRole('button', { name: 'No allergens' }))
    expect(A.saveItemAction).not.toHaveBeenCalled()
    await save()

    await waitFor(() => expect(A.saveItemAction).toHaveBeenCalledTimes(1))
    const { target, itemId, input } = saved(0)
    expect([target, itemId]).toEqual(['vn_x', ITEM])
    expect(input.edits.map((edit) => edit.fieldKey).sort()).toEqual([
      'allergens',
      'description',
      'name',
    ])
    expect(Object.keys(input.loaded ?? {}).sort()).toEqual(['allergens', 'description', 'name'])
    await waitFor(() => expect(bar()).toBeNull())
    const [words, options] = vi.mocked(toast.success).mock.calls[0]! as unknown as [
      string,
      { action: { label: string; onClick: () => void } },
    ]
    expect([words, options.action.label]).toEqual(['Saved', 'Undo'])
    options.action.onClick()
    await waitFor(() =>
      expect(A.undoItemSaveAction).toHaveBeenCalledWith({
        target: 'vn_x',
        itemId: ITEM,
        steps: [{ marker: 1 }],
      }),
    )
  })

  it('a refused save keeps what was typed, names the field and moves the focus to it', async () => {
    await open()
    A.saveItemAction.mockResolvedValue({ ok: false, error: 'invalid_value', fieldKey: 'abv' })
    await fold(/Portion and alcohol/)
    await userEvent.type(screen.getByRole('textbox', { name: 'Alcohol, %' }), '30')
    await fold(/Portion and alcohol/)
    await save()
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'ABV: That value is not valid for this field.',
        expect.anything(),
      ),
    )
    // The toast is called before the fold it opens is drawn.
    const box = (await screen.findByRole('textbox', { name: 'Alcohol, %' })) as HTMLInputElement
    expect(box.value).toBe('30')
    await waitFor(() => expect(document.activeElement).toBe(box))
    expect(bar()).toBeTruthy()
  })

  it('does not send a number that is none: the sentence stands under the field', async () => {
    await open()
    await fold(/Portion and alcohol/)
    await userEvent.type(screen.getByRole('textbox', { name: 'Alcohol, %' }), '101')
    await userEvent.type(screen.getByRole('textbox', { name: 'Portion' }), '0')
    await save()
    expect(screen.getByText('A number from 0 to 100')).toBeTruthy()
    expect(screen.getByText('A number above 0')).toBeTruthy()
    expect(A.saveItemAction).not.toHaveBeenCalled()
  })

  it('on a stale save, says so, shows what is stored and keeps what was typed (#829)', async () => {
    const abv = (value: number) =>
      item({
        fields: {
          abv: {
            value,
            provenance: 'owned',
            layer: 'manual',
            loaded: { manual: value, override: null, till: null },
          },
        },
      })
    await open(abv(12))
    A.saveItemAction.mockResolvedValue({ ok: false, error: 'stale_value', fieldKey: 'abv' })
    A.loadItemSheetAction.mockResolvedValue(abv(14))
    await fold(/Portion and alcohol/)
    const box = screen.getByRole('textbox', { name: 'Alcohol, %' })
    await userEvent.clear(box)
    await userEvent.type(box, '30')
    await save()
    await waitFor(() => expect(A.loadItemSheetAction).toHaveBeenCalledTimes(2))
    expect(vi.mocked(toast.error).mock.calls[0]![0]).toContain(
      'This changed while you were editing. Your change is still here, not saved yet.',
    )
    expect(saved(0).input.loaded?.abv).toEqual({
      manual: 12,
      override: null,
      till: null,
    })
    expect((box as HTMLInputElement).value).toBe('30')
    await idle()
    await save()
    await waitFor(() => expect(A.saveItemAction).toHaveBeenCalledTimes(2))
    // The second Save is based on what the field holds now.
    expect(saved(1).input.loaded?.abv).toEqual({
      manual: 14,
      override: null,
      till: null,
    })
  })

  it('the leave question’s Discard has Undo, which opens the item again with what was typed', async () => {
    const onReopen = vi.fn()
    const view = await open(item(), { onReopen, onOpenChange: () => view.unmount() })
    await userEvent.type(screen.getByRole('textbox', { name: 'Name English' }), ' Grande')
    await userEvent.keyboard('{Escape}')
    await userEvent.click(
      within(screen.getByTestId('item-panel-leave')).getByRole('button', { name: 'Discard' }),
    )
    const [words, options] = vi.mocked(toast).mock.calls[0]! as unknown as [
      string,
      { action: { onClick: () => void } },
    ]
    expect(words).toBe('Changes discarded')
    options.action.onClick()
    expect(onReopen).toHaveBeenCalled()
    await open()
    const box = screen.getByRole('textbox', { name: 'Name English' }) as HTMLInputElement
    expect(box.value).toBe('Negroni Grande')
  })

  it('discards what was typed, and Undo brings it back', async () => {
    await open()
    const name = screen.getByRole('textbox', { name: 'Name English' }) as HTMLInputElement
    await userEvent.type(name, ' Grande')
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect(name.value).toBe('Negroni')
    expect(bar()).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('item-panel-menu'))
    const [words, options] = vi.mocked(toast).mock.calls[0]! as unknown as [
      string,
      { action: { onClick: () => void } },
    ]
    expect(words).toBe('Changes discarded')
    act(() => options.action.onClick())
    expect(name.value).toBe('Negroni Grande')
  })

  it('asks before closing with something unsaved: stay, discard, or save and close', async () => {
    await openHosted()
    await closeKey()
    expect(screen.getByTestId('item-panel-leave').textContent).toContain('You have unsaved changes')
    await userEvent.click(screen.getByRole('button', { name: 'Stay' }))
    expect(screen.queryByTestId('item-panel-leave')).toBeNull()
    expect(screen.getByTestId('item-sheet')).toBeTruthy()

    await userEvent.keyboard('{Escape}')
    const ask = screen.getByTestId('item-panel-leave')
    await userEvent.click(within(ask).getByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(screen.queryByTestId('item-sheet')).toBeNull())
    expect(A.saveItemAction).not.toHaveBeenCalled()
  })

  it('saves and closes; a refused save leaves the panel open', async () => {
    await openHosted()
    A.saveItemAction.mockResolvedValueOnce({ ok: false, error: 'failed' })
    await closeKey()
    await userEvent.click(screen.getByRole('button', { name: 'Save and close' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    await idle()
    expect(screen.getByTestId('item-sheet')).toBeTruthy()

    A.saveItemAction.mockResolvedValueOnce({ ok: true, data: item() })
    await closeKey()
    await userEvent.click(screen.getByRole('button', { name: 'Save and close' }))
    await waitFor(() => expect(screen.queryByTestId('item-sheet')).toBeNull())
  })

  it("asks on the browser's Back too, and stays", async () => {
    await openHosted()
    act(() => window.history.back())
    await screen.findByTestId('item-panel-leave')
    await userEvent.click(screen.getByRole('button', { name: 'Stay' }))
    expect(screen.getByTestId('item-sheet')).toBeTruthy()
  })

  // From the guard's own history entry, a save ends in a full page reload in Next 16.
  it("gives the Back guard's history entry up before it saves, and takes it again if refused", async () => {
    await openHosted()
    const back = vi.spyOn(window.history, 'back')
    A.saveItemAction.mockResolvedValueOnce({ ok: false, error: 'failed' })
    const taken = vi.spyOn(window.history, 'pushState')
    await save()
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    // The message is shown before the panel has drawn itself and taken the entry again.
    await waitFor(() => expect(taken).toHaveBeenCalled())
    taken.mockRestore()
    expect(back.mock.invocationCallOrder[0]!).toBeLessThan(
      A.saveItemAction.mock.invocationCallOrder[0]!,
    )
    back.mockRestore()
    act(() => window.history.back())
    await screen.findByTestId('item-panel-leave')
  })

  it('takes the text of the POS and keeps ours per language, in the same Save (#1381)', async () => {
    const loaded = {
      manual: { bg_BG: 'Наш', en_US: 'Ours' },
      override: null,
      till: { bg_BG: 'Негрони', en_US: 'Negroni' },
    }
    await open(
      item({
        fields: {
          name: {
            value: loaded.manual,
            provenance: 'stale',
            canRevert: true,
            canKeep: true,
            tillValue: loaded.till,
            loaded,
            overTill: [
              { locale: 'bg_BG', tillText: 'Негрони', stale: true, canKeep: true },
              { locale: 'en_US', tillText: 'Negroni', stale: true, canKeep: true },
            ],
          },
        },
      }),
    )
    A.saveItemAction.mockResolvedValue({ ok: true, data: item() })
    await userEvent.click(screen.getByRole('button', { name: 'Keep it' }))
    await userEvent.click(
      within(screen.getByTestId('language-switch')).getByRole('button', { name: /Bulgarian/ }),
    )
    await userEvent.click(screen.getByRole('button', { name: 'Use it' }))
    await save()
    await waitFor(() => expect(A.saveItemAction).toHaveBeenCalledTimes(1))
    expect(saved(0).input.edits).toEqual(
      expect.arrayContaining([
        { kind: 'keep', fieldKey: 'name', locale: 'en_US' },
        { kind: 'take', fieldKey: 'name', locale: 'bg_BG' },
      ]),
    )
  })

  describe('the one hint under the name (#1370)', () => {
    const TILL = { bg_BG: 'Негрони', en_US: 'Negroni' }
    /** An item of a POS venue: the till writes both names, ours are `own`. */
    const named = (
      own: { bg_BG?: string; en_US?: string },
      more: Parameters<typeof sheetData>[0] = {},
      till: { bg_BG?: string; en_US?: string } = TILL,
    ) => {
      const shown = { ...till, ...own }
      return item({
        translations: [
          row(
            'name',
            cell(shown.bg_BG ?? null, { ourText: own.bg_BG ?? null }),
            cell(shown.en_US ?? null, { ourText: own.en_US ?? null }),
          ),
        ],
        ...more,
        fields: { name: { value: shown, tillValue: till }, ...more.fields },
      })
    }
    const english = () => screen.getByRole('textbox', { name: 'Name English' }) as HTMLInputElement
    const toEnglish = () =>
      userEvent.click(
        within(screen.getByTestId('language-switch')).getByRole('button', { name: /English/ }),
      )
    const hints = () => screen.queryAllByTestId('name-hint').map((hint) => hint.textContent)

    async function openEnglish(data: Data, props: Parameters<typeof open>[1] = {}) {
      await open(data, props)
      await toEnglish()
    }

    it('leaves the box empty for the POS’s name, and says so', async () => {
      await openEnglish(named({}))
      expect(english().value).toBe('')
      expect(english().placeholder).toBe('Negroni')
      expect(hints()).toEqual(['Left empty, guests see the name from barsy: Negroni.'])
    })

    it('says that the POS has no name for guests', async () => {
      await openEnglish(named({}, { nameFromTill: true }))
      expect(hints()).toEqual(['barsy has no name for guests. They now see “Negroni”.'])
    })

    it('says what the POS calls ours, and goes back to it in the same Save', async () => {
      await openEnglish(named({ en_US: 'Old Negroni' }))
      expect(hints()).toEqual(['In barsy: Negroni.Use that name'])
      A.saveItemAction.mockResolvedValue({ ok: true, data: item() })
      await userEvent.click(screen.getByRole('button', { name: 'Use that name' }))
      expect(english().value).toBe('')
      expect(hints()).toEqual(['Left empty, guests see the name from barsy: Negroni.'])
      await save()
      await waitFor(() => expect(A.saveItemAction).toHaveBeenCalledTimes(1))
      expect(saved(0).input.edits).toEqual([
        { kind: 'text', fieldKey: 'name', locale: 'en_US', text: null },
      ])
    })

    it('says what guests see in a language the POS does not write', async () => {
      await openEnglish(named({}, {}, { bg_BG: 'Негрони' }))
      expect(hints()).toEqual(['Guests in English now see “Негрони”.'])
    })

    it('asks once which name to show after the POS changed it, and nothing else', async () => {
      const data = named({ en_US: 'Ours' })
      const over = [{ locale: 'en_US' as const, tillText: 'Negroni', stale: true, canKeep: true }]
      await openEnglish(
        item({
          translations: data.translations,
          nameFromTill: true,
          fields: { name: { value: { en_US: 'Ours' }, tillValue: TILL, overTill: over } },
        }),
      )
      expect(screen.getAllByTestId('name-hint')).toHaveLength(1)
      expect(screen.getByTestId('name-hint').textContent).toBe(
        'barsy changed the name after you set your own. Which one should guests see?' +
          'OursKeep itIn barsy: Negroni.Use it',
      )
      await userEvent.click(screen.getByRole('button', { name: 'Use it' }))
      expect(english().value).toBe('')
      expect(screen.getByRole('button', { name: 'Use it' }).getAttribute('aria-pressed')).toBe(
        'true',
      )
    })

    it('reads without buttons for a person who may not change the menu', async () => {
      await openEnglish(named({ en_US: 'Old Negroni' }), { readOnly: true })
      expect(hints()).toEqual(['In barsy: Negroni.'])
      expect(screen.queryByRole('button', { name: 'Use that name' })).toBeNull()
    })

    it('names no POS on a venue made by hand', async () => {
      await openEnglish(
        item({
          linkedToTill: false,
          tillLabel: '',
          translations: [row('name', cell('Негрони'), cell(null))],
          fields: { name: { value: { bg_BG: 'Негрони' } } },
        }),
      )
      expect(hints()).toEqual(['Guests in English now see “Негрони”.'])
    })
  })

  it('reads again when the switch changed what is stored, keeping what was typed (#1370)', async () => {
    const view = await open(item(), { storedKey: 'true' })
    await userEvent.type(screen.getByRole('textbox', { name: 'Name English' }), ' Grande')
    view.rerender(<ItemSheet itemId={ITEM} venueId="vn_x" storedKey="false" />)
    await waitFor(() => expect(A.loadItemSheetAction).toHaveBeenCalledTimes(2))
    const box = screen.getByRole('textbox', { name: 'Name English' }) as HTMLInputElement
    expect(box.value).toBe('Negroni Grande')
  })

  it('confirms a translation inside Save', async () => {
    await open(
      item({
        translations: [
          row('name', cell('Негрони'), cell('Negroni')),
          row('description', cell('Горчив'), cell('Bitter', { review: true })),
        ],
      }),
    )
    A.saveItemAction.mockResolvedValue({ ok: false, error: 'refused' })
    expect(screen.getByTestId('language-dot').getAttribute('data-mark')).toBe('review')
    await userEvent.click(screen.getByRole('button', { name: 'Translation is correct' }))
    await save()
    await waitFor(() => expect(A.saveItemAction).toHaveBeenCalledTimes(1))
    expect(saved(0).input.edits).toEqual([
      { kind: 'confirm', fieldKey: 'description', locale: 'en_US', text: 'Bitter' },
    ])
  })

  it('read-only (RR-70): the whole page reads, and nothing can be changed or saved', async () => {
    await open(item({ fields: { abv: { value: 30, provenance: 'owned', layer: 'manual' } } }), {
      readOnly: true,
    })
    expect(screen.getByTestId('item-sheet-read-only').textContent).toBe(
      "You can look at the menu here. Your role doesn't include changing it.",
    )
    for (const box of screen.getAllByRole('textbox', { hidden: true })) {
      expect((box as HTMLInputElement).readOnly).toBe(true)
    }
    const chips = within(field('allergens')).getAllByRole('button', { pressed: false })
    expect(chips.every((chip) => (chip as HTMLButtonElement).disabled)).toBe(true)
    expect(bar()).toBeNull()
  })

  it('a Save from the history that is refused lands on the field, on the page (#1371)', async () => {
    await open()
    A.saveItemAction.mockResolvedValue({ ok: false, error: 'invalid_value', fieldKey: 'abv' })
    await fold(/Portion and alcohol/)
    await userEvent.type(screen.getByRole('textbox', { name: 'Alcohol, %' }), '30')
    await userEvent.click(screen.getByTestId('item-panel-menu'))
    await userEvent.click(screen.getByRole('menuitem', { name: 'History' }))
    // jsdom lays nothing out: the order of the scroll restore and of the landing is what counts.
    const log: string[] = []
    Object.defineProperty(screen.getByTestId('item-panel'), 'scrollTop', {
      configurable: true,
      get: () => 0,
      set: () => log.push('restore'),
    })
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      log.push(this.closest('[hidden]') ? 'land hidden' : 'land')
    }
    try {
      await save()
      const box = await screen.findByRole('textbox', { name: 'Alcohol, %' })
      await waitFor(() => expect(document.activeElement).toBe(box))
      expect(log).toEqual(['restore', 'land'])
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    }
  })

  it('reads the history behind "…", and comes back to what was typed', async () => {
    await open()
    await userEvent.type(screen.getByRole('textbox', { name: 'Name English' }), ' Grande')
    expect(A.loadItemHistoryAction).not.toHaveBeenCalled()
    await userEvent.click(screen.getByTestId('item-panel-menu'))
    await userEvent.click(screen.getByRole('menuitem', { name: 'History' }))
    await waitFor(() =>
      expect(A.loadItemHistoryAction).toHaveBeenCalledWith({ target: 'vn_x', itemId: ITEM }),
    )
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    const name = screen.getByRole('textbox', { name: 'Name English' }) as HTMLInputElement
    expect(name.value).toBe('Negroni Grande')
  })

  describe('"Things to check"', () => {
    const lines = () =>
      within(screen.getByTestId('item-sheet-issues')).getAllByRole('listitem') as HTMLElement[]

    it('lists blocking findings first, and says where a name is missing (D218)', async () => {
      await open(
        item({
          issues: [
            { code: 'V7', severity: 'warning', fieldKey: 'name', locale: 'bg_BG' },
            { code: 'V3', severity: 'block_node', fieldKey: 'name' },
            { code: 'SOMETHING_NEW', severity: 'warning' },
          ],
        }),
      )
      expect(lines().map((line) => line.textContent)).toEqual([
        'Keeps the item off the menu: There is no name in any language, so it stays off the guest menu.',
        'There is no name in Bulgarian. Guests see the name in another language.',
        'Finding SOMETHING_NEW.',
      ])
    })

    it('is not there when there is nothing to check', async () => {
      await open()
      expect(screen.queryByTestId('item-sheet-issues')).toBeNull()
    })

    it('does not say again what a "to finish" line says (#1371)', async () => {
      await open(
        item({
          issues: [
            { code: 'V4', severity: 'block_node', fieldKey: 'allergens' },
            { code: 'V7', severity: 'warning', fieldKey: 'name', locale: 'en_US' },
            { code: 'V7', severity: 'warning', fieldKey: 'name', locale: 'bg_BG' },
          ],
        }),
        {
          toFinish: [
            { kind: 'allergens', field: 'allergens' },
            { kind: 'translation:en_US', field: 'name' },
          ],
        },
      )
      expect(lines().map((line) => line.textContent)).toEqual([
        'There is no name in Bulgarian. Guests see the name in another language.',
      ])
    })

    it('is not there when the "to finish" lines say all of it (#1371)', async () => {
      await open(item({ issues: [{ code: 'V4', severity: 'warning', fieldKey: 'allergens' }] }), {
        toFinish: [{ kind: 'allergens', field: 'allergens' }],
      })
      expect(screen.queryByTestId('item-sheet-issues')).toBeNull()
    })

    it('folds a long list behind "Show more"', async () => {
      await open(
        item({
          issues: ['V3', 'V4', 'V6', 'unplaced_item', 'link_missing', 'price_not_venue_scoped'].map(
            (code) => ({ code, severity: 'warning' as const }),
          ),
        }),
      )
      expect(lines()).toHaveLength(4)
      await userEvent.click(screen.getByRole('button', { name: 'Show 2 more' }))
      expect(lines()).toHaveLength(6)
      await userEvent.click(screen.getByRole('button', { name: 'Show fewer' }))
      expect(lines()).toHaveLength(4)
    })
  })

  it('says where a locked price is changed', async () => {
    await open(
      item({
        fields: {
          price: {
            value: { amount_minor: 1250, currency: 'EUR' },
            provenance: 'locked',
            access: { kind: 'readonly', reason: 'locked_to_till' },
          },
        },
      }),
    )
    const price = field('price')
    expect(within(price).getByTestId('read-only-note').textContent).toBe('changed in barsy')
    expect(within(price).queryByRole('textbox')).toBeNull()
  })

  const stalePortion = {
    value: { value: 90, unit: 'ml' },
    provenance: 'stale',
    layer: 'override',
    canRevert: true,
    canKeep: true,
    tillValue: { value: 100, unit: 'ml' },
  } as const

  it.each([
    ['keep', 'Keep my value for Portion'],
    ['take', "Take barsy's value for Portion"],
  ])('sends "%s" for a field that is not text, in Save', async (kind, button) => {
    await open(item({ fields: { portion: stalePortion } }))
    A.saveItemAction.mockResolvedValue({ ok: true, data: item() })
    await fold(/Portion and alcohol/)
    await userEvent.click(screen.getByRole('button', { name: button }))
    await save()
    await waitFor(() => expect(A.saveItemAction).toHaveBeenCalledTimes(1))
    expect(saved(0).input.edits).toEqual([{ kind, fieldKey: 'portion' }])
  })

  it('offers no "Keep mine" once the POS has no text to keep ours over', async () => {
    await open(
      item({
        fields: {
          name: {
            value: { en_US: 'Ours' },
            provenance: 'stale',
            canRevert: true,
            overTill: [{ locale: 'en_US', tillText: null, stale: true, canKeep: false }],
          },
        },
      }),
    )
    await userEvent.click(
      within(screen.getByTestId('language-switch')).getByRole('button', { name: /English/ }),
    )
    expect(screen.queryByRole('button', { name: /Keep my value/ })).toBeNull()
    expect(
      screen.getByRole('button', { name: "Take barsy's value for Name (English)" }),
    ).toBeTruthy()
    expect(screen.queryByTestId('till-value')).toBeNull()
  })

  it('words a disagreement for a person who may not change the menu', async () => {
    await open(item({ fields: { abv: { value: 30, provenance: 'till', conflict: true } } }), {
      readOnly: true,
    })
    await fold(/Portion and alcohol/)
    expect(field('abv').textContent).toContain(
      'barsy and this venue disagree. Someone whose role includes changing this chooses the right value.',
    )
  })

  it.each([
    ['on_bill', 'Same as the venueNow: on the table’s bill.'],
    ['pay_first', 'Same as the venue (Pay first)'],
  ] as const)(
    'names the venue’s way of paying, %s, in "same as the venue"',
    async (mode, words) => {
      await open(item({ payFirstDefault: mode }))
      await fold(/Ordering and paying/)
      const wanted = words.replace('(Pay first)', '(pay first)')
      expect(screen.getByTestId('payment-mode-same').closest('label')?.textContent).toBe(wanted)
    },
  )

  it('the Undo of Discard still works after the panel was closed', async () => {
    const onReopen = vi.fn()
    const view = await open(item(), { onReopen, onOpenChange: () => view.unmount() })
    await userEvent.type(screen.getByRole('textbox', { name: 'Name English' }), ' Grande')
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await closeKey()
    await waitFor(() => expect(screen.queryByTestId('item-sheet')).toBeNull())
    const [, options] = vi.mocked(toast).mock.calls[0]! as unknown as [
      string,
      { action: { onClick: () => void } },
    ]
    options.action.onClick()
    expect(onReopen).toHaveBeenCalled()
    await open()
    const box = screen.getByRole('textbox', { name: 'Name English' }) as HTMLInputElement
    expect(box.value).toBe('Negroni Grande')
  })

  it('a refused Undo keeps its own sentence', async () => {
    await open()
    A.saveItemAction.mockResolvedValue({
      ok: true,
      data: item(),
      undo: [{ fieldKey: 'abv', layer: 'manual', before: null, beforeBasis: null, after: 3 }],
    })
    A.undoItemSaveAction.mockResolvedValue({ ok: false, error: 'stale_value', fieldKey: 'abv' })
    await userEvent.type(screen.getByRole('textbox', { name: 'Name English' }), ' Grande')
    await save()
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const options = vi.mocked(toast.success).mock.calls[0]![1] as unknown as {
      action: { onClick: () => void }
    }
    act(() => options.action.onClick())
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(vi.mocked(toast.error).mock.calls[0]![0]).toBe(
      'Someone else changed this while you were editing. Showing the current version.',
    )
  })

  describe('the message of a failure', () => {
    /** The failure messages on screen, from what was asked of the toasts in the order asked. */
    function failures(): string[] {
      const { error, dismiss } = vi.mocked(toast)
      const calls = [
        ...vi.mocked(error).mock.calls.map(([words, options], n) => ({
          at: vi.mocked(error).mock.invocationCallOrder[n]!,
          id: options?.id ?? `unnamed ${n}`,
          words: String(words),
        })),
        ...vi.mocked(dismiss).mock.calls.map(([id], n) => ({
          at: vi.mocked(dismiss).mock.invocationCallOrder[n]!,
          id: id as string,
          words: null,
        })),
      ].sort((a, b) => a.at - b.at)
      const shown = new Map<string | number, string>()
      for (const { id, words } of calls) {
        if (words === null) shown.delete(id)
        else shown.set(id, words)
      }
      return [...shown.values()]
    }

    async function refusedSave() {
      A.saveItemAction.mockResolvedValueOnce({ ok: false, error: 'failed' })
      await save()
      await waitFor(() => expect(failures()).toHaveLength(1))
      await idle()
    }

    async function typedAndRefused() {
      await open()
      await userEvent.type(screen.getByRole('textbox', { name: 'Name English' }), ' Grande')
      await refusedSave()
    }

    it('goes when the next Save is good', async () => {
      await typedAndRefused()
      A.saveItemAction.mockResolvedValueOnce({ ok: true, data: item() })
      await save()
      await waitFor(() => expect(toast.success).toHaveBeenCalled())
      expect(failures()).toEqual([])
    })

    it('goes with Discard', async () => {
      await typedAndRefused()
      await userEvent.click(screen.getByRole('button', { name: 'Discard' }))
      expect(failures()).toEqual([])
    })

    it('goes with Discard on the way out', async () => {
      await typedAndRefused()
      await closeKey()
      await userEvent.click(
        within(screen.getByTestId('item-panel-leave')).getByRole('button', { name: 'Discard' }),
      )
      expect(failures()).toEqual([])
    })

    it('is one however often Save is refused', async () => {
      await typedAndRefused()
      await refusedSave()
      expect(toast.error).toHaveBeenCalledTimes(2)
      expect(failures()).toHaveLength(1)
      const ids = vi.mocked(toast.error).mock.calls.map(([, options]) => options?.id)
      expect(ids).toEqual(['item_panel_failed', 'item_panel_failed'])
    })
  })

  it('asks nothing and does not close while a save is under way', async () => {
    await openHosted()
    let answer: (result: Awaited<ReturnType<typeof actions.saveItemAction>>) => void = () => {}
    A.saveItemAction.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve
      }),
    )
    await save()
    await waitFor(() => expect(A.saveItemAction).toHaveBeenCalledTimes(1))
    await closeKey()
    expect(screen.queryByTestId('item-panel-leave')).toBeNull()
    expect(screen.getByTestId('item-sheet')).toBeTruthy()
    act(() => answer({ ok: true, data: item() }))
    await waitFor(() => expect(bar()).toBeNull())
    expect(screen.queryByTestId('item-panel-leave')).toBeNull()
  })

  // jsdom has no Navigation API: an EventTarget stands for it.
  describe('the browser’s Back during a save (#1438)', () => {
    let navigation: EventTarget
    beforeEach(() => {
      navigation = new EventTarget()
      Object.defineProperty(window, 'navigation', { configurable: true, value: navigation })
    })
    afterEach(() => {
      Reflect.deleteProperty(window, 'navigation')
    })

    /** A step through the history, as the browser announces it: true when it was refused. */
    const refused = () => {
      const event = Object.assign(new Event('navigate', { cancelable: true }), {
        navigationType: 'traverse',
      })
      navigation.dispatchEvent(event)
      return event.defaultPrevented
    }

    type Answer = Awaited<ReturnType<typeof actions.saveItemAction>>

    /** Something typed, Save pressed, and no answer yet. */
    async function unanswered() {
      let answer: (result: Answer) => void = () => {}
      let breakOff: (reason: Error) => void = () => {}
      A.saveItemAction.mockReturnValueOnce(
        new Promise((resolve, reject) => {
          answer = resolve
          breakOff = reject
        }),
      )
      await openHosted()
      await save()
      await waitFor(() => expect(A.saveItemAction).toHaveBeenCalledTimes(1))
      return { answer, breakOff }
    }

    const typed = () =>
      (screen.getByRole('textbox', { name: 'Name English' }) as HTMLInputElement).value

    it('refuses it: the panel and the text stay, and nothing is asked', async () => {
      await unanswered()
      expect(refused()).toBe(true)
      expect(typed()).toBe('Negroni Grande')
      expect(screen.queryByTestId('item-panel-leave')).toBeNull()
    })

    it.each([
      [
        'refused',
        (save: { answer: (result: Answer) => void }) => save.answer({ ok: false, error: 'failed' }),
      ],
      [
        'broken',
        (save: { breakOff: (reason: Error) => void }) => save.breakOff(new Error('offline')),
      ],
    ])('asks again after a %s save', async (_, end) => {
      const pending = await unanswered()
      act(() => end(pending))
      await waitFor(() => expect(toast.error).toHaveBeenCalled())
      // The message is shown before the panel has drawn itself without its saving state.
      await waitFor(() => expect(refused()).toBe(false))
      act(() => window.history.back())
      await screen.findByTestId('item-panel-leave')
    })

    it('leaves it alone with nothing changed, and after a successful save', async () => {
      await open()
      expect(refused()).toBe(false)
      await userEvent.type(screen.getByRole('textbox', { name: 'Name English' }), ' Grande')
      expect(refused()).toBe(false)
      A.saveItemAction.mockResolvedValueOnce({ ok: true, data: item() })
      await save()
      await waitFor(() => expect(bar()).toBeNull())
      expect(refused()).toBe(false)
    })

    /** A save that was answered, then its Undo pressed, which is not. */
    async function unansweredUndo(typedSince: string) {
      A.saveItemAction.mockResolvedValueOnce({
        ok: true,
        data: item(),
        undo: [{ marker: 1 } as never],
      })
      A.undoItemSaveAction.mockReturnValueOnce(new Promise(() => {}))
      await openHosted()
      await save()
      await waitFor(() => expect(bar()).toBeNull())
      if (typedSince) {
        await userEvent.type(screen.getByRole('textbox', { name: 'Name English' }), typedSince)
      }
      const [, options] = vi.mocked(toast.success).mock.calls[0]! as unknown as [
        string,
        { action: { onClick: () => void } },
      ]
      act(() => options.action.onClick())
      await waitFor(() => expect(A.undoItemSaveAction).toHaveBeenCalledTimes(1))
    }

    it('leaves it alone while an Undo is unanswered and nothing is typed', async () => {
      await unansweredUndo('')
      expect(refused()).toBe(false)
    })

    it('refuses it while an Undo is unanswered and something is typed', async () => {
      await unansweredUndo(' Grande')
      expect(refused()).toBe(true)
    })

    // As during a photo's upload: saving already, and the guard's entry still held.
    it('never refuses the guard’s own step back', async () => {
      const guard = renderHook(() => useBackGuard(true, () => {}, true))
      let done: Promise<void> = Promise.resolve()
      act(() => {
        done = guard.result.current()
      })
      expect(refused()).toBe(false)
      await act(() => done)
      expect(refused()).toBe(true)
      guard.unmount()
      expect(refused()).toBe(false)
    })

    it('warns before the page is refreshed or closed', async () => {
      await unanswered()
      const leaving = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(leaving)
      expect(leaving.defaultPrevented).toBe(true)
    })

    it('throws nothing where the browser has no Navigation API', async () => {
      Reflect.deleteProperty(window, 'navigation')
      const pending = await unanswered()
      act(() => pending.answer({ ok: true, data: item() }))
      await waitFor(() => expect(bar()).toBeNull())
    })
  })
})
