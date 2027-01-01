// @vitest-environment jsdom
// The venue's attributes on the item's panel (#1447): one text each, in the language the panel
// shows, and what guests of another language don't see of it.
import { type Attribute, type AttributeKey, attributeField, type Locale } from '@restro/core'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'

import type { MenuKey } from '@/lib/held'
import * as actions from '@/server/item-sheet/actions'
import type { ItemSheetData, SaveItemInput, SheetField } from '@/server/item-sheet/types'
import { renderWithIntl } from '@/test-utils'

import { FieldMayContext, fieldMayOf } from './field-may'
import { ItemSheet } from './item-sheet'
import { sheetData, sheetField } from './item-sheet-test-data'

vi.mock('@/server/item-sheet/actions', () => ({
  loadItemSheetAction: vi.fn(),
  loadItemHistoryAction: vi.fn(),
  saveItemAction: vi.fn(),
  undoItemSaveAction: vi.fn(),
}))
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }),
}))

const A = vi.mocked(actions)
const key = (letter: string) => `attr_${letter.repeat(24)}` as AttributeKey
const attribute = (letter: string, label: Attribute['label'], guestsSee = true): Attribute => ({
  key: key(letter),
  venueId: 'vn_0123456789ABCDEFGHIJKL' as Attribute['venueId'],
  label,
  guestsSee,
  sortKey: letter,
})
const COUNTRY = attribute('a', { bg_BG: 'Държава', en_US: 'Country' })
const GRAPE = attribute('b', { bg_BG: 'Сорт' })
const SUPPLIER = attribute('c', { bg_BG: 'Доставчик' }, false)

type Text = Partial<Record<Locale, string>>

/** An item at a venue with these attributes, and its text under each. */
function itemWith(...held: readonly [Attribute, Text?][]): ItemSheetData {
  const shown: readonly Locale[] = ['bg_BG', 'en_US']
  return sheetData({
    attributes: held.map(([{ key, label, guestsSee }]) => ({
      key,
      guestsSee,
      unnamedIn: guestsSee ? shown.filter((locale) => label[locale] === undefined) : [],
    })),
    attributeFields: held.map(
      ([one, text]): SheetField => ({
        ...sheetField('description'),
        key: one.key,
        definition: attributeField(one),
        value: text ?? null,
        provenance: text ? 'owned' : 'none',
      }),
    ),
    translations: held.map(([one, text]) => ({
      fieldKey: one.key,
      definition: attributeField(one),
      cells: Object.fromEntries(
        shown.map((locale) => [
          locale,
          {
            text: text?.[locale] ?? null,
            provenance: text?.[locale] ? 'owned' : 'none',
            ourText: text?.[locale] ?? null,
            editable: true,
            missing: one.guestsSee && !text?.[locale],
            review: false,
          },
        ]),
      ),
    })) as ItemSheetData['translations'],
  })
}

async function open(data: ItemSheetData, held?: readonly MenuKey[]) {
  A.loadItemSheetAction.mockResolvedValue(data)
  const sheet = <ItemSheet itemId={data.itemId} venueId={data.venueId} />
  renderWithIntl(
    held ? (
      <FieldMayContext value={fieldMayOf((one) => held.includes(one), 'bg_BG')}>
        {sheet}
      </FieldMayContext>
    ) : (
      sheet
    ),
  )
  await screen.findByTestId('item-panel')
  return userEvent.setup()
}

const line = (one: Attribute) =>
  document.querySelector(`[data-panel-field="${one.key}"]`) as HTMLElement
const box = (one: Attribute) => within(line(one)).getByRole('textbox') as HTMLTextAreaElement
const gaps = (one: Attribute) =>
  within(line(one))
    .queryAllByTestId('tag-gap')
    .map((gap) => gap.textContent)
const to = (user: ReturnType<typeof userEvent.setup>, language: RegExp) =>
  user.click(within(screen.getByTestId('language-switch')).getByRole('button', { name: language }))

beforeEach(() => {
  vi.clearAllMocks()
  A.loadItemHistoryAction.mockResolvedValue({ entries: [], nextBefore: null })
})

it('are not on the panel of a venue that has none', async () => {
  await open(sheetData())
  expect(screen.queryByRole('button', { name: /^Attributes/ })).toBeNull()
  expect(screen.queryAllByTestId('attribute-value')).toEqual([])
})

it('stand open, each by its name, and one is changed and saved without opening anything', async () => {
  const data = itemWith([COUNTRY, { bg_BG: 'Италия', en_US: 'Italy' }], [GRAPE])
  const user = await open(data)
  await to(user, /Bulgarian/)
  expect(screen.getAllByTestId('attribute-value').map((one) => one.dataset.fieldKey)).toEqual([
    COUNTRY.key,
    GRAPE.key,
  ])
  expect(box(COUNTRY).value).toBe('Италия')
  expect(box(COUNTRY).maxLength).toBe(200)
  await user.clear(box(COUNTRY))
  // Guests read it in one line, so Enter makes a space.
  await user.type(box(COUNTRY), 'Северна{Enter}Испания')
  A.saveItemAction.mockResolvedValue({ ok: true, data })
  await user.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(A.saveItemAction).toHaveBeenCalledTimes(1))
  const sent = A.saveItemAction.mock.calls[0]?.[0] as { input: SaveItemInput } | undefined
  expect(sent?.input.edits).toEqual([
    { kind: 'text', fieldKey: COUNTRY.key, locale: 'bg_BG', text: 'Северна Испания' },
  ])
})

it('say which guests miss the text, and which miss the attribute', async () => {
  const user = await open(
    itemWith(
      [COUNTRY, { bg_BG: 'Италия' }],
      [GRAPE, { bg_BG: 'Мерло' }],
      [SUPPLIER, { bg_BG: 'А' }],
    ),
  )
  expect(gaps(COUNTRY)).toEqual(['Not translated into English'])
  expect(gaps(GRAPE)).toEqual([
    'Not translated into English',
    "Guests who read in English don't see this attribute.",
  ])
  // Only staff read it: no guest misses anything.
  expect(gaps(SUPPLIER)).toEqual([])
  expect(line(SUPPLIER).textContent).toContain('Only staff see it')

  // The line follows what is typed: the translation ends it.
  await to(user, /English/)
  await user.type(box(COUNTRY), 'Italy')
  expect(gaps(COUNTRY)).toEqual([])
})

it('lack nothing on an item that says nothing under them', async () => {
  await open(itemWith([COUNTRY], [GRAPE]))
  expect(gaps(COUNTRY)).toEqual([])
  expect(gaps(GRAPE)).toEqual([])
})

it('open to whoever may write an item’s text in that language', async () => {
  const data = itemWith([COUNTRY, { bg_BG: 'Италия', en_US: 'Italy' }])
  const user = await open(data, ['menu.see', 'menu.item_translate'])
  await to(user, /Bulgarian/)
  expect(box(COUNTRY).readOnly).toBe(true)
  await to(user, /English/)
  expect(box(COUNTRY).readOnly).toBe(false)
})
