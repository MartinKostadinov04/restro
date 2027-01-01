// @vitest-environment jsdom
// The Menus card of Settings › General (D88, D90, D91): rows in order with the Live badge and ">"
// into the composer, rename, move, "Set live" that publishes after a confirmation, and for a
// hand-made venue add, delete (never the live one), import and the bin; a POS venue has none of
// the three.
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MenuKey } from '@/lib/held'
import { renderWithIntl } from '@/test-utils'
import { composerMenuHref, type MenuRow, MenusCard } from './menus-card'

const actions = vi.hoisted(() => ({
  createMenuAction: vi.fn(),
  renameMenuAction: vi.fn(),
  moveMenuAction: vi.fn(),
  deleteMenuAction: vi.fn(),
  restoreMenuAction: vi.fn(),
  setLiveMenuAction: vi.fn(),
  importMenuAction: vi.fn(),
  listImportSourcesAction: vi.fn(),
}))
vi.mock('@/server/menus-actions', () => actions)
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))

const VENUE = 'vn_demoVenueForMenusTests'
const MAIN: MenuRow = { id: 'nd_main', name: null, live: true, deletedAt: null }
const BRUNCH: MenuRow = { id: 'nd_brunch', name: 'Brunch', live: false, deletedAt: null }
const LATE: MenuRow = { id: 'nd_late', name: 'Late night', live: false, deletedAt: null }
const OLD: MenuRow = {
  id: 'nd_old',
  name: 'Winter',
  live: false,
  deletedAt: '2026-10-10T10:00:00.000Z',
}

beforeEach(() => {
  for (const action of Object.values(actions)) {
    action.mockReset()
    action.mockResolvedValue({ ok: true, menu: { id: 'nd_x' } })
  }
  vi.mocked(toast.success).mockClear()
  vi.mocked(toast.error).mockClear()
  vi.mocked(toast.warning).mockClear()
  actions.setLiveMenuAction.mockResolvedValue({ ok: true, menu: { id: 'nd_brunch' }, queued: true })
})

function render(
  options: {
    hasTill?: boolean
    canManage?: boolean
    held?: readonly (MenuKey | 'publish.now')[]
    menus?: readonly MenuRow[]
    deleted?: readonly MenuRow[]
    locale?: 'bg'
  } = {},
) {
  renderWithIntl(
    <MenusCard
      venueId={VENUE}
      venueName="Demo Club"
      hasTill={options.hasTill ?? false}
      source={options.hasTill ? 'test POS' : ''}
      held={
        options.held ??
        ((options.canManage ?? true)
          ? [
              'menu.menu_edit',
              'menu.menu_delete',
              'menu.menu_live',
              'menu.menu_copy',
              'publish.now',
            ]
          : [])
      }
      menus={options.menus ?? [MAIN, BRUNCH, LATE]}
      deleted={options.deleted ?? [OLD]}
      binDays={30}
      timeZone="Europe/Sofia"
    />,
    options.locale === undefined ? {} : { locale: options.locale },
  )
}

const rows = () => screen.getAllByTestId('menu-row')
const row = (index: number) => rows()[index] as HTMLElement
describe('the Menus card', () => {
  it('lists the menus in order: the venue’s name for a menu without one, the Live badge, ">" into the composer', () => {
    render()
    expect(rows().map((one) => one.getAttribute('data-menu'))).toEqual([
      'nd_main',
      'nd_brunch',
      'nd_late',
    ])
    expect(row(0).textContent).toContain('Demo Club')
    expect(row(0).textContent).toContain('(the venue’s name)')
    expect(within(row(0)).getByTestId('menu-live-badge').textContent).toBe('Live')
    expect(within(row(1)).queryByTestId('menu-live-badge')).toBeNull()
    expect(within(row(1)).getByTestId('menu-open').getAttribute('href')).toBe(
      composerMenuHref(VENUE, 'nd_brunch'),
    )
    expect(composerMenuHref(VENUE, 'nd_brunch')).toBe(`/venues/${VENUE}/studio?menu=nd_brunch`)
  })

  it('offers "Make live" only to somebody who may also publish: core asks both', () => {
    render({ held: ['menu.menu_live'] })
    expect(screen.queryByTestId('menu-set-live')).toBeNull()
    cleanup()
    render({ held: ['publish.now'] })
    expect(screen.queryByTestId('menu-set-live')).toBeNull()
    cleanup()
    render({ held: ['menu.menu_live', 'publish.now'] })
    expect(screen.getAllByTestId('menu-set-live')).toHaveLength(2)
  })

  it('renames a menu in place: the pencil opens the field, Enter saves', async () => {
    const user = userEvent.setup()
    render()
    await user.click(within(row(1)).getByTestId('menu-rename'))
    const input = screen.getByTestId('menu-name-input')
    await user.clear(input)
    await user.type(input, 'Sunday brunch{Enter}')
    expect(actions.renameMenuAction).toHaveBeenCalledWith({
      venueId: VENUE,
      menuId: 'nd_brunch',
      name: 'Sunday brunch',
    })
    expect(screen.queryByTestId('menu-name-input')).toBeNull()
  })

  it('the open rename field has its help line tied to it', async () => {
    const user = userEvent.setup()
    render()
    await user.click(within(row(1)).getByTestId('menu-rename'))
    const input = screen.getByTestId('menu-name-input')
    const help = document.getElementById(input.getAttribute('aria-describedby') ?? '')
    expect(help?.textContent).toBe(
      'Guests see this name at the top of the menu after the next publish.',
    )
  })

  it('Escape cancels the rename and writes nothing', async () => {
    const user = userEvent.setup()
    render()
    await user.click(within(row(1)).getByTestId('menu-rename'))
    await user.type(screen.getByTestId('menu-name-input'), ' changed{Escape}')
    expect(screen.queryByTestId('menu-name-input')).toBeNull()
    expect(actions.renameMenuAction).not.toHaveBeenCalled()
    expect(within(row(1)).getByText('Brunch')).toBeTruthy()
  })

  it('an empty name saves, so the menu shows the venue’s name again', async () => {
    const user = userEvent.setup()
    render()
    await user.click(within(row(1)).getByTestId('menu-rename'))
    await user.clear(screen.getByTestId('menu-name-input'))
    await user.keyboard('{Enter}')
    expect(actions.renameMenuAction).toHaveBeenCalledWith({
      venueId: VENUE,
      menuId: 'nd_brunch',
      name: '',
    })
  })

  async function openMore(index: number) {
    const user = userEvent.setup()
    await user.click(within(row(index)).getByTestId('menu-more'))
    return user
  }

  it('has a drag handle on every row, and "…" with Move up / Move down for one hand', async () => {
    render()
    expect(screen.getAllByTestId('menu-handle')).toHaveLength(3)
    // The first row cannot go up and the last cannot go down.
    await openMore(0)
    expect(screen.queryByTestId('menu-up')).toBeNull()
    expect(screen.getByTestId('menu-down')).toBeTruthy()
  })

  it('moves a menu up before the one above, and down before the one after the next (or to the end)', async () => {
    render()
    let user = await openMore(2)
    expect(screen.queryByTestId('menu-down')).toBeNull()
    await user.click(screen.getByTestId('menu-up'))
    expect(actions.moveMenuAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      menuId: 'nd_late',
      position: { before: 'nd_brunch' },
    })
    await waitFor(() =>
      expect((within(row(0)).getByTestId('menu-more') as HTMLButtonElement).disabled).toBe(false),
    )
    user = await openMore(0)
    await user.click(screen.getByTestId('menu-down'))
    expect(actions.moveMenuAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      menuId: 'nd_main',
      position: { before: 'nd_late' },
    })
  })

  it('one menu: no handle and no Move up or Move down', () => {
    render({ menus: [MAIN] })
    expect(screen.queryByTestId('menu-handle')).toBeNull()
    expect(screen.queryByTestId('menu-more')).toBeNull()
    expect(within(row(0)).getByTestId('menu-rename')).toBeTruthy()
  })

  it('"Set live" says it publishes, and only then makes the menu live', async () => {
    const user = userEvent.setup()
    render()
    expect(within(row(0)).queryByTestId('menu-set-live')).toBeNull()
    await user.click(within(row(1)).getByTestId('menu-set-live'))
    const dialog = screen.getByTestId('menu-set-live-dialog')
    expect(within(dialog).getByText('Make Brunch the live menu?')).toBeTruthy()
    expect(within(dialog).getByText(/It is published now/)).toBeTruthy()
    expect(actions.setLiveMenuAction).not.toHaveBeenCalled()
    await user.click(within(dialog).getByTestId('menu-set-live-confirm'))
    expect(actions.setLiveMenuAction).toHaveBeenCalledWith({ venueId: VENUE, menuId: 'nd_brunch' })
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('It is the live menu now. Publishing it…'),
    )
  })

  it('says when the new live menu could not be published', async () => {
    const user = userEvent.setup()
    actions.setLiveMenuAction.mockResolvedValue({ ok: true, menu: {}, queued: false })
    render()
    await user.click(within(row(1)).getByTestId('menu-set-live'))
    await user.click(screen.getByTestId('menu-set-live-confirm'))
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(
        expect.stringContaining('could not be published just now'),
      ),
    )
  })

  it('a hand-made venue deletes a menu to the bin, but never the live one', async () => {
    const user = userEvent.setup()
    render()
    expect((within(row(0)).getByTestId('menu-delete') as HTMLButtonElement).disabled).toBe(true)
    await user.click(within(row(2)).getByTestId('menu-delete'))
    expect(actions.deleteMenuAction).toHaveBeenCalledWith({ venueId: VENUE, menuId: 'nd_late' })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Moved to Deleted menus.'))
  })

  it('words a refusal as an error toast that stays', async () => {
    const user = userEvent.setup()
    actions.deleteMenuAction.mockResolvedValue({ ok: false, error: 'menu_live' })
    render()
    await user.click(within(row(2)).getByTestId('menu-delete'))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'The live menu cannot be deleted: make another menu live first.',
        expect.objectContaining({ closeButton: true, duration: Number.POSITIVE_INFINITY }),
      ),
    )
  })

  it('adds a menu in a dialog; an empty name is the venue’s', async () => {
    const user = userEvent.setup()
    render()
    expect(screen.queryByTestId('menu-add-name')).toBeNull()
    await user.click(screen.getByTestId('menu-add'))
    const dialog = screen.getByTestId('menu-add-dialog')
    expect(within(dialog).getByTestId('menu-add-name').getAttribute('placeholder')).toBe(
      'Name (empty = Demo Club)',
    )
    await user.type(within(dialog).getByTestId('menu-add-name'), 'Drinks')
    await user.click(within(dialog).getByTestId('menu-add-submit'))
    expect(actions.createMenuAction).toHaveBeenCalledWith({ venueId: VENUE, name: 'Drinks' })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Menu added.'))
    await waitFor(() => expect(screen.queryByTestId('menu-add-dialog')).toBeNull())
  })

  it('no menus: the empty block with its one button, which opens the add dialog', async () => {
    const user = userEvent.setup()
    render({ menus: [], deleted: [] })
    const empty = screen.getByTestId('menus-empty')
    expect(empty.textContent).toContain('No menus yet')
    expect(empty.textContent).toContain('A menu holds the sections and items guests see.')
    expect(within(empty).getByTestId('menu-add').textContent).toBe('New menu')
    expect(screen.getAllByTestId('menu-add')).toHaveLength(1)
    expect(within(empty).getByTestId('menu-add')).toBeTruthy()
    await user.click(screen.getByTestId('menu-add'))
    expect(screen.getByTestId('menu-add-dialog')).toBeTruthy()
  })

  it('no menus on a POS venue: the block says they come with the first sync, with no button', () => {
    render({ menus: [], hasTill: true })
    expect(screen.getByTestId('menus-empty').textContent).toContain('appear after the first sync')
    expect(screen.queryByTestId('menu-add')).toBeNull()
  })

  it('keeps deleted menus in a collapsed list with the day and Restore', async () => {
    const user = userEvent.setup()
    render()
    expect(screen.queryByTestId('menus-bin')).toBeNull()
    await user.click(screen.getByTestId('menus-bin-toggle'))
    const bin = screen.getByTestId('menus-bin')
    expect(bin.textContent).toContain('Winter')
    expect(bin.textContent).toContain('Deleted Oct 10, 2026 · erased on Nov 9, 2026')
    await user.click(within(bin).getByTestId('menu-restore'))
    expect(actions.restoreMenuAction).toHaveBeenCalledWith({ venueId: VENUE, menuId: 'nd_old' })
  })

  it('imports a menu of another hand-made venue', async () => {
    const user = userEvent.setup()
    actions.listImportSourcesAction.mockResolvedValue({
      ok: true,
      venues: [
        { venueId: 'vn_other', name: 'Other Bar', menus: [{ id: 'nd_theirs', name: 'Cocktails' }] },
      ],
    })
    render()
    await user.click(screen.getByTestId('menu-import'))
    const dialog = await screen.findByTestId('menu-import-dialog')
    expect(actions.listImportSourcesAction).toHaveBeenCalledWith(VENUE)
    await user.click(await within(dialog).findByTestId('menu-import-venue'))
    await user.click(await screen.findByRole('option', { name: 'Other Bar' }))
    await user.click(within(dialog).getByTestId('menu-import-menu'))
    await user.click(await screen.findByRole('option', { name: 'Cocktails' }))
    await user.click(within(dialog).getByTestId('menu-import-submit'))
    expect(actions.importMenuAction).toHaveBeenCalledWith({
      fromVenueId: 'vn_other',
      fromMenuId: 'nd_theirs',
      toVenueId: VENUE,
    })
  })

  it('a POS venue’s menus are the POS’s: no add, delete, import or bin; rename, order and set live stay', () => {
    render({ hasTill: true })
    expect(screen.queryByTestId('menu-add')).toBeNull()
    expect(screen.queryByTestId('menu-import')).toBeNull()
    expect(screen.queryByTestId('menu-delete')).toBeNull()
    expect(screen.queryByTestId('menus-bin-toggle')).toBeNull()
    expect(within(row(1)).getByTestId('menu-rename')).toBeTruthy()
    expect(within(row(1)).getByTestId('menu-more')).toBeTruthy()
    expect(within(row(1)).getByTestId('menu-set-live')).toBeTruthy()
    // The POS is named by its system (D82), never "the till".
    expect(document.body.textContent).toContain('The menus come from test POS:')
    expect(document.body.textContent).not.toMatch(/\btill\b/i)
  })

  it('shows the list but no buttons to anyone who may not manage menus', () => {
    render({ canManage: false })
    expect(rows()).toHaveLength(3)
    expect(screen.queryByTestId('menu-rename')).toBeNull()
    expect(screen.queryByTestId('menu-set-live')).toBeNull()
    expect(screen.queryByTestId('menu-add')).toBeNull()
    expect(screen.queryByTestId('menu-handle')).toBeNull()
    expect(screen.queryByTestId('menu-more')).toBeNull()
    // The composer stays one click away.
    expect(within(row(0)).getByTestId('menu-open')).toBeTruthy()
  })

  it('shows a person who may only set the live menu that one button (D212)', () => {
    render({ held: ['menu.menu_live', 'publish.now'] })
    expect(within(row(1)).getByTestId('menu-set-live')).toBeTruthy()
    expect(screen.queryByTestId('menu-rename')).toBeNull()
    expect(screen.queryByTestId('menu-add')).toBeNull()
    expect(screen.queryByTestId('menu-delete')).toBeNull()
    expect(screen.queryByTestId('menu-handle')).toBeNull()
  })

  it('speaks Bulgarian', () => {
    render({ locale: 'bg' })
    expect(screen.getByText('Менюта')).toBeTruthy()
    expect(within(row(0)).getByTestId('menu-live-badge').textContent).toBe('На живо')
  })
})
