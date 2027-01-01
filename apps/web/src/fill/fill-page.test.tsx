// @vitest-environment jsdom
// The states of "Fill in from a file" (D208, #1223), with the server's actions stood in: what the
// page shows, what it sends and what it never sends.
import { PERMISSION_KEYS } from '@restro/core'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { FillAnswer } from '@/server/fill/plan'
import { parsePortion, portionText } from '@/server/fill/portion'
import { renderWithIntl } from '@/test-utils'

import { text, workbook } from './excel-test-data'
import { FillPage, type FillPageProps } from './fill-page'
import { readFillList } from './read'
import {
  FILL_LIMITS,
  type FillAttribute,
  type FillList,
  type FillListItem,
  type FillRow,
} from './rows'

const actions = vi.hoisted(() => ({
  loadFillListAction: vi.fn(),
  previewFillAction: vi.fn(),
  startFillRunAction: vi.fn(),
  saveFillRowsAction: vi.fn(),
  finishFillRunAction: vi.fn(),
  listFillRunsAction: vi.fn(),
  undoFillRunAction: vi.fn(),
  storedFillPicturesAction: vi.fn(),
}))
vi.mock('@/server/fill/actions', () => actions)
const toast = vi.hoisted(() => vi.fn())
// jsdom has no workers: the writer runs here instead.
vi.mock('./excel-file', async () => {
  const { writeFillExcel } = await import('./write-excel')
  return { excelFile: writeFillExcel }
})

vi.mock('sonner', () => ({ toast }))
// The real reader, which one test makes fail as when its Excel part does not load.
vi.mock('./read', async (original) => {
  const real = await original<typeof import('./read')>()
  return { ...real, readFillList: vi.fn(real.readFillList) }
})
/** The cells of options whose heading was drawn, each time it was. */
const drawn = vi.hoisted((): string[] => [])
vi.mock('./field-name', async (original) => {
  const real = await original<typeof import('./field-name')>()
  const useFieldName: typeof real.useFieldName = (...of) => {
    const name = real.useFieldName(...of)
    return (key, ...rest) => {
      if (key.startsWith('options.')) drawn.push(key)
      return name(key, ...rest)
    }
  }
  return { ...real, useFieldName }
})
const upload = vi.hoisted(() => vi.fn())
vi.mock('@/composer/item-sheet-upload', async (original) => ({
  ...(await original<typeof import('@/composer/item-sheet-upload')>()),
  uploadImage: upload,
}))

const item = (code: string, name: string, extra: Partial<FillListItem> = {}): FillListItem => ({
  code,
  name,
  names: [name],
  sections: [],
  picture_now: false,
  ...extra,
})

const LEMONADE = item('nd_lemonade', 'Lemonade', {
  price: '5,00 €',
  'description.en_US': 'Old text',
})
const SOUP = item('nd_soup', 'Soup')
const CAKE = item('nd_cake', 'Cake')
const list = (items = [LEMONADE, SOUP, CAKE]): FillList => ({
  languages: ['en_US', 'bg_BG'],
  items,
  sections: [
    { code: 'nd_drinks', section: 'Drinks', names: ['Drinks', 'Напитки'] },
    { code: 'nd_kitchen', section: 'Kitchen', names: ['Kitchen'] },
  ],
  tags: [],
  attributes: [],
})

/** The keys attributes get when they are made. */
const MADE = ['a', 'b'].map((one) => `attr_${one.repeat(24)}` as const)

/** Everything a file can fill in. */
const HELD = PERMISSION_KEYS.filter((key) => key.startsWith('menu.'))

/** The preview's answers as the server gives them: what each cell would do. */
function previewOf(current: FillList) {
  return async ({ rows }: { rows: { itemId: string; cells: FillRow; asset?: string }[] }) => ({
    ok: true,
    rows: rows.map(({ itemId, cells, asset }) => {
      const section = current.sections.find((one) => one.code === itemId)
      const found =
        current.items.find((one) => one.code === itemId) ??
        (section && item(section.code, section.section ?? ''))
      if (!found) return { kind: 'left_out', reason: 'not_on_menu' }
      const answers = Object.entries(cells).map(([cell, text]): FillAnswer => {
        if (cell === 'picture') {
          if (!asset) return { cell, answer: 'unusable', reason: 'picture_missing' }
          const answer = found.picture_now ? 'replaces' : 'new'
          return {
            cell,
            answer,
            now: null,
            after: asset === 'pending' ? null : asset,
          } as FillAnswer
        }
        const now = (found as unknown as Record<string, string | undefined>)[cell] ?? ''
        const portion = cell === 'portion' ? parsePortion(text as string) : undefined
        if (portion === null)
          return { cell: 'portion', answer: 'unusable', reason: 'not_a_portion' }
        const after = portion ? portionText(portion) : (text as string)
        const answer = now === after ? 'same' : now === '' ? 'new' : 'replaces'
        return { cell, answer, now, after } as FillAnswer
      })
      const none = { manual: null, override: null, till: null }
      const attributes = Object.keys(cells).filter((cell) => cell.startsWith('attr_'))
      return {
        kind: 'chosen',
        itemId,
        item: { name: found.name },
        cells: answers,
        loaded: {
          ...{ description: none, portion: none, image: none },
          ...Object.fromEntries(attributes.map((cell) => [cell.split('.')[0], none])),
        },
      }
    }),
  })
}

const saved = async ({ rows }: { rows: { itemId: string; cells?: object }[] }) => ({
  ok: true,
  rows: rows.map(({ itemId, cells = {} }) => ({
    kind: 'saved',
    itemId,
    written: Object.keys(cells),
  })),
})

const PROPS: FillPageProps = {
  venueId: 'vn_1',
  menuId: 'mn_1',
  venueSlug: 'club',
  timeZone: 'Europe/Sofia',
  serviceDayEndsAt: '07:00',
  source: '',
  publishesItself: false,
  names: {},
  studioHref: '/venues/vn_1/studio',
  held: HELD,
}

let current = list()
const use = (items: FillListItem[]) => {
  current = list(items)
}

beforeEach(() => {
  vi.clearAllMocks()
  current = list()
  actions.loadFillListAction.mockImplementation(async () => ({ ok: true, list: current }))
  actions.previewFillAction.mockImplementation((input) => previewOf(current)(input))
  actions.startFillRunAction.mockImplementation(async ({ attributes = [] }) => ({
    ok: true,
    runId: 'jb_1',
    attributes: (attributes as FillAttribute[]).map(({ key }, at) => ({
      asked: key,
      key: MADE[at],
      made: true,
    })),
  }))
  actions.saveFillRowsAction.mockImplementation(saved)
  actions.finishFillRunAction.mockResolvedValue({ ok: true })
  actions.listFillRunsAction.mockResolvedValue({ ok: true, runs: [] })
  actions.undoFillRunAction.mockResolvedValue({
    ok: true,
    restored: 1,
    restoredSections: 0,
    left: [],
    emptied: [],
    next: null,
  })
  store = new Map()
  actions.storedFillPicturesAction.mockImplementation(async ({ checksums }) => ({
    ok: true,
    stored: (checksums as string[]).flatMap((checksum) => {
      const found = store.get(checksum)
      return found ? [{ checksum, ...found }] : []
    }),
  }))
  upload.mockImplementation(keeps(true))
})

/** What the server holds, by checksum. Each test has its own: an upload may end after its test. */
let store = new Map<string, { assetId: string; ready: boolean }>()

async function checksumOf(file: File) {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(await file.arrayBuffer()))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** An upload that this test's server keeps. */
function keeps(ready: boolean) {
  const held = store
  return async (file: File) => {
    const assetId = `as_${file.name}`
    held.set(await checksumOf(file), { assetId, ready })
    return { ok: true, assetId }
  }
}

/** A made-up picture: its bytes are its name. */
const picture = (name: string, bytes = name) => new File([bytes], name, { type: 'image/png' })

async function give(user: ReturnType<typeof userEvent.setup>, files: File[]) {
  await user.upload(screen.getByTestId('fill-input'), files)
}

async function openPictures(files: File[]) {
  const user = userEvent.setup()
  renderWithIntl(<FillPage {...PROPS} />)
  await give(user, files)
  await screen.findByTestId('fill-pictures')
  return user
}

const written = () =>
  actions.saveFillRowsAction.mock.calls.flatMap((call) => call[0].rows as { itemId: string }[])

const csv = (lines: string[], name = 'list.csv') =>
  new File([lines.join('\n')], name, { type: 'text/csv' })

const STANDARD = [
  'Drink,About it,Portion',
  'Lemonade,New text,330 ml',
  'Houseplant,Warm,250 ml',
  'Cake,Sweet,1 slice',
]

const button = (name: string | RegExp) => screen.getByRole('button', { name })
const bar = () => within(screen.getByTestId('fill-bar'))

async function open(lines = STANDARD, props: Partial<FillPageProps> = {}) {
  const user = userEvent.setup()
  renderWithIntl(<FillPage {...PROPS} {...props} />)
  await user.upload(screen.getByTestId('fill-input'), csv(lines))
  await screen.findByTestId('fill-rows')
  return user
}

async function choose(user: ReturnType<typeof userEvent.setup>, control: RegExp, option: string) {
  await user.click(screen.getByRole('combobox', { name: control }))
  await user.click(await screen.findByRole('option', { name: option }))
}

async function pickItem(user: ReturnType<typeof userEvent.setup>, row: RegExp, name: RegExp) {
  await user.click(button(row))
  await user.click(await screen.findByRole('option', { name }))
}

async function toStep3(user: ReturnType<typeof userEvent.setup>) {
  await user.click(button('Choose the items'))
  await screen.findByTestId('fill-choose')
  await waitFor(() => expect(screen.queryByText('Checking what changes…')).toBeNull())
}

describe('step 1', () => {
  it('has no steps 2 and 3 before there is a list', () => {
    renderWithIntl(<FillPage {...PROPS} />)
    expect(button('2. What is what')).toHaveProperty('disabled', true)
    expect(button('3. Which items')).toHaveProperty('disabled', true)
    expect(screen.getByText('Drop the list and the pictures here')).toBeTruthy()
    expect(screen.queryByTestId('unsaved')).toBeNull()
  })

  it('says it is reading, and marks the draft unsaved once the list is there', async () => {
    let answer: (value: unknown) => void = () => undefined
    actions.loadFillListAction.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const user = userEvent.setup()
    renderWithIntl(<FillPage {...PROPS} />)
    await user.upload(screen.getByTestId('fill-input'), csv(STANDARD))
    expect(await screen.findByText('Reading the files…')).toBeTruthy()
    answer({ ok: true, list: current })
    expect(await screen.findByTestId('unsaved')).toBeTruthy()
    expect(document.activeElement?.textContent).toBe('2. What is what')
  })

  it.each([
    ['no headings', new File([''], 'a.csv'), /Restro can't find the headings/],
    ['unreadable', new File(['PK\u0003\u0004\0'], 'a.xlsx'), /The list can't be read/],
    ['too big', new File(['a'.repeat(5 * 1024 * 1024 + 1)], 'a.csv'), /The list is too big/],
    [
      'too many columns',
      new File(
        [`name${';c'.repeat(FILL_LIMITS.columns)}\na${';b'.repeat(FILL_LIMITS.columns)}`],
        'a.csv',
      ),
      new RegExp(`The list has more than ${FILL_LIMITS.columns} columns\\. Remove the ones`),
    ],
  ])('refuses the whole file: %s', async (_, file, message) => {
    const user = userEvent.setup()
    renderWithIntl(<FillPage {...PROPS} />)
    await user.upload(screen.getByTestId('fill-input'), file)
    expect((await screen.findByRole('alert')).textContent).toMatch(message)
    expect(button('2. What is what')).toHaveProperty('disabled', true)
    expect(actions.loadFillListAction).not.toHaveBeenCalled()
  })

  it('takes a dropped file, and can fetch the menu again when that failed', async () => {
    actions.loadFillListAction.mockRejectedValueOnce(new Error('offline'))
    const user = userEvent.setup()
    renderWithIntl(<FillPage {...PROPS} />)
    fireEvent.drop(screen.getByTestId('fill-drop'), {
      dataTransfer: { files: [csv(STANDARD)] },
    })
    expect((await screen.findByRole('alert')).textContent).toMatch(/couldn't check the files/)
    await user.click(button('Try again'))
    expect(await screen.findByTestId('fill-rows')).toBeTruthy()
  })

  it('does not blame the file when the reader did not load, and reads it again', async () => {
    vi.mocked(readFillList).mockRejectedValueOnce(new Error('offline'))
    const user = userEvent.setup()
    renderWithIntl(<FillPage {...PROPS} />)
    await user.upload(screen.getByTestId('fill-input'), csv(STANDARD))
    expect((await screen.findByRole('alert')).textContent).toMatch(/couldn't check the files/)
    expect(actions.loadFillListAction).not.toHaveBeenCalled()
    await user.click(button('Try again'))
    expect(await screen.findByTestId('fill-rows')).toBeTruthy()
  })

  it("gives the menu as a file named after the venue's day", async () => {
    const names: string[] = []
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download)
    })
    URL.createObjectURL = vi.fn(() => 'blob:list')
    URL.revokeObjectURL = vi.fn()
    const user = userEvent.setup()
    renderWithIntl(<FillPage {...PROPS} />)
    await user.click(button('Download for Excel'))
    await waitFor(() => expect(names).toHaveLength(1))
    await user.click(button('Download as CSV'))
    await user.click(button('Download for an AI (JSON)'))
    await waitFor(() => expect(names).toHaveLength(3))
    expect(names[0]).toMatch(/^restro-menu-club-\d{4}-\d{2}-\d{2}\.xlsx$/)
    expect(names[1]).toMatch(/\.csv$/)
    expect(names[2]).toMatch(/\.json$/)
    click.mockRestore()
  })

  it('says when a download of the menu fails', async () => {
    actions.loadFillListAction.mockResolvedValueOnce({ ok: false, error: 'failed' })
    const user = userEvent.setup()
    renderWithIntl(<FillPage {...PROPS} />)
    await user.click(button('Download as CSV'))
    expect((await screen.findByRole('alert')).textContent).toMatch(/wasn't downloaded/)
  })

  it('says it is getting the Excel file ready, and offers to try again when it could not', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    URL.createObjectURL = vi.fn(() => 'blob:list')
    URL.revokeObjectURL = vi.fn()
    let answer: (value: unknown) => void = () => {}
    actions.loadFillListAction.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve
      }),
    )
    const user = userEvent.setup()
    renderWithIntl(<FillPage {...PROPS} />)
    await user.click(button('Download for Excel'))
    const busy = button('Getting the file ready…') as HTMLButtonElement
    // Held back without `disabled`, which would drop the keyboard focus.
    expect([busy.disabled, busy.getAttribute('aria-disabled')]).toEqual([false, 'true'])
    expect(document.activeElement).toBe(busy)
    await user.click(busy)
    answer({ ok: false, error: 'failed' })
    expect((await screen.findByRole('alert')).textContent).toBe(
      "The file couldn't be made. Try again, or download it as CSV.",
    )
    expect(click).not.toHaveBeenCalled()
    await user.click(button('Try again'))
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).toBeNull()
    click.mockRestore()
  })
})

describe('step 2', () => {
  it('puts what waits first, and says it stays skipped', async () => {
    await open()
    const rows = within(screen.getByTestId('fill-rows'))
    expect(rows.getByText('To choose: 1')).toBeTruthy()
    expect(rows.getAllByRole('listitem')[0]?.textContent).toContain('Houseplant')
    expect(rows.getByText("Restro didn't recognise it")).toBeTruthy()
    expect(bar().getByText('To choose: 1. Anything you leave is skipped.')).toBeTruthy()
  })

  it('swaps two items, keeps the focus, and says everything has its place', async () => {
    const user = await open()
    await pickItem(user, /^Houseplant/, /^Cake/)
    expect(toast).toHaveBeenCalledWith('The two swapped places.')
    await waitFor(() => expect(document.activeElement?.textContent).toContain('Cake'))
    // Cake's row got nothing back, so it waits.
    expect(within(screen.getByTestId('fill-rows')).getByText('To choose: 1')).toBeTruthy()
    await pickItem(user, /^Cake/, /^Soup/)
    expect(bar().getByText('Everything has its place.')).toBeTruthy()
  })

  it('searches the menu and says when no item is called that', async () => {
    const user = await open()
    await user.click(button(/^Houseplant/))
    await user.type(screen.getByRole('combobox', { name: 'Search the menu' }), 'zzz')
    expect(screen.getByText('No item is called that.')).toBeTruthy()
    await user.keyboard('{Control>}a{/Control}sou{Enter}')
    await waitFor(() => expect(button(/^Houseplant.*Soup/)).toBeTruthy())
  })

  it('opens on the item chosen now, so Enter alone changes nothing', async () => {
    const user = await open()
    await user.click(button(/^Cake/))
    await user.keyboard('{Enter}')
    await waitFor(() => expect(document.activeElement).toBe(button(/^Cake.*Cake/)))
    expect(bar().getByText(/^To choose: 1/)).toBeTruthy()
  })

  it('asks about a row it did not recognise, and not about a column', async () => {
    await open()
    const tag = (group: string) =>
      within(screen.getByTestId(group)).getByText("Restro didn't recognise it")
    expect(tag('fill-rows').className).toContain('text-warning')
    expect(tag('fill-columns').className).not.toContain('text-warning')
  })

  it('says what a column means, and the example takes its language', async () => {
    const user = await open()
    await choose(user, /About it/, 'Description, Bulgarian')
    const example = within(screen.getByTestId('fill-example'))
    expect(example.getByRole('button', { name: 'BG' }).getAttribute('aria-pressed')).toBe('true')
    expect(document.activeElement?.getAttribute('id')).toBe('fill-column-1')
  })

  it('shows 20 of a long group, then all with the focus on the first that appeared', async () => {
    const items = Array.from({ length: 30 }, (_, at) => item(`nd_${at}`, `Drink number ${at}`))
    use(items)
    const user = await open(['Name,Portion', ...items.map((one) => `${one.name},1 l`)])
    const rows = () => within(screen.getByTestId('fill-rows'))
    expect(rows().getAllByRole('listitem')).toHaveLength(20)
    await user.click(rows().getByRole('button', { name: 'Show all 30' }))
    expect(rows().getAllByRole('listitem')).toHaveLength(30)
    expect(document.activeElement?.getAttribute('id')).toBe('fill-row-20')
  })

  it('takes 2,000 rows', async () => {
    const items = Array.from({ length: 2000 }, (_, at) => item(`nd_${at}`, `Drink ${at} x`))
    use(items)
    await open(['Name,Portion', ...items.map((one) => `${one.name},1 l`)])
    expect(button('Show all 2000')).toBeTruthy()
  })

  it('shows the example of an item the file says nothing about, without a mark', async () => {
    const user = await open()
    await pickItem(user, /^Item to show/, /^Soup/)
    const card = within(screen.getByTestId('fill-example-card'))
    expect(card.getByText('No picture')).toBeTruthy()
    expect(card.getByText('No portion')).toBeTruthy()
    expect(card.getByText('No description in this language')).toBeTruthy()
    expect(card.queryByText('(comes from the file)')).toBeNull()
    await user.click(button('Next item'))
    expect(card.getByText('Cake')).toBeTruthy()
  })

  it('cancels back to the start', async () => {
    const user = await open()
    await user.click(button('Cancel'))
    expect(toast).toHaveBeenCalledWith('Nothing was changed.')
    expect(screen.getByText('Drop the list and the pictures here')).toBeTruthy()
    expect(screen.queryByTestId('unsaved')).toBeNull()
  })
})

describe('step 3', () => {
  const described = ['Drink,Description EN,Portion', ...STANDARD.slice(1)]

  it('says it is checking, and can try again when the check fails', async () => {
    actions.previewFillAction.mockRejectedValueOnce(new Error('offline'))
    const user = await open(described)
    await user.click(button('Choose the items'))
    expect(await screen.findByText(/couldn't check the files/)).toBeTruthy()
    expect(button('Save')).toHaveProperty('disabled', true)
    await user.click(button('Try again'))
    expect(await screen.findByRole('checkbox', { name: 'Cake' })).toBeTruthy()
  })

  it('leaves an item that would lose a text unticked, and says why a cell is left out', async () => {
    const user = await open(described)
    await toStep3(user)
    const lemonade = screen.getByRole('checkbox', { name: 'Lemonade' })
    expect(lemonade.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByRole('checkbox', { name: 'Cake' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByText('Replaces: Description, English')).toBeTruthy()
    expect(screen.getByText('Old text')).toBeTruthy()
    expect(
      screen.getByText('“1 slice” is not a portion, so it is left out. Write it as 330 ml.'),
    ).toBeTruthy()
    expect(screen.getByText('No change, the file has nothing for them: Soup.')).toBeTruthy()
    expect(bar().getByText('Unsaved. Items chosen: 1')).toBeTruthy()
    await user.click(button('Choose all'))
    expect(bar().getByText('Unsaved. Items chosen: 2')).toBeTruthy()
    await user.click(button('Clear all'))
    expect(button('Save')).toHaveProperty('disabled', true)
  })

  it('keeps every choice when going back a step', async () => {
    const user = await open(described)
    await toStep3(user)
    await user.click(screen.getByRole('checkbox', { name: 'Lemonade' }))
    await user.click(button('2. What is what'))
    await user.click(button('3. Which items'))
    const lemonade = await screen.findByRole('checkbox', { name: 'Lemonade' })
    expect(lemonade.getAttribute('aria-checked')).toBe('true')
  })

  it('says when nothing would change', async () => {
    use([item('nd_cake', 'Cake', { portion: '1 l' })])
    const user = await open(['Name,Portion', 'Cake,1 l'])
    await toStep3(user)
    expect(screen.getByText(/Nothing on the menu would change/)).toBeTruthy()
    expect(button('Save')).toHaveProperty('disabled', true)
  })

  it('warns when the venue publishes by itself, naming the POS', async () => {
    const user = await open(described, { publishesItself: true, source: 'Till X' })
    await toStep3(user)
    expect(screen.getByRole('note').textContent).toContain('after changes in Till X.')
  })

  it('sends the ticked items only, and reports what was written with Undo', async () => {
    const user = await open(described)
    await toStep3(user)
    await user.click(button('Save'))
    expect(await screen.findByText('Saved. Items filled in: 1')).toBeTruthy()
    expect(actions.startFillRunAction.mock.calls[0]?.[0].itemIds).toEqual(['nd_cake'])
    expect(actions.saveFillRowsAction.mock.calls[0]?.[0].rows).toEqual([
      expect.objectContaining({ itemId: 'nd_cake', replace: true }),
    ])
    expect(screen.getByText('Guests will see it after you publish.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Back to the Studio' })).toBeTruthy()

    await user.click(button('Undo'))
    const undone = await screen.findByText('1 item is back as it was.')
    expect(document.activeElement).toBe(undone)
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  })

  it('names the items left out and left alone', async () => {
    actions.saveFillRowsAction.mockImplementation(async () => ({
      ok: true,
      rows: [
        { kind: 'left_out', itemId: 'nd_lemonade', reason: 'changed_since' },
        { kind: 'saved', itemId: 'nd_cake', written: [], archivedTags: ['Smoky'] },
      ],
    }))
    actions.undoFillRunAction.mockResolvedValue({
      ok: true,
      restored: 0,
      restoredSections: 0,
      left: [{ itemId: 'nd_cake', fieldKey: 'portion', reason: 'changed_since', name: 'Cake' }],
      emptied: [],
      next: null,
    })
    const user = await open(described)
    await toStep3(user)
    await user.click(button('Choose all'))
    await user.click(button('Save'))
    expect(await screen.findByText(/Someone changed Lemonade in the meantime/)).toBeTruthy()
    // A tag archived since the preview.
    const archived = 'Smoky: This tag is archived. Restore it in the Studio to use it.'
    expect(screen.getByText(archived)).toBeTruthy()
    await user.click(button('Undo'))
    expect(await screen.findByText('Changed since, so left alone: Cake.')).toBeTruthy()
  })

  it('shows the count while saving, stops halfway, and goes on with the same run', async () => {
    const items = Array.from({ length: 30 }, (_, at) => item(`nd_${at}`, `Drink number ${at}`))
    use(items)
    let calls = 0
    let release: () => void = () => undefined
    actions.saveFillRowsAction.mockImplementation(async (input) => {
      calls += 1
      if (calls === 1) await new Promise<void>((resolve) => (release = resolve))
      if (calls === 2) throw new Error('offline')
      return saved(input)
    })
    const user = await open(['Name,Portion', ...items.map((one) => `${one.name},1 l`)])
    await toStep3(user)
    await user.click(button('Save'))
    expect(await screen.findByText('Saving 0 of 30…')).toBeTruthy()
    expect(button('Cancel')).toHaveProperty('disabled', true)
    release()
    expect(await screen.findByText(/Saving stopped at 25 of 30/)).toBeTruthy()
    expect(button('1. Files')).toHaveProperty('disabled', true)
    await user.click(button('Save'))
    expect(await screen.findByText('Saved. Items filled in: 30')).toBeTruthy()
    expect(actions.startFillRunAction).toHaveBeenCalledTimes(1)
  })

  it('shows what was written when a stopped Save is cancelled', async () => {
    const items = Array.from({ length: 30 }, (_, at) => item(`nd_${at}`, `Drink number ${at}`))
    use(items)
    actions.saveFillRowsAction
      .mockImplementationOnce(saved)
      .mockRejectedValueOnce(new Error('offline'))
    const user = await open(['Name,Portion', ...items.map((one) => `${one.name},1 l`)])
    await toStep3(user)
    await user.click(button('Save'))
    await screen.findByText(/Saving stopped at 25 of 30/)
    await user.click(button('Cancel'))
    expect(await screen.findByText('Saved. Items filled in: 25')).toBeTruthy()
    expect(toast).not.toHaveBeenCalledWith('Nothing was changed.')
  })

  it('says when the upload was closed', async () => {
    actions.saveFillRowsAction.mockResolvedValue({
      ok: true,
      rows: [{ kind: 'left_out', itemId: 'nd_cake', reason: 'run_closed' }],
    })
    const user = await open(described)
    await toStep3(user)
    await user.click(button('Save'))
    expect(await screen.findByText(/This upload is closed/)).toBeTruthy()
  })

  it('never sends an item twice when two of its rows lie far apart', async () => {
    const items = Array.from({ length: 40 }, (_, at) => item(`nd_${at}`, `Drink number ${at}`))
    use(items)
    const names = items.map((one) => one.name as string)
    names[35] = names[1] as string
    const user = await open(['Name,Portion', ...names.map((name) => `${name},1 l`)])
    await toStep3(user)
    await user.click(button('Save'))
    await screen.findByText(/Saved. Items filled in: 38/)
    const sent = actions.saveFillRowsAction.mock.calls.flatMap((call) =>
      call[0].rows.map((row: { itemId: string }) => row.itemId),
    )
    expect(sent).toHaveLength(38)
    expect(sent).not.toContain('nd_1')
  })
})

describe('earlier uploads', () => {
  const run = (runId: string, undone = false) => ({
    runId,
    at: '2026-12-01T12:00:00.000Z',
    by: 'Sam',
    byRestroTeam: false,
    items: 30,
    sections: 0,
    undone,
  })

  it('lists them, hints the order, and marks an undone one', async () => {
    actions.listFillRunsAction.mockResolvedValue({
      ok: true,
      runs: [run('jb_1'), run('jb_2'), run('jb_3', true)],
    })
    renderWithIntl(<FillPage {...PROPS} />)
    const uploads = within(await screen.findByTestId('fill-uploads'))
    expect(uploads.getByText(/undo the newer one first/)).toBeTruthy()
    expect(uploads.getAllByRole('button', { name: 'Undo' })).toHaveLength(2)
    expect(uploads.getByText('Undone')).toBeTruthy()
    expect(uploads.getAllByText(/Sam · 30 items/)).toHaveLength(3)
  })

  it("says Restro's team did it, without a name", async () => {
    const byTeam = { ...run('jb_1'), by: null, byRestroTeam: true }
    actions.listFillRunsAction.mockResolvedValue({ ok: true, runs: [byTeam] })
    renderWithIntl(<FillPage {...PROPS} />)
    expect(await screen.findByText(/· Restro's team · 30 items/)).toBeTruthy()
  })

  it('goes on with an Undo that stopped halfway', async () => {
    actions.listFillRunsAction.mockResolvedValue({ ok: true, runs: [run('jb_1')] })
    actions.undoFillRunAction
      .mockResolvedValueOnce({
        ok: true,
        restored: 25,
        restoredSections: 0,
        left: [],
        emptied: [],
        next: 25,
      })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        ok: true,
        restored: 5,
        restoredSections: 0,
        left: [],
        emptied: [],
        next: null,
      })
    const user = userEvent.setup()
    renderWithIntl(<FillPage {...PROPS} />)
    await user.click(await screen.findByRole('button', { name: 'Undo' }))
    expect(await screen.findByText(/The upload wasn't undone/)).toBeTruthy()
    await user.click(button('Undo'))
    expect(await screen.findByText('30 items are back as they were.')).toBeTruthy()
    expect(actions.undoFillRunAction.mock.calls.at(-1)?.[0].from).toBe(25)
  })

  it('says when an upload is already undone', async () => {
    actions.listFillRunsAction.mockResolvedValue({ ok: true, runs: [run('jb_1')] })
    actions.undoFillRunAction.mockResolvedValue({ ok: false, error: 'already_undone' })
    const user = userEvent.setup()
    renderWithIntl(<FillPage {...PROPS} />)
    await user.click(await screen.findByRole('button', { name: 'Undo' }))
    expect(await screen.findByText('This upload is already undone.')).toBeTruthy()
  })
})

describe('names, alcohol % and sections', () => {
  const book = (items: string[][], sections: string[][]) => {
    const cells = (rows: string[][]) => rows.map((row) => row.map(text))
    return new File([new Uint8Array(workbook(cells(items), cells(sections)))], 'list.xlsx')
  }

  it('says which column is from the POS, and nothing of the kind on a hand-made venue', async () => {
    await open(['Name,Section,Name EN', 'Cake,Kitchen,Cheesecake'], { source: 'Till X' })
    const columns = within(screen.getByTestId('fill-columns'))
    expect(columns.getAllByText('From Till X. Only helps to find the item.')).toHaveLength(2)
  })

  it('leaves out an alcohol % that is not one, and a name that is too long, each on its row', async () => {
    actions.previewFillAction.mockImplementation(async (input) => {
      const answer = await previewOf(current)(input)
      const cells: FillAnswer[] = [
        { cell: 'menu_name.en_US', answer: 'unusable', reason: 'too_long' },
        { cell: 'abv', answer: 'unusable', reason: 'not_a_percent' },
      ]
      return { ...answer, rows: answer.rows.map((row) => ({ ...row, cells })) }
    })
    const user = await open(['Name,Name EN,Alcohol %', `Cake,${'a'.repeat(130)},150`])
    await toStep3(user)
    expect(screen.getByText('Alcohol, %: 150 · A number from 0 to 100')).toBeTruthy()
    expect(screen.getByText('Name on the menu, English: Up to 120 characters')).toBeTruthy()
  })

  it('takes items and sections from one workbook, and counts each by itself', async () => {
    const user = userEvent.setup()
    renderWithIntl(<FillPage {...PROPS} />)
    const file = book(
      [
        ['Name', 'Portion'],
        ['Cake', '120 g'],
      ],
      [
        ['Section', 'Section BG'],
        ['Drinks', 'Напитки'],
        ['Kitchen', 'Кухня'],
      ],
    )
    await give(user, [file])
    const columns = within(await screen.findByTestId('fill-section-columns'))
    expect(columns.getByText('The columns in the file · Sections')).toBeTruthy()
    expect(columns.getByText('Section (finds the section)')).toBeTruthy()
    expect(columns.getByText('Section name, Bulgarian')).toBeTruthy()
    await toStep3(user)
    expect(bar().getByText('Unsaved. Items chosen: 1 · 2 sections')).toBeTruthy()
    await user.click(button('Save'))
    expect(await screen.findByText('Saved. Items filled in: 1 · 2 sections')).toBeTruthy()
    expect(actions.startFillRunAction.mock.calls[0]?.[0].itemIds).toEqual([
      'nd_cake',
      'nd_drinks',
      'nd_kitchen',
    ])
    actions.undoFillRunAction.mockResolvedValue({
      ok: true,
      restored: 1,
      restoredSections: 2,
      left: [],
      emptied: [],
      next: null,
    })
    await user.click(button('Undo'))
    expect(await screen.findByText('1 item is back as it was. Undone · 2 sections')).toBeTruthy()
  })

  it('tells two sections of one name apart: by the one above, else by the place', async () => {
    const section = (code: string, name: string, inside?: string) => ({
      code,
      section: name,
      names: [name],
      ...(inside === undefined ? {} : { inside }),
    })
    current = {
      ...list(),
      sections: [
        section('nd_drinks', 'Drinks'),
        section('nd_wine', 'Wine', 'Drinks'),
        section('nd_wine2', 'Wine'),
        section('nd_wine3', 'Wine'),
      ],
    }
    actions.loadFillListAction.mockResolvedValue({ ok: true, list: current, stored: [] })
    const user = userEvent.setup()
    renderWithIntl(<FillPage {...PROPS} />)
    await give(user, [csv(['Section,Section BG', 'Wine,Вино'])])
    const rows = within(await screen.findByTestId('fill-section-rows'))
    expect(rows.getByText('To choose: 1')).toBeTruthy()
    await user.click(rows.getByRole('button', { name: /^Wine/ }))
    const options = (await screen.findAllByRole('option')).map((one) => one.textContent)
    expect(options).toEqual(['Not used', 'Drinks', 'WineDrinks', 'Wine3 of 4', 'Wine4 of 4'])
  })

  it('takes a list of sections alone, without an item to show', async () => {
    const user = userEvent.setup()
    renderWithIntl(<FillPage {...PROPS} />)
    await give(user, [csv(['Section,Section BG', 'Drinks,Напитки'])])
    await screen.findByTestId('fill-section-rows')
    expect(screen.queryByTestId('fill-rows')).toBeNull()
    expect(screen.queryByTestId('fill-example')).toBeNull()
    await toStep3(user)
    expect(bar().getByText('Unsaved · 1 section')).toBeTruthy()
    expect(screen.getByText('No change, the file has nothing for them: Kitchen.')).toBeTruthy()
    await user.click(button('Save'))
    expect(await screen.findByText('Saved · 1 section')).toBeTruthy()
  })
})

describe('a new attribute from a column (#1448)', () => {
  const FILE = ['Name,Grape,Сорт BG,Portion', 'Lemonade,Mavrud,Мавруд,1 l', 'Cake,Rubin,Рубин,2 l']
  const SUPPLIER: FillAttribute = {
    key: `attr_${'s'.repeat(24)}`,
    label: { en_US: 'Supplier', bg_BG: 'Доставчик' },
    guestsSee: false,
  }
  const fields = (at = 1) => within(screen.getByTestId(`fill-column-${at}-attribute`))
  const name = (at = 1) => fields(at).getByLabelText('Name of the attribute')
  const optionsOf = async (user: ReturnType<typeof userEvent.setup>, control: RegExp) => {
    await user.click(screen.getByRole('combobox', { name: control }))
    const shown = await screen.findAllByRole('option')
    const names = shown.map((one) => one.textContent)
    await user.keyboard('{Escape}')
    return names
  }

  it('a column nobody knows is not used, and offers one', async () => {
    const user = await open(FILE)
    expect(screen.getByRole('combobox', { name: /^Grape/ }).textContent).toBe('Not used')
    expect((await optionsOf(user, /^Grape/)).slice(0, 2)).toEqual(['Not used', 'New attribute'])
    expect(await optionsOf(user, /^Portion/)).not.toContain('New attribute')
    expect(await optionsOf(user, /^Name/)).not.toContain('New attribute')
    await toStep3(user)
    await user.click(button('Save'))
    await screen.findByText('Saved. Items filled in: 2')
    expect(actions.startFillRunAction.mock.calls[0]?.[0].attributes ?? []).toEqual([])
  })

  it('asks its name, its language and who sees it, and says when guests will see it', async () => {
    const user = await open(FILE)
    await choose(user, /^Grape/, 'New attribute')
    expect(name()).toHaveProperty('value', 'Grape')
    expect(fields().getByLabelText('Language of the column').textContent).toBe('English')
    const guests = fields().getByRole('button', { name: 'Guests see it' })
    expect(guests.getAttribute('aria-pressed')).toBe('true')
    expect(fields().getByText('Guests will see it after you publish the menu.')).toBeTruthy()
    await user.click(fields().getByRole('button', { name: 'Only staff see it' }))
    expect(
      fields().getByText('Only staff will see it. It is never on the guest menu.'),
    ).toBeTruthy()
  })

  it('joins two languages, makes them at Save only, and says after Undo that it stays', async () => {
    actions.undoFillRunAction.mockResolvedValue({
      ...{ ok: true, restored: 2, restoredSections: 0, left: [], next: null },
      emptied: ['Grape'],
    })
    const user = await open(FILE)
    await choose(user, /^Grape/, 'New attribute')
    await choose(user, /^Сорт BG/, 'Grape, Bulgarian')
    expect(name(2)).toHaveProperty('value', 'Сорт')
    // Who sees it is asked once.
    expect(fields(2).queryByRole('button', { name: 'Guests see it' })).toBeNull()
    await user.click(fields().getByRole('button', { name: 'Only staff see it' }))
    await toStep3(user)
    const asked = actions.previewFillAction.mock.calls.at(-1)?.[0]
    const wanted = [
      { key: expect.any(String), label: { en_US: 'Grape', bg_BG: 'Сорт' }, guestsSee: false },
    ]
    expect(asked.attributes).toEqual(wanted)
    expect(actions.startFillRunAction).not.toHaveBeenCalled()

    await user.click(button('Save'))
    await screen.findByText('Saved. Items filled in: 2')
    expect(actions.startFillRunAction.mock.calls[0]?.[0].attributes).toEqual(wanted)
    expect(written()).toMatchObject([
      {
        itemId: 'nd_lemonade',
        cells: { [`${MADE[0]}.en_US`]: 'Mavrud', [`${MADE[0]}.bg_BG`]: 'Мавруд' },
        loaded: { [MADE[0] as string]: { manual: null } },
      },
      { itemId: 'nd_cake' },
    ])
    expect(JSON.stringify(written())).not.toContain(asked.attributes[0].key)
    await user.click(button('Undo'))
    expect(
      await screen.findByText('The attribute “Grape” stays in your list, without values.'),
    ).toBeTruthy()
  })

  it('needs a name no other has, in any language, that is no price', async () => {
    current = { ...current, attributes: [SUPPLIER] }
    const user = await open(FILE)
    await choose(user, /^Grape/, 'New attribute')
    for (const [typed, said] of [
      ['доставчик', 'You already have an attribute with this name.'],
      ['Unit price', "A price can't be an attribute, because guests would see two prices."],
    ] as const) {
      await user.clear(name())
      await user.type(name(), typed)
      const problem = fields().getByText(said)
      expect(name().getAttribute('aria-describedby')).toBe(problem.id)
    }
    await user.clear(name())
    expect(name().getAttribute('aria-invalid')).toBe('true')
    // The rest of the file goes on without it.
    await toStep3(user)
    const sent = actions.previewFillAction.mock.calls.at(-1)?.[0]
    expect(sent.attributes ?? []).toEqual([])
    expect(sent.rows[0].cells).toEqual({ portion: '1 l' })
  })

  it('a heading that names one the venue has is that one', async () => {
    current = { ...current, attributes: [SUPPLIER] }
    const user = await open(['Name,Доставчик', 'Cake,Made up'])
    const column = screen.getByRole('combobox', { name: /^Доставчик/ })
    expect(column.textContent).toBe('Supplier, Bulgarian')
    expect(screen.getByText('Only staff will see it. It is never on the guest menu.')).toBeTruthy()
    await toStep3(user)
    const sent = actions.previewFillAction.mock.calls.at(-1)?.[0]
    expect(sent.attributes ?? []).toEqual([])
    expect(sent.rows[0].cells).toMatchObject({ [`${SUPPLIER.key}.bg_BG`]: 'Made up' })
  })

  it.each(['Price', 'Единична цена', 'Bottle'])(
    'a column of prices offers none, and says why: %s',
    async (heading) => {
      const user = await open([`Name,${heading},Portion`, 'Lemonade,"7,00 €",1 l'])
      const why = "A price can't be an attribute, because guests would see two prices."
      expect(screen.getByText(why)).toBeTruthy()
      expect(await optionsOf(user, new RegExp(`^${heading}`))).not.toContain('New attribute')
    },
  )

  it('without the permission it is shown as not allowed, and one that is there still goes in', async () => {
    current = { ...current, attributes: [SUPPLIER] }
    const held = HELD.filter((key) => key !== 'menu.attributes_edit')
    const user = await open(['Name,Grape,Supplier', 'Cake,Rubin,Made up'], { held })
    await user.click(screen.getByRole('combobox', { name: /^Grape/ }))
    const option = await screen.findByRole('option', { name: /New attribute/ })
    expect(option.getAttribute('aria-disabled')).toBe('true')
    expect(option.textContent).toContain("You don't have permission to make attributes.")
    await user.keyboard('{Escape}')
    await toStep3(user)
    const sent = actions.previewFillAction.mock.calls.at(-1)?.[0]
    expect(sent.rows[0].cells).toMatchObject({ [`${SUPPLIER.key}.en_US`]: 'Made up' })
  })

  it.each(['preview', 'Save'] as const)(
    'a name taken in the meantime sends the %s back to where it is called something',
    async (when) => {
      const user = await open(FILE)
      await choose(user, /^Grape/, 'New attribute')
      if (when === 'Save') await toStep3(user)
      current = { ...current, attributes: [{ ...SUPPLIER, label: { en_US: 'grape' } }] }
      const taken = { ok: false, error: 'name_taken' }
      if (when === 'Save') actions.startFillRunAction.mockResolvedValueOnce(taken)
      else actions.previewFillAction.mockResolvedValueOnce(taken)
      await user.click(button(when === 'Save' ? 'Save' : 'Choose the items'))
      expect(await screen.findByText('You already have an attribute with this name.')).toBeTruthy()
      expect(name()).toHaveProperty('value', 'Grape')
      expect(actions.saveFillRowsAction).not.toHaveBeenCalled()
    },
  )

  const STAYS = 'The attribute “Grape” stays in your list, without values.'
  const grape = (): FillAttribute => ({
    key: `attr_${'g'.repeat(24)}`,
    label: { en_US: 'Grape' },
    guestsSee: true,
  })
  /** Up to a Save that has a new attribute, "Grape", to make. */
  async function toSave() {
    const user = await open(FILE)
    await choose(user, /^Grape/, 'New attribute')
    await toStep3(user)
    return user
  }

  it.each([
    ['made it', true],
    ['made nothing', false],
  ])('Cancel after the answer of the start was lost, and the server %s', async (_, made) => {
    actions.startFillRunAction.mockRejectedValueOnce(new Error('offline'))
    const user = await toSave()
    await user.click(button('Save'))
    await screen.findByText(/Saving stopped at 0 of 2/)
    if (made) current = { ...current, attributes: [grape()] }
    const asked = actions.loadFillListAction.mock.calls.length
    await user.click(button('Cancel'))
    await waitFor(() => expect(actions.loadFillListAction.mock.calls.length).toBe(asked + 1))
    await waitFor(() => expect(toast.mock.calls).toEqual(made ? [[STAYS]] : []))
  })

  /** Somebody else's "Grape", with a value on an item of the menu. */
  const theirs = () => ({
    ...current,
    attributes: [grape()],
    items: current.items.map((item, at) =>
      at === 0 ? { ...item, [`${grape().key}.en_US`]: 'Mavrud' } : item,
    ),
  })

  it('Cancel does not say it of a filled attribute that somebody else made', async () => {
    actions.startFillRunAction.mockRejectedValueOnce(new Error('offline'))
    const user = await toSave()
    await user.click(button('Save'))
    await screen.findByText(/Saving stopped at 0 of 2/)
    current = theirs()
    const asked = actions.loadFillListAction.mock.calls.length
    await user.click(button('Cancel'))
    await waitFor(() => expect(actions.loadFillListAction.mock.calls.length).toBe(asked + 1))
    expect(toast.mock.calls).toEqual([])
  })

  it.each([
    ['is refused', () => Promise.resolve({ ok: false, error: 'failed' })],
    ['never arrives', () => Promise.reject(new Error('offline'))],
  ])('Cancel says that nothing could be checked when the list %s', async (_, answer) => {
    actions.startFillRunAction.mockRejectedValueOnce(new Error('offline'))
    const user = await toSave()
    await user.click(button('Save'))
    await screen.findByText(/Saving stopped at 0 of 2/)
    actions.loadFillListAction.mockImplementationOnce(answer)
    await user.click(button('Cancel'))
    await waitFor(() =>
      expect(toast.mock.calls).toEqual([
        ['Restro could not check whether an attribute was made. Look in Studio › Tags.'],
      ]),
    )
  })

  it('the next try does not say it of a filled attribute that somebody else made', async () => {
    actions.startFillRunAction
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(async ({ attributes }) => ({
        ok: true,
        runId: 'jb_1',
        attributes: [{ asked: attributes[0].key, key: grape().key, made: false }],
      }))
    actions.saveFillRowsAction.mockImplementation(async ({ rows }) => ({
      ok: true,
      rows: (rows as { itemId: string }[]).map(({ itemId }) => ({
        kind: 'left_out',
        itemId,
        reason: 'changed_since',
      })),
    }))
    const user = await toSave()
    await user.click(button('Save'))
    await screen.findByText(/Saving stopped at 0 of 2/)
    current = theirs()
    await user.click(button('Save'))
    await screen.findByText(/Saved. Items filled in: 0/)
    expect(screen.queryByText(STAYS)).toBeNull()
  })

  it('says nothing could be checked when the next try starts and the list cannot be read', async () => {
    actions.startFillRunAction
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(async ({ attributes }) => ({
        ok: true,
        runId: 'jb_1',
        attributes: [{ asked: attributes[0].key, key: MADE[0], made: false }],
      }))
    actions.saveFillRowsAction.mockImplementation(async ({ rows }) => ({
      ok: true,
      rows: (rows as { itemId: string }[]).map(({ itemId }) => ({
        kind: 'left_out',
        itemId,
        reason: 'changed_since',
      })),
    }))
    const user = await toSave()
    await user.click(button('Save'))
    await screen.findByText(/Saving stopped at 0 of 2/)
    actions.loadFillListAction.mockRejectedValueOnce(new Error('offline'))
    await user.click(button('Save'))
    await screen.findByText(/Saved. Items filled in: 0/)
    expect(toast.mock.calls).toContainEqual([
      'Restro could not check whether an attribute was made. Look in Studio › Tags.',
    ])
  })

  it('says of an attribute an earlier try made that it stays, if nothing went under it', async () => {
    actions.startFillRunAction
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(async ({ attributes }) => ({
        ok: true,
        runId: 'jb_1',
        attributes: [{ asked: attributes[0].key, key: MADE[0], made: false }],
      }))
    actions.saveFillRowsAction.mockImplementation(async ({ rows }) => ({
      ok: true,
      rows: (rows as { itemId: string }[]).map(({ itemId }) => ({
        kind: 'left_out',
        itemId,
        reason: 'changed_since',
      })),
    }))
    const user = await toSave()
    await user.click(button('Save'))
    await screen.findByText(/Saving stopped at 0 of 2/)
    await user.click(button('Save'))
    expect(await screen.findByText(STAYS)).toBeTruthy()
  })

  it('says it too when the next try goes under another name', async () => {
    actions.startFillRunAction.mockResolvedValueOnce({ ok: false, error: 'name_taken' })
    const user = await toSave()
    // It was made before the try failed.
    current = { ...current, attributes: [grape()] }
    await user.click(button('Save'))
    await screen.findByText('You already have an attribute with this name.')
    await user.clear(name())
    await user.type(name(), 'Variety')
    await toStep3(user)
    await user.click(button('Save'))
    expect(await screen.findByText(STAYS)).toBeTruthy()
  })

  it('leaving before Save makes nothing', async () => {
    const user = await open(FILE)
    await choose(user, /^Grape/, 'New attribute')
    await toStep3(user)
    await user.click(button('Cancel'))
    expect(actions.startFillRunAction).not.toHaveBeenCalled()
  })
})

describe('without a permission', () => {
  const FILE = ['Name,Name BG,Name EN,Alcohol %', 'Cake,Торта,Cheesecake,0']
  const REFUSED = "You don't have permission to change this, so it is left out."

  it('a column says so, cannot be chosen, and is not sent; the rest of the row is', async () => {
    const user = await open(FILE, { held: ['menu.fill_from_file', 'menu.item_translate'] })
    const columns = within(screen.getByTestId('fill-columns'))
    // The venue's main language is English: a translator changes Bulgarian only.
    expect(columns.getAllByText(REFUSED)).toHaveLength(2)
    await user.click(screen.getByRole('combobox', { name: /^Name BG/ }))
    const alcohol = await screen.findByRole('option', { name: 'Alcohol, %' })
    expect(alcohol.getAttribute('aria-disabled')).toBe('true')
    await user.keyboard('{Escape}')
    await toStep3(user)
    expect(actions.previewFillAction.mock.calls[0]?.[0].rows).toEqual([
      expect.objectContaining({ cells: { 'menu_name.bg_BG': 'Торта' } }),
    ])
  })

  it('to anything in the file, the step says it and there is no way on', async () => {
    await open(FILE, { held: ['menu.fill_from_file'] })
    expect(bar().getByText(/Nothing in this file is something you may change/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Choose the items' })).toBeNull()
    expect(button('3. Which items')).toHaveProperty('disabled', true)
  })

  it('to a picture, none is matched or uploaded', async () => {
    const user = userEvent.setup()
    renderWithIntl(<FillPage {...PROPS} held={['menu.fill_from_file']} />)
    await give(user, [picture('cake.png')])
    expect(within(await screen.findByTestId('fill-pictures')).getByText(REFUSED)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Choose the items' })).toBeNull()
    expect(actions.storedFillPicturesAction).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
  })

  it('that went away meanwhile, Save and Undo name what was left out', async () => {
    actions.saveFillRowsAction.mockImplementation(async () => ({
      ok: true,
      rows: [{ kind: 'saved', itemId: 'nd_cake', written: [], notAllowed: true }],
    }))
    actions.undoFillRunAction.mockResolvedValue({
      ok: true,
      restored: 1,
      restoredSections: 0,
      left: [{ itemId: 'nd_cake', fieldKey: 'name', reason: 'not_allowed', name: 'Cake' }],
      emptied: [],
      next: null,
    })
    const user = await open(FILE)
    await toStep3(user)
    await user.click(button('Save'))
    expect(await screen.findByText(`Cake: ${REFUSED}`)).toBeTruthy()
    await user.click(button('Undo'))
    // Part of the item stayed, so no number says it is back as it was.
    await screen.findByText('Partly undone')
    expect(screen.queryByText(/is back as it was/)).toBeNull()
    expect(screen.getAllByText(`Cake: ${REFUSED}`)).toHaveLength(2)
    expect(screen.queryByText(/Changed since/)).toBeNull()
  })

  it('two items of one name left by an Undo are two lines', async () => {
    const left = ['nd_cake', 'nd_soup'].map((itemId) => ({
      itemId,
      fieldKey: 'name',
      reason: 'not_allowed',
      name: 'Cake',
    }))
    const warned = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    actions.undoFillRunAction.mockResolvedValue({
      ok: true,
      restored: 1,
      restoredSections: 0,
      left,
      emptied: [],
      next: null,
    })
    const user = await open(FILE)
    await toStep3(user)
    await user.click(button('Save'))
    await user.click(await screen.findByRole('button', { name: 'Undo' }))
    expect(await screen.findAllByText(`Cake: ${REFUSED}`)).toHaveLength(2)
    expect(warned).not.toHaveBeenCalled()
    warned.mockRestore()
  })
})

describe('in Bulgarian', () => {
  it('draws the steps and the bar', async () => {
    const user = userEvent.setup()
    renderWithIntl(<FillPage {...PROPS} />, { locale: 'bg' })
    await user.upload(screen.getByTestId('fill-input'), csv(['Име,Порция', 'Cake,1 l']))
    expect(await screen.findByText('Всичко е разпределено.')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Избери артикулите' }))
    expect(await screen.findByText('Незаписано. Избрани артикули: 1')).toBeTruthy()
  })
})

describe('pictures', () => {
  it('go from step 1 to Undo with no list, each to the item its name says', async () => {
    const user = await openPictures([picture('soup.png'), picture('cake.png')])
    expect(screen.queryByTestId('fill-columns')).toBeNull()
    expect(screen.queryByTestId('fill-rows')).toBeNull()
    expect(bar().getByText('Everything has its place.')).toBeTruthy()
    await toStep3(user)
    expect(screen.getByRole('checkbox', { name: 'Soup' }).getAttribute('aria-checked')).toBe('true')
    await user.click(button('Save'))
    expect(await screen.findByText('Saved. Items filled in: 2')).toBeTruthy()
    expect(written()).toEqual([
      expect.objectContaining({ itemId: 'nd_soup', asset: 'as_soup.png' }),
      expect.objectContaining({ itemId: 'nd_cake', asset: 'as_cake.png' }),
    ])
    await user.click(button('Undo'))
    expect(await screen.findByText('1 item is back as it was.')).toBeTruthy()
  })

  it('are counted in step 1, where more can join them', async () => {
    const user = await openPictures([picture('soup.png')])
    await user.click(button('1. Files'))
    expect(screen.getByText('Pictures: 1')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Use another list' })).toBeNull()
    await give(user, [picture('cake.png')])
    await screen.findByTestId('fill-pictures')
    await user.click(button('1. Files'))
    expect(screen.getByText('Pictures: 2')).toBeTruthy()
  })

  it('come out of a dropped folder, and a folder without any says so', async () => {
    renderWithIntl(<FillPage {...PROPS} />)
    const drop = (held: File[]) => {
      const parts = [
        held.map((one) => ({ name: one.name, file: (done: (one: File) => void) => done(one) })),
        [],
      ]
      const folder = {
        name: 'pictures',
        isDirectory: true,
        createReader: () => ({
          readEntries: (done: (part: unknown) => void) => done(parts.shift() ?? []),
        }),
      }
      fireEvent.drop(screen.getByTestId('fill-drop'), {
        dataTransfer: {
          files: [new File([''], 'pictures')],
          items: [{ kind: 'file', webkitGetAsEntry: () => folder }],
        },
      })
    }
    drop([new File(['x'], 'Thumbs.db')])
    expect((await screen.findByRole('alert')).textContent).toBe(
      'This folder has no pictures and no list.',
    )
    drop([picture('soup.png')])
    await screen.findByTestId('fill-pictures')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('send only those with an item, and the same files a second time send nothing', async () => {
    const files = [picture('soup.png'), picture('IMG_1.png')]
    const first = await openPictures(files)
    expect(within(screen.getByTestId('fill-pictures')).getByText('To choose: 1')).toBeTruthy()
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1))
    await first.click(button('Cancel'))
    await give(first, files)
    await screen.findByTestId('fill-pictures')
    await toStep3(first)
    await first.click(button('Save'))
    await screen.findByText('Saved. Items filled in: 1')
    expect(upload).toHaveBeenCalledTimes(1)
  })

  it('wait for a choice when two files have one name', async () => {
    await openPictures([picture('soup.png', 'a'), picture('SOUP.png', 'b')])
    expect(within(screen.getByTestId('fill-pictures')).getByText('To choose: 2')).toBeTruthy()
    expect(upload).not.toHaveBeenCalled()
  })

  it('write nothing until the phone sizes of every ticked picture are made', async () => {
    upload.mockImplementation(keeps(false))
    const user = await openPictures([picture('soup.png')])
    await waitFor(() => expect(screen.queryByTestId('fill-uploaded')).toBeNull())
    await toStep3(user)
    await user.click(button('Save'))
    const heading = await screen.findByRole('heading', { name: 'Pictures ready: 0 of 1' })
    expect(document.activeElement).toBe(heading)
    expect(actions.startFillRunAction).not.toHaveBeenCalled()
    for (const [checksum, one] of store) store.set(checksum, { ...one, ready: true })
    expect(
      await screen.findByText('Saved. Items filled in: 1', {}, { timeout: 8_000 }),
    ).toBeTruthy()
  }, 15_000)

  it('write nothing of an item whose picture failed when saved without it', async () => {
    const keep = keeps(true)
    upload.mockImplementation(async (file: File) =>
      file.name === 'soup.png' ? { ok: false, error: 'corrupt' } : keep(file),
    )
    const user = userEvent.setup()
    renderWithIntl(<FillPage {...PROPS} />)
    await give(user, [
      csv(['Drink,Description EN', 'Soup,Warm', 'Cake,Sweet']),
      picture('soup.png'),
      picture('cake.png'),
    ])
    await screen.findByTestId('fill-pictures')
    await toStep3(user)
    await user.click(button('Save'))
    expect(await screen.findByText("These pictures aren't ready: soup.png.")).toBeTruthy()
    expect(actions.startFillRunAction).not.toHaveBeenCalled()
    await user.click(button('Save without these items'))
    expect(await screen.findByText('Saved. Items filled in: 1')).toBeTruthy()
    expect(screen.getByText("Soup was left out because its picture wasn't ready.")).toBeTruthy()
    expect(actions.startFillRunAction.mock.calls[0]?.[0].itemIds).toEqual(['nd_cake'])
    expect(written().map((row) => row.itemId)).toEqual(['nd_cake'])
  })

  it('open no upload when every item is left out, and can try again first', async () => {
    upload.mockResolvedValue({ ok: false, error: 'network' })
    const user = await openPictures([picture('soup.png')])
    await toStep3(user)
    await user.click(button('Save'))
    await user.click(await screen.findByRole('button', { name: 'Try again' }, { timeout: 8_000 }))
    await user.click(
      await screen.findByRole('button', { name: 'Save without these items' }, { timeout: 8_000 }),
    )
    expect(await screen.findByText(/Soup was left out/)).toBeTruthy()
    expect(upload).toHaveBeenCalledTimes(6)
    expect(actions.startFillRunAction).not.toHaveBeenCalled()
  }, 30_000)

  it('change nothing when the wait is cancelled', async () => {
    upload.mockReturnValue(new Promise(() => undefined))
    const user = await openPictures([picture('soup.png')])
    await toStep3(user)
    await user.click(button('Save'))
    await screen.findByTestId('fill-waiting')
    await user.click(button('Cancel'))
    expect(toast).toHaveBeenCalledWith('Nothing was changed.')
    expect(screen.getByText('Drop the list and the pictures here')).toBeTruthy()
    expect(actions.startFillRunAction).not.toHaveBeenCalled()
  })

  it('say why a file is not taken', async () => {
    const user = userEvent.setup({ applyAccept: false })
    renderWithIntl(<FillPage {...PROPS} />)
    await give(user, [new File(['x'], 'menu.gif', { type: 'image/gif' })])
    expect((await screen.findByRole('alert')).textContent).toMatch(/^menu\.gif: /)
  })
})

describe('the step "Words"', () => {
  const words = () =>
    within(document.getElementById('fill-words')?.closest('section') as HTMLElement)
  const steps = () =>
    screen
      .getAllByRole('button')
      .map((one) => one.textContent ?? '')
      .filter((name) => /^\d\. /.test(name))
  const FILE = [
    'Name,Allergens,Labels and tags',
    'Cake,"milk, plate",Vegan',
    'Soup,"Plate, may contain nuts",Smoky',
    'Lemonade,,Old one',
  ]
  const TAGS: FillList['tags'] = [
    { id: 'tg_old', name: 'Old one', names: ['Old one'], archived: true },
  ]
  /** The list with these tags, and a file given. */
  async function openWords(file = FILE, props: Partial<FillPageProps> = {}) {
    const withTags = { ...list(), tags: TAGS }
    actions.loadFillListAction.mockResolvedValue({ ok: true, list: withTags })
    return open(file, props)
  }

  it('is not there when every word is known', async () => {
    const user = await openWords(['Name,Allergens,Labels and tags', 'Cake,milk; eggs,Vegan'])
    expect(steps()).toEqual(['1. Files', '2. What is what', '3. Which items'])
    await toStep3(user)
    expect(actions.previewFillAction.mock.calls[0]?.[0].rows).toEqual([
      expect.objectContaining({ cells: { allergens: 'milk; eggs', labels: 'Vegan' } }),
    ])
  })

  it('asks about each word once, and keeps the way on closed until all are settled', async () => {
    const user = await openWords()
    expect(steps()).toEqual(['1. Files', '2. What is what', '3. Words', '4. Which items'])
    expect(button('4. Which items')).toHaveProperty('disabled', true)
    await user.click(button('Words'))

    expect(words().getByText('plate')).toBeTruthy()
    expect(words().getByText('On 2 items')).toBeTruthy()
    expect(words().queryByText('milk')).toBeNull()
    expect(bar().getByText('2 words left to settle')).toBeTruthy()
    expect(bar().getByRole('button', { name: 'Choose the items' })).toHaveProperty('disabled', true)

    // Traces have a suggestion, and it is taken by nobody but the person.
    expect(words().getByText('Did you mean Nuts?')).toBeTruthy()
    const yes = words().getByRole('button', { name: 'Yes, Nuts' })
    expect(yes.getAttribute('aria-pressed')).toBe('false')
    await user.click(yes)
    expect(yes.getAttribute('aria-pressed')).toBe('true')
    expect(bar().getByText('1 word left to settle')).toBeTruthy()
    await user.click(words().getAllByRole('button', { name: 'Leave it out' })[0] as HTMLElement)
    expect(words().getByText('Left out')).toBeTruthy()
    expect(bar().queryByText(/left to settle/)).toBeNull()

    await toStep3(user)
    const plate = { words: 'plate', allergens: [] }
    expect(actions.previewFillAction.mock.calls[0]?.[0].rows).toEqual([
      expect.objectContaining({ itemId: 'nd_cake', settled: [plate] }),
      expect.objectContaining({
        itemId: 'nd_soup',
        settled: [
          { words: 'Plate', allergens: [] },
          { words: 'may contain nuts', allergens: ['nuts'] },
        ],
      }),
      expect.not.objectContaining({ settled: expect.anything() }),
    ])
  })

  it('a word may be another allergen, chosen from the 14', async () => {
    const user = await openWords(['Name,Allergens', 'Cake,plate'])
    await user.click(button('Words'))
    await user.click(words().getByRole('button', { name: /plate.*Another allergen/ }))
    expect(await screen.findAllByRole('menuitemcheckbox')).toHaveLength(14)
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Gluten' }))
    await user.keyboard('{Escape}')
    expect(words().getByText('Chosen by you')).toBeTruthy()
    await toStep3(user)
    expect(actions.previewFillAction.mock.calls[0]?.[0].rows[0].settled).toEqual([
      { words: 'plate', allergens: ['gluten'] },
    ])
  })

  it('several allergens answer one question, and none of them is chosen beforehand (#1446)', async () => {
    const user = await openWords(['Name,Allergens', 'Cake,"gluten-free, milk, eggs"'])
    await user.click(button('Words'))
    expect(bar().getByText('1 word left to settle')).toBeTruthy()
    await user.click(words().getByRole('button', { name: /gluten-free.*Another allergen/ }))
    const all = await screen.findAllByRole('menuitemcheckbox')
    expect(all.filter((one) => one.getAttribute('aria-checked') === 'true')).toEqual([])
    const allergen = (name: string) => screen.getByRole('menuitemcheckbox', { name })
    // The menu stays open, and a second press takes one back.
    for (const name of ['Milk', 'Gluten', 'Eggs', 'Gluten']) await user.click(allergen(name))
    await user.keyboard('{Escape}')
    expect(words().getByRole('button', { name: /gluten-free.*Eggs, Milk/ })).toBeTruthy()
    expect(words().getByText('Chosen by you')).toBeTruthy()
    await toStep3(user)
    expect(actions.previewFillAction.mock.calls[0]?.[0].rows[0].settled).toEqual([
      { words: 'gluten-free, milk, eggs', allergens: ['eggs', 'milk'] },
    ])
  })

  it('a question whose last allergen is taken back waits again', async () => {
    const user = await openWords(['Name,Allergens', 'Cake,plate'])
    await user.click(button('Words'))
    await user.click(words().getByRole('button', { name: /plate.*Another allergen/ }))
    const milk = () => screen.getByRole('menuitemcheckbox', { name: 'Milk' })
    await user.click(milk())
    expect(bar().queryByText(/left to settle/)).toBeNull()
    await user.click(milk())
    expect(bar().getByText('1 word left to settle')).toBeTruthy()
  })

  it('more can be added to what Restro suggests', async () => {
    const user = await openWords(['Name,Allergens', 'Cake,may contain nuts'])
    await user.click(button('Words'))
    await user.click(words().getByRole('button', { name: 'Yes, Nuts' }))
    await user.click(words().getByRole('button', { name: /contain nuts.*Nuts/ }))
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Milk' }))
    await user.keyboard('{Escape}')
    await toStep3(user)
    expect(actions.previewFillAction.mock.calls[0]?.[0].rows[0].settled).toEqual([
      { words: 'may contain nuts', allergens: ['milk', 'nuts'] },
    ])
  })

  it('words of absence come without a suggestion', async () => {
    const user = await openWords(['Name,Allergens', 'Cake,gluten-free'])
    await user.click(button('Words'))
    expect(words().getByText('gluten-free')).toBeTruthy()
    expect(words().queryByText(/Did you mean/)).toBeNull()
  })

  it('lists the new tags, and says of an archived one how to have it back', async () => {
    const user = await openWords()
    await user.click(button('Words'))
    const made = within(document.getElementById('fill-new-tags')?.closest('section') as HTMLElement)
    expect(made.getByText('These will be added to your list of tags.')).toBeTruthy()
    expect(made.getAllByRole('listitem').map((one) => one.textContent)).toEqual(['SmokyOn 1 item'])
    expect(
      screen.getByText('This tag is archived. Restore it in the Studio to use it.'),
    ).toBeTruthy()
  })

  it('more than 100 new tags close the way on, for whoever may add them', async () => {
    const many = (count: number) => [
      'Name,Labels and tags',
      `Cake,${Array.from({ length: count }, (_, at) => `Tag ${at}`).join('; ')}`,
    ]
    const said =
      'The file would add 101 new tags. The most is 100 at a time. Check which column is “Labels and tags”.'
    const wayOn = () => bar().getByRole('button', { name: 'Choose the items' })
    const user = await openWords(many(101))
    expect(button('4. Which items')).toHaveProperty('disabled', true)
    await user.click(button('Words'))
    const made = within(document.getElementById('fill-new-tags')?.closest('section') as HTMLElement)
    expect(made.getByText(said)).toBeTruthy()
    expect(bar().getByText(said)).toBeTruthy()
    expect(wayOn()).toHaveProperty('disabled', true)
    cleanup()

    await (await openWords(many(100))).click(button('Words'))
    expect(wayOn()).toHaveProperty('disabled', false)
    cleanup()

    const held = HELD.filter((key) => key !== 'menu.tags_edit')
    await (await openWords(many(101), { held })).click(button('Words'))
    expect(wayOn()).toHaveProperty('disabled', false)
  })

  it('somebody who may not add tags sees the new ones as left out', async () => {
    const held = HELD.filter((key) => key !== 'menu.tags_edit')
    const user = await openWords(['Name,Labels and tags', 'Cake,Smoky'], { held })
    await user.click(button('Words'))
    expect(
      screen.getByText("You don't have permission to add tags, so these are left out."),
    ).toBeTruthy()
    expect(bar().getByRole('button', { name: 'Choose the items' })).toHaveProperty(
      'disabled',
      false,
    )
  })

  it('whoever may change one kind of "Labels and tags" chooses the column, and is told of the other', async () => {
    const file = ['Name,Labels and tags', 'Cake,Vegan; Smoky']
    await openWords(file, { held: ['menu.fill_from_file', 'menu.item_diet'] })
    const columns = within(screen.getByTestId('fill-columns'))
    expect(
      columns.getByText(
        "You don't have permission to change an item's tags, so these are left out.",
      ),
    ).toBeTruthy()
    // Nothing of a tag is theirs to settle.
    expect(steps()).toHaveLength(3)
  })

  it('a column nobody here may fill in asks nothing', async () => {
    await openWords(FILE, { held: ['menu.fill_from_file', 'menu.item_name'] })
    const columns = within(screen.getByTestId('fill-columns'))
    expect(
      columns.getAllByText("You don't have permission to change this, so it is left out."),
    ).toHaveLength(2)
    expect(steps()).toHaveLength(3)
  })

  it('going back to change a column keeps the answers that still apply', async () => {
    const user = await openWords()
    await user.click(button('Words'))
    await user.click(words().getByRole('button', { name: 'Yes, Nuts' }))
    await user.click(button('2. What is what'))
    await choose(user, /^Allergens/, 'Not used')
    expect(button('4. Which items')).toHaveProperty('disabled', false)
    await choose(user, /^Allergens/, 'Allergens')
    await user.click(button('3. Words'))
    expect(bar().getByText('1 word left to settle')).toBeTruthy()
    expect(words().getByRole('button', { name: 'Yes, Nuts' }).getAttribute('aria-pressed')).toBe(
      'true',
    )
  })

  it('shows many words and tags in part, and all of them when asked', async () => {
    const many = Array.from({ length: 60 }, (_, at) => `plate${at}`)
    const tags = Array.from({ length: 100 }, (_, at) => `Smoky ${at}`)
    const user = await openWords([
      'Name,Allergens,Labels and tags',
      `Cake,${many.join(';')},${tags.join(';')}`,
    ])
    await user.click(button('Words'))
    expect(bar().getByText('60 words left to settle')).toBeTruthy()
    expect(words().getAllByRole('button', { name: 'Leave it out' })).toHaveLength(20)
    await user.click(words().getByRole('button', { name: 'Show all 60' }))
    expect(words().getAllByRole('button', { name: 'Leave it out' })).toHaveLength(60)
    expect(screen.getByRole('button', { name: 'Show all 100' })).toBeTruthy()
  })

  it('an item that had none names what it gets before Save', async () => {
    actions.previewFillAction.mockImplementation(async (input) => {
      const answer = await previewOf(current)(input)
      const after = ['milk', 'nuts'].map((word) => ({ of: 'allergens' as const, word }))
      const list = { now: [], after, goes: [] }
      const cells: FillAnswer[] = [
        { cell: 'allergens', answer: 'new', now: null, after: null, list },
        { cell: 'description.en_US', answer: 'new', now: null, after: 'Rich' },
      ]
      return { ...answer, rows: answer.rows.map((row) => ({ ...row, cells })) }
    })
    const user = await open(['Name,Allergens', 'Cake,"milk, nuts"'])
    await toStep3(user)
    expect(screen.getByText(/^Allergens: Milk, Nuts · /)).toBeTruthy()
  })

  it('an item that would lose some names them, and starts unticked', async () => {
    actions.previewFillAction.mockImplementation(async (input) => {
      const answer = await previewOf(current)(input)
      const tag = (word: string) => ({ of: 'tags' as const, word })
      const label = { of: 'dietary' as const, word: 'vegan' }
      const cells: FillAnswer[] = [
        {
          cell: 'labels',
          answer: 'replaces',
          now: null,
          after: null,
          list: { now: [label, tag('Hot')], after: [tag('Mild')], goes: [label, tag('Hot')] },
        },
        {
          cell: 'labels',
          answer: 'unusable',
          reason: 'new_tags_not_allowed',
          words: [tag('Smoky')],
        },
      ]
      return { ...answer, rows: answer.rows.map((row) => ({ ...row, cells })) }
    })
    const user = await open(['Name,Labels and tags', 'Cake,Vegan'])
    await toStep3(user)
    expect(screen.getByRole('checkbox', { name: 'Cake' }).getAttribute('aria-checked')).toBe(
      'false',
    )
    expect(screen.getByText('Goes away: Vegan, Hot')).toBeTruthy()
    expect(
      screen.getByText(/Smoky.*You don't have permission to add tags, so these are left out\./),
    ).toBeTruthy()
  })
})

describe('the names of options (#1446)', () => {
  const option = (id: string, name: string, group = ['nd_size', 'Размер']) => ({
    id,
    name,
    groupId: group[0] as string,
    group: group[1] as string,
  })
  const EXTRA = ['nd_extra', 'Добавки']
  const TEA = item('nd_tea', 'Tea', {
    option_list: [option('nd_s', 'Малка'), option('nd_l', 'Голяма')],
  })
  const BURGER = item('nd_burger', 'Burger', {
    option_list: [option('nd_one', 'Единичен'), option('nd_cheese', 'Сирене', EXTRA)],
  })
  const differing = () =>
    within(document.getElementById('fill-options')?.closest('section') as HTMLElement)
  const next = () => bar().getByRole('button', { name: 'Choose the items' })
  async function openOptions(lines: string[], props: Partial<FillPageProps> = {}) {
    use([TEA, BURGER, CAKE])
    return open(lines, { source: 'Demo POS', ...props })
  }
  const sentRows = () => actions.previewFillAction.mock.calls.at(-1)?.[0].rows

  it('as many names as options ask nothing', async () => {
    const user = await openOptions(['Name,"Options, English"', 'Tea,"0,5 L; 1,0 L"'])
    expect(screen.queryByRole('button', { name: /Words/ })).toBeNull()
    await toStep3(user)
    expect(sentRows()).toEqual([
      expect.objectContaining({ cells: { 'options.en_US': '0,5 L; 1,0 L' } }),
    ])
    expect(sentRows()[0]).not.toHaveProperty('matched')
  })

  it('with other numbers nothing is chosen, and there is no way on before each has its answer', async () => {
    const user = await openOptions(['Name,"Options, English"', 'Tea,Small; Medium; Large'])
    await user.click(button('Words'))
    expect(differing().getByText('The numbers differ')).toBeTruthy()
    expect(
      differing().getByText('Demo POS has 2, your file has 3. Say which is which.'),
    ).toBeTruthy()
    expect(differing().getAllByText('Choose…')).toHaveLength(2)
    expect(next()).toHaveProperty('disabled', true)
    await choose(user, /^Малка/, 'Small')
    expect(next()).toHaveProperty('disabled', true)
    // A name has one option: taken for another, the first waits again.
    await choose(user, /^Голяма/, 'Small')
    expect(screen.getByRole('combobox', { name: /^Малка/ }).textContent).toBe('Choose…')
    expect(next()).toHaveProperty('disabled', true)
    await choose(user, /^Малка/, 'No name')
    expect(next()).toHaveProperty('disabled', false)
    expect(differing().getByText('Not used: Medium · Large')).toBeTruthy()
    await toStep3(user)
    expect(sentRows()[0].matched).toEqual([
      {
        language: 'en_US',
        options: [
          { id: 'nd_s', name: null },
          { id: 'nd_l', name: 0 },
        ],
      },
    ])
  })

  const HEAD = 'Name,Options [options_now],"Options, English"'

  it.each([
    ['put in another order', 'Голяма; Малка'],
    ['renamed', 'Мъничка; Голяма'],
    ['replaced by others', 'Чаша; Кана'],
  ])(
    'as many names, but the options were %s since the download: nothing is chosen',
    async (_, printed) => {
      const user = await openOptions([HEAD, `Tea,${printed},One; Two`])
      await user.click(button('Words'))
      expect(differing().getAllByText('Choose…')).toHaveLength(2)
      expect(
        differing().getByText(
          'The order alone does not show which name goes with which option. Say which is which.',
        ),
      ).toBeTruthy()
      // The numbers are equal, so the page doesn't say they differ.
      expect(differing().queryByText('The numbers differ')).toBeNull()
      expect(next()).toHaveProperty('disabled', true)
      await choose(user, /^Малка/, 'Two')
      await choose(user, /^Голяма/, 'One')
      await toStep3(user)
      expect(sentRows()).toMatchObject([
        {
          cells: { 'options.en_US': 'One; Two' },
          optionsNow: printed,
          matched: [
            {
              options: [
                { id: 'nd_s', name: 1 },
                { id: 'nd_l', name: 0 },
              ],
            },
          ],
        },
      ])
    },
  )

  it('a list whose options are as they were asks nothing, whatever a spreadsheet did to the cell', async () => {
    const user = await openOptions([HEAD, 'Tea, МАЛКА;голяма  ,One; Two', 'Cake,,'])
    expect(screen.queryByRole('button', { name: /Words/ })).toBeNull()
    await toStep3(user)
    expect(sentRows()).toHaveLength(1)
    expect(sentRows()[0]).not.toHaveProperty('matched')
  })

  it('two groups are shown one by one, each option under its own heading', async () => {
    const user = await openOptions(['Name,"Options, English"', 'Burger,Single'])
    await user.click(button('Words'))
    expect(screen.getByRole('combobox', { name: /^Размер Единичен/ })).toBeTruthy()
    await choose(user, /^Добавки Сирене/, 'Single')
    // Every name has its option now, so the other is left without one.
    expect(next()).toHaveProperty('disabled', false)
    expect(screen.getByRole('combobox', { name: /^Размер Единичен/ }).textContent).toBe('No name')
  })

  it('an item left as it is sends none of its names, and the next one still waits', async () => {
    const user = await openOptions(['Name,"Options, English"', 'Tea,Small', 'Burger,Single'])
    await user.click(button('Words'))
    expect(bar().getByText('To choose: 2')).toBeTruthy()
    const leave = () =>
      differing().getAllByRole('button', { name: "Leave this item's options as they are" })
    await user.click(leave()[0] as HTMLElement)
    expect(leave()[0]?.getAttribute('aria-pressed')).toBe('true')
    expect(next()).toHaveProperty('disabled', true)
    await user.click(leave()[1] as HTMLElement)
    await toStep3(user)
    expect(sentRows().map((row: { matched: unknown }) => row.matched)).toEqual(['leave', 'leave'])
  })

  it('a press redraws the item it is about, and no other', async () => {
    const user = await openOptions(['Name,"Options, English"', 'Tea,Small', 'Burger,Single'])
    await user.click(button('Words'))
    drawn.length = 0
    await choose(user, /^Малка/, 'Small')
    await user.click(
      differing().getAllByRole('button', {
        name: "Leave this item's options as they are",
      })[0] as HTMLElement,
    )
    // Two presses, and the cell of the tea is drawn again for each; that of the burger never.
    expect(drawn).toHaveLength(2)
  })

  it('on a menu made by hand the options are Restro’s', async () => {
    const user = await openOptions(['Name,"Options, English"', 'Tea,Small'], { source: '' })
    await user.click(button('Words'))
    expect(differing().getByText('Restro has 2, your file has 1. Say which is which.')).toBeTruthy()
  })

  it('whoever may not name options is told so at the column, and asked nothing', async () => {
    const held = HELD.filter((key) => key !== 'menu.item_options' && key !== 'menu.item_translate')
    await openOptions(['Name,"Options, English","Description, English"', 'Tea,Small,Warm'], {
      held,
    })
    expect(
      screen.getByText("You don't have permission to change this, so it is left out."),
    ).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Words/ })).toBeNull()
  })

  it('the preview names each option beside its new name, and Save sends what it showed', async () => {
    const options = [{ id: 'nd_s', groupId: 'nd_size', name: {} }]
    actions.previewFillAction.mockImplementation(async (input) => {
      const answer = await previewOf(current)(input)
      const names = [
        { option: 'Малка', now: 'Tiny', after: 'Small' },
        { option: 'Голяма', now: null, after: 'Large' },
        { option: 'Огромна', now: null, after: null },
      ]
      const cells: FillAnswer[] = [
        { cell: 'options.en_US', answer: 'replaces', now: null, after: null, names },
        { cell: 'options.bg_BG', answer: 'unusable', reason: 'options_differ' },
        { cell: 'options.de_DE', answer: 'unusable', reason: 'too_many_options' },
      ]
      return { ...answer, rows: answer.rows.map((row) => ({ ...row, cells, options })) }
    })
    const user = await openOptions(['Name,"Options, English"', 'Tea,Small; Large'])
    await toStep3(user)
    const text = screen.getByTestId('fill-choose').textContent
    expect(text).toContain('Малка: Tiny\nГоляма: No name')
    expect(text).toContain('Малка: Small\nГоляма: Large\nОгромна: No name')
    expect(text).toMatch(/Options.*: The numbers differ/)
    expect(text).toMatch(
      /Options, German: This item has more than 500 options, so their names are left out\./,
    )
    await user.click(screen.getByRole('checkbox', { name: 'Tea' }))
    await user.click(button(/^Save/))
    await waitFor(() => expect(written()).toHaveLength(1))
    expect(written()[0]).toMatchObject({ itemId: 'nd_tea', options })
  })
})

describe('what an Undo says', () => {
  const undone = async (result: object) => {
    actions.undoFillRunAction.mockResolvedValue({
      ok: true,
      emptied: [],
      next: null,
      left: [],
      ...result,
    })
    const user = await open()
    await toStep3(user)
    await user.click(button('Save'))
    await user.click(await screen.findByRole('button', { name: 'Undo' }))
  }
  const left = [{ itemId: 'nd_cake', fieldKey: 'name', reason: 'changed_since', name: 'Cake' }]

  it('"Partly undone" when sections came back and something stayed', async () => {
    await undone({ restored: 0, restoredSections: 2, left })
    expect(await screen.findByText('Partly undone')).toBeTruthy()
    expect(screen.queryByText(/2 sections/)).toBeNull()
  })

  it('not that when nothing came back', async () => {
    await undone({ restored: 0, restoredSections: 0, left })
    await screen.findByText(/Changed since/)
    expect(screen.queryByText('Partly undone')).toBeNull()
  })
})

describe('a list about sections', () => {
  it('has words of its own above the rows and for a search that finds none', async () => {
    const user = userEvent.setup()
    renderWithIntl(<FillPage {...PROPS} />)
    await give(user, [csv(['Section,Section BG', 'Nowhere,Никъде'])])
    const rows = within(await screen.findByTestId('fill-section-rows'))
    expect(rows.getByText('Which section of the menu each row is about.')).toBeTruthy()
    await user.click(rows.getByRole('button', { name: /^Nowhere/ }))
    await user.type(await screen.findByRole('combobox', { name: /Search/ }), 'zzz')
    expect(await screen.findByText('No section is called that.')).toBeTruthy()
  })
})
