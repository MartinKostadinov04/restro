// @vitest-environment jsdom
// "See what guests get" (D217): the sheet and the guest page, run on one menu, give the same items
// for the same choices.
import { fixture } from '@restro/shell/testing'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DraftFace } from '@/publish/draft-face'
import { renderWithIntl } from '@/test-utils'

import { TryFilterSheet } from './try-filter-sheet'

const actions = vi.hoisted(() => ({ previewDraftAction: vi.fn() }))
vi.mock('@/server/publish/actions', () => actions)

const { snapshot } = fixture('features-on')
const overlay = { version: 1, items: {} }
const NAMES = Object.values(snapshot.items).map((item) => item.name.en_US ?? item.name.bg_BG ?? '')

beforeEach(() => {
  actions.previewDraftAction.mockReset()
  actions.previewDraftAction.mockResolvedValue({ ok: true, snapshot, overlay })
})

const shown = (root: HTMLElement) =>
  NAMES.filter((name) =>
    within(root)
      .queryAllByText(name)
      .some((node) => node.closest('[hidden]') === null),
  ).sort()

async function inSheet(choices: readonly string[]) {
  const user = userEvent.setup()
  const rendered = renderWithIntl(
    <TryFilterSheet
      open
      onOpenChange={vi.fn()}
      venueId="vn_0123456789ABCDEFGHIJKL"
      menuId={null}
      tags={[]}
    />,
    { locale: 'en' },
  )
  const sheet = await screen.findByTestId('filter-try-sheet')
  await within(sheet).findByTestId('filter-try-items')
  for (const name of choices) await user.click(within(sheet).getByRole('button', { name }))
  const list = within(sheet).queryByTestId('filter-try-items')
  const found = list ? shown(list) : []
  const count = within(sheet).getByTestId('filter-try-count').textContent
  return { user, sheet, found, count, ...rendered }
}

async function onGuestPage(choices: readonly string[]) {
  const user = userEvent.setup()
  const { container, unmount } = renderWithIntl(
    <DraftFace snapshot={snapshot} overlay={overlay} scheme="light" />,
    { locale: 'en' },
  )
  await user.click(await screen.findByRole('button', { name: 'Filter the menu' }))
  const dialog = screen.getByRole('dialog')
  for (const name of choices) await user.click(within(dialog).getByRole('button', { name }))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const found = shown(container)
  unmount()
  return found
}

describe('the try-it sheet and the guest page', () => {
  it.each([
    ['one tag', ['Signature']],
    ['two tags widen', ['Signature', 'Spicy']],
    ['a diet narrows', ['Vegan']],
    ['a tag and a diet', ['Signature', 'Vegan']],
  ])('give the same items for %s', async (_, choices) => {
    const page = await onGuestPage(choices)
    const { found, count } = await inSheet(choices)
    expect(found).toEqual(page)
    expect(found.length).toBeGreaterThan(0)
    expect(count).toBe(`${found.length} ${found.length === 1 ? 'item' : 'items'}`)
  })

  it('says when nothing matches, and "Clear filters" hands the focus to a choice', async () => {
    const { user, sheet } = await inSheet(['Spicy', 'Vegan'])
    expect(within(sheet).getByText('Nothing on the menu matches these filters.')).toBeTruthy()
    await user.click(within(sheet).getByTestId('filter-try-clear'))
    expect(within(sheet).queryByTestId('filter-try-clear')).toBeNull()
    expect(document.activeElement?.hasAttribute('data-filter-choice')).toBe(true)
  })

  it('leave out a tag with no name in the language read (D220)', async () => {
    const tags = Object.fromEntries(
      Object.entries(snapshot.tags).map(([id, tag]) => [
        id,
        tag.label.en_US === 'Spicy' ? { ...tag, label: { bg_BG: 'Люто' } } : tag,
      ]),
    )
    const lacking = { ...snapshot, tags }
    actions.previewDraftAction.mockResolvedValue({ ok: true, snapshot: lacking, overlay })
    const { sheet, unmount } = await inSheet([])
    expect(within(sheet).getByRole('button', { name: 'Signature' })).toBeTruthy()
    expect(within(sheet).queryByText(/Spicy|Люто/)).toBeNull()
    unmount()

    const user = userEvent.setup()
    renderWithIntl(<DraftFace snapshot={lacking} overlay={overlay} scheme="light" />, {
      locale: 'en',
    })
    await user.click(await screen.findByRole('button', { name: 'Filter the menu' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('button', { name: 'Signature' })).toBeTruthy()
    expect(screen.queryByText(/Spicy|Люто/)).toBeNull()
  })

  it('says when no item guests can see has a tag or a diet', async () => {
    const items = Object.fromEntries(
      Object.entries(snapshot.items).map(([id, item]) => [id, { ...item, tags: [], dietary: [] }]),
    )
    actions.previewDraftAction.mockResolvedValue({
      ok: true,
      snapshot: { ...snapshot, items },
      overlay,
    })
    const { sheet } = await inSheet([])
    expect(
      within(sheet).getByText(
        'No item guests can see has a tag or a diet to filter by in this language.',
      ),
    ).toBeTruthy()
  })

  it('offers to try again when the menu cannot be built', async () => {
    actions.previewDraftAction.mockResolvedValue({ ok: false, error: 'failed' })
    renderWithIntl(
      <TryFilterSheet open onOpenChange={vi.fn()} venueId="vn_x" menuId={null} tags={[]} />,
      { locale: 'en' },
    )
    expect(await screen.findByRole('alert')).toBeTruthy()
  })
})
