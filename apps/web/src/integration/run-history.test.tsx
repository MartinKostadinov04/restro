// @vitest-environment jsdom
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { run } from '@/connectors/test-view'
import { renderWithIntl } from '@/test-utils'
import { RunHistory } from './run-history'

type Options = { locale?: 'en' | 'bg'; showVenue?: boolean; source?: string; connector?: string }

function renderHistory(
  runs: ReturnType<typeof run>[],
  options: Options = {},
  summary?: 'latest' | 'menu',
) {
  return renderWithIntl(
    <RunHistory
      runs={runs}
      summary={summary}
      timeZone="Europe/Sofia"
      connector={options.connector ?? 'barsy'}
      source={options.source ?? 'barsy'}
      showVenue={options.showVenue ?? true}
    />,
    { locale: options.locale ?? 'en' },
  )
}

/** Opens the collapsed list, as a person does. */
async function open(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByTestId('history-toggle'))
}

describe('the run history (collapsed: one line, the list under a button)', () => {
  it('has an empty state', () => {
    renderHistory([])
    expect(screen.getByTestId('history-empty').textContent).toContain('No sync yet')
    expect(screen.queryByTestId('run-history')).toBeNull()
    expect(screen.queryByTestId('history-toggle')).toBeNull()
  })

  it('shows the last run on one line and keeps the list closed', () => {
    renderHistory([
      run({ id: 'jb_a', kind: 'barsy_full_pull' }),
      run({ id: 'jb_b', kind: 'barsy_connect' }),
    ])
    // 10:00 UTC is 13:00 in Sofia.
    expect(screen.getByTestId('history-last').textContent).toMatch(
      /^Last run: Full read · Completed · .*13:00/,
    )
    expect(screen.queryByTestId('run-history')).toBeNull()
    expect(screen.queryAllByTestId('run-row')).toHaveLength(0)
    const toggle = screen.getByTestId('history-toggle')
    expect(toggle.textContent).toBe('Show the last 2 runs')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
  })

  it('opens the list under the button and closes it again', async () => {
    const user = userEvent.setup()
    renderHistory([run({ id: 'jb_a' })])
    expect(screen.getByTestId('history-toggle').textContent).toBe('Show the last run')
    await open(user)
    expect(screen.getAllByTestId('run-row')).toHaveLength(1)
    expect(screen.getByTestId('history-toggle').textContent).toBe('Hide the list')
    expect(screen.getByTestId('history-toggle').getAttribute('aria-expanded')).toBe('true')
    await open(user)
    expect(screen.queryByTestId('run-history')).toBeNull()
  })

  it('lists the runs as given (newest first) with kind, start, duration and status', async () => {
    const user = userEvent.setup()
    renderHistory([
      run({ id: 'jb_a', kind: 'barsy_full_pull' }),
      run({
        id: 'jb_b',
        kind: 'barsy_connect',
        startedAt: '2026-10-09T09:00:00.000Z',
        finishedAt: '2026-10-09T09:00:03.000Z',
        counters: { venues: 2, languages: 3 },
      }),
      run({ id: 'jb_c', kind: 'barsy_incremental', status: 'failed' }),
    ])
    await open(user)
    const rows = screen.getAllByTestId('run-row')
    expect(rows).toHaveLength(3)
    expect(within(rows[0] as HTMLElement).getByText('Full read')).toBeTruthy()
    expect(within(rows[1] as HTMLElement).getByText('Connection check')).toBeTruthy()
    expect(within(rows[2] as HTMLElement).getByText('Changes read')).toBeTruthy()
    // 10:00 UTC is 13:00 in Sofia; 1 minute 12 seconds.
    expect(within(rows[0] as HTMLElement).getByTestId('run-started').textContent).toMatch(/13:00/)
    expect(within(rows[0] as HTMLElement).getByTestId('run-duration').textContent).toBe(
      '1 min 12 s',
    )
    expect(within(rows[1] as HTMLElement).getByTestId('run-duration').textContent).toBe('3 s')
    expect(within(rows[0] as HTMLElement).getByTestId('run-status').textContent).toBe('Completed')
    expect(within(rows[2] as HTMLElement).getByTestId('run-status').textContent).toBe('Failed')
  })

  it('lists the counters of a run, naming the system where a counter does', async () => {
    const user = userEvent.setup()
    renderHistory(
      [
        run({
          counters: {
            articles_seen: 58,
            categories_seen: 9,
            created: 50,
            updated: 3,
            unchanged: 5,
            missing: 1,
            deleted: 0,
            reactivated: 2,
            failed_pages: 1,
            refused_writes: 4,
            venues: 3,
            ops_applied: 999,
          },
        }),
      ],
      { source: 'Another POS' },
    )
    await open(user)
    const counters = screen.getByTestId('run-counters')
    for (const [label, value] of [
      ['Articles seen', '58'],
      ['Categories seen', '9'],
      ['Created', '50'],
      ['Updated', '3'],
      ['Unchanged', '5'],
      ['Missing', '1'],
      ['Deleted', '0'],
      ['Reactivated', '2'],
      ['Failed pages', '1'],
      ['Refused writes', '4'],
      ['Another POS venues', '3'],
    ]) {
      const term = within(counters).getByText(label as string)
      expect(term.nextElementSibling?.textContent).toBe(value)
    }
    // A counter the screen does not label is not shown.
    expect(counters.textContent).not.toContain('999')
  })

  it('shows "deletion check skipped" when the run skipped it', async () => {
    const user = userEvent.setup()
    renderHistory([
      run({
        id: 'jb_skip',
        details: { notes: ['deletion check skipped: 1 of 3 pages failed'], refused: [] },
      }),
      run({ id: 'jb_ok' }),
    ])
    await open(user)
    const rows = screen.getAllByTestId('run-row')
    expect(within(rows[0] as HTMLElement).getByTestId('run-deletion-skipped').textContent).toBe(
      'Deletion check skipped',
    )
    expect(within(rows[1] as HTMLElement).queryByTestId('run-deletion-skipped')).toBeNull()
  })

  it('opens a row to the notes and the refused writes (field and reason)', async () => {
    const user = userEvent.setup()
    renderHistory([
      run({
        counters: { refused_writes: 3 },
        details: {
          notes: ['deletion check skipped: 1 of 3 pages failed'],
          refused: [
            { fieldKey: 'for_sale', code: 'less_cautious' },
            { fieldKey: 'price', code: 'layer_not_allowed' },
            { fieldKey: null, code: 'brand_new_code' },
          ],
        },
      }),
    ])
    await open(user)
    expect(screen.queryByTestId('run-details')).toBeNull()
    await user.click(screen.getByRole('button', { name: /Show the details of the run from/ }))

    const details = screen.getByTestId('run-details')
    expect(within(details).getByText('deletion check skipped: 1 of 3 pages failed')).toBeTruthy()
    const refused = within(details).getAllByTestId('refused-write')
    expect(refused).toHaveLength(3)
    expect(refused[0]?.textContent).toContain('for_sale')
    expect(refused[0]?.textContent).toContain('Would make the menu less cautious than barsy')
    expect(refused[1]?.textContent).toContain('This source may not write this field')
    // A code without words shows as "Refused" plus the code; a write with no field is "(structure)".
    expect(refused[2]?.textContent).toContain('(structure)')
    expect(refused[2]?.textContent).toContain('Refused')
    expect(refused[2]?.textContent).toContain('brand_new_code')

    await user.click(screen.getByRole('button', { name: /Hide the details of the run from/ }))
    expect(screen.queryByTestId('run-details')).toBeNull()
  })

  it('names the system in the words of a refusal that names it', async () => {
    const user = userEvent.setup()
    renderHistory(
      [run({ details: { notes: [], refused: [{ fieldKey: 'name', code: 'not_linked' }] } })],
      { source: 'Another POS' },
    )
    await open(user)
    await user.click(screen.getByRole('button', { name: /Show the details/ }))
    expect(screen.getByTestId('refused-write').textContent).toContain('Not linked to Another POS')
  })

  it('shows the error of a failed run that has no structured details (an older row)', async () => {
    const user = userEvent.setup()
    renderHistory([
      run({
        status: 'failed',
        details: null,
        errorSummary: 'barsy refused the credentials (HTTP 401)',
      }),
    ])
    await open(user)
    await user.click(screen.getByRole('button', { name: /Show the details/ }))
    expect(screen.getByTestId('run-details').textContent).toContain(
      'barsy refused the credentials (HTTP 401)',
    )
  })

  it('says so when a run has nothing more to tell', async () => {
    const user = userEvent.setup()
    renderHistory([run()])
    await open(user)
    await user.click(screen.getByRole('button', { name: /Show the details/ }))
    expect(screen.getByTestId('run-details').textContent).toBe('Nothing else to report.')
  })

  it('shows a run that is still running without a duration', async () => {
    const user = userEvent.setup()
    renderHistory([run({ status: 'running', finishedAt: null, counters: {} })])
    expect(screen.getByTestId('history-last').textContent).toContain('Running')
    await open(user)
    expect(screen.getByTestId('run-status').textContent).toBe('Running')
    expect(screen.getByTestId('run-duration').textContent).toBe('—')
  })

  it('never shows an id', async () => {
    const user = userEvent.setup()
    renderHistory([run({ details: { notes: [], refused: [{ fieldKey: 'price', code: 'x' }] } })])
    await open(user)
    expect(screen.getByTestId('history').textContent).not.toMatch(/jb_|nd_|\bin_/)
  })

  it('speaks Bulgarian', async () => {
    const user = userEvent.setup()
    renderHistory([run()], { locale: 'bg' })
    expect(screen.getByTestId('history-last').textContent).toMatch(
      /^Последно изпълнение: Пълно четене · Завършено/,
    )
    await open(user)
    expect(screen.getByTestId('run-duration').textContent).toBe('1 мин 12 с')
    expect(screen.getByTestId('history-toggle').textContent).toBe('Скрий списъка')
  })

  it('shows a short "Held" badge on a full sync that held its conclusion back, instead of "Deletion check skipped"', async () => {
    const user = userEvent.setup()
    renderHistory([
      run({
        id: 'jb_held',
        details: {
          notes: [],
          refused: [],
          deletionCheckSkipped: true,
          absenceHeld: { reason: 'too_many_missing', wouldHide: 61, active: 65 },
        },
      }),
      run({
        id: 'jb_skipped',
        details: { notes: [], refused: [], deletionCheckSkipped: true },
      }),
      run({ id: 'jb_plain' }),
    ])
    await open(user)
    const [heldRow, skippedRow, plainRow] = screen.getAllByTestId('run-row') as HTMLElement[]
    expect(within(heldRow as HTMLElement).getByTestId('run-held').textContent).toBe('Held')
    expect(within(heldRow as HTMLElement).queryByTestId('run-deletion-skipped')).toBeNull()
    expect(within(skippedRow as HTMLElement).queryByTestId('run-held')).toBeNull()
    expect(within(skippedRow as HTMLElement).getByTestId('run-deletion-skipped')).toBeTruthy()
    expect(within(plainRow as HTMLElement).queryByTestId('run-held')).toBeNull()
  })

  it('says "Задържана" in Bulgarian', async () => {
    const user = userEvent.setup()
    renderHistory(
      [
        run({
          details: {
            notes: [],
            refused: [],
            absenceHeld: { reason: 'empty_read', wouldHide: 3, active: 3 },
          },
        }),
      ],
      { locale: 'bg' },
    )
    await open(user)
    expect(screen.getByTestId('run-held').textContent).toBe('Задържана')
  })

  it('D191: shows "Menu changed a lot" on a read adopted as read, and its counts when opened', async () => {
    const user = userEvent.setup()
    renderHistory([
      run({
        id: 'jb_changed',
        details: {
          notes: [],
          refused: [],
          deletionCheckSkipped: false,
          menuChangedALot: { hidden: 7, added: 1, active: 8 },
        },
      }),
      run({ id: 'jb_plain' }),
    ])
    await open(user)
    const [changedRow, plainRow] = screen.getAllByTestId('run-row') as HTMLElement[]
    expect(within(changedRow as HTMLElement).getByTestId('run-changed-a-lot').textContent).toBe(
      'Menu changed a lot',
    )
    expect(within(changedRow as HTMLElement).queryByTestId('run-held')).toBeNull()
    expect(within(plainRow as HTMLElement).queryByTestId('run-changed-a-lot')).toBeNull()
    await user.click(
      within(changedRow as HTMLElement).getByRole('button', { name: /Show the details/ }),
    )
    expect(screen.getByTestId('run-changed-a-lot-line').textContent).toBe(
      "7 of 8 items gone, 1 new. Restro took the new menu and kept the venue's own changes on the items still in it. Check it in the Studio.",
    )
    expect(
      within(screen.getByTestId('run-details')).queryByText('Nothing else to report.'),
    ).toBeNull()
  })

  it('D191: says it in Bulgarian, singular and plural', async () => {
    const user = userEvent.setup()
    renderHistory(
      [
        run({
          details: { notes: [], refused: [], menuChangedALot: { hidden: 1, added: 1, active: 5 } },
        }),
      ],
      { locale: 'bg' },
    )
    await open(user)
    expect(screen.getByTestId('run-changed-a-lot').textContent).toBe('Менюто се промени много')
    await user.click(screen.getByRole('button', { name: /Покажи подробностите/ }))
    expect(screen.getByTestId('run-changed-a-lot-line').textContent).toBe(
      '1 от 5 артикула изчезна, 1 е нов. Restro прие новото меню и запази промените на заведението по артикулите, които са останали в него. Проверете го в студиото.',
    )
  })

  it('names the venue each run was for, and a dash for a connection check or an older run', async () => {
    const user = userEvent.setup()
    renderHistory([
      run({ id: 'jb_a', venue: { id: 'vn_a', name: 'Main bar' } }),
      run({ id: 'jb_b', venue: { id: 'vn_b', name: 'Roof' }, kind: 'barsy_incremental' }),
      run({ id: 'jb_c', venue: null, kind: 'barsy_connect' }),
    ])
    await open(user)
    const rows = screen.getAllByTestId('run-row')
    expect(within(rows[0] as HTMLElement).getByTestId('run-venue').textContent).toBe('Main bar')
    expect(within(rows[1] as HTMLElement).getByTestId('run-venue').textContent).toBe('Roof')
    expect(within(rows[2] as HTMLElement).getByTestId('run-venue').textContent).toBe('—')
  })

  it('leaves the venue column out of one venue’s own history', async () => {
    const user = userEvent.setup()
    renderHistory([run()], { showVenue: false })
    await open(user)
    expect(screen.queryByTestId('run-venue')).toBeNull()
  })

  it('labels a tables read, and calls a kind nobody labels "Other"', async () => {
    const user = userEvent.setup()
    renderHistory([run({ kind: 'places_read' }), run({ id: 'jb_x', kind: 'something_new' })])
    await open(user)
    expect(screen.getByText('Tables read')).toBeTruthy()
    expect(screen.getByText('Other')).toBeTruthy()
  })

  it('names a floor read of the simulated POS "Tables read" with its table counters, in both languages', async () => {
    const user = userEvent.setup()
    const floor = run({
      kind: 'floor_read',
      counters: {
        tables_listed: 12,
        tables_created: 2,
        tables_updated: 1,
        tables_vanished: 1,
        tables_returned: 0,
      },
    })
    const { unmount } = renderHistory([floor], { connector: 'sim', source: 'test POS' })
    expect(screen.getByTestId('history-last').textContent).toMatch(/^Last run: Tables read ·/)
    await open(user)
    expect(screen.queryByText('Other')).toBeNull()
    const counters = screen.getByTestId('run-counters')
    for (const [label, value] of [
      ['Tables listed', '12'],
      ['Tables added', '2'],
      ['Tables updated', '1'],
      ['Tables gone from test POS', '1'],
      ['Tables back in test POS', '0'],
    ]) {
      expect(within(counters).getByText(label as string).nextElementSibling?.textContent).toBe(
        value,
      )
    }
    unmount()
    renderHistory([floor], { connector: 'sim', source: 'test POS', locale: 'bg' })
    expect(screen.getByTestId('history-last').textContent).toMatch(
      /^Последно изпълнение: Прочетени маси ·/,
    )
  })

  it('words the floor counters of new tables, removed gone tables and gone tables kept (D194, D195)', async () => {
    const user = userEvent.setup()
    const floor = run({
      kind: 'floor_read',
      counters: { tables_listed: 12, tables_new: 3, tables_archived: 2, archive_left: 1 },
    })
    const { unmount } = renderHistory([floor], { connector: 'sim', source: 'test POS' })
    await open(user)
    const counters = screen.getByTestId('run-counters')
    for (const [label, value] of [
      ['New tables in test POS', '3'],
      ['Gone tables removed', '2'],
      ['Gone tables kept while in use', '1'],
    ]) {
      expect(within(counters).getByText(label as string).nextElementSibling?.textContent).toBe(
        value,
      )
    }
    unmount()
    renderHistory([floor], { connector: 'sim', source: 'test POS', locale: 'bg' })
    await open(user)
    const bg = screen.getByTestId('run-counters')
    for (const label of [
      'Нови маси в test POS',
      'Премахнати изчезнали маси',
      'Изчезнали маси, оставени, докато се ползват',
    ]) {
      expect(within(bg).getByText(label)).toBeTruthy()
    }
  })

  it('sums up with the last menu run when asked to, never with a tables read', async () => {
    const user = userEvent.setup()
    renderHistory(
      [
        run({ id: 'jb_floor', kind: 'floor_read' }),
        run({ id: 'jb_menu', kind: 'barsy_full_pull' }),
      ],
      { showVenue: false },
      'menu',
    )
    expect(screen.getByTestId('history-last').textContent).toMatch(/^Last run: Full read ·/)
    // The list still holds every run, the tables read included.
    await open(user)
    expect(screen.getAllByTestId('run-row')).toHaveLength(2)
  })

  it('does not borrow another connector’s names for its runs', async () => {
    const user = userEvent.setup()
    renderHistory([run({ kind: 'barsy_full_pull' })], { connector: 'some_other_pos' })
    await open(user)
    expect(screen.queryByText('Full read')).toBeNull()
    expect(screen.getByText('Other')).toBeTruthy()
  })
})

// #942: a floor read that held its absence conclusion says so, in tables and in words; every note
// it writes is a code the history words in the reader's language, never the code itself.
describe('the run history of a floor read (#942)', () => {
  const floorRun = (
    details: NonNullable<ReturnType<typeof run>['details']>,
    status = 'completed',
  ) =>
    run({
      kind: 'floor_read',
      status: status as 'completed' | 'failed',
      counters: { tables_listed: 16, tables_created: 16, tables_vanished: 0 },
      details,
    })

  async function openDetails(user: ReturnType<typeof userEvent.setup>, locale: 'en' | 'bg') {
    await open(user)
    await user.click(
      screen.getByRole('button', {
        name: locale === 'en' ? /Show the details/ : /Покажи подробностите/,
      }),
    )
    return screen.getByTestId('run-details')
  }

  it('carries the "Held" badge and a line that names tables, with the counts', async () => {
    const user = userEvent.setup()
    const held = floorRun({
      notes: [],
      refused: [],
      absenceHeld: { reason: 'too_many_missing', wouldHide: 79, active: 92 },
    })
    const { unmount } = renderHistory([held], { connector: 'sim', source: 'test POS' })
    let details = await openDetails(user, 'en')
    expect(screen.getByTestId('run-held').textContent).toBe('Held')
    let line = within(details).getByTestId('run-held-line')
    expect(line.getAttribute('data-held-of')).toBe('tables')
    expect(line.textContent).toBe(
      'In this read, 79 of 92 tables were missing from test POS: too many at once, so Restro treated none of them as gone. Check the tables in test POS.',
    )
    expect(line.textContent).not.toMatch(/item/)
    unmount()

    renderHistory([held], { connector: 'sim', source: 'test POS', locale: 'bg' })
    details = await openDetails(user, 'bg')
    expect(screen.getByTestId('run-held').textContent).toBe('Задържана')
    line = within(details).getByTestId('run-held-line')
    expect(line.textContent).toBe(
      'При това четене 79 от 92 маси липсваха в test POS: твърде много наведнъж, затова Restro не отбеляза нито една от тях като изчезнала. Проверете масите в test POS.',
    )
    expect(line.textContent).not.toMatch(/артикул/)
  })

  it('says an empty floor read in tables, in both languages', async () => {
    const user = userEvent.setup()
    const empty = floorRun({
      notes: [],
      refused: [],
      absenceHeld: { reason: 'empty_read', wouldHide: 12, active: 12 },
    })
    const { unmount } = renderHistory([empty], { connector: 'sim', source: 'test POS' })
    let details = await openDetails(user, 'en')
    expect(within(details).getByTestId('run-held-line').textContent).toBe(
      'This read listed no tables at all, so Restro did not treat any of the 12 tables as gone. Check the tables in test POS.',
    )
    unmount()
    renderHistory([empty], { connector: 'sim', source: 'test POS', locale: 'bg' })
    details = await openDetails(user, 'bg')
    expect(within(details).getByTestId('run-held-line').textContent).toBe(
      'Това четене не изброи нито една маса, затова Restro не отбеляза нито една от 12 маси като изчезнала. Проверете масите в test POS.',
    )
  })

  it('says a held menu read in items, never tables', async () => {
    const user = userEvent.setup()
    renderHistory([
      run({
        details: {
          notes: [],
          refused: [],
          absenceHeld: { reason: 'too_many_missing', wouldHide: 61, active: 65 },
        },
      }),
    ])
    const details = await openDetails(user, 'en')
    const line = within(details).getByTestId('run-held-line')
    expect(line.getAttribute('data-held-of')).toBe('items')
    expect(line.textContent).toBe(
      'In this read, 61 of 65 items were missing from barsy: too many at once, so Restro hid none of them. Check the venue and its menus in barsy.',
    )
  })

  it('says a full menu read that held its table check in tables, beside the menu’s own hold (#1157)', async () => {
    const user = userEvent.setup()
    renderHistory([
      run({
        details: {
          notes: [],
          refused: [],
          tablesHeld: { reason: 'empty_read', wouldHide: 92, active: 92 },
        },
      }),
    ])
    const details = await openDetails(user, 'en')
    expect(screen.getByTestId('run-held').textContent).toBe('Held')
    const line = within(details).getByTestId('run-held-line')
    expect(line.getAttribute('data-held-of')).toBe('tables')
    expect(line.textContent).toBe(
      'This read listed no tables at all, so Restro did not treat any of the 92 tables as gone. Check the tables in barsy.',
    )
    expect(within(details).queryByText('Nothing else to report.')).toBeNull()
  })

  it('says both holds of a full menu read, the items’ and the tables’ (#1157)', async () => {
    const user = userEvent.setup()
    renderHistory([
      run({
        details: {
          notes: [],
          refused: [],
          absenceHeld: { reason: 'too_many_missing', wouldHide: 61, active: 65 },
          tablesHeld: { reason: 'too_many_missing', wouldHide: 82, active: 92 },
        },
      }),
    ])
    const details = await openDetails(user, 'en')
    const lines = within(details).getAllByTestId('run-held-line')
    expect(lines.map((line) => line.getAttribute('data-held-of'))).toEqual(['items', 'tables'])
    expect(lines[1]?.textContent).toBe(
      'In this read, 82 of 92 tables were missing from barsy: too many at once, so Restro treated none of them as gone. Check the tables in barsy.',
    )
  })

  // Every note kind the floor read writes, with the words it reads as in each language.
  const NOTE_WORDS: readonly {
    code: string
    count?: number
    status: 'completed' | 'failed'
    en: string
    bg: string
  }[] = [
    {
      code: 'floor_paused',
      status: 'completed',
      en: 'Not read: the connection to test POS is paused. Restro reads the tables again once the pause lifts.',
      bg: 'Не е четено: връзката с test POS е на пауза. Restro ще прочете масите отново, щом паузата бъде снета.',
    },
    {
      code: 'floor_skipped',
      status: 'completed',
      en: 'Not read: this venue is no longer linked to test POS, or was deleted in Restro.',
      bg: 'Не е четено: това заведение вече не е свързано с test POS или е изтрито в Restro.',
    },
    {
      code: 'floor_refused',
      status: 'failed',
      en: "Not read: this connection to test POS can't be used here, so Restro did not contact test POS. Ask Restro's team to check it.",
      bg: 'Не е четено: тази връзка с test POS не може да се използва тук, затова Restro не се свърза с test POS. Помолете екипа на Restro да я провери.',
    },
    {
      code: 'floor_incomplete',
      status: 'failed',
      en: 'test POS did not send the whole list of tables, so nothing was changed. The next read tries again.',
      bg: 'test POS не изпрати целия списък с маси, затова нищо не беше променено. Следващото четене ще опита отново.',
    },
    {
      code: 'floor_failed',
      status: 'failed',
      en: 'The tables could not be read or saved, so nothing was changed. The next read tries again.',
      bg: 'Масите не можаха да бъдат прочетени или записани, затова нищо не беше променено. Следващото четене ще опита отново.',
    },
    {
      code: 'floor_claimed_elsewhere',
      count: 3,
      status: 'completed',
      en: '3 tables belong to another venue in test POS, so they were left out.',
      bg: '3 маси принадлежат на друго заведение в test POS, затова бяха пропуснати.',
    },
    {
      code: 'floor_claimed_elsewhere',
      count: 1,
      status: 'completed',
      en: '1 table belongs to another venue in test POS, so it was left out.',
      bg: '1 маса принадлежи на друго заведение в test POS, затова беше пропусната.',
    },
    {
      code: 'floor_bars_unkeyed',
      count: 2,
      status: 'completed',
      en: 'Restro could not keep 2 bars from test POS, so their tables have no bar.',
      bg: 'Restro не можа да запази 2 бара от test POS, затова масите им са без бар.',
    },
    {
      // A run a stopped or hung worker left running, failed by the worker's sweep (#821).
      code: 'run_interrupted',
      status: 'failed',
      en: 'This run never finished, so Restro marked it as failed. The next one runs as usual.',
      bg: 'Това изпълнение така и не завърши, затова Restro го отбеляза като неуспешно. Следващото ще се изпълни както обикновено.',
    },
    {
      code: 'some_future_code',
      status: 'completed',
      en: "One more note that this screen can't show in words yet.",
      bg: 'Още една бележка, която този екран все още не може да покаже с думи.',
    },
  ]

  for (const locale of ['en', 'bg'] as const) {
    it.each(NOTE_WORDS)(`words the note $code (count $count) in ${locale}`, async (note) => {
      const user = userEvent.setup()
      renderHistory(
        [
          floorRun(
            {
              notes: [],
              refused: [],
              noteCodes: [{ code: note.code, count: note.count ?? null }],
            },
            note.status,
          ),
        ],
        { connector: 'sim', source: 'test POS', locale },
      )
      const details = await openDetails(user, locale)
      const rendered = within(details).getAllByTestId('run-note')
      expect(rendered.map((item) => item.textContent)).toEqual([note[locale]])
    })
  }

  it('never shows a code: no rendered floor note holds a snake_case word', async () => {
    for (const locale of ['en', 'bg'] as const) {
      const user = userEvent.setup()
      const { unmount } = renderHistory(
        [
          floorRun({
            notes: [],
            refused: [],
            absenceHeld: { reason: 'too_many_missing', wouldHide: 7, active: 9 },
            noteCodes: NOTE_WORDS.map((note) => ({ code: note.code, count: note.count ?? null })),
          }),
        ],
        { connector: 'sim', source: 'test POS', locale },
      )
      const details = await openDetails(user, locale)
      const rendered = within(details).getAllByTestId('run-note')
      expect(rendered).toHaveLength(NOTE_WORDS.length)
      for (const item of rendered) expect(item.textContent).not.toMatch(/[\p{L}\d]_[\p{L}\d]/u)
      expect(details.textContent).not.toMatch(/[\p{L}\d]_[\p{L}\d]/u)
      unmount()
    }
  })
})

// #955: the menu read, the tables read and the test catalogue upload say their notes by code too.
describe('the run history of a menu read, a tables read and an upload (#955)', () => {
  const WORDS: readonly {
    kind: string
    code: string
    count?: number
    status: 'completed' | 'failed'
    en: string
    bg: string
  }[] = [
    {
      kind: 'barsy_full_pull',
      code: 'deletion_check_pages_failed',
      status: 'completed',
      en: 'Some pages of the menu could not be read from test POS, so Restro hid nothing this time. The next full read tries again.',
      bg: 'Някои страници на менюто не можаха да бъдат прочетени от test POS, затова този път Restro не скри нищо. Следващото пълно четене ще опита отново.',
    },
    {
      kind: 'barsy_full_pull',
      code: 'full_read_deferred',
      count: 60,
      status: 'completed',
      en: 'Another read was running, so this full read was put back to start in 60 seconds.',
      bg: 'Друго четене вървеше, затова това пълно четене беше отложено да започне след 60 секунди.',
    },
    {
      kind: 'barsy_connect',
      code: 'category_tree_unread',
      count: 1,
      status: 'completed',
      en: 'Restro could not read the menu categories of 1 venue from test POS. The next full read tries again.',
      bg: 'Restro не успя да прочете категориите на менюто на 1 заведение от test POS. Следващото пълно четене ще опита отново.',
    },
    {
      kind: 'barsy_full_pull',
      code: 'changes_read_meanwhile',
      count: 2,
      status: 'completed',
      en: 'A changes read updated 2 menu entries meanwhile, so this read left them alone.',
      bg: 'Четене на промените обнови 2 записа от менюто междувременно, затова това четене не ги промени.',
    },
    {
      kind: 'places_read',
      code: 'tables_unread',
      status: 'failed',
      en: 'The tables could not be read, so they were left as they were. The next read tries again.',
      bg: 'Масите не можаха да бъдат прочетени, затова останаха както бяха. Следващото четене ще опита отново.',
    },
    {
      kind: 'barsy_full_pull',
      code: 'credentials_refused',
      status: 'failed',
      en: 'test POS refused the saved user and password, so nothing was read. Check them and save them again.',
      bg: 'test POS отказа запазените потребител и парола, затова нищо не беше прочетено. Проверете ги и ги запазете отново.',
    },
    {
      kind: 'barsy_full_pull',
      code: 'menu_roots_missing',
      status: 'failed',
      en: "None of the menus chosen for this venue could be found in test POS, so nothing was read. Check the venue's menus in test POS.",
      bg: 'Нито едно от менютата, избрани за това заведение, не беше намерено в test POS, затова нищо не беше прочетено. Проверете менютата на заведението в test POS.',
    },
    {
      kind: 'barsy_full_pull',
      code: 'run_failed',
      status: 'failed',
      en: "This run stopped on an unexpected error. Restro's team can see the details.",
      bg: 'Това изпълнение спря поради неочаквана грешка. Екипът на Restro може да види подробностите.',
    },
    {
      kind: 'catalogue_upload',
      code: 'upload_too_big',
      count: 2,
      status: 'failed',
      en: 'menu.json is over the 2 MiB limit.',
      bg: 'menu.json е над ограничението от 2 MiB.',
    },
    {
      kind: 'catalogue_upload',
      code: 'upload_refused',
      status: 'failed',
      en: 'The simulator refused the catalogue, so nothing was changed.',
      bg: 'Симулаторът отказа каталога, затова нищо не беше променено.',
    },
  ]

  async function openDetails(user: ReturnType<typeof userEvent.setup>, locale: 'en' | 'bg') {
    await open(user)
    await user.click(
      screen.getByRole('button', {
        name: locale === 'en' ? /Show the details/ : /Покажи подробностите/,
      }),
    )
    return screen.getByTestId('run-details')
  }

  for (const locale of ['en', 'bg'] as const) {
    it.each(WORDS)(`words the note $code (count $count) in ${locale}`, async (note) => {
      const user = userEvent.setup()
      renderHistory(
        [
          run({
            kind: note.kind,
            status: note.status,
            details: {
              notes: [],
              refused: [],
              noteCodes: [{ code: note.code, count: note.count ?? null }],
            },
          }),
        ],
        { connector: 'sim', source: 'test POS', locale },
      )
      const details = await openDetails(user, locale)
      const rendered = within(details).getAllByTestId('run-note')
      expect(rendered.map((item) => item.textContent)).toEqual([note[locale]])
    })
  }

  it('keeps the loader’s own message as a text note after the code of an invalid upload', async () => {
    const user = userEvent.setup()
    renderHistory(
      [
        run({
          kind: 'catalogue_upload',
          status: 'failed',
          details: {
            notes: ['item 3: the price is not a number'],
            refused: [],
            noteCodes: [{ code: 'upload_file_invalid', count: null }],
          },
        }),
      ],
      { connector: 'sim', source: 'test POS' },
    )
    const details = await openDetails(user, 'en')
    const rendered = within(details).getAllByTestId('run-note')
    expect(rendered.map((item) => item.textContent)).toEqual([
      'menu.json does not have the expected form, so nothing was changed. Fix the file and upload it again.',
      'item 3: the price is not a number',
    ])
  })
})
