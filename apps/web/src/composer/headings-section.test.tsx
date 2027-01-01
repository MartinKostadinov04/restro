// @vitest-environment jsdom
// The POS's headings of options in the Studio's Tags view (#1447): what the list says of each, a
// translation with its Undo, and what somebody without the permissions sees.
import type { Locale, LocalizedText, MenuDocument, NodeId, ResolvedMenu } from '@restro/core'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithIntl } from '@/test-utils'

import { translateHeadingAction } from './heading-actions'
import { buildHeadingRows, type HeadingRow } from './headings-data'
import { HeadingsSection } from './headings-section'

vi.mock('./heading-actions', () => ({ translateHeadingAction: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))

const VENUE = 'vn_0123456789ABCDEFGHIJKL'
const heading = (words: string, label: HeadingRow['label'] = {}): HeadingRow => ({
  ...{ words, posText: { bg_BG: words }, label },
  ...{ open: ['en_US'], lacking: ['en_US'], guestsRead: { bg_BG: words, en_US: words } },
})
const BREAD = heading('Избери си хляб')
const SAUCE = heading('Сос по избор', { en_US: 'Choose a sauce' })

beforeEach(() => {
  vi.mocked(translateHeadingAction).mockReset().mockResolvedValue({ ok: true })
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
})

function setup(headings: readonly HeadingRow[], { canMain = true, canOthers = true } = {}) {
  const languages: readonly Locale[] = ['bg_BG', 'en_US']
  const view = (rows: readonly HeadingRow[]) => (
    <HeadingsSection
      venueId={VENUE}
      source="Sim POS"
      headings={rows}
      locales={languages}
      shownLocales={languages}
      canMain={canMain}
      canOthers={canOthers}
    />
  )
  const { rerender } = renderWithIntl(view(headings), { locale: 'en' })
  return {
    user: userEvent.setup(),
    serverNow: (rows: readonly HeadingRow[]) => rerender(view(rows)),
  }
}

const row = (words: string) =>
  screen
    .getAllByTestId('heading-row')
    .find((each) => each.textContent?.includes(words)) as HTMLElement

async function translate(user: ReturnType<typeof userEvent.setup>, words: string, text: string) {
  await user.click(within(row(words)).getByTestId('heading-names'))
  const panel = await screen.findByTestId('names-panel')
  const english = panel.querySelector('input[lang=en]') as HTMLInputElement
  await user.clear(english)
  if (text !== '') await user.type(english, text)
  await user.click(within(panel).getByRole('button', { name: 'Save' }))
}

async function undo() {
  const [, options] = vi.mocked(toast.success).mock.calls.at(-1) as unknown as [
    string,
    { action: { onClick: () => void } },
  ]
  options.action.onClick()
}

describe('the headings', () => {
  it('say where they come from and which is not translated', () => {
    setup([BREAD, SAUCE])
    expect(screen.getByRole('heading').textContent).toBe('Headings of options from Sim POS')
    expect(within(row(BREAD.words)).getByTestId('tag-gap').textContent).toBe(
      'Not translated into English',
    )
    expect(within(row(SAUCE.words)).queryByTestId('tag-gap')).toBeNull()
    expect(row(SAUCE.words).textContent).toContain('Choose a sauce')
  })

  it('can be translated where the venue has one language and the POS writes in another', async () => {
    const row = { words: 'Choose a bread', posText: { en_US: 'Choose a bread' }, label: {} }
    renderWithIntl(
      <HeadingsSection
        venueId={VENUE}
        source="Sim POS"
        headings={[
          { ...row, open: ['bg_BG'], lacking: ['bg_BG'], guestsRead: { bg_BG: row.words } },
        ]}
        locales={['bg_BG']}
        shownLocales={['bg_BG']}
        canMain
        canOthers={false}
      />,
      { locale: 'en' },
    )
    await userEvent.setup().click(screen.getByTestId('heading-names'))
    expect((await screen.findByTestId('names-panel')).querySelector('input[lang=bg]')).toBeTruthy()
  })

  it('show in an empty field what guests see now, a name given by hand included', async () => {
    const { user } = setup([{ ...BREAD, guestsRead: { bg_BG: 'Хляб', en_US: 'Хляб' } }])
    await user.click(within(row(BREAD.words)).getByTestId('heading-names'))
    const panel = await screen.findByTestId('names-panel')
    expect(panel.querySelector('input[lang=en]')?.getAttribute('placeholder')).toBe('Хляб')
  })

  it('are not there at all while the POS sends none', () => {
    setup([])
    expect(screen.queryByTestId('headings-section')).toBeNull()
  })

  it('are all listed, sixty of them', () => {
    setup(Array.from({ length: 60 }, (_, index) => heading(`Заглавие ${index}`)))
    expect(screen.getAllByTestId('heading-row')).toHaveLength(60)
  })

  it('have no way in for somebody who may not translate', () => {
    setup([BREAD, SAUCE], { canOthers: false })
    expect(within(screen.getByTestId('headings-section')).queryAllByRole('button')).toEqual([])
    expect(row(SAUCE.words).textContent).toContain('Choose a sauce')
  })
})

describe('a translation', () => {
  it('is saved in its language alone, and Undo takes it away again', async () => {
    const { user, serverNow } = setup([BREAD, SAUCE])
    await translate(user, BREAD.words, 'Choose your bread')
    await waitFor(() =>
      expect(translateHeadingAction).toHaveBeenCalledWith({
        venueId: VENUE,
        words: BREAD.words,
        texts: { en_US: 'Choose your bread' },
      }),
    )
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    serverNow([heading(BREAD.words, { en_US: 'Choose your bread' }), SAUCE])
    await undo()
    await waitFor(() =>
      expect(translateHeadingAction).toHaveBeenLastCalledWith({
        venueId: VENUE,
        words: BREAD.words,
        texts: { en_US: '' },
      }),
    )
  })

  it('emptied is taken away, and Undo gives it back', async () => {
    const { user, serverNow } = setup([SAUCE])
    await translate(user, SAUCE.words, '')
    await waitFor(() =>
      expect(translateHeadingAction).toHaveBeenCalledWith({
        venueId: VENUE,
        words: SAUCE.words,
        texts: { en_US: '' },
      }),
    )
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    serverNow([heading(SAUCE.words)])
    await undo()
    await waitFor(() =>
      expect(translateHeadingAction).toHaveBeenLastCalledWith({
        venueId: VENUE,
        words: SAUCE.words,
        texts: { en_US: 'Choose a sauce' },
      }),
    )
  })

  it('of a common heading emptied shows Restro’s word again, and Undo puts the venue’s back (#1446)', async () => {
    const group = 'nd_group' as NodeId
    const item = 'nd_item' as NodeId
    const value = { bg_BG: 'Размер' }
    const doc = {
      menu: { venueId: VENUE },
      nodes: [{ id: group, parentId: item, type: 'modifier_group', status: 'active' }],
      values: [
        { nodeId: group, fieldKey: 'name', layer: 'till', scope: 'master', value, valid: true },
      ],
    } as unknown as MenuDocument
    const resolved = {
      modifierGroups: { [group]: { fields: { name: { value } } } },
    } as unknown as Pick<ResolvedMenu, 'modifierGroups'>
    /** The list as the page makes it from what is stored. */
    const listed = (label: LocalizedText) =>
      buildHeadingRows([{ doc, resolved }], [{ words: 'Размер', label }], new Set([item]), [
        'bg_BG',
        'en_US',
      ])

    const { user, serverNow } = setup(listed({ en_US: 'How big?' }))
    await translate(user, 'Размер', '')
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    serverNow(listed({}))
    expect(within(row('Размер')).queryByTestId('tag-gap')).toBeNull()
    await waitFor(() => expect(screen.queryByTestId('names-panel')).toBeNull())
    await user.click(within(row('Размер')).getByTestId('heading-names'))
    const panel = await screen.findByTestId('names-panel')
    expect(panel.querySelector('input[lang=en]')).toMatchObject({ value: '', placeholder: 'Size' })
    await user.click(within(panel).getByRole('button', { name: 'Cancel' }))
    await undo()
    await waitFor(() =>
      expect(translateHeadingAction).toHaveBeenLastCalledWith({
        venueId: VENUE,
        words: 'Размер',
        texts: { en_US: 'How big?' },
      }),
    )
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('that fails goes back to what it was and says so', async () => {
    vi.mocked(translateHeadingAction).mockResolvedValue({ ok: false, error: 'failed' })
    const { user } = setup([BREAD])
    await translate(user, BREAD.words, 'Bread')
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(toast.success).not.toHaveBeenCalled()
    expect(await within(row(BREAD.words)).findByTestId('tag-gap')).toBeTruthy()
  })
})
