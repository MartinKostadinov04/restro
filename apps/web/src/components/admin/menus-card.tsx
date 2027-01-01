'use client'

// The venue's menus in Settings › General (D88, D90, D91; adjustments M1). One row per menu in the
// venue's order: its header name (none = the venue's name), the Live badge, ">" into the composer
// on that menu, rename in place (the pencil), a drag handle with "…" → Move up / Move down, and
// "Set live", which publishes the menu once the person confirms (D90). A hand-made venue also adds
// menus (a dialog), deletes them (to the bin; the live one is refused: choose another first) and
// imports one from another hand-made venue; a venue fed
// by a till gets its menus from the till (D88), so it has none of the three. Deleted menus wait in
// a collapsed list, with the day they were deleted and Restore, until the purge erases them.
// Owners and admins act; everyone else sees the list.
import { DragDropContext, Draggable, Droppable, type DropResult } from '@hello-pangea/dnd'
import { venuePath } from '@restro/core'
import {
  ArchiveRestoreIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  GripVerticalIcon,
  ImportIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  RadioIcon,
  Trash2Icon,
  UtensilsCrossedIcon,
} from 'lucide-react'
import Link from 'next/link'
import { useFormatter, useTranslations } from 'next-intl'
import { type FormEvent, useEffect, useId, useOptimistic, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { FormSection } from '@/components/ui/form-section'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { RenameField, useFocusAfterRename } from '@/composer/rename-field'
import { canOf, type MenuKey } from '@/lib/held'
import { cn } from '@/lib/utils'
import { WRAPS_FORM } from '@/lib/wrapping'
import {
  createMenuAction,
  deleteMenuAction,
  type ImportSource,
  importMenuAction,
  listImportSourcesAction,
  type MenuActionResult,
  moveMenuAction,
  renameMenuAction,
  restoreMenuAction,
  setLiveMenuAction,
} from '@/server/menus-actions'

/** A menu as the card shows it (core's `MenuSummary`, the fields it needs). */
export interface MenuRow {
  readonly id: string
  /** The header name; null = the venue's name. */
  readonly name: string | null
  readonly live: boolean
  /** When it went to the bin (ISO 8601); null = in use. */
  readonly deletedAt: string | null
}

type ActionError = Extract<MenuActionResult, { ok: false }>['error']

/** Where a menu opens in the composer (S6 reads `menu`). */
export const composerMenuHref = (venueId: string, menuId: string) =>
  venuePath(venueId, 'studio', { menu: menuId })

const DAY_MS = 24 * 60 * 60 * 1000

function MenuName({ name, venueName }: { name: string | null; venueName: string }) {
  const t = useTranslations('venueMenus')
  return name === null ? (
    <span>
      {venueName} <span className="text-xs text-muted-foreground">{t('venueNameNote')}</span>
    </span>
  ) : (
    <span>{name}</span>
  )
}

/** The pencil of one row; when the name field closes the focus comes back to it (WCAG 2.4.3). */
function RenamePencil({
  editing,
  disabled,
  onClick,
}: {
  editing: boolean
  disabled: boolean
  onClick: () => void
}) {
  const t = useTranslations('venueMenus')
  const pencil = useFocusAfterRename(editing)
  return (
    <Button
      ref={pencil}
      type="button"
      variant="ghost"
      size="icon-sm"
      disabled={disabled}
      onClick={onClick}
      data-testid="menu-rename"
    >
      <PencilIcon aria-hidden />
      <span className="sr-only">{t('rename.open')}</span>
    </Button>
  )
}

/** The words of an action's refusal, as a toast that stays until it is closed and names the fix. */
function showError(message: string) {
  toast.error(message, { duration: Number.POSITIVE_INFINITY, closeButton: true })
}

/** "Import from another venue": a hand-made venue, one of its menus, and a name for the copy. */
function ImportDialog({
  venueId,
  open,
  onOpenChange,
  onDone,
}: {
  venueId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onDone: (error: ActionError | null) => void
}) {
  const t = useTranslations('venueMenus.import')
  const id = useId()
  const [sources, setSources] = useState<readonly ImportSource[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [fromVenue, setFromVenue] = useState('')
  const [fromMenu, setFromMenu] = useState('')
  const [name, setName] = useState('')
  const [loading, startLoading] = useTransition()
  const [pending, startImport] = useTransition()

  // Each time it opens the venues are read again: another venue may have a new menu by now.
  useEffect(() => {
    if (!open) return
    setFailed(false)
    setFromVenue('')
    setFromMenu('')
    setName('')
    startLoading(async () => {
      const result = await listImportSourcesAction(venueId)
      if (result.ok) setSources(result.venues)
      else setFailed(true)
    })
  }, [open, venueId])

  const venue = sources?.find((source) => source.venueId === fromVenue)

  function submit(event: FormEvent) {
    event.preventDefault()
    if (fromVenue === '' || fromMenu === '') return
    startImport(async () => {
      const result = await importMenuAction({
        fromVenueId: fromVenue,
        fromMenuId: fromMenu,
        toVenueId: venueId,
        ...(name.trim() === '' ? {} : { name }),
      })
      onDone(result.ok ? null : result.error)
      if (result.ok) onOpenChange(false)
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="menu-import-dialog">
        <form onSubmit={submit} className="grid grid-cols-1 gap-4">
          <DialogHeader>
            <DialogTitle>{t('title')}</DialogTitle>
            <DialogDescription>{t('description')}</DialogDescription>
          </DialogHeader>
          {loading || (sources === null && !failed) ? (
            <p role="status" className="text-sm text-muted-foreground">
              {t('loading')}
            </p>
          ) : failed ? (
            <p role="alert" className="text-sm text-destructive">
              {t('loadFailed')}
            </p>
          ) : sources !== null && sources.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="menu-import-none">
              {t('none')}
            </p>
          ) : (
            <>
              <div className="grid grid-cols-1 gap-1.5">
                <Label htmlFor={`${id}-venue`}>{t('venue')}</Label>
                <Select
                  value={fromVenue}
                  onValueChange={(value) => {
                    setFromVenue(value)
                    setFromMenu('')
                  }}
                >
                  <SelectTrigger id={`${id}-venue`} data-testid="menu-import-venue">
                    <SelectValue placeholder={t('venuePlaceholder')} />
                  </SelectTrigger>
                  <SelectContent>
                    {(sources ?? []).map((source) => (
                      <SelectItem key={source.venueId} value={source.venueId}>
                        {source.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid grid-cols-1 gap-1.5">
                <Label htmlFor={`${id}-menu`}>{t('menu')}</Label>
                <Select value={fromMenu} onValueChange={setFromMenu} disabled={venue === undefined}>
                  <SelectTrigger id={`${id}-menu`} data-testid="menu-import-menu">
                    <SelectValue placeholder={t('menuPlaceholder')} />
                  </SelectTrigger>
                  <SelectContent>
                    {(venue?.menus ?? []).map((menu) => (
                      <SelectItem key={menu.id} value={menu.id}>
                        {menu.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid grid-cols-1 gap-1.5">
                <Label htmlFor={`${id}-name`}>{t('name')}</Label>
                <Input
                  id={`${id}-name`}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={t('namePlaceholder')}
                  data-testid="menu-import-name"
                />
              </div>
            </>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t('cancel')}
            </Button>
            <Button
              type="submit"
              disabled={pending || fromVenue === '' || fromMenu === ''}
              data-testid="menu-import-submit"
            >
              {pending ? t('importing') : t('submit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function MenusCard({
  venueId,
  venueName,
  hasTill,
  source,
  held,
  menus,
  deleted,
  binDays,
  timeZone,
}: {
  venueId: string
  venueName: string
  /** A till feeds the venue: its menus are the till's (no add, delete or import, D88). */
  hasTill: boolean
  /** The name of that POS (`{source}`, D82); empty for a hand-made venue. */
  source: string
  /** The menu permissions the person holds at the venue. */
  /** With `publish.now`: choosing the live menu publishes it with the same tap. */
  held: readonly (MenuKey | 'publish.now')[]
  /** The menus in use, in order. */
  menus: readonly MenuRow[]
  /** The binned menus, most recently deleted first. */
  deleted: readonly MenuRow[]
  /** Days a binned menu waits before the purge erases it. */
  binDays: number
  /** The venue's time zone: the days are the venue's. */
  timeZone: string
}) {
  const t = useTranslations('venueMenus')
  const tc = useTranslations('composer')
  const format = useFormatter()
  const addId = useId()
  const [pending, startTransition] = useTransition()
  // The order the person has just chosen shows at once; the page's own follows once it is saved.
  const [ordered, showOrder] = useOptimistic(
    menus,
    (current, move: { id: string; before: string | null }) => {
      const moved = current.find((row) => row.id === move.id)
      if (moved === undefined) return current
      const rest = current.filter((row) => row.id !== move.id)
      const found = move.before === null ? -1 : rest.findIndex((row) => row.id === move.before)
      const at = found < 0 ? rest.length : found
      return [...rest.slice(0, at), moved, ...rest.slice(at)]
    },
  )
  const [renaming, setRenaming] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [newName, setNewName] = useState('')
  const [settingLive, setSettingLive] = useState<MenuRow | null>(null)
  const [importing, setImporting] = useState(false)
  const [binOpen, setBinOpen] = useState(false)
  const handMade = !hasTill

  /** Runs an action; the page refreshes itself when it worked (the actions revalidate it). */
  function act(
    run: () => Promise<{ ok: boolean; error?: ActionError }>,
    done?: string,
    before?: () => void,
  ) {
    startTransition(async () => {
      before?.()
      const result = await run()
      if (result.ok) {
        if (done !== undefined) toast.success(done)
      } else showError(t(`errors.${result.error ?? 'failed'}`, { source }))
    })
  }

  /** Puts a menu just before another one (`null` = at the end). */
  function moveBefore(menu: MenuRow, before: MenuRow | undefined) {
    act(
      () =>
        moveMenuAction({
          venueId,
          menuId: menu.id,
          position: before === undefined ? 'end' : { before: before.id },
        }),
      undefined,
      () => showOrder({ id: menu.id, before: before?.id ?? null }),
    )
  }

  function move(menu: MenuRow, by: -1 | 1) {
    const index = ordered.findIndex((row) => row.id === menu.id)
    const target = index + by
    if (index < 0 || target < 0 || target >= ordered.length) return
    // Up: just before the menu above. Down: just before the one after the menu below, or the end.
    moveBefore(menu, by === -1 ? ordered[target] : ordered[target + 1])
  }

  function onDragEnd(result: DropResult) {
    const { source: from, destination } = result
    if (destination === null || destination === undefined || destination.index === from.index)
      return
    const menu = ordered[from.index]
    if (menu === undefined) return
    const rest = ordered.filter((row) => row.id !== menu.id)
    moveBefore(menu, rest[destination.index])
  }

  function add(event: FormEvent) {
    event.preventDefault()
    act(async () => {
      const result = await createMenuAction({ venueId, name: newName })
      if (result.ok) {
        setAdding(false)
        setNewName('')
      }
      return result
    }, t('added'))
  }

  const day = (at: Date) => format.dateTime(at, { dateStyle: 'medium', timeZone })
  const purgeDate = (deletedAt: string) => day(new Date(Date.parse(deletedAt) + binDays * DAY_MS))
  const can = canOf(held)
  const canEdit = can('menu.menu_edit')
  const canDelete = can('menu.menu_delete')
  const canLive = can('menu.menu_live') && can('publish.now')
  // A row with buttons of its own; without one it holds the chevron alone.
  const canManage = canEdit || canDelete || canLive
  const canAdd = canEdit && handMade
  const canImport = can('menu.menu_copy') && handMade
  // With one menu there is nothing to order: no handle, no Move up / Move down (as in the Studio).
  const canOrder = canEdit && ordered.length > 1

  return (
    <FormSection
      title={t('title')}
      description={hasTill ? t('descriptionTill', { source }) : t('description')}
    >
      {ordered.length === 0 ? (
        <Empty data-testid="menus-empty">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <UtensilsCrossedIcon aria-hidden />
            </EmptyMedia>
            <EmptyTitle>{hasTill ? t('emptyTill') : t('empty')}</EmptyTitle>
            {hasTill ? null : <EmptyDescription>{t('emptyDescription')}</EmptyDescription>}
          </EmptyHeader>
          {canAdd ? (
            <Button
              type="button"
              disabled={pending}
              onClick={() => setAdding(true)}
              data-testid="menu-add"
            >
              <PlusIcon aria-hidden />
              {t('add.open')}
            </Button>
          ) : null}
        </Empty>
      ) : (
        <DragDropContext onDragEnd={onDragEnd} dragHandleUsageInstructions={tc('dnd.instructions')}>
          <Droppable droppableId="menus">
            {(drop) => (
              <ol
                ref={drop.innerRef}
                {...drop.droppableProps}
                className="divide-y rounded-md border"
                data-testid="menus-list"
              >
                {ordered.map((menu, index) => {
                  const name = menu.name ?? venueName
                  const canMoveUp = index > 0
                  const canMoveDown = index < ordered.length - 1
                  return (
                    <Draggable
                      key={menu.id}
                      draggableId={menu.id}
                      index={index}
                      isDragDisabled={!canOrder || pending}
                    >
                      {(drag, snapshot) => (
                        <li
                          ref={drag.innerRef}
                          {...drag.draggableProps}
                          // Below 640 px the name and its badge sit above the buttons, never beside them (S1).
                          // Someone who only reads has the chevron alone: it stays at the end of the line.
                          className={cn(
                            canManage
                              ? 'flex flex-col gap-2 bg-background px-3 py-2 sm:flex-row sm:flex-wrap sm:items-center'
                              : 'flex flex-wrap items-center gap-2 px-3 py-2',
                            snapshot.isDragging && 'rounded-md shadow-lg ring-2 ring-ring',
                          )}
                          data-testid="menu-row"
                          data-menu={menu.id}
                          data-live={menu.live ? 'true' : 'false'}
                        >
                          <span
                            className={`flex min-w-0 flex-wrap items-center gap-2 font-medium ${canManage ? 'sm:flex-1' : 'flex-1'}`}
                          >
                            {canOrder ? (
                              // A div, not a button: the library does not start a drag from an interactive element.
                              // biome-ignore lint/a11y/useAriaPropsSupportedByRole: the handle props add role="button" and tabIndex
                              <div
                                {...drag.dragHandleProps}
                                aria-label={tc('actions.dragSection', { name })}
                                className="flex size-7 shrink-0 cursor-grab items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:outline-none active:cursor-grabbing"
                                data-testid="menu-handle"
                              >
                                <GripVerticalIcon className="size-4" aria-hidden />
                              </div>
                            ) : null}
                            {renaming === menu.id ? (
                              <RenameField
                                initial={menu.name ?? ''}
                                label={t('rename.label')}
                                description={t('rename.help')}
                                placeholder={venueName}
                                allowEmpty
                                testId="menu-name"
                                className="max-w-sm flex-1"
                                onCancel={() => setRenaming(null)}
                                onSave={(next) => {
                                  setRenaming(null)
                                  act(() =>
                                    renameMenuAction({ venueId, menuId: menu.id, name: next }),
                                  )
                                }}
                              />
                            ) : (
                              <>
                                <MenuName name={menu.name} venueName={venueName} />
                                {menu.live ? (
                                  <Badge variant="success" data-testid="menu-live-badge">
                                    {t('live')}
                                  </Badge>
                                ) : null}
                              </>
                            )}
                          </span>
                          <span
                            className="flex flex-wrap items-center gap-1"
                            data-testid="menu-actions"
                          >
                            {canManage ? (
                              <>
                                {canEdit ? (
                                  <RenamePencil
                                    editing={renaming === menu.id}
                                    disabled={pending}
                                    onClick={() => setRenaming(menu.id)}
                                  />
                                ) : null}
                                {menu.live || !canLive ? null : (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    disabled={pending}
                                    onClick={() => setSettingLive(menu)}
                                    data-testid="menu-set-live"
                                  >
                                    <RadioIcon aria-hidden />
                                    {t('setLive.open')}
                                  </Button>
                                )}
                                {handMade && canDelete ? (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    disabled={pending || menu.live}
                                    title={menu.live ? t('deleteLive') : undefined}
                                    onClick={() =>
                                      act(
                                        () => deleteMenuAction({ venueId, menuId: menu.id }),
                                        t('deleted'),
                                      )
                                    }
                                    data-testid="menu-delete"
                                  >
                                    <Trash2Icon aria-hidden />
                                    {t('delete')}
                                  </Button>
                                ) : null}
                                {canOrder ? (
                                  <DropdownMenu>
                                    <DropdownMenuTrigger asChild>
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon-sm"
                                        disabled={pending}
                                        aria-label={tc('actions.more', { name })}
                                        data-testid="menu-more"
                                      >
                                        <MoreHorizontalIcon aria-hidden />
                                      </Button>
                                    </DropdownMenuTrigger>
                                    <DropdownMenuContent align="end">
                                      {canMoveUp ? (
                                        <DropdownMenuItem
                                          data-testid="menu-up"
                                          onSelect={() => move(menu, -1)}
                                        >
                                          <ArrowUpIcon aria-hidden />
                                          {t('up')}
                                        </DropdownMenuItem>
                                      ) : null}
                                      {canMoveDown ? (
                                        <DropdownMenuItem
                                          data-testid="menu-down"
                                          onSelect={() => move(menu, 1)}
                                        >
                                          <ArrowDownIcon aria-hidden />
                                          {t('down')}
                                        </DropdownMenuItem>
                                      ) : null}
                                    </DropdownMenuContent>
                                  </DropdownMenu>
                                ) : null}
                              </>
                            ) : null}
                            <Button asChild variant="ghost" size="icon-sm">
                              <Link
                                href={composerMenuHref(venueId, menu.id)}
                                aria-label={t('open', { name })}
                                data-testid="menu-open"
                              >
                                <ChevronRightIcon aria-hidden />
                              </Link>
                            </Button>
                          </span>
                        </li>
                      )}
                    </Draggable>
                  )
                })}
                {drop.placeholder}
              </ol>
            )}
          </Droppable>
        </DragDropContext>
      )}
      {canAdd && menus.some((menu) => menu.live) ? (
        <p className="text-xs text-muted-foreground">{t('deleteLive')}</p>
      ) : null}

      {canAdd || canImport ? (
        <div className="flex flex-wrap items-center gap-2">
          {canAdd && ordered.length > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pending}
              onClick={() => setAdding(true)}
              data-testid="menu-add"
            >
              <PlusIcon aria-hidden />
              {t('add.open')}
            </Button>
          ) : null}
          {canImport ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={WRAPS_FORM}
              disabled={pending}
              onClick={() => setImporting(true)}
              data-testid="menu-import"
            >
              <ImportIcon aria-hidden />
              {t('import.open')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {handMade && deleted.length > 0 ? (
        <Collapsible open={binOpen} onOpenChange={setBinOpen} className="grid grid-cols-1 gap-2">
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="w-fit"
              data-testid="menus-bin-toggle"
            >
              {binOpen ? <ChevronUpIcon aria-hidden /> : <ChevronDownIcon aria-hidden />}
              {t('bin.title', { count: deleted.length })}
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <p className="mb-2 text-xs text-muted-foreground">
              {t('bin.description', { days: binDays })}
            </p>
            <ul className="divide-y rounded-md border" data-testid="menus-bin">
              {deleted.map((menu) => (
                <li
                  key={menu.id}
                  className="flex flex-wrap items-center gap-2 px-3 py-2"
                  data-testid="menu-binned"
                  data-menu={menu.id}
                >
                  <span className="grid grid-cols-1 min-w-0 flex-1 gap-0.5">
                    <MenuName name={menu.name} venueName={venueName} />
                    {menu.deletedAt !== null ? (
                      <span className="text-xs text-muted-foreground">
                        {t('bin.when', {
                          deleted: day(new Date(menu.deletedAt)),
                          erased: purgeDate(menu.deletedAt),
                        })}
                      </span>
                    ) : null}
                  </span>
                  {canDelete ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={pending}
                      onClick={() =>
                        act(() => restoreMenuAction({ venueId, menuId: menu.id }), t('restored'))
                      }
                      data-testid="menu-restore"
                    >
                      <ArchiveRestoreIcon aria-hidden />
                      {t('bin.restore')}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </CollapsibleContent>
        </Collapsible>
      ) : null}

      <Dialog
        open={settingLive !== null}
        onOpenChange={(open) => (open ? null : setSettingLive(null))}
      >
        <DialogContent data-testid="menu-set-live-dialog">
          <DialogHeader>
            <DialogTitle>
              {t('setLive.title', { name: settingLive?.name ?? venueName })}
            </DialogTitle>
            <DialogDescription>{t('setLive.description')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setSettingLive(null)}>
              {t('cancel')}
            </Button>
            <Button
              type="button"
              disabled={pending}
              onClick={() => {
                const menu = settingLive
                if (menu === null) return
                setSettingLive(null)
                act(async () => {
                  const result = await setLiveMenuAction({ venueId, menuId: menu.id })
                  if (result.ok) {
                    if (result.queued) toast.success(t('setLive.done'))
                    else toast.warning(t('setLive.notQueued'))
                  }
                  return result
                })
              }}
              data-testid="menu-set-live-confirm"
            >
              {t('setLive.confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {canAdd ? (
        <Dialog
          open={adding}
          onOpenChange={(open) => {
            setAdding(open)
            if (!open) setNewName('')
          }}
        >
          <DialogContent aria-describedby={undefined} data-testid="menu-add-dialog">
            <form onSubmit={add} className="grid grid-cols-1 gap-4">
              <DialogHeader>
                <DialogTitle>{t('add.open')}</DialogTitle>
              </DialogHeader>
              <div className="grid grid-cols-1 gap-1.5">
                <Label htmlFor={addId}>{t('add.label')}</Label>
                <Input
                  id={addId}
                  value={newName}
                  onChange={(event) => setNewName(event.target.value)}
                  placeholder={t('add.placeholder', { name: venueName })}
                  autoFocus
                  data-testid="menu-add-name"
                />
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setAdding(false)}>
                  {t('cancel')}
                </Button>
                <Button type="submit" disabled={pending} data-testid="menu-add-submit">
                  {t('add.submit')}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      ) : null}

      {canAdd ? (
        <ImportDialog
          venueId={venueId}
          open={importing}
          onOpenChange={setImporting}
          onDone={(failure) => {
            if (failure === null) toast.success(t('imported'))
            else showError(t(`errors.${failure}`, { source }))
          }}
        />
      ) : null}
    </FormSection>
  )
}
