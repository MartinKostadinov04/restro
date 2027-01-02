'use client'

// One area of the venue in the Table manager (brief S5, D95): its name, whether it is hidden,
// the menu its tables show unless they choose their own, and its tables as a grid of cards. On a venue made by hand the owner also adds tables here, and hides,
// moves and deletes the area; on a venue with a till the area is the till's hall: renamed,
// reordered and hidden, never created or deleted.
import {
  ArrowDownIcon,
  ArrowUpIcon,
  EyeIcon,
  EyeOffIcon,
  MoreHorizontalIcon,
  PlusIcon,
  TableIcon,
  Trash2Icon,
} from 'lucide-react'
import { useTranslations } from 'next-intl'
import { type FormEvent, useId, useState } from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RenameField } from '@/composer/rename-field'
import {
  createTableAction,
  deleteAreaAction,
  moveAreaAction,
  renameAreaAction,
  setAreaHiddenAction,
} from '@/server/tables/actions'
import type { HallView, MenuChoice, PayFirstTabView, TablesKey } from '@/server/tables/view'

import { ConfirmDialog } from './confirm-dialog'
import { FoldedList } from './folded-list'
import { PayFirstPicker } from './pay-first-picker'
import { RenamePencil } from './rename-pencil'
import { RoutePicker } from './route-picker'
import { type PaymentTableAccess, TableCard } from './table-card'
import { useRun } from './use-run'

/** The anchor of an area's section, for the jump links of the tab's area index (S14). */
export const areaAnchor = (areaId: string) => `area-${areaId}`

export function AreaSection({
  hall,
  index,
  count,
  venueId,
  can,
  fromTill,
  menus,
  areas,
  payment,
  payFirst,
  withTables = true,
}: {
  hall: HallView
  /** The area's place among the venue's areas, and how many areas there are. */
  index: number
  count: number
  venueId: string
  /** Each control here asks for its own permission (D212). */
  can: (key: TablesKey) => boolean
  fromTill: boolean
  menus: readonly MenuChoice[]
  /** Every area of the venue, in order: "Move to …" on a table lists the others. */
  areas: readonly { readonly id: string; readonly name: string; readonly tableCount: number }[]
  /** Payment tables, where a connector can take payments; null elsewhere. */
  payment: PaymentTableAccess | null
  /** Pay first rows, where pay first can take effect; null elsewhere. */
  payFirst: PayFirstTabView | null
  /**
   * False where the tables are listed elsewhere (a POS venue's, by bar): the section is then the
   * area's own settings only, its name, its menu, Pay first and Hide.
   */
  withTables?: boolean
}) {
  const t = useTranslations('tables')
  const { pending, run, dialog: passwordAgain } = useRun()
  const nameId = useId()
  const [renaming, setRenaming] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [adding, setAdding] = useState(false)
  const [newNumber, setNewNumber] = useState('')
  const [newName, setNewName] = useState('')

  function saveName(typed: string) {
    setRenaming(false)
    const next = typed.replace(/\s+/g, ' ')
    if (next === hall.name) return
    run(() => renameAreaAction({ venueId, areaId: hall.id, name: next }), t('area.nameSaved'))
  }

  function addTable(event: FormEvent) {
    event.preventDefault()
    run(
      () =>
        createTableAction({
          venueId,
          areaId: hall.id,
          number: newNumber.trim() === '' ? null : newNumber,
          name: newName.trim() === '' ? null : newName,
        }),
      t('addTable.done'),
      (ok) => {
        if (!ok) return
        setNewNumber('')
        setNewName('')
        setAdding(false)
      },
    )
  }

  function closeAdding(open: boolean) {
    setAdding(open)
    if (!open) {
      setNewNumber('')
      setNewName('')
    }
  }

  const canAddTables = can('tables.table_edit') && !fromTill
  const canEdit = can('tables.area_edit')
  const canDelete = can('tables.area_delete') && !fromTill
  const otherAreas = areas.filter((area) => area.id !== hall.id)

  return (
    <section
      id={areaAnchor(hall.id)}
      className="scroll-mt-4 space-y-3"
      data-testid="hall"
      data-area-id={hall.id}
      data-hidden={!hall.isPublic}
      // The numbers of its tables, `|1|2|`, for a test to find the section of a table by number.
      data-numbers={`|${hall.tables.map((table) => table.number ?? '').join('|')}|`}
      aria-label={hall.name}
    >
      <div className="grid gap-1.5">
        <div className="flex items-start justify-between gap-x-4">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            {renaming ? (
              <RenameField
                initial={hall.name}
                label={t('area.nameLabel')}
                maxLength={60}
                testId="hall-rename"
                className="w-72 max-w-full"
                onCancel={() => setRenaming(false)}
                onSave={saveName}
              />
            ) : (
              <>
                <h3 className="text-sm font-semibold" data-testid="hall-name">
                  {hall.name}
                </h3>
                {canEdit ? (
                  <RenamePencil
                    name={hall.name}
                    editing={renaming}
                    disabled={pending}
                    onClick={() => setRenaming(true)}
                    testId="hall-rename-open"
                  />
                ) : null}
              </>
            )}
            {hall.isPublic ? null : (
              <Badge variant="outline" title={t('area.hiddenHelp')} data-testid="hall-hidden">
                {t('area.hidden')}
              </Badge>
            )}
            <span className="text-xs text-muted-foreground" data-testid="hall-count">
              {t('halls.count', { count: hall.tables.length })}
            </span>
          </div>
          {canAddTables || canEdit || canDelete ? (
            <div className="flex items-center gap-1">
              {canAddTables ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => setAdding(true)}
                  data-testid="add-table"
                >
                  <PlusIcon aria-hidden />
                  {t('area.addTable')}
                </Button>
              ) : null}
              {canEdit || canDelete ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-8"
                      aria-label={t('area.actions', { name: hall.name })}
                      disabled={pending}
                      data-testid="hall-menu"
                    >
                      <MoreHorizontalIcon aria-hidden />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-48">
                    {canEdit ? (
                      <>
                        <DropdownMenuItem
                          onSelect={() =>
                            run(
                              () =>
                                setAreaHiddenAction({
                                  venueId,
                                  areaId: hall.id,
                                  hidden: hall.isPublic,
                                }),
                              hall.isPublic ? t('area.hiddenDone') : t('area.shownDone'),
                            )
                          }
                          data-testid="toggle-hall-hidden"
                        >
                          {hall.isPublic ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
                          {hall.isPublic ? t('area.hide') : t('area.show')}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={index === 0}
                          onSelect={() =>
                            run(
                              () =>
                                moveAreaAction({ venueId, areaId: hall.id, position: index - 1 }),
                              t('area.moved'),
                            )
                          }
                          data-testid="move-hall-up"
                        >
                          <ArrowUpIcon aria-hidden />
                          {t('area.moveUp')}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={index >= count - 1}
                          onSelect={() =>
                            run(
                              () =>
                                moveAreaAction({ venueId, areaId: hall.id, position: index + 1 }),
                              t('area.moved'),
                            )
                          }
                          data-testid="move-hall-down"
                        >
                          <ArrowDownIcon aria-hidden />
                          {t('area.moveDown')}
                        </DropdownMenuItem>
                      </>
                    ) : null}
                    {canEdit && canDelete ? <DropdownMenuSeparator /> : null}
                    {canDelete ? (
                      <DropdownMenuItem
                        variant="destructive"
                        onSelect={() => setConfirmDelete(true)}
                        data-testid="delete-hall"
                      >
                        <Trash2Icon aria-hidden />
                        {t('area.delete')}
                      </DropdownMenuItem>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
          ) : null}
        </div>
        <RoutePicker
          venueId={venueId}
          target={{ areaId: hall.id }}
          targetName={t('route.area', { name: hall.name })}
          menus={menus}
          value={hall.routeMenuId}
          effective={hall.menu}
          canManage={can('menu.menu_route')}
        />
        {payFirst !== null && hall.payFirst !== null ? (
          <PayFirstPicker
            venueId={venueId}
            target={{ areaId: hall.id }}
            targetName={t('route.area', { name: hall.name })}
            payFirst={hall.payFirst}
            canSet={can('tables.pay_first')}
            email={payFirst.email}
          />
        ) : null}
      </div>

      {canAddTables ? (
        <Dialog open={adding} onOpenChange={closeAdding}>
          <DialogContent aria-describedby={undefined} data-testid="add-table-dialog">
            <form
              onSubmit={addTable}
              className="grid grid-cols-1 gap-4"
              data-testid="add-table-form"
            >
              <DialogHeader>
                <DialogTitle>{t('addTable.title', { area: hall.name })}</DialogTitle>
              </DialogHeader>
              <div className="grid grid-cols-1 gap-1.5">
                <Label htmlFor={`${nameId}-number`}>{t('addTable.number')}</Label>
                <Input
                  id={`${nameId}-number`}
                  value={newNumber}
                  onChange={(event) => setNewNumber(event.target.value)}
                  maxLength={40}
                  autoComplete="off"
                  autoFocus
                  data-testid="new-table-number"
                />
              </div>
              <div className="grid grid-cols-1 gap-1.5">
                <Label htmlFor={`${nameId}-name`}>{t('addTable.name')}</Label>
                <Input
                  id={`${nameId}-name`}
                  value={newName}
                  onChange={(event) => setNewName(event.target.value)}
                  maxLength={40}
                  autoComplete="off"
                  data-testid="new-table-name"
                />
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => closeAdding(false)}>
                  {t('cancel')}
                </Button>
                <Button
                  type="submit"
                  disabled={pending || (newNumber.trim() === '' && newName.trim() === '')}
                  data-testid="new-table-submit"
                >
                  {t('addTable.button')}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      ) : null}

      {!withTables ? null : hall.tables.length === 0 ? (
        <Empty className="p-6 md:p-6" data-testid="hall-empty">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <TableIcon aria-hidden />
            </EmptyMedia>
            <EmptyTitle>{t('area.noTables')}</EmptyTitle>
          </EmptyHeader>
          {canAddTables ? (
            <EmptyContent>
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => setAdding(true)}
                data-testid="add-table-empty"
              >
                <PlusIcon aria-hidden />
                {t('area.addTable')}
              </Button>
            </EmptyContent>
          ) : null}
        </Empty>
      ) : (
        <FoldedList
          count={hall.tables.length}
          needsLook={hall.tables.some((row) => (row.looks?.length ?? 0) > 0)}
        >
          <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {hall.tables.map((row, position) => (
              <TableCard
                key={row.id}
                row={row}
                venueId={venueId}
                can={can}
                fromTill={fromTill}
                areaPublic={hall.isPublic}
                payment={payment}
                payFirst={payFirst}
                menus={menus}
                otherAreas={otherAreas}
                index={position}
                count={hall.tables.length}
              />
            ))}
          </ul>
        </FoldedList>
      )}

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t('confirmDeleteArea.title', { name: hall.name })}
        description={t('confirmDeleteArea.description')}
        confirmLabel={t('confirmDeleteArea.confirm')}
        pending={pending}
        testId="confirm-delete-area"
        onConfirm={() =>
          run(
            () => deleteAreaAction({ venueId, areaId: hall.id }),
            t('area.deleted'),
            () => setConfirmDelete(false),
          )
        }
      />
      {passwordAgain}
    </section>
  )
}
