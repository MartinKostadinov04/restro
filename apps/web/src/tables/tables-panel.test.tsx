// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createTranslator } from 'next-intl'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createAllCodesAction,
  createAreaAction,
  createTableAction,
  deleteAreaAction,
  deleteTableAction,
  issueCodeAction,
  moveAreaAction,
  moveTableAction,
  renameAreaAction,
  renameTableAction,
  revealCodesAction,
  setAreaHiddenAction,
  setMenuRouteAction,
  setTableHiddenAction,
  setTableNumberAction,
  turnOffCodeAction,
} from '@/server/tables/actions'
import type { TablesView } from '@/server/tables/view'
import { MESSAGES, renderWithIntl as renderClosed } from '@/test-utils'
import { renderOpen as renderWithIntl } from './open-folds'

import { missingCodes, TablesPanel } from './tables-panel'
import { COCKTAILS, SVG, TOKEN_A, VENUE_ID, view } from './test-view'

vi.mock('@/server/tables/actions', () => ({
  createAllCodesAction: vi.fn(),
  issueCodeAction: vi.fn(),
  renameTableAction: vi.fn(),
  turnOffCodeAction: vi.fn(),
  createAreaAction: vi.fn(),
  renameAreaAction: vi.fn(),
  setAreaHiddenAction: vi.fn(),
  moveAreaAction: vi.fn(),
  deleteAreaAction: vi.fn(),
  createTableAction: vi.fn(),
  setTableNumberAction: vi.fn(),
  setTableHiddenAction: vi.fn(),
  moveTableAction: vi.fn(),
  deleteTableAction: vi.fn(),
  setMenuRouteAction: vi.fn(),
  revealCodesAction: vi.fn(),
}))
vi.mock('@/server/settings/paying-actions', () => ({ saveTablePayFirstAction: vi.fn() }))
vi.mock('@/lib/auth-client', () => ({ authClient: { signIn: { email: vi.fn() } } }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn(), dismiss: vi.fn() },
}))

const ACTIONS = [
  createAllCodesAction,
  issueCodeAction,
  renameTableAction,
  turnOffCodeAction,
  createAreaAction,
  renameAreaAction,
  setAreaHiddenAction,
  moveAreaAction,
  deleteAreaAction,
  createTableAction,
  setTableNumberAction,
  setTableHiddenAction,
  moveTableAction,
  deleteTableAction,
  setMenuRouteAction,
]
const OK = { ok: true, queued: true } as const
const cards = () => screen.getAllByTestId('table-card')
const cardOf = (id: string) => {
  const found = cards().find((element) => element.getAttribute('data-table-id') === id)
  if (!found) throw new Error(`no card ${id}`)
  return found
}
const areaOf = (id: string) => {
  const found = screen
    .getAllByTestId('hall')
    .find((element) => element.getAttribute('data-area-id') === id)
  if (!found) throw new Error(`no area ${id}`)
  return found
}
const AREA_MAIN = 'ar_0000000000000000000001'
const AREA_TERRACE = 'ar_0000000000000000000002'
const AREA_TABLES = 'ar_0000000000000000000003'
const CODED = 'tb_0000000000000000000002'
const PLAIN = 'tb_0000000000000000000010'
const NAMELESS = 'tb_0000000000000000000009'
const HIDDEN = 'tb_0000000000000000000004'
const SOLE = 'tb_0000000000000000000001'

/** The venue made by hand: no tags, areas as sections with their tables as cards (D194 §12). */
const byHand = (overrides: Partial<TablesView> = {}) =>
  view({ ...overrides, fromTill: false, sourceLabel: '' })

/** Opens a "more" menu by its trigger. */
async function open(user: ReturnType<typeof userEvent.setup>, scope: HTMLElement, testId: string) {
  await user.click(within(scope).getByTestId(testId))
}
const hallNames = () => screen.getAllByTestId('hall-name').map((element) => element.textContent)

beforeEach(() => {
  for (const action of ACTIONS) {
    vi.mocked(action).mockReset()
    vi.mocked(action).mockResolvedValue(OK)
  }
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
  vi.mocked(toast.warning).mockReset()
  vi.mocked(toast.message).mockReset()
  vi.mocked(toast.dismiss).mockReset()
  vi.mocked(revealCodesAction).mockReset()
  vi.mocked(revealCodesAction).mockResolvedValue({ ok: true, codes: [] })
})

describe('the Table manager at a venue made by hand', () => {
  it('counts the tables guests sit at, not the payment tables (walk P1)', () => {
    renderWithIntl(<TablesPanel view={view({ guestTotal: 3 })} />)
    expect(screen.getByTestId('tables-summary').textContent).toBe('3 tables, 1 with a code')
  })

  it('lists the tables by area, in the areas’ order, with the counts', () => {
    renderWithIntl(<TablesPanel view={byHand()} />)
    expect(hallNames()).toEqual(['Main hall', 'Terrace', 'Tables'])
    expect(screen.getByTestId('tables-summary').textContent).toBe('5 tables, 1 with a code')
    expect(
      within(areaOf(AREA_TERRACE))
        .getAllByTestId('table-card')
        .map((e) => e.getAttribute('data-number')),
    ).toEqual(['2', '10'])
    expect(within(areaOf(AREA_TERRACE)).getByTestId('hall-count').textContent).toBe('2 tables')
  })

  it('opens with an index of the areas, each a link to its section with its table count (S14)', () => {
    renderWithIntl(<TablesPanel view={byHand()} />)
    const index = screen.getByRole('navigation', { name: 'Areas' })
    const jumps = within(index).getAllByTestId('area-jump')
    // Read out as a name and a count, not "Main hall2".
    expect(jumps.map((jump) => jump.getAttribute('aria-label'))).toEqual([
      'Main hall, 2 tables',
      'Terrace, 2 tables',
      'Tables, 1 table',
    ])
    expect(screen.getByRole('link', { name: 'Terrace, 2 tables' })).toBe(jumps[1])
    for (const jump of jumps) {
      const target = jump.getAttribute('href')?.slice(1) ?? ''
      expect(document.getElementById(target)?.getAttribute('data-testid')).toBe('hall')
    }
    expect(jumps[1]?.getAttribute('href')).toBe(`#area-${AREA_TERRACE}`)
  })

  it('counts in the index what the summary counts: no payment table', () => {
    const base = byHand()
    const withPayment = byHand({
      halls: base.halls.map((hall) => ({
        ...hall,
        tables: hall.tables.map((row) =>
          row.id === PLAIN ? { ...row, isPaymentTable: true } : row,
        ),
      })),
      guestTotal: 4,
    })
    renderWithIntl(<TablesPanel view={withPayment} />)
    expect(screen.getByRole('link', { name: 'Terrace, 1 table' })).toBeTruthy()
    expect(screen.getByTestId('tables-summary').textContent).toBe('4 tables, 1 with a code')
  })

  it('leaves out of the index an area with no table guests sit at; its section stays', () => {
    const base = byHand()
    const tillOnly = byHand({
      halls: base.halls.map((hall) => ({
        ...hall,
        tables: hall.tables.map((row) =>
          row.id === SOLE ? { ...row, isPaymentTable: true } : row,
        ),
      })),
      guestTotal: 4,
    })
    renderWithIntl(<TablesPanel view={tillOnly} />)
    expect(
      screen.getAllByTestId('area-jump').map((jump) => jump.getAttribute('aria-label')),
    ).toEqual(['Main hall, 2 tables', 'Terrace, 2 tables'])
    expect(areaOf(AREA_TABLES)).toBeTruthy()
  })

  it('has no index when only one area has tables guests sit at', () => {
    const base = view()
    const oneArea = view({
      halls: base.halls.map((hall) => ({
        ...hall,
        tables: hall.id === AREA_TERRACE ? hall.tables : [],
      })),
    })
    renderWithIntl(<TablesPanel view={oneArea} />)
    expect(screen.queryByTestId('area-index')).toBeNull()
    expect(screen.getAllByTestId('hall')).toHaveLength(3)
  })

  it('has no index when the venue has a single area', () => {
    const base = view()
    renderWithIntl(<TablesPanel view={view({ halls: base.halls.slice(0, 1) })} />)
    expect(screen.queryByTestId('area-index')).toBeNull()
  })

  it('keeps the header to one sentence, and names the venue’s menu only when there is none (S14)', () => {
    const { unmount } = renderWithIntl(<TablesPanel view={byHand()} />)
    expect(
      screen.getByText('Each table can have a QR code: a guest scans it and sees the menu.'),
    ).toBeTruthy()
    expect(screen.queryByTestId('venue-menu')).toBeNull()
    expect(screen.queryByTestId('tables-source-note')).toBeNull()
    unmount()
    renderWithIntl(
      <TablesPanel
        view={byHand({ menus: [{ id: 'nd_0000000000000000000002', name: 'Draft', live: false }] })}
      />,
    )
    expect(screen.getByTestId('venue-menu').textContent).toContain('no menu yet')
  })

  it('shows for each table its number, hidden or not, and a badge only when its code is not working', () => {
    renderWithIntl(<TablesPanel view={view()} />)
    const coded = cardOf(CODED)
    // A working code has no badge (S5): only a code that is not working is marked.
    expect(within(coded).queryByTestId('code-status')).toBeNull()
    expect(screen.queryByText('Code active')).toBeNull()
    expect(within(coded).getByTestId('qr-thumb')).toBeTruthy()
    expect(within(coded).queryByTestId('table-hidden')).toBeNull()
    const plain = cardOf(PLAIN)
    expect(within(plain).getByTestId('code-status').textContent).toBe('No code')
    expect(within(plain).queryByTestId('qr-thumb')).toBeNull()
    expect(within(cardOf(HIDDEN)).getByTestId('table-hidden').textContent).toBe('Hidden')
    // A table with neither a number nor a name says so.
    expect(within(cardOf(NAMELESS)).getByText('from barsy: no number')).toBeTruthy()
  })

  it('labels the name field as the name guests see, naming the till’s number only once (S14)', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={view()} />)
    const card = cardOf(CODED)
    await user.click(within(card).getByTestId('table-rename-open'))
    const box = within(card).getByLabelText('Name guests see') as HTMLInputElement
    expect(box).toBe(within(card).getByTestId('table-rename-input'))
    // Not renamed: the empty box says what guests see, and no line repeats the number.
    expect(box.placeholder).toBe('Same as in barsy (2)')
    expect(within(card).queryByTestId('table-number')).toBeNull()
    // A till’s number cannot be typed over.
    expect(within(card).queryByTestId('table-number-input')).toBeNull()
  })

  it('names the till’s number under a table that guests see by another name', () => {
    const base = view()
    const renamed = view({
      halls: base.halls.map((hall) => ({
        ...hall,
        tables: hall.tables.map((row) =>
          row.id === CODED ? { ...row, label: 'Window', shownAs: 'Window' } : row,
        ),
      })),
    })
    renderWithIntl(<TablesPanel view={renamed} />)
    expect(within(cardOf(CODED)).getByTestId('table-number').textContent).toBe('from barsy: 2')
  })

  it('a code of a hidden table or of a table in a hidden area is paused: no picture, no address', () => {
    const base = view()
    const paused = view({
      halls: base.halls.map((hall) =>
        hall.id === AREA_TERRACE
          ? {
              ...hall,
              isPublic: false,
              tables: hall.tables.map((row) => ({ ...row, qrSvg: null, address: null })),
            }
          : hall,
      ),
      coded: 0,
    })
    renderWithIntl(<TablesPanel view={paused} />)
    expect(within(cardOf(CODED)).getByTestId('code-status').textContent).toBe('Code paused')
    expect(within(cardOf(CODED)).queryByTestId('qr-thumb')).toBeNull()
    expect(within(areaOf(AREA_TERRACE)).getByTestId('hall-hidden').textContent).toBe('Hidden')
  })

  it('draws the code as a black-on-white picture, never as markup of its own', () => {
    renderWithIntl(<TablesPanel view={view()} />)
    const picture = within(cardOf(CODED)).getByTestId('qr-picture') as HTMLImageElement
    expect(picture.tagName).toBe('IMG')
    expect(decodeURIComponent(picture.src.replace('data:image/svg+xml;utf8,', ''))).toBe(SVG)
    expect(picture.alt).toBe('QR code of table 2')
    // No SVG was injected into the page itself.
    expect(document.querySelector('svg path[d="M0 0h1v1H0z"]')).toBeNull()
  })

  it('opens the code large with its address, and offers PNG and SVG downloads there', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={view()} />)
    await user.click(
      within(cardOf(CODED)).getByRole('button', { name: 'Enlarge the QR code of table 2' }),
    )
    const dialog = await screen.findByTestId('qr-dialog')
    expect(within(dialog).getByTestId('qr-dialog-address').textContent).toBe(
      `http://localhost:3000/t/${TOKEN_A}`,
    )
    const png = within(dialog).getByTestId('download-png') as HTMLAnchorElement
    const svg = within(dialog).getByTestId('download-svg') as HTMLAnchorElement
    expect(png.getAttribute('href')).toBe(`/api/tables/${CODED}/qr?format=png`)
    expect(svg.getAttribute('href')).toBe(`/api/tables/${CODED}/qr?format=svg`)
    expect(png.hasAttribute('download')).toBe(true)
  })

  it('asks the worker for its codes once the page is up, and not again when an action refreshes it', async () => {
    const base = view()
    /** The tab as the server draws it (#70): table 2's code named by `key`, not yet revealed. */
    const drawnBy = (key: string): TablesView => ({
      ...base,
      sample: null,
      halls: base.halls.map((hall) => ({
        ...hall,
        tables: hall.tables.map((row) =>
          row.id === CODED ? { ...row, codeKey: key, address: null, qrSvg: null } : row,
        ),
      })),
    })
    const address = `http://localhost:3000/t/${TOKEN_A}`
    vi.mocked(revealCodesAction).mockResolvedValue({
      ok: true,
      codes: [{ id: CODED, codeKey: 'key-a', token: TOKEN_A, address, qrSvg: SVG }],
    })
    const { rerender } = renderWithIntl(<TablesPanel view={drawnBy('key-a')} />)
    expect(within(cardOf(CODED)).queryByTestId('qr-thumb')).toBeNull()
    await waitFor(() => expect(within(cardOf(CODED)).getByTestId('qr-thumb')).toBeTruthy())
    expect(revealCodesAction).toHaveBeenCalledTimes(1)
    expect(revealCodesAction).toHaveBeenCalledWith({ venueId: VENUE_ID, tableIds: [CODED] })
    expect(screen.getByTestId('open-test-link').getAttribute('href')).toBe(address)

    // An action's refresh brings the same codes: nothing is asked again, the picture stays.
    rerender(<TablesPanel view={drawnBy('key-a')} />)
    expect(within(cardOf(CODED)).getByTestId('qr-thumb')).toBeTruthy()
    expect(revealCodesAction).toHaveBeenCalledTimes(1)

    // A new code is asked for on its own; one the worker does not give draws none, once.
    vi.mocked(revealCodesAction).mockResolvedValue({ ok: false, error: 'failed' })
    rerender(<TablesPanel view={drawnBy('key-b')} />)
    await waitFor(() => expect(revealCodesAction).toHaveBeenCalledTimes(2))
    expect(revealCodesAction).toHaveBeenLastCalledWith({ venueId: VENUE_ID, tableIds: [CODED] })
    expect(within(cardOf(CODED)).queryByTestId('qr-thumb')).toBeNull()
    rerender(<TablesPanel view={drawnBy('key-b')} />)
    expect(revealCodesAction).toHaveBeenCalledTimes(2)
  })

  describe('when the worker cannot show the codes (#441)', () => {
    /** The tab as the server draws it: table 2 has a code the page has not been given yet. */
    const unrevealed = (): TablesView => {
      const base = view()
      return {
        ...base,
        sample: null,
        halls: base.halls.map((hall) => ({
          ...hall,
          tables: hall.tables.map((row) =>
            row.id === CODED ? { ...row, codeKey: 'key-a', address: null, qrSvg: null } : row,
          ),
        })),
      }
    }
    const LINE = "The codes can't be shown right now."
    /** The failure is said once, as the error toast that stays (#1037): never text on the card. */
    const failureLine = () =>
      vi.mocked(toast.error).mock.calls.filter(([text]) => text === LINE).length > 0 ? LINE : null
    const failureToasts = () => vi.mocked(toast.error).mock.calls.filter(([text]) => text === LINE)

    it.each([
      ['fails', { ok: false, error: 'failed' } as const],
      ['gives no code', { ok: true, codes: [] } as const],
    ])('says so, with a way to try again, when the reveal %s', async (_name, answer) => {
      vi.mocked(revealCodesAction).mockResolvedValue(answer)
      renderWithIntl(<TablesPanel view={unrevealed()} />)
      // While the answer is awaited the tab says it is loading, never the failure.
      expect(screen.getByText('Loading the codes…')).toBeTruthy()
      expect(failureLine()).toBeNull()
      await waitFor(() => expect(failureLine()).toBeTruthy())
      expect(failureToasts()[0]?.[1]).toMatchObject({
        duration: Number.POSITIVE_INFINITY,
        closeButton: true,
      })
      expect(screen.queryByText(LINE)).toBeNull()
      expect(screen.queryByText('Loading the codes…')).toBeNull()
      expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
      expect((screen.getByTestId('open-test-link') as HTMLButtonElement).disabled).toBe(true)
    })

    it('says so when the call itself throws', async () => {
      vi.mocked(revealCodesAction).mockRejectedValue(new Error('network'))
      renderWithIntl(<TablesPanel view={unrevealed()} />)
      await waitFor(() => expect(failureLine()).toBeTruthy())
      expect(screen.queryByText('Loading the codes…')).toBeNull()
    })

    it('asks once more on Try again, and shows the codes when they come', async () => {
      vi.mocked(revealCodesAction).mockResolvedValue({ ok: false, error: 'failed' })
      const user = userEvent.setup({ delay: null })
      renderWithIntl(<TablesPanel view={unrevealed()} />)
      await waitFor(() => expect(failureLine()).toBeTruthy())
      expect(revealCodesAction).toHaveBeenCalledTimes(1)

      const address = `http://localhost:3000/t/${TOKEN_A}`
      vi.mocked(revealCodesAction).mockResolvedValue({
        ok: true,
        codes: [{ id: CODED, codeKey: 'key-a', token: TOKEN_A, address, qrSvg: SVG }],
      })
      await user.click(screen.getByRole('button', { name: 'Try again' }))
      await waitFor(() =>
        expect(screen.getByTestId('open-test-link').getAttribute('href')).toBe(address),
      )
      expect(revealCodesAction).toHaveBeenCalledTimes(2)
      expect(revealCodesAction).toHaveBeenLastCalledWith({ venueId: VENUE_ID, tableIds: [CODED] })
      expect(toast.dismiss).toHaveBeenCalled()
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    })

    it('asks exactly once per click, and shows the line again when the retry fails too', async () => {
      vi.mocked(revealCodesAction).mockResolvedValue({ ok: true, codes: [] })
      const user = userEvent.setup({ delay: null })
      renderWithIntl(<TablesPanel view={unrevealed()} />)
      await waitFor(() => expect(failureLine()).toBeTruthy())
      await user.click(screen.getByRole('button', { name: 'Try again' }))
      await waitFor(() => expect(revealCodesAction).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(failureToasts()).toHaveLength(2))
      expect(revealCodesAction).toHaveBeenCalledTimes(2)
    })

    it('says nothing of the kind when no table has a code', async () => {
      renderWithIntl(<TablesPanel view={view({ coded: 0, sample: null })} />)
      expect(failureLine()).toBeNull()
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
      expect(screen.getByText('Create a code for a table first, then test the link.')).toBeTruthy()
    })

    it('reads in Bulgarian', async () => {
      vi.mocked(revealCodesAction).mockResolvedValue({ ok: false, error: 'failed' })
      renderWithIntl(<TablesPanel view={unrevealed()} />, { locale: 'bg' })
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          'Кодовете не се показват в момента.',
          expect.anything(),
        ),
      )
      expect(screen.getByRole('button', { name: 'Опитай пак' })).toBeTruthy()
    })
  })

  it('creates codes for all tables and says how many, and what was left out', async () => {
    vi.mocked(createAllCodesAction).mockResolvedValue({
      ok: true,
      queued: true,
      issued: 4,
      skippedNoLabel: 1,
    })
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={byHand()} />)
    await user.click(screen.getByTestId('create-all'))
    await waitFor(() => expect(createAllCodesAction).toHaveBeenCalledWith({ venueId: VENUE_ID }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('4 codes created.'))
    expect(toast.warning).toHaveBeenCalledWith(
      '1 table was left out: it has no number and no name.',
    )
  })

  it('says so when every table already had a code, and warns when the files are late', async () => {
    vi.mocked(createAllCodesAction).mockResolvedValue({
      ok: true,
      queued: false,
      issued: 0,
      skippedNoLabel: 0,
    })
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={byHand()} />)
    await user.click(screen.getByTestId('create-all'))
    await waitFor(() =>
      expect(toast.message).toHaveBeenCalledWith('Every table already has a code.'),
    )
    expect(toast.warning).toHaveBeenCalledWith(
      expect.stringContaining('could not be refreshed yet'),
    )
  })

  it('creates one code from the card’s menu', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={byHand()} />)
    await open(user, cardOf(PLAIN), 'table-menu')
    await user.click(await screen.findByTestId('create-code'))
    await waitFor(() =>
      expect(issueCodeAction).toHaveBeenCalledWith({ venueId: VENUE_ID, tableId: PLAIN }),
    )
    expect(toast.success).toHaveBeenCalledWith('Code created.')
  })

  it('asks before a new code: the printed sticker stops working; Keeping the old code changes nothing', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={view()} />)
    await open(user, cardOf(CODED), 'table-menu')
    await user.click(await screen.findByTestId('new-code'))
    const dialog = await screen.findByTestId('confirm-new-code')
    expect(within(dialog).getByText('Make a new code for table 2?')).toBeTruthy()
    expect(
      within(dialog).getByText(/Stickers already printed with the old code stop working/),
    ).toBeTruthy()
    await user.click(within(dialog).getByRole('button', { name: 'Keep the old code' }))
    expect(issueCodeAction).not.toHaveBeenCalled()

    await open(user, cardOf(CODED), 'table-menu')
    await user.click(await screen.findByTestId('new-code'))
    await user.click(
      within(await screen.findByTestId('confirm-new-code')).getByRole('button', {
        name: 'Make new code',
      }),
    )
    await waitFor(() =>
      expect(issueCodeAction).toHaveBeenCalledWith({ venueId: VENUE_ID, tableId: CODED }),
    )
    expect(toast.success).toHaveBeenCalledWith('New code made. The old one stopped working.')
  })

  it('asks before turning a code off', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={byHand()} />)
    await open(user, cardOf(CODED), 'table-menu')
    await user.click(await screen.findByTestId('turn-off-code'))
    await user.click(
      within(await screen.findByTestId('confirm-turn-off-code')).getByRole('button', {
        name: 'Keep the code on',
      }),
    )
    expect(turnOffCodeAction).not.toHaveBeenCalled()
    await open(user, cardOf(CODED), 'table-menu')
    await user.click(await screen.findByTestId('turn-off-code'))
    await user.click(
      within(await screen.findByTestId('confirm-turn-off-code')).getByRole('button', {
        name: 'Turn off',
      }),
    )
    await waitFor(() =>
      expect(turnOffCodeAction).toHaveBeenCalledWith({ venueId: VENUE_ID, tableId: CODED }),
    )
    expect(toast.success).toHaveBeenCalledWith('Code turned off.')
  })

  it('renames a table with the pencil: Enter saves, an empty name clears it', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={view()} />)
    const card = cardOf(PLAIN)
    // The name is text until the pencil opens it.
    expect(within(card).queryByTestId('table-rename')).toBeNull()
    await user.click(within(card).getByTestId('table-rename-open'))
    const box = within(card).getByTestId('table-rename-input') as HTMLInputElement
    expect(box.placeholder).toBe('Same as in barsy (10)')
    await user.type(box, 'VIP corner{Enter}')
    await waitFor(() =>
      expect(renameTableAction).toHaveBeenCalledWith({
        venueId: VENUE_ID,
        tableId: PLAIN,
        label: 'VIP corner',
      }),
    )
    expect(toast.success).toHaveBeenCalledWith('Name saved.')
    expect(within(card).queryByTestId('table-rename')).toBeNull()

    // A name that is not changed saves nothing.
    vi.mocked(renameTableAction).mockClear()
    await user.click(within(cardOf(CODED)).getByTestId('table-rename-open'))
    await user.keyboard('{Enter}')
    expect(renameTableAction).not.toHaveBeenCalled()
  })

  it('cancels a table’s rename with Escape and saves nothing', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={view()} />)
    const card = cardOf(PLAIN)
    await user.click(within(card).getByTestId('table-rename-open'))
    await user.type(within(card).getByTestId('table-rename-input'), 'VIP corner{Escape}')
    expect(within(card).queryByTestId('table-rename')).toBeNull()
    expect(renameTableAction).not.toHaveBeenCalled()
    expect(within(card).getByTestId('table-name-text').textContent).toBe('10')
  })

  it('clears a table’s own name when it is emptied', async () => {
    const base = view()
    const named = view({
      halls: base.halls.map((hall) => ({
        ...hall,
        tables: hall.tables.map((row) =>
          row.id === CODED ? { ...row, label: 'Window', shownAs: 'Window' } : row,
        ),
      })),
    })
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={named} />)
    const card = cardOf(CODED)
    await user.click(within(card).getByTestId('table-rename-open'))
    await user.clear(within(card).getByTestId('table-rename-input'))
    await user.keyboard('{Enter}')
    await waitFor(() =>
      expect(renameTableAction).toHaveBeenCalledWith({
        venueId: VENUE_ID,
        tableId: CODED,
        label: null,
      }),
    )
  })

  it('shows why an action failed as the error toast, and keeps the old name', async () => {
    vi.mocked(renameTableAction).mockResolvedValue({ ok: false, error: 'no_label' })
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={view()} />)
    const card = cardOf(NAMELESS)
    await user.click(within(card).getByTestId('table-rename-open'))
    await user.type(within(card).getByTestId('table-rename-input'), 'x{Enter}')
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('A table needs a name or a number.'),
    )
    expect(within(card).getByTestId('table-name-text').textContent).toBe('no number')
  })

  it('links to the print sheet in a new tab once there is a code, and shows nothing before (R2)', () => {
    const { unmount } = renderWithIntl(<TablesPanel view={view()} />)
    const link = screen.getByTestId('print-sheet-link') as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe(`/venues/${VENUE_ID}/tables/print`)
    expect(link.target).toBe('_blank')
    unmount()
    renderWithIntl(<TablesPanel view={view({ coded: 0 })} />)
    expect(screen.queryByTestId('print-sheet-link')).toBeNull()
  })

  it('counts the missing codes as core picks them: shown tables in shown areas, no payment table', () => {
    const base = view()
    // VIP is hidden and 2 has a code: the nameless table, 10 and 1 are missing.
    expect(missingCodes(base)).toBe(3)
    const withPayment = view({
      halls: base.halls.map((hall) => ({
        ...hall,
        isPublic: hall.id !== AREA_MAIN,
        tables: hall.tables.map((row) =>
          row.id === SOLE ? { ...row, isPaymentTable: true } : row,
        ),
      })),
    })
    expect(missingCodes(withPayment)).toBe(1)
  })

  it('makes creating the missing codes the one main action, then the print sheet (R1)', () => {
    const { unmount } = renderWithIntl(<TablesPanel view={byHand()} />)
    expect(screen.getByTestId('create-all').textContent).toBe('Create the 3 missing codes')
    expect(screen.getByTestId('print-sheet-link').getAttribute('data-primary')).toBe('false')
    unmount()

    const base = byHand()
    const allCoded = byHand({
      halls: base.halls.map((hall) => ({
        ...hall,
        tables: hall.tables.map((row) => (row.isPublic ? { ...row, hasCode: true } : row)),
      })),
      coded: 4,
    })
    renderWithIntl(<TablesPanel view={allCoded} />)
    expect(screen.queryByTestId('create-all')).toBeNull()
    expect(screen.getByTestId('print-sheet-link').getAttribute('data-primary')).toBe('true')
  })

  it('names a single missing code in the singular', () => {
    const base = byHand()
    const one = byHand({
      halls: base.halls.map((hall) => ({
        ...hall,
        tables: hall.tables.map((row) =>
          row.isPublic && row.id !== PLAIN ? { ...row, hasCode: true } : row,
        ),
      })),
      coded: 3,
    })
    renderWithIntl(<TablesPanel view={one} />)
    expect(screen.getByTestId('create-all').textContent).toBe('Create the missing code')
  })

  it('has an empty state that sends the manager to the venue’s Menu source, naming the till', () => {
    renderWithIntl(<TablesPanel view={view({ halls: [], total: 0, coded: 0, sample: null })} />)
    expect(screen.getByText('No tables yet')).toBeTruthy()
    expect(screen.getByText(/Areas and tables come from barsy\./)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Go to Source' }).getAttribute('href')).toBe(
      `/venues/${VENUE_ID}/settings#menu-source`,
    )
    expect(screen.queryByTestId('create-all')).toBeNull()
  })
})

describe('an area at a POS venue', () => {
  it('can be renamed, hidden and moved, never created, deleted or given tables', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={view()} />)
    const terrace = areaOf(AREA_TERRACE)
    expect(within(terrace).queryByTestId('add-table')).toBeNull()
    expect(screen.queryByTestId('add-area')).toBeNull()

    await open(user, terrace, 'hall-menu')
    expect(await screen.findByTestId('toggle-hall-hidden')).toBeTruthy()
    expect(screen.getByTestId('move-hall-up')).toBeTruthy()
    expect(screen.getByTestId('move-hall-down')).toBeTruthy()
    expect(screen.queryByTestId('delete-hall')).toBeNull()
  })

  it('is renamed with the pencil: Enter saves, an unchanged name saves nothing', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={view()} />)
    const terrace = areaOf(AREA_TERRACE)
    expect(within(terrace).queryByTestId('hall-rename')).toBeNull()
    await user.click(within(terrace).getByTestId('hall-rename-open'))
    await user.keyboard('{Enter}')
    expect(renameAreaAction).not.toHaveBeenCalled()
    await user.click(within(terrace).getByTestId('hall-rename-open'))
    const box = within(terrace).getByTestId('hall-rename-input') as HTMLInputElement
    expect(box.value).toBe('Terrace')
    await user.clear(box)
    await user.type(box, 'Roof{Enter}')
    await waitFor(() =>
      expect(renameAreaAction).toHaveBeenCalledWith({
        venueId: VENUE_ID,
        areaId: AREA_TERRACE,
        name: 'Roof',
      }),
    )
    expect(toast.success).toHaveBeenCalledWith('Area name saved.')
  })

  it('cancels an area’s rename with Escape, and never saves an empty name', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={view()} />)
    const terrace = areaOf(AREA_TERRACE)
    await user.click(within(terrace).getByTestId('hall-rename-open'))
    await user.type(within(terrace).getByTestId('hall-rename-input'), 'Roof{Escape}')
    expect(within(terrace).queryByTestId('hall-rename')).toBeNull()
    expect(within(terrace).getByTestId('hall-name').textContent).toBe('Terrace')
    await user.click(within(terrace).getByTestId('hall-rename-open'))
    await user.clear(within(terrace).getByTestId('hall-rename-input'))
    await user.keyboard('{Enter}')
    expect(renameAreaAction).not.toHaveBeenCalled()
  })

  it('is hidden or shown, and moved up or down by its place in the list', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={view()} />)
    await open(user, areaOf(AREA_TERRACE), 'hall-menu')
    await user.click(await screen.findByTestId('toggle-hall-hidden'))
    await waitFor(() =>
      expect(setAreaHiddenAction).toHaveBeenCalledWith({
        venueId: VENUE_ID,
        areaId: AREA_TERRACE,
        hidden: true,
      }),
    )
    expect(toast.success).toHaveBeenCalledWith('Area hidden. Its codes are paused.')

    await open(user, areaOf(AREA_TERRACE), 'hall-menu')
    await user.click(await screen.findByTestId('move-hall-up'))
    await waitFor(() =>
      expect(moveAreaAction).toHaveBeenCalledWith({
        venueId: VENUE_ID,
        areaId: AREA_TERRACE,
        position: 0,
      }),
    )
    await open(user, areaOf(AREA_TERRACE), 'hall-menu')
    await user.click(await screen.findByTestId('move-hall-down'))
    await waitFor(() =>
      expect(moveAreaAction).toHaveBeenLastCalledWith({
        venueId: VENUE_ID,
        areaId: AREA_TERRACE,
        position: 2,
      }),
    )
  })

  it('cannot go above the first place or below the last', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={view()} />)
    await open(user, areaOf(AREA_MAIN), 'hall-menu')
    expect((await screen.findByTestId('move-hall-up')).getAttribute('data-disabled')).not.toBeNull()
    await user.keyboard('{Escape}')
    await open(user, areaOf(AREA_TABLES), 'hall-menu')
    expect(
      (await screen.findByTestId('move-hall-down')).getAttribute('data-disabled'),
    ).not.toBeNull()
  })
})

describe('a Guest table at a POS venue', () => {
  it('can be hidden and shown, and has no code buttons, no move and no delete: its tag does the rest (D194)', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={view()} />)
    await open(user, cardOf(CODED), 'table-menu')
    expect(await screen.findByTestId('toggle-hidden')).toBeTruthy()
    expect(screen.getByTestId('new-code')).toBeTruthy()
    for (const gone of [
      'create-code',
      'turn-off-code',
      'mark-payment-table',
      'move-up',
      'move-down',
      'move-to',
      'delete-table',
    ]) {
      expect(screen.queryByTestId(gone)).toBeNull()
    }
  })

  it('hides a shown table and shows a hidden one', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={view()} />)
    await open(user, cardOf(CODED), 'table-menu')
    await user.click(await screen.findByTestId('toggle-hidden'))
    await waitFor(() =>
      expect(setTableHiddenAction).toHaveBeenCalledWith({
        venueId: VENUE_ID,
        tableId: CODED,
        hidden: true,
      }),
    )
    await open(user, cardOf(HIDDEN), 'table-menu')
    await user.click(await screen.findByTestId('toggle-hidden'))
    await waitFor(() =>
      expect(setTableHiddenAction).toHaveBeenLastCalledWith({
        venueId: VENUE_ID,
        tableId: HIDDEN,
        hidden: false,
      }),
    )
    expect(toast.success).toHaveBeenLastCalledWith('Table shown.')
  })

  it('a table without a code has no Create code: the Guest tag gives it one', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={view()} />)
    await open(user, cardOf(PLAIN), 'table-menu')
    expect(await screen.findByTestId('toggle-hidden')).toBeTruthy()
    expect(screen.queryByTestId('create-code')).toBeNull()
    expect(screen.queryByTestId('new-code')).toBeNull()
  })
})

describe('a venue made by hand', () => {
  const hand = (overrides = {}) => view({ fromTill: false, sourceLabel: '', ...overrides })

  it('adds and removes areas and tables, and says that the owner makes them', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={hand()} />)
    expect(screen.getByTestId('add-area')).toBeTruthy()
    expect(within(areaOf(AREA_TERRACE)).getByTestId('add-table')).toBeTruthy()

    await open(user, areaOf(AREA_TERRACE), 'hall-menu')
    expect(await screen.findByTestId('delete-hall')).toBeTruthy()
    await user.keyboard('{Escape}')
    await open(user, cardOf(CODED), 'table-menu')
    expect(await screen.findByTestId('delete-table')).toBeTruthy()
    // One "Move to…" item lists only the other areas.
    expect(screen.getAllByTestId('move-to').map((item) => item.textContent)).toEqual(['Move to…'])
    expect(screen.queryByTestId('move-to-area')).toBeNull()
    await user.click(screen.getByTestId('move-to'))
    expect((await screen.findAllByTestId('move-to-area')).map((item) => item.textContent)).toEqual([
      'Main hall',
      'Tables',
    ])
  })

  it('shows a number box on each table instead of the till’s number, and saves it', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={hand()} />)
    const card = cardOf(PLAIN)
    expect(within(card).queryByTestId('table-number')).toBeNull()
    const box = within(card).getByTestId('table-number-input') as HTMLInputElement
    expect(box.value).toBe('10')
    await user.clear(box)
    await user.type(box, '11')
    await user.tab()
    await waitFor(() =>
      expect(setTableNumberAction).toHaveBeenCalledWith({
        venueId: VENUE_ID,
        tableId: PLAIN,
        number: '11',
      }),
    )
    expect(toast.success).toHaveBeenCalledWith('Number saved.')
  })

  it('adds an area by its name in a dialog, and closes it', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={hand()} />)
    // No inline form: a button opens the dialog.
    expect(screen.queryByTestId('add-area-form')).toBeNull()
    await user.click(screen.getByTestId('add-area'))
    const dialog = await screen.findByTestId('add-area-dialog')
    expect(
      within(dialog).getByText('Add area', { selector: '[data-slot="dialog-title"]' }),
    ).toBeTruthy()
    const submit = within(dialog).getByTestId('new-area-submit') as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    await user.type(within(dialog).getByTestId('new-area-name'), 'Garden')
    await user.click(submit)
    await waitFor(() =>
      expect(createAreaAction).toHaveBeenCalledWith({ venueId: VENUE_ID, name: 'Garden' }),
    )
    expect(toast.success).toHaveBeenCalledWith('Area added.')
    await waitFor(() => expect(screen.queryByTestId('add-area-dialog')).toBeNull())
  })

  it('cancels the add-area dialog without adding anything', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={hand()} />)
    await user.click(screen.getByTestId('add-area'))
    const dialog = await screen.findByTestId('add-area-dialog')
    await user.type(within(dialog).getByTestId('new-area-name'), 'Garden')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByTestId('add-area-dialog')).toBeNull())
    expect(createAreaAction).not.toHaveBeenCalled()
  })

  it('adds a table with a number and a name to an area, in a dialog', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={hand()} />)
    expect(screen.queryByTestId('add-table-form')).toBeNull()
    await user.click(within(areaOf(AREA_TERRACE)).getByTestId('add-table'))
    const form = await screen.findByTestId('add-table-form')
    const submit = within(form).getByTestId('new-table-submit') as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    await user.type(within(form).getByTestId('new-table-number'), '12')
    await user.type(within(form).getByTestId('new-table-name'), 'Sofa')
    await user.click(submit)
    await waitFor(() =>
      expect(createTableAction).toHaveBeenCalledWith({
        venueId: VENUE_ID,
        areaId: AREA_TERRACE,
        number: '12',
        name: 'Sofa',
      }),
    )
    expect(toast.success).toHaveBeenCalledWith('Table added.')
    await waitFor(() => expect(screen.queryByTestId('add-table-dialog')).toBeNull())
  })

  it('asks before deleting a table, and before deleting an area', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={hand()} />)
    await open(user, cardOf(CODED), 'table-menu')
    await user.click(await screen.findByTestId('delete-table'))
    const dialog = await screen.findByTestId('confirm-delete-table')
    expect(within(dialog).getByText('Delete table 2?')).toBeTruthy()
    expect(deleteTableAction).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Keep table' }))
    expect(deleteTableAction).not.toHaveBeenCalled()
    await open(user, cardOf(CODED), 'table-menu')
    await user.click(await screen.findByTestId('delete-table'))
    await user.click(
      within(await screen.findByTestId('confirm-delete-table')).getByRole('button', {
        name: 'Delete table',
      }),
    )
    await waitFor(() =>
      expect(deleteTableAction).toHaveBeenCalledWith({ venueId: VENUE_ID, tableId: CODED }),
    )
    expect(toast.success).toHaveBeenCalledWith('Table deleted.')

    await open(user, areaOf(AREA_TABLES), 'hall-menu')
    await user.click(await screen.findByTestId('delete-hall'))
    const areaDialog = await screen.findByTestId('confirm-delete-area')
    expect(within(areaDialog).getByText('Delete the area Tables?')).toBeTruthy()
    await user.click(within(areaDialog).getByRole('button', { name: 'Delete area' }))
    await waitFor(() =>
      expect(deleteAreaAction).toHaveBeenCalledWith({ venueId: VENUE_ID, areaId: AREA_TABLES }),
    )
  })

  it('moves a table to the end of another area', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={hand()} />)
    await open(user, cardOf(SOLE), 'table-menu')
    await user.click(await screen.findByTestId('move-to'))
    const items = await screen.findAllByTestId('move-to-area')
    // The submenu's pointer handling wants real delays between events.
    await userEvent.click(items.find((item) => item.textContent === 'Terrace') as HTMLElement)
    await waitFor(() =>
      expect(moveTableAction).toHaveBeenCalledWith({
        venueId: VENUE_ID,
        tableId: SOLE,
        areaId: AREA_TERRACE,
        position: 2,
      }),
    )
  })

  it('has an empty state with only the add-area form while there is no area', () => {
    renderWithIntl(<TablesPanel view={hand({ halls: [], total: 0, coded: 0, sample: null })} />)
    expect(screen.getByTestId('areas-empty').textContent).toContain('No areas yet')
    expect(screen.getByTestId('add-area')).toBeTruthy()
    expect(screen.queryByTestId('tables-empty')).toBeNull()
    expect(screen.queryByTestId('create-all')).toBeNull()
  })

  it('shows an area with no table as the empty block, with one button that adds a table', async () => {
    const user = userEvent.setup({ delay: null })
    const base = hand()
    renderWithIntl(
      <TablesPanel
        view={hand({
          halls: base.halls.map((h) => (h.id === AREA_TABLES ? { ...h, tables: [] } : h)),
          total: 4,
          guestTotal: 4,
        })}
      />,
    )
    const empty = within(areaOf(AREA_TABLES)).getByTestId('hall-empty')
    expect(empty.getAttribute('data-slot')).toBe('empty')
    expect(within(empty).getByText('No tables in this area yet.')).toBeTruthy()
    const button = within(empty).getByRole('button', { name: 'New table' })
    await user.click(button)
    expect(await screen.findByTestId('add-table-dialog')).toBeTruthy()
  })

  it('gives somebody who may add no table no button in the empty block', () => {
    const base = hand()
    renderWithIntl(
      <TablesPanel
        view={hand({
          held: [],
          halls: base.halls.map((h) => (h.id === AREA_TABLES ? { ...h, tables: [] } : h)),
        })}
      />,
    )
    const empty = within(areaOf(AREA_TABLES)).getByTestId('hall-empty')
    expect(within(empty).queryByRole('button')).toBeNull()
  })
})

describe('somebody who may only open the tab', () => {
  it('reads the areas and tables, is told their role does not show the codes, and gets none (S25)', () => {
    renderWithIntl(<TablesPanel view={view({ held: [] })} />)
    expect(screen.getByTestId('tables-codes-hidden').textContent).toBe(
      "Your role doesn't include seeing the codes. Ask someone whose role does.",
    )
    for (const id of [
      'create-all',
      'print-sheet-link',
      'qr-address-card',
      'qr-thumb',
      'table-menu',
      'hall-menu',
      'table-rename-open',
      'hall-rename-open',
      'route-select',
      'add-table',
      'add-area',
    ]) {
      expect(screen.queryByTestId(id)).toBeNull()
    }
    expect(within(cardOf(CODED)).getByTestId('table-name-text').textContent).toBe('2')
    // The name of an area is text, and the menu each shows is read out.
    expect(screen.getAllByTestId('hall-name').map((e) => e.textContent)).toEqual([
      'Main hall',
      'Terrace',
      'Tables',
    ])
    // Who cannot open the picker reads the area's menu as text; a card says nothing without its own choice.
    expect(within(areaOf(AREA_TERRACE)).getByTestId('route-text').textContent).toBe(
      "The venue's menu (Main menu)",
    )
    expect(within(cardOf(CODED)).queryByTestId('table-own-menu')).toBeNull()
  })

  it('keeps the area index, which changes nothing', () => {
    renderWithIntl(<TablesPanel view={byHand({ held: [] })} />)
    expect(screen.getAllByTestId('area-jump')).toHaveLength(3)
  })
})

describe('in Bulgarian', () => {
  it('reads in Bulgarian, naming the POS', async () => {
    renderWithIntl(<TablesPanel view={view()} />, { locale: 'bg' })
    expect(screen.getByText('Управление на масите')).toBeTruthy()
    expect(screen.getByTestId('tables-summary').textContent).toBe('5 маси, 1 с код')
    // The tag gives a table its code: no "create the missing codes" at a POS venue.
    expect(screen.queryByTestId('create-all')).toBeNull()
    await userEvent
      .setup({ delay: null })
      .click(within(cardOf(CODED)).getByTestId('table-rename-open'))
    const box = within(cardOf(CODED)).getByTestId('table-rename-input') as HTMLInputElement
    expect(box.placeholder).toBe('Като в barsy (2)')
    expect(within(areaOf(AREA_TERRACE)).getByTestId('route-select').textContent).toBe(
      'Менюто на заведението',
    )
    expect(screen.getAllByTestId('tag-control')).toHaveLength(5)
    expect(screen.getAllByTestId('tag-guest')[0]?.textContent).toBe('За гости')
    expect(hallNames().at(-1)).toBe('Tables')
  })

  it('reads the hand-made venue in Bulgarian, with its area index and Move to…', async () => {
    renderWithIntl(<TablesPanel view={byHand()} />, { locale: 'bg' })
    await userEvent.setup({ delay: null }).click(within(cardOf(CODED)).getByTestId('table-menu'))
    expect((await screen.findByTestId('move-to')).textContent).toBe('Премести в…')
    await userEvent.setup({ delay: null }).keyboard('{Escape}')
    expect(screen.getByTestId('create-all').textContent).toBe('Създай липсващите 3 кода')
    expect(screen.getByRole('navigation', { name: 'Зони' })).toBeTruthy()
  })

  it('says in Bulgarian that the role does not include the codes', () => {
    renderWithIntl(<TablesPanel view={byHand({ held: [] })} />, { locale: 'bg' })
    expect(screen.getByTestId('tables-codes-hidden').textContent).toBe(
      'Ролята ви не включва преглед на кодовете. Обърнете се към човек, чиято роля го позволява.',
    )
    expect(screen.getByRole('link', { name: 'Terrace, 2 маси' })).toBeTruthy()
  })
})

/** The terrace's first table with its own menu, and its second with its own pay first. */
function ownChoices(options: { menu?: string; payFirst?: boolean | null } = {}): TablesView {
  const base = byHand({ payFirst: { email: 'owner@example.com' } })
  const shown = (own: boolean | null) => ({
    own,
    applies: own ?? true,
    level: own === null ? ('venue' as const) : ('table' as const),
    inherited: { applies: true, level: 'venue' as const },
  })
  return {
    ...base,
    halls: base.halls.map((hall) => ({
      ...hall,
      tables: hall.tables.map((table) => ({
        ...table,
        routeMenuId: table.id === CODED ? (options.menu ?? null) : null,
        payFirst: shown(table.id === CODED ? (options.payFirst ?? null) : null),
      })),
    })),
  }
}

describe('the pickers behind a card’s "…" (#1036)', () => {
  it('draws no Menu line and no menu picker, and a Pay first Select with no badge, on a table without its own choice', () => {
    renderWithIntl(<TablesPanel view={ownChoices()} />)
    const card = cardOf(CODED)
    expect(within(card).queryByTestId('table-own-menu')).toBeNull()
    expect(within(card).queryByTestId('table-own-pay-first')).toBeNull()
    expect(within(card).queryByTestId('route-select')).toBeNull()
    expect(within(card).getByTestId('pay-first-select')).toBeTruthy()
    expect(within(card).queryByTestId('pay-first-overrides')).toBeNull()
    expect(within(card).queryByText(/^Menu:/)).toBeNull()
  })

  it('draws the Menu line and the Pay first Select of a table that has its own choice', () => {
    renderWithIntl(<TablesPanel view={ownChoices({ menu: COCKTAILS, payFirst: false })} />)
    const card = cardOf(CODED)
    expect(within(card).getByTestId('table-own-menu').textContent).toBe('Menu: Cocktails')
    expect(within(card).getByTestId('pay-first-select').textContent).toBe(
      'Pay first: Off, everything on the bill',
    )
    expect(within(card).getByTestId('pay-first-overrides')).toBeTruthy()
    expect(within(cardOf(PLAIN)).queryByTestId('table-own-menu')).toBeNull()
  })

  it('says on the card when a table’s own menu is not published yet, and what guests see', () => {
    renderWithIntl(<TablesPanel view={ownChoices({ menu: COCKTAILS })} />)
    const card = cardOf(CODED)
    expect(within(card).getByTestId('table-own-menu').textContent).toBe('Menu: Cocktails')
    expect(within(card).getByTestId('table-own-menu-fallback').textContent).toBe(
      'Not published yet: guests see Main menu for now.',
    )
  })

  it('opens the same Select from the "…", and puts focus back on the "…" after it closes', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={ownChoices()} />)
    const menuButton = within(cardOf(CODED)).getByTestId('table-menu')
    expect(menuButton.getAttribute('aria-label')).toBe('Actions for table 2')
    await user.click(menuButton)
    await user.click(await screen.findByTestId('pick-menu'))
    const dialog = await screen.findByTestId('picker-dialog')
    await user.click(within(dialog).getByTestId('route-select'))
    await user.click(await screen.findByRole('option', { name: 'Cocktails' }))
    await waitFor(() =>
      expect(setMenuRouteAction).toHaveBeenCalledWith({
        venueId: VENUE_ID,
        target: { tableId: CODED },
        menuId: COCKTAILS,
      }),
    )
    // A pick is the action: once it has saved, the dialog closes by itself.
    await waitFor(() => expect(screen.queryByTestId('picker-dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(menuButton))
  })

  it('closes with Escape and no pick, focus back on the "…", and saves nothing', async () => {
    const user = userEvent.setup({ delay: null })
    renderWithIntl(<TablesPanel view={ownChoices()} />)
    const menuButton = within(cardOf(CODED)).getByTestId('table-menu')
    await user.click(menuButton)
    await user.click(await screen.findByTestId('pick-menu'))
    await user.click(within(await screen.findByTestId('picker-dialog')).getByTestId('route-select'))
    await screen.findByRole('option', { name: 'Cocktails' })
    await user.keyboard('{Escape}')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByTestId('picker-dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(menuButton))
    expect(setMenuRouteAction).not.toHaveBeenCalled()
  })

  it('offers no picker on a payment table', async () => {
    const user = userEvent.setup({ delay: null })
    const base = ownChoices()
    renderWithIntl(
      <TablesPanel
        view={{
          ...base,
          halls: base.halls.map((hall) => ({
            ...hall,
            tables: hall.tables.map((table) =>
              table.id === PLAIN ? { ...table, isPaymentTable: true, payFirst: null } : table,
            ),
          })),
        }}
      />,
    )
    await user.click(within(cardOf(PLAIN)).getByTestId('table-menu'))
    expect(screen.queryByTestId('pick-menu')).toBeNull()
    expect(within(cardOf(PLAIN)).queryByTestId('pay-first-row')).toBeNull()
  })
})

describe('the areas fold (#1172)', () => {
  const fold = (locale: 'bg' | 'en') =>
    createTranslator({ locale, messages: MESSAGES[locale], namespace: 'tables.fold' })

  it('starts every area folded, with no table drawn and nothing opened by itself', () => {
    renderClosed(<TablesPanel view={byHand()} />)
    expect(screen.queryAllByTestId('table-card')).toHaveLength(0)
    for (const toggle of screen.getAllByTestId('fold-toggle')) {
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
    }
  })

  it.each(['en', 'bg'] as const)('says how many tables an area holds, in %s', (locale) => {
    renderClosed(<TablesPanel view={byHand()} />, { locale })
    for (const hall of screen.getAllByTestId('hall')) {
      const toggle = within(hall).queryByTestId('fold-toggle')
      if (toggle === null) continue
      const count = Number(within(hall).getByTestId('hall-count').textContent?.match(/\d+/)?.[0])
      expect(toggle.textContent).toBe(fold(locale)('show', { count }))
    }
  })

  it.each(['en', 'bg'] as const)('reads one table and several in %s', (locale) => {
    const t = fold(locale)
    expect(t('show', { count: 1 })).not.toBe(t('show', { count: 2 }))
    expect(t('show', { count: 1 })).toContain('1')
    expect(t('show', { count: 2 })).toContain('2')
  })

  it.each(['en', 'bg'] as const)(
    'opens on a tap, says Collapse tables, and folds again, in %s',
    async (locale) => {
      const user = userEvent.setup({ delay: null })
      renderClosed(<TablesPanel view={byHand()} />, { locale })
      const main = areaOf(AREA_MAIN)
      const toggle = within(main).getByTestId('fold-toggle')
      await user.click(toggle)
      expect(within(main).getAllByTestId('table-card').length).toBeGreaterThan(0)
      expect(toggle.textContent).toBe(fold(locale)('hide'))
      await user.click(toggle)
      expect(within(main).queryAllByTestId('table-card')).toHaveLength(0)
    },
  )

  it('folded, the screen does not grow with the tables: 40 tables draw as many nodes as 2', () => {
    const base = byHand()
    const withTables = (count: number) => {
      const template = base.halls.find((h) => h.id === AREA_MAIN)?.tables[0]
      if (template === undefined) throw new Error('no table to copy')
      return {
        ...base,
        halls: base.halls.map((h) =>
          h.id === AREA_MAIN
            ? {
                ...h,
                tables: Array.from({ length: count }, (_, n) => ({
                  ...template,
                  id: `tb_${String(n + 100).padStart(22, '0')}`,
                  number: String(n + 1),
                })),
              }
            : h,
        ),
      }
    }
    const drawn = (count: number) => {
      const { container, unmount } = renderClosed(<TablesPanel view={withTables(count)} />)
      // The markup without its text and without attributes that list the numbers of the tables.
      const markup = container.innerHTML
        .replace(/>[^<]*</g, '><')
        .replace(/ (id|data-numbers|aria-[a-z]+|for)="[^"]*"/g, '')
      unmount()
      return markup
    }
    expect(drawn(40)).toBe(drawn(2))
  })

  it('gives an area with no tables no fold button', () => {
    const base = byHand()
    renderClosed(
      <TablesPanel
        view={{
          ...base,
          halls: base.halls.map((h) => (h.id === AREA_TABLES ? { ...h, tables: [] } : h)),
        }}
      />,
    )
    const empty = areaOf(AREA_TABLES)
    expect(within(empty).getByTestId('hall-empty')).toBeTruthy()
    expect(within(empty).queryByTestId('fold-toggle')).toBeNull()
  })
})
