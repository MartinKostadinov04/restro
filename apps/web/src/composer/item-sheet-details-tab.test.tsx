// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { ITEM_GROUPS } from '@/fields/item-groups'
import type { SheetField } from '@/server/item-sheet/types'
import { renderWithIntl } from '@/test-utils'

import { ItemSheetDetailsTab, type ItemSheetDetailsTabProps } from './item-sheet-details-tab'
import { sheetData } from './item-sheet-test-data'

function setup(
  data = sheetData(),
  props: Partial<ItemSheetDetailsTabProps> = {},
  locale: 'en' | 'bg' = 'en',
) {
  const handlers = {
    onSave: vi.fn(async () => true),
    onRevert: vi.fn(async () => true),
    onKeep: vi.fn(async () => true),
    onOpenMedia: vi.fn(),
    onSoldOut: vi.fn(async () => true),
    onPaymentMode: vi.fn(async () => true),
  }
  renderWithIntl(<ItemSheetDetailsTab data={data} busy={false} {...handlers} {...props} />, {
    locale,
  })
  return handlers
}

const row = (key: string) => {
  const found = document.querySelector<HTMLElement>(
    `[data-testid="field-row"][data-field-key="${key}"]`,
  )
  if (!found) throw new Error(`no row for ${key}`)
  return found
}

describe('the Details tab', () => {
  it('warns that the name is the till’s own when it has no public one (D75)', () => {
    setup(sheetData({ nameFromTill: true }))
    expect(screen.getByTestId('name-from-till-notice').textContent).toContain(
      'Menu name missing in',
    )
  })

  it('has no such warning for a name that is public or typed here', () => {
    setup(sheetData({ nameFromTill: false }))
    expect(screen.queryByTestId('name-from-till-notice')).toBeNull()
  })

  it('shows one row for every Item field, grouped under dividers, in template order', () => {
    setup()
    const keys = [...document.querySelectorAll('[data-testid="field-row"]')].map((el) =>
      el.getAttribute('data-field-key'),
    )
    expect(keys).toEqual(ITEM_GROUPS.flatMap((group) => group.keys))
    expect(keys).toHaveLength(15)
    for (const name of [
      'Content',
      'Price and portion',
      'Attributes',
      'Ordering and availability',
      'Internal',
    ]) {
      expect(screen.getByText(name)).toBeTruthy()
    }
  })

  it('shows the price of a linked item locked: a badge and "Change this in barsy", no edit button', () => {
    setup(
      sheetData({
        fields: {
          price: {
            value: { amount_minor: 1250, currency: 'EUR' },
            provenance: 'locked',
            layer: 'till',
            access: { kind: 'readonly', reason: 'locked_to_till' },
          },
        },
      }),
    )
    const price = row('price')
    expect(within(price).getByText('Locked')).toBeTruthy()
    expect(within(price).getByTestId('read-only-note').textContent).toBe('Change this in barsy.')
    expect(within(price).queryByRole('button', { name: /edit price/i })).toBeNull()
    expect(within(price).getByText(/12\.50/)).toBeTruthy()
  })

  it('says it in Bulgarian too', () => {
    setup(
      sheetData({
        fields: {
          price: {
            value: { amount_minor: 1250, currency: 'EUR' },
            provenance: 'locked',
            access: { kind: 'readonly', reason: 'locked_to_till' },
          },
        },
      }),
      {},
      'bg',
    )
    expect(within(row('price')).getByText('Заключено')).toBeTruthy()
    expect(within(row('price')).getByTestId('read-only-note').textContent).toBe(
      'Променете това в barsy.',
    )
  })

  it('shows the provenance badge of each value', () => {
    setup(
      sheetData({
        fields: {
          name: { value: { bg_BG: 'Негрони' }, provenance: 'till', layer: 'till' },
          description: { value: { bg_BG: 'Горчив' }, provenance: 'owned', layer: 'manual' },
          portion: {
            value: { value: 80, unit: 'ml' },
            provenance: 'overridden',
            layer: 'override',
          },
        },
      }),
    )
    expect(within(row('name')).getByText('From barsy')).toBeTruthy()
    expect(within(row('description')).getByText('Owned here')).toBeTruthy()
    expect(within(row('portion')).getByText('Overridden')).toBeTruthy()
    expect(within(row('abv')).queryByText(/barsy|Owned|Overridden/)).toBeNull()
  })

  it('sends a member (RR-70) to no control they lack: no Structure switch, no rename, no choice', () => {
    setup(
      sheetData({
        nameFromTill: true,
        fields: {
          visible: {
            value: true,
            provenance: 'till',
            access: { kind: 'readonly', reason: 'composer_toggle' },
          },
          abv: { value: 30, provenance: 'overridden', conflict: true, canRevert: true },
        },
      }),
      { readOnly: true },
    )
    expect(within(row('visible')).queryByTestId('read-only-note')).toBeNull()
    expect(within(row('abv')).getByText(/An owner or admin chooses the right value/)).toBeTruthy()
    const notice = screen.getByTestId('name-from-till-notice')
    expect(notice.textContent).toContain('An owner or admin can fill in the public name')
    expect(notice.textContent).not.toContain('type a name here')
  })

  it('shows the availability value with no pencil and no note: its editor is not built', () => {
    setup(
      sheetData({
        fields: {
          availability: {
            value: { timezone: 'Europe/Sofia', rules: [] },
            provenance: 'owned',
            access: { kind: 'display' },
          },
        },
      }),
    )
    const availability = within(row('availability'))
    expect(availability.getByText('Always available')).toBeTruthy()
    expect(availability.queryByRole('button', { name: /^(edit|set) /i })).toBeNull()
    expect(availability.queryByTestId('read-only-note')).toBeNull()
  })

  it('shows read-only reasons for the flags and sends the image to the Media tab', async () => {
    const { onOpenMedia } = setup(
      sheetData({
        fields: {
          visible: {
            value: true,
            provenance: 'till',
            access: { kind: 'readonly', reason: 'composer_toggle' },
          },
          for_sale: {
            value: true,
            provenance: 'till',
            access: { kind: 'readonly', reason: 'sold_out_control' },
          },
          image: { access: { kind: 'media' } },
        },
      }),
    )
    expect(within(row('visible')).getByTestId('read-only-note').textContent).toMatch(/Structure/)
    expect(within(row('for_sale')).getByTestId('read-only-note').textContent).toMatch(
      /sold out tonight/i,
    )
    expect(within(row('visible')).queryByRole('button', { name: /edit/i })).toBeNull()
    await userEvent.click(within(row('image')).getByRole('button', { name: /^(edit|set) image/i }))
    expect(onOpenMedia).toHaveBeenCalledTimes(1)
  })

  it('points "For sale" at no button when the sale card has none (off sale in the POS, S3)', () => {
    // A POS venue is markable since D147; an item the POS itself has off sale is not, because
    // rule 5 forbids putting it back — that is the state with no button on the card.
    setup(
      sheetData({
        sale: { soldOutTonight: false, offSale: 'till', canMark: true },
        fields: {
          for_sale: {
            value: true,
            provenance: 'till',
            access: { kind: 'readonly', reason: 'sold_out_control' },
          },
        },
      }),
    )
    expect(within(row('for_sale')).queryByTestId('read-only-note')).toBeNull()
    expect(screen.queryByTestId('sale-mark')).toBeNull()
    expect(screen.getByTestId('sale-note').textContent).toContain('barsy')
  })

  it('shows Yes for an item’s flags that nothing set, not "No value" (hand-made item, S16)', () => {
    setup(
      sheetData({
        fields: {
          visible: { value: null, access: { kind: 'readonly', reason: 'composer_toggle' } },
          for_sale: { value: null, access: { kind: 'readonly', reason: 'sold_out_control' } },
        },
      }),
    )
    for (const key of ['visible', 'for_sale']) {
      expect(row(key).textContent).toContain('Yes')
      expect(row(key).textContent).not.toContain('No value')
    }
  })

  it('explains a field in plain words, never by its key (S10)', async () => {
    setup()
    await userEvent.click(within(row('name')).getByTestId('field-help'))
    const help = await screen.findByTestId('field-help-text')
    expect(help.textContent).toBe('The name guests see on the menu, in each language.')
    expect(document.body.textContent).not.toContain('Field key')
  })

  it("an overridden value shows barsy's value beside it and Revert", async () => {
    const { onRevert } = setup(
      sheetData({
        fields: {
          allergens: {
            value: ['gluten', 'milk'],
            provenance: 'overridden',
            layer: 'override',
            canRevert: true,
            tillValue: ['gluten'],
          },
        },
      }),
    )
    const allergens = row('allergens')
    expect(within(within(allergens).getByTestId('till-value')).getByText('Gluten')).toBeTruthy()
    await userEvent.click(within(allergens).getByRole('button', { name: /revert allergens/i }))
    expect(onRevert).toHaveBeenCalledWith('allergens')
  })

  it('a stale override offers "Keep mine" and "Take barsy\'s"', async () => {
    const { onKeep, onRevert } = setup(
      sheetData({
        fields: {
          portion: {
            value: { value: 90, unit: 'ml' },
            provenance: 'stale',
            layer: 'override',
            canRevert: true,
            canKeep: true,
            tillValue: { value: 100, unit: 'ml' },
          },
        },
      }),
    )
    const portion = row('portion')
    expect(within(portion).getByText('Stale')).toBeTruthy()
    expect(within(portion).getByText(/barsy changed this after you replaced it/i)).toBeTruthy()
    await userEvent.click(within(portion).getByRole('button', { name: /keep my value/i }))
    expect(onKeep).toHaveBeenCalledWith('portion')
    await userEvent.click(within(portion).getByRole('button', { name: /take barsy's value/i }))
    expect(onRevert).toHaveBeenCalledWith('portion')
  })

  describe('a text, language by language (#1381)', () => {
    /** Ours in two languages barsy has texts of its own in, one of them never decided. */
    const name: Partial<SheetField> = {
      value: { bg_BG: 'Негрони', en_US: 'House Negroni', de_DE: 'Haus-Negroni' },
      provenance: 'stale',
      layer: 'till',
      canRevert: true,
      canKeep: true,
      tillValue: { bg_BG: 'Негрони', en_US: 'Negroni', de_DE: 'Negroni 80' },
      overTill: [
        { locale: 'en_US', tillText: 'Negroni', stale: false, canKeep: true },
        { locale: 'de_DE', tillText: 'Negroni 80', stale: true, canKeep: true },
      ],
    }
    const box = (locale: string) => {
      const found = row('name').querySelector<HTMLElement>(
        `[data-testid="text-over-till"][data-locale="${locale}"]`,
      )
      if (!found) throw new Error(`no choice for ${locale}`)
      return within(found)
    }

    it("shows barsy's text of each language ours covers, and only of those", () => {
      setup(sheetData({ fields: { name } }))
      expect(within(row('name')).getAllByTestId('text-over-till')).toHaveLength(2)
      expect(box('de_DE').getByText('German')).toBeTruthy()
      expect(box('de_DE').getByText(/barsy changed this after you replaced it/i)).toBeTruthy()
      expect(box('de_DE').getByTestId('till-value').textContent).toContain('Negroni 80')
      expect(box('de_DE').getByTestId('till-value').textContent).not.toContain('Негрони')
      expect(box('en_US').getByText('English')).toBeTruthy()
      expect(box('en_US').getByText("barsy's value:")).toBeTruthy()
      expect(box('en_US').queryByText(/barsy changed this/i)).toBeNull()
    })

    it('keeps ours for that language alone', async () => {
      const { onKeep, onRevert } = setup(sheetData({ fields: { name } }))
      expect(box('en_US').queryByRole('button', { name: /keep my value/i })).toBeNull()
      await userEvent.click(
        box('de_DE').getByRole('button', { name: 'Keep my value for Name (German)' }),
      )
      expect(onKeep).toHaveBeenCalledExactlyOnceWith('name', 'de_DE')
      expect(onRevert).not.toHaveBeenCalled()
    })

    it("takes barsy's text for that language alone, marked or not", async () => {
      const { onKeep, onRevert } = setup(sheetData({ fields: { name } }))
      await userEvent.click(
        box('de_DE').getByRole('button', { name: "Take barsy's value for Name (German)" }),
      )
      expect(onRevert).toHaveBeenLastCalledWith('name', 'de_DE')
      await userEvent.click(
        box('en_US').getByRole('button', { name: "Revert Name (English) to barsy's value" }),
      )
      expect(onRevert).toHaveBeenLastCalledWith('name', 'en_US')
      expect(onRevert).toHaveBeenCalledTimes(2)
      expect(onKeep).not.toHaveBeenCalled()
    })

    it('shows no text, and offers no "Keep mine", once barsy holds none to keep ours over', () => {
      setup(
        sheetData({
          fields: {
            name: {
              ...name,
              canKeep: false,
              overTill: [{ locale: 'de_DE', tillText: null, stale: true, canKeep: false }],
            },
          },
        }),
      )
      expect(box('de_DE').queryByTestId('till-value')).toBeNull()
      expect(box('de_DE').queryByRole('button', { name: /keep my value/i })).toBeNull()
      expect(box('de_DE').getByRole('button', { name: /take barsy's value/i })).toBeTruthy()
    })

    it('shows a member (RR-70) both texts and no button', () => {
      setup(sheetData({ fields: { name } }), { readOnly: true })
      expect(box('de_DE').getByTestId('till-value').textContent).toContain('Negroni 80')
      expect(box('de_DE').queryAllByRole('button')).toEqual([])
    })
  })

  it("lists the resolver's findings at the top, blocking ones first", () => {
    setup(
      sheetData({
        issues: [
          { code: 'V7', severity: 'warning', fieldKey: 'name', locale: 'en_US' },
          { code: 'V6', severity: 'block_node', fieldKey: 'price' },
          { code: 'SOMETHING_NEW', severity: 'warning' },
        ],
      }),
    )
    const items = within(screen.getByTestId('item-sheet-issues')).getAllByRole('listitem')
    expect(items[0]?.textContent).toMatch(/There is no price/)
    expect(items[0]?.getAttribute('data-severity')).toBe('block_node')
    expect(items[1]?.textContent).toBe('Name has no text in English.')
    expect(items[2]?.textContent).toBe('Finding SOMETHING_NEW.')
  })

  it('says where a name is missing: in the main language, or in every one (D218)', () => {
    setup(
      sheetData({
        issues: [
          { code: 'V3', severity: 'block_node', fieldKey: 'name' },
          { code: 'V7', severity: 'warning', fieldKey: 'name', locale: 'bg_BG' },
          { code: 'V7', severity: 'warning', fieldKey: 'description', locale: 'bg_BG' },
        ],
      }),
    )
    const lines = within(screen.getByTestId('item-sheet-issues')).getAllByRole('listitem')
    expect(lines[0]?.textContent).toContain(
      'There is no name in any language, so it stays off the guest menu.',
    )
    expect(lines[1]?.textContent).toBe(
      'There is no name in Bulgarian. Guests see the name in another language.',
    )
    expect(lines[2]?.textContent).toBe('Description has no text in Bulgarian.')
  })

  it('shows no findings block when there are none', () => {
    setup()
    expect(screen.queryByTestId('item-sheet-issues')).toBeNull()
  })

  it('folds a long list of findings behind "Show more"', async () => {
    setup(
      sheetData({
        issues: ['V3', 'V4', 'V6', 'unplaced_item', 'link_missing', 'price_not_venue_scoped'].map(
          (code) => ({ code, severity: 'warning' as const }),
        ),
      }),
    )
    const block = screen.getByTestId('item-sheet-issues')
    expect(within(block).getAllByRole('listitem')).toHaveLength(4)
    await userEvent.click(within(block).getByRole('button', { name: 'Show 2 more' }))
    expect(within(block).getAllByRole('listitem')).toHaveLength(6)
    await userEvent.click(within(block).getByRole('button', { name: 'Show fewer' }))
    expect(within(block).getAllByRole('listitem')).toHaveLength(4)
  })

  it('edits a field in the editor and hands the saved value up; the editor closes on success', async () => {
    const { onSave } = setup(
      sheetData({
        fields: { abv: { value: 24, provenance: 'owned', layer: 'manual' } },
      }),
    )
    await userEvent.click(within(row('abv')).getByRole('button', { name: /edit abv/i }))
    const input = await screen.findByRole('textbox', { name: 'ABV' })
    await userEvent.clear(input)
    await userEvent.type(input, '30')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('abv', 30))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull())
  })

  it('keeps the editor open when the save fails', async () => {
    const onSave = vi.fn(async () => false)
    setup(sheetData({ fields: { abv: { value: 24, provenance: 'owned' } } }), { onSave })
    await userEvent.click(within(row('abv')).getByRole('button', { name: /edit abv/i }))
    await userEvent.click(await screen.findByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSave).toHaveBeenCalled())
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
  })

  it('clearing a value hands up null', async () => {
    const { onSave } = setup(sheetData({ fields: { abv: { value: 24, provenance: 'owned' } } }))
    await userEvent.click(within(row('abv')).getByRole('button', { name: /edit abv/i }))
    await userEvent.click(await screen.findByRole('button', { name: 'Clear value' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('abv', null))
  })

  it('does not say the save is local: the editor describes the real save', async () => {
    setup(sheetData({ fields: { abv: { value: 24, provenance: 'owned' } } }))
    await userEvent.click(within(row('abv')).getByRole('button', { name: /edit abv/i }))
    expect(await screen.findByText(/saved to the menu at once/i)).toBeTruthy()
    expect(screen.queryByText(/local for now/i)).toBeNull()
  })

  it("names a mixed-language value's sources one language at a time", () => {
    setup(
      sheetData({
        fields: {
          name: {
            value: { bg_BG: 'Негрони', en_US: 'Negroni' },
            provenance: 'till',
            localeProvenance: { bg_BG: 'till', en_US: 'owned' },
          },
        },
      }),
    )
    const list = within(row('name')).getByTestId('locale-provenance')
    expect(within(list).getByText('From barsy')).toBeTruthy()
    expect(within(list).getByText('Owned here')).toBeTruthy()
  })
  describe('the payment mode row (#218)', () => {
    const venue = (extra: Parameters<typeof sheetData>[0] = {}) =>
      sheetData({ payFirstDefault: 'on_bill', ...extra })

    it('is three radio cards, the venue’s default beside “Same as the venue”, in place of the generic editor', () => {
      setup(venue())
      const mode = row('payment_mode')
      expect(within(mode).getByTestId('payment-mode-same').closest('label')?.textContent).toBe(
        'Same as the venue (On the bill)',
      )
      expect(within(mode).getByTestId('payment-mode-pay_first')).toBeTruthy()
      expect(within(mode).getByTestId('payment-mode-on_bill')).toBeTruthy()
      expect((within(mode).getByTestId('payment-mode-same') as HTMLInputElement).checked).toBe(true)
      expect(within(mode).queryByRole('button')).toBeNull()
    })

    it('picks the card of the saved mode', () => {
      setup(venue({ fields: { payment_mode: { value: 'pay_first', provenance: 'owned' } } }))
      const mode = row('payment_mode')
      expect((within(mode).getByTestId('payment-mode-pay_first') as HTMLInputElement).checked).toBe(
        true,
      )
    })

    it('saves the tap at once; “Same as the venue” hands up null', async () => {
      const handlers = setup(
        venue({ fields: { payment_mode: { value: 'pay_first', provenance: 'owned' } } }),
      )
      const mode = row('payment_mode')
      await userEvent.click(within(mode).getByTestId('payment-mode-on_bill'))
      expect(handlers.onPaymentMode).toHaveBeenLastCalledWith('on_bill')
      expect((within(mode).getByTestId('payment-mode-on_bill') as HTMLInputElement).checked).toBe(
        true,
      )
      await userEvent.click(within(mode).getByTestId('payment-mode-same'))
      expect(handlers.onPaymentMode).toHaveBeenLastCalledWith(null)
    })

    it('goes back to the saved card when the save is refused', async () => {
      const onPaymentMode = vi.fn(async () => false)
      setup(venue(), { onPaymentMode })
      const mode = row('payment_mode')
      await userEvent.click(within(mode).getByTestId('payment-mode-pay_first'))
      await waitFor(() =>
        expect((within(mode).getByTestId('payment-mode-same') as HTMLInputElement).checked).toBe(
          true,
        ),
      )
      expect((within(mode).getByTestId('payment-mode-pay_first') as HTMLInputElement).checked).toBe(
        false,
      )
    })

    it('keeps the generic row where pay first can’t take effect', () => {
      setup(sheetData({ payFirstDefault: null }))
      expect(within(row('payment_mode')).queryByTestId('payment-mode-same')).toBeNull()
    })

    it('words the venue’s default in lower case in Bulgarian', () => {
      setup(venue(), {}, 'bg')
      expect(
        within(row('payment_mode')).getByTestId('payment-mode-same').closest('label')?.textContent,
      ).toBe('Като на заведението (по сметката)')
    })
  })
})
