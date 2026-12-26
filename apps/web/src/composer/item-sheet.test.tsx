// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as actions from '@/server/item-sheet/actions'
import { renderWithIntl } from '@/test-utils'

import { ItemSheet } from './item-sheet'
import { sheetData } from './item-sheet-test-data'

// The sheet talks to the server through these actions; the tests answer for them.
vi.mock('@/server/item-sheet/actions', () => ({
  loadItemSheetAction: vi.fn(),
  loadItemHistoryAction: vi.fn(),
  saveItemFieldAction: vi.fn(),
  revertItemFieldAction: vi.fn(),
  keepItemOverrideAction: vi.fn(),
  saveItemTranslationAction: vi.fn(),
  setItemImageAction: vi.fn(),
  removeItemImageAction: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('next/navigation', () => ({ useParams: () => ({ venueId: 'vn_fromroute' }) }))

const A = vi.mocked(actions)

const ITEM = 'nd_0123456789ABCDEFGHIJKL'

beforeEach(() => {
  vi.clearAllMocks()
  A.loadItemHistoryAction.mockResolvedValue({ entries: [], nextBefore: null })
})

describe('ItemSheet on a phone', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('is a bottom drawer below the phone breakpoint, with every tab in it', async () => {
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
    A.loadItemSheetAction.mockResolvedValue(sheetData({ title: 'Негрони' }))
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" />)
    expect((await screen.findByTestId('item-sheet-title')).textContent).toBe('Негрони')
    const sheet = screen.getByTestId('item-sheet')
    expect(sheet.getAttribute('data-slot')).toBe('drawer-content')
    expect(
      within(sheet)
        .getAllByRole('tab')
        .map((tab) => tab.textContent),
    ).toEqual(['Details', 'Translations', 'Media', 'History'])
  })

  it('has a close button that closes it and returns focus to where it was opened from', async () => {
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

describe('ItemSheet', () => {
  it('loads the item named by its props and shows its name, source and tabs', async () => {
    A.loadItemSheetAction.mockResolvedValue(sheetData({ title: 'Негрони' }))
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" />)
    expect(screen.getByTestId('item-sheet-loading')).toBeTruthy()
    expect((await screen.findByTestId('item-sheet-title')).textContent).toBe('Негрони')
    expect(A.loadItemSheetAction).toHaveBeenCalledWith('vn_x', ITEM)
    expect(screen.getByText('From barsy')).toBeTruthy()
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Details',
      'Translations',
      'Media',
      'History',
    ])
  })

  it('reads and saves in the menu the composer has open (S6), when it names one', async () => {
    A.loadItemSheetAction.mockResolvedValue(sheetData())
    A.saveItemFieldAction.mockResolvedValue({ ok: true, data: sheetData() })
    const MENU = 'nd_menu000000000000000000'
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" menuId={MENU} />)
    await screen.findByTestId('item-sheet-title')
    expect(A.loadItemSheetAction).toHaveBeenCalledWith({ venueId: 'vn_x', menuId: MENU }, ITEM)
  })

  it("takes the venue from the page's route when no venue is given", async () => {
    A.loadItemSheetAction.mockResolvedValue(sheetData())
    renderWithIntl(<ItemSheet itemId={ITEM} />)
    await screen.findByTestId('item-sheet-title')
    expect(A.loadItemSheetAction).toHaveBeenCalledWith('vn_fromroute', ITEM)
  })

  it('says so when the item is not there, and when loading fails', async () => {
    A.loadItemSheetAction.mockResolvedValueOnce(null)
    const first = renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" />)
    expect((await screen.findByTestId('item-sheet-problem')).textContent).toBe(
      'This item could not be found in this venue.',
    )
    first.unmount()
    A.loadItemSheetAction.mockRejectedValueOnce(new Error('boom'))
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" />)
    expect((await screen.findByTestId('item-sheet-problem')).textContent).toMatch(
      /could not be loaded/,
    )
  })

  it('notes the overrides to review (V12): what the till changed since ours was written', async () => {
    A.loadItemSheetAction.mockResolvedValue(
      sheetData({
        issues: [
          { code: 'stale_override', severity: 'warning', fieldKey: 'name' },
          { code: 'V4', severity: 'warning', fieldKey: 'allergens' },
        ],
      }),
    )
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" />, { locale: 'en' })
    const notice = await screen.findByTestId('review-notice')
    expect(notice.textContent).toContain('Overrides to review')
    expect(notice.textContent).toContain('barsy changed Name after you replaced it here.')
  })

  it('has no such note when nothing waits for review', async () => {
    A.loadItemSheetAction.mockResolvedValue(sheetData())
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" />)
    await screen.findByTestId('item-sheet-title')
    expect(screen.queryByTestId('review-notice')).toBeNull()
  })

  it('does not load anything while closed', () => {
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" open={false} />)
    expect(A.loadItemSheetAction).not.toHaveBeenCalled()
  })

  it('saves an edit through the action and shows the refreshed value and badge', async () => {
    A.loadItemSheetAction.mockResolvedValue(
      sheetData({ fields: { abv: { loaded: { manual: null, override: null, till: 25 } } } }),
    )
    A.saveItemFieldAction.mockResolvedValue({
      ok: true,
      data: sheetData({
        revision: 4,
        fields: { abv: { value: 30, provenance: 'owned', layer: 'manual' } },
      }),
    })
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" />)
    await screen.findByTestId('item-sheet-title')
    const row = document.querySelector('[data-field-key="abv"]') as HTMLElement
    await userEvent.click(within(row).getByRole('button', { name: /set abv/i }))
    await userEvent.type(await screen.findByRole('textbox', { name: 'ABV' }), '30')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    // With what the sheet loaded for the field, the till's value included: the server refuses it
    // if that changed since (#829, #1165).
    await waitFor(() =>
      expect(A.saveItemFieldAction).toHaveBeenCalledWith('vn_x', ITEM, 'abv', 30, {
        manual: null,
        override: null,
        till: 25,
      }),
    )
    await waitFor(() => expect(within(row).getByText('Owned here')).toBeTruthy())
    expect(toast.success).toHaveBeenCalledWith('Saved')
  })

  it('read-only for a member (RR-70): every value shows, no edit, upload or save is offered', async () => {
    A.loadItemSheetAction.mockResolvedValue(
      sheetData({
        sale: { soldOutTonight: false, offSale: null, canMark: false },
        image: {
          assetId: 'as_0123456789ABCDEFGHIJKL',
          url: 'https://assets.test/photo.png',
          alt: {},
          focal: null,
          width: 800,
          height: 600,
          contentType: 'image/png',
          provenance: 'owned',
          canRemove: true,
        },
        fields: { abv: { value: 30, provenance: 'owned', layer: 'manual', canRevert: true } },
        translations: [
          {
            fieldKey: 'description',
            definition: sheetData().fields.find((f) => f.key === 'description')
              ?.definition as never,
            cells: {
              bg_BG: {
                text: 'Горчив',
                provenance: 'till',
                ourText: null,
                editable: false,
                missing: false,
                review: false,
              },
              // Our text is held back here; guests see the override.
              en_US: {
                text: 'Bitter and fresh',
                provenance: 'overridden',
                ourText: 'Bitter',
                editable: true,
                missing: false,
                review: false,
              },
            },
          },
        ],
      }),
    )
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" readOnly />)
    await screen.findByTestId('item-sheet-title')
    expect(screen.getByTestId('item-sheet-read-only').textContent).toBe(
      'You can look at the menu here. Only an owner or admin can change it.',
    )
    const abv = document.querySelector('[data-field-key="abv"]') as HTMLElement
    expect(within(abv).getByText('Owned here')).toBeTruthy()
    // The only buttons left are the sheet's own (close, tabs) and the field help: on every tab,
    // hidden panels included (they stay mounted).
    const sheet = screen.getByTestId('item-sheet')
    const offered = () =>
      within(sheet)
        .queryAllByRole('button', { hidden: true })
        .filter(
          (button) => !/^About the field|^Close$/.test(button.getAttribute('aria-label') ?? ''),
        )
        .filter((button) => button.textContent !== 'Close')
        .map((button) => button.getAttribute('aria-label') ?? button.textContent)
    for (const tab of ['Details', 'Translations', 'Media']) {
      await userEvent.click(screen.getByRole('tab', { name: tab }))
      expect(offered(), tab).toEqual([])
      expect(screen.queryAllByRole('textbox', { hidden: true }), tab).toHaveLength(0)
    }
    expect(screen.queryByTestId('sale-mark')).toBeNull()
    expect(screen.queryByTestId('photo-drop')).toBeNull()
    expect(screen.queryByTestId('image-details')).toBeNull()

    // Translations: what guests see, and no pointer to a rename the member cannot do.
    const translations = screen.getByTestId('item-sheet-translations')
    expect(within(translations).queryByText(/rename the item/)).toBeNull()
    const en = document.querySelector(
      '[data-testid="translation-cell"][data-locale="en_US"]',
    ) as HTMLElement
    expect(within(en).getByText('Bitter and fresh')).toBeTruthy()
    expect(within(en).queryByText('Bitter')).toBeNull()
  })

  it('says why a save did not happen and keeps what it showed', async () => {
    A.loadItemSheetAction.mockResolvedValue(sheetData())
    A.saveItemFieldAction.mockResolvedValue({ ok: false, error: 'locked' })
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" />)
    await screen.findByTestId('item-sheet-title')
    const row = document.querySelector('[data-field-key="abv"]') as HTMLElement
    await userEvent.click(within(row).getByRole('button', { name: /set abv/i }))
    await userEvent.type(await screen.findByRole('textbox', { name: 'ABV' }), '30')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('barsy owns this value. Change it in barsy.'),
    )
    // The editor stays open for another try.
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
  })

  it('on a stale save, says someone else changed it and shows the current version (#829)', async () => {
    const abv = (value: number) =>
      sheetData({
        fields: {
          abv: {
            value,
            provenance: 'owned',
            layer: 'manual',
            loaded: { manual: value, override: null, till: null },
          },
        },
      })
    A.loadItemSheetAction.mockResolvedValue(abv(12))
    A.saveItemFieldAction.mockResolvedValue({ ok: false, error: 'stale_value' })
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" />)
    await screen.findByTestId('item-sheet-title')
    const row = document.querySelector('[data-field-key="abv"]') as HTMLElement
    expect(within(row).getByText('12 %')).toBeTruthy()
    // Meanwhile someone else saves 14.
    A.loadItemSheetAction.mockResolvedValue(abv(14))
    await userEvent.click(within(row).getByRole('button', { name: /edit abv/i }))
    const input = await screen.findByRole('textbox', { name: 'ABV' })
    await userEvent.clear(input)
    await userEvent.type(input, '30')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(A.saveItemFieldAction).toHaveBeenCalledWith('vn_x', ITEM, 'abv', 30, {
        manual: 12,
        override: null,
        till: null,
      }),
    )
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Someone else changed this while you were editing. Showing the current version.',
      ),
    )
    // The sheet loads the item again and shows the value someone else saved.
    await waitFor(() => expect(A.loadItemSheetAction).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(within(row).getByText('14 %')).toBeTruthy())
  })

  it('reloads the item after a refused confirmation, so a flag already cleared loses its button (#828)', async () => {
    const translations = (review: boolean) => [
      {
        fieldKey: 'description',
        definition: sheetData().fields.find((f) => f.key === 'description')?.definition as never,
        cells: {
          bg_BG: {
            text: 'Горчив',
            provenance: 'till' as const,
            ourText: null,
            editable: false,
            missing: false,
            review: false,
          },
          en_US: {
            text: 'Bitter',
            provenance: 'owned' as const,
            ourText: 'Bitter',
            editable: true,
            missing: false,
            review,
          },
        },
      },
    ]
    A.loadItemSheetAction
      .mockResolvedValueOnce(sheetData({ translations: translations(true) }))
      .mockResolvedValueOnce(sheetData({ translations: translations(false) }))
    A.saveItemTranslationAction.mockResolvedValue({
      ok: false,
      error: 'refused',
      detail: 'not_flagged',
    })
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" />)
    await screen.findByTestId('item-sheet-title')
    await userEvent.click(screen.getByRole('tab', { name: 'Translations' }))
    await userEvent.click(screen.getByRole('button', { name: 'Translation is correct' }))

    await waitFor(() =>
      expect(A.saveItemTranslationAction).toHaveBeenCalledWith(
        'vn_x',
        ITEM,
        'description',
        'en_US',
        'Bitter',
        'confirm',
      ),
    )
    // The refusal is said as before, and the sheet now shows the item as it stands.
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('The change was refused and nothing was saved.'),
    )
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(A.loadItemSheetAction).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Translation is correct' })).toBeNull(),
    )
  })

  it('reverts through the action', async () => {
    A.loadItemSheetAction.mockResolvedValue(
      sheetData({
        fields: {
          allergens: {
            value: ['gluten', 'milk'],
            provenance: 'overridden',
            canRevert: true,
            tillValue: ['gluten'],
          },
        },
      }),
    )
    A.revertItemFieldAction.mockResolvedValue({
      ok: true,
      data: sheetData({ fields: { allergens: { value: ['gluten'], provenance: 'till' } } }),
    })
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" />)
    await screen.findByTestId('item-sheet-title')
    await userEvent.click(screen.getByRole('button', { name: /revert allergens/i }))
    await waitFor(() =>
      expect(A.revertItemFieldAction).toHaveBeenCalledWith('vn_x', ITEM, 'allergens', undefined, {
        manual: null,
        override: null,
        till: null,
      }),
    )
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /revert allergens/i })).toBeNull(),
    )
  })

  it('keeps ours, and takes the text of the POS, for one language: the values seen go along (#1381)', async () => {
    const loaded = {
      manual: { de_DE: 'Haus-Negroni', fr_FR: 'Negroni maison' },
      override: null,
      till: { bg_BG: 'Негрони', de_DE: 'Negroni 80', fr_FR: 'Negroni 80 ml' },
    }
    A.loadItemSheetAction.mockResolvedValue(
      sheetData({
        fields: {
          name: {
            value: { bg_BG: 'Негрони', ...loaded.manual },
            provenance: 'stale',
            canRevert: true,
            canKeep: true,
            tillValue: loaded.till,
            loaded,
            overTill: [
              { locale: 'de_DE', tillText: 'Negroni 80', stale: true, canKeep: true },
              { locale: 'fr_FR', tillText: 'Negroni 80 ml', stale: true, canKeep: true },
            ],
          },
        },
      }),
    )
    A.keepItemOverrideAction.mockResolvedValue({ ok: false, error: 'stale_value' })
    A.revertItemFieldAction.mockResolvedValue({ ok: false, error: 'stale_value' })
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" />)
    await screen.findByTestId('item-sheet-title')
    await userEvent.click(screen.getByRole('button', { name: 'Keep my value for Name (German)' }))
    await waitFor(() =>
      expect(A.keepItemOverrideAction).toHaveBeenCalledWith('vn_x', ITEM, 'name', 'de_DE', loaded),
    )
    await userEvent.click(
      await screen.findByRole('button', { name: "Take barsy's value for Name (French)" }),
    )
    await waitFor(() =>
      expect(A.revertItemFieldAction).toHaveBeenCalledWith('vn_x', ITEM, 'name', 'fr_FR', loaded),
    )
  })

  it('opens the Media tab from the image row, keeps a half-written translation across tabs and loads History on demand', async () => {
    A.loadItemSheetAction.mockResolvedValue(
      sheetData({
        fields: { image: { access: { kind: 'media' } } },
        translations: [
          {
            fieldKey: 'description',
            definition: sheetData().fields.find((f) => f.key === 'description')
              ?.definition as never,
            cells: {
              bg_BG: {
                text: null,
                provenance: 'none',
                ourText: null,
                editable: true,
                missing: true,
                review: false,
              },
              en_US: {
                text: null,
                provenance: 'none',
                ourText: null,
                editable: true,
                missing: true,
                review: false,
              },
            },
          },
        ],
      }),
    )
    renderWithIntl(<ItemSheet itemId={ITEM} venueId="vn_x" />)
    await screen.findByTestId('item-sheet-title')

    // Image row -> Media tab.
    const imageRow = document.querySelector('[data-field-key="image"]') as HTMLElement
    await userEvent.click(within(imageRow).getByRole('button', { name: /^(edit|set) image/i }))
    expect(screen.getByRole('tab', { name: 'Media' }).getAttribute('aria-selected')).toBe('true')
    // Only the selected tab's panel shows; the others stay mounted but hidden.
    const hidden = (testId: string) =>
      document.querySelector(`[data-testid="${testId}"]`)?.closest('[hidden]') != null
    expect(hidden('item-sheet-media')).toBe(false)
    expect(hidden('item-sheet-details')).toBe(true)
    expect(hidden('item-sheet-translations')).toBe(true)

    // A draft survives a visit to another tab.
    await userEvent.click(screen.getByRole('tab', { name: 'Translations' }))
    const cell = document.querySelector(
      '[data-testid="translation-cell"][data-locale="en_US"]',
    ) as HTMLElement
    await userEvent.type(within(cell).getByRole('textbox'), 'Half written')
    await userEvent.click(screen.getByRole('tab', { name: 'Details' }))
    await userEvent.click(screen.getByRole('tab', { name: 'Translations' }))
    expect((within(cell).getByRole('textbox') as HTMLTextAreaElement).value).toBe('Half written')

    // History is not loaded until it is opened.
    expect(A.loadItemHistoryAction).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('tab', { name: 'History' }))
    await waitFor(() => expect(A.loadItemHistoryAction).toHaveBeenCalledWith('vn_x', ITEM))
  })
})
