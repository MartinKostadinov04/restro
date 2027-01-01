'use client'

// One table in the Table manager (briefs S3-07, S5; D194): a card with its code as a picture (click to
// enlarge; only for somebody who may see the codes), the name guests see ("from
// {source}: <number>" beside it when a till gave the table and the name is another one, a number
// field of its own when the owner made it), whether its code is active, and the menu its code
// opens sits behind the card's menu, in a small dialog; the card shows a line only when the table has its own choice. Pay first is a Select on the card under that line, as an area header has it. The card's menu holds every action: create a
// code, make a new one or turn it off (the last two stop the printed sticker, so they ask first), hide or show the table, move it up or down (and to another
// area, and delete it, on a venue made by hand). Where a connector takes payments the menu also
// marks the table as its bar's payment table (it asks first: the table is hidden and its code stops
// for good) or takes the mark away (one tap, with Undo); a payment table shows its badge and its
// bar instead of a code, and offers neither a code nor Show.
import {
  ArrowDownIcon,
  ArrowUpIcon,
  EyeIcon,
  EyeOffIcon,
  LandmarkIcon,
  MoreHorizontalIcon,
  MoveRightIcon,
  QrCodeIcon,
  Trash2Icon,
} from 'lucide-react'
import { useTranslations } from 'next-intl'
import { type MouseEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RenameField } from '@/composer/rename-field'
import { useTillLabel } from '@/fields/till-label'
import {
  deleteTableAction,
  issueCodeAction,
  moveTableAction,
  renameTableAction,
  setTableHiddenAction,
  setTableNumberAction,
  turnOffCodeAction,
} from '@/server/tables/actions'
import type { MenuChoice, PayFirstTabView, TableRowView, TablesKey } from '@/server/tables/view'
import { PaymentLooks } from '@/service/payment-look'

import { ConfirmDialog } from './confirm-dialog'
import { PayFirstPicker } from './pay-first-picker'
import { QrDialog } from './qr-dialog'
import { QrPicture } from './qr-picture'
import { RenamePencil } from './rename-pencil'
import { RoutePicker } from './route-picker'
import { usePaymentTable } from './use-payment-table'
import { useRun } from './use-run'

/** What the tab knows about marking payment tables, where a connector takes payments. */
export interface PaymentTableAccess {
  /** The signed-in person's email, for the password again. */
  readonly email: string
}

/**
 * A Guest table of a POS venue (D194): its tag takes the place of "Create code" and "Turn off
 * code" (a code comes with the Guest tag and goes when the tag changes), the payment mark and the
 * moves (the order is the POS's, naturally sorted), and the tag control sits at the card's foot.
 */
export interface ManagedCard {
  /** The tag control and what goes with it (Change), drawn at the card's foot. */
  readonly footer: ReactNode
  /** Any button pressed on the card (also in its menus and dialogs): clears New. */
  readonly onRowClick: (event: MouseEvent<HTMLElement>) => void
}

export function TableCard({
  row,
  venueId,
  can,
  fromTill,
  areaPublic,
  payment,
  payFirst,
  menus,
  otherAreas,
  index,
  count,
  managed,
}: {
  row: TableRowView
  venueId: string
  /** Each control here asks for its own permission (D212). */
  can: (key: TablesKey) => boolean
  /** A till gave the venue its tables: no new, deleted or renumbered ones, no move to another area. */
  fromTill: boolean
  /** False when the table's area is hidden. */
  areaPublic: boolean
  /** Payment tables, where a connector can take payments; null elsewhere. */
  payment: PaymentTableAccess | null
  /** Pay first rows, where pay first can take effect; null elsewhere. */
  payFirst: PayFirstTabView | null
  menus: readonly MenuChoice[]
  /** The venue's other areas, for "Move to …". */
  otherAreas: readonly { readonly id: string; readonly name: string; readonly tableCount: number }[]
  /** The table's place in its area, and how many tables the area has. */
  index: number
  count: number
  /** Set at a POS venue's Guest table (D194): see `ManagedCard`. */
  managed?: ManagedCard
}) {
  const t = useTranslations('tables')
  const tp = useTranslations('ownerSettings')
  const source = useTillLabel()
  const { pending: running, run, dialog: passwordAgain } = useRun()
  const numberId = useId()
  const [renaming, setRenaming] = useState(false)
  const [number, setNumber] = useState(row.number ?? '')
  const [confirm, setConfirm] = useState<'new' | 'off' | 'delete' | 'payment' | null>(null)
  const [enlarged, setEnlarged] = useState(false)
  // The picker a "…" item opened in a small dialog; focus goes back to the "…" when it closes.
  const [picking, setPicking] = useState<'menu' | null>(null)
  const menuButton = useRef<HTMLButtonElement>(null)
  const shown = row.shownAs ?? t('row.noNumber')
  const paymentTable = usePaymentTable({
    venueId,
    tableId: row.id,
    shown,
    email: payment?.email ?? '',
  })
  const pending = running || paymentTable.pending
  // A payment table never gets a code, Show or a menu back, even if the connector stops offering paying.
  const isPaymentTable = row.isPaymentTable
  const canMark = payment !== null && can('tables.payment_table')
  const canEdit = can('tables.table_edit')
  const barName = row.bar?.name ?? tp('pt_no_bar_group')

  // After a change the page brings the saved values back; show them.
  useEffect(() => setNumber(row.number ?? ''), [row.number])

  const hasCode = row.hasCode
  const active = row.isPublic && areaPublic
  // The number line ("from {source}: 12") only says something when the name guests see is another
  // one; otherwise the name already is the number (S14). The empty name box says where it comes from.
  // A table with neither keeps the line: it says why the table gets no code.
  const renamed = (row.label !== null && row.label !== row.number) || row.shownAs === null
  const namePlaceholder = !fromTill
    ? (row.number ?? t('row.namePlaceholder'))
    : row.number === null
      ? t('row.namePlaceholder')
      : t('row.sameAsSource', { source, number: row.number })
  // A working code has no badge: the badge says only when it is not working.
  const codeStatus = hasCode ? (active ? null : 'codePaused') : 'codeNone'
  const targetName = t('route.table', { table: shown })
  // The menu picker sits behind the "…" and the card shows a line only when the table has its own; pay
  // first is a Select on the card itself.
  const canPickMenu = can('menu.menu_route') && !isPaymentTable
  const canSetPayFirst = can('tables.pay_first')
  const canPickPayFirst =
    payFirst !== null && row.payFirst !== null && !isPaymentTable && canSetPayFirst
  // A person without the right keeps the line that says the table has its own choice.
  const ownPayFirst =
    payFirst !== null && row.payFirst !== null && !isPaymentTable && !canSetPayFirst
      ? row.payFirst.own
      : null
  const ownMenu = isPaymentTable
    ? undefined
    : row.routeMenuId === null
      ? undefined
      : menus.find((menu) => menu.id === row.routeMenuId)

  // What the "…" holds, and the "…" itself only where it holds something. At a POS venue the tag
  // gives and takes the code, and the order is the POS's (`ManagedCard`).
  const canRenewCode = can('codes.replace') && !isPaymentTable && hasCode
  const canCreateCode = can('codes.create') && !isPaymentTable && !hasCode && managed === undefined
  const codeItems = canRenewCode || canCreateCode || canMark
  const canHide = canEdit && !isPaymentTable
  const canMove = canEdit && managed === undefined
  const canDelete = can('tables.table_delete') && managed === undefined && !fromTill
  const hasMenu = codeItems || canPickMenu || canHide || canMove || canDelete

  function saveName(typed: string) {
    setRenaming(false)
    const next = typed.replace(/\s+/g, ' ')
    if (next === (row.label ?? '')) return
    run(
      () => renameTableAction({ venueId, tableId: row.id, label: next === '' ? null : next }),
      t('row.nameSaved'),
    )
  }

  function saveNumber() {
    if (number.trim().replace(/\s+/g, ' ') === (row.number ?? '')) return
    run(
      () =>
        setTableNumberAction({
          venueId,
          tableId: row.id,
          number: number.trim() === '' ? null : number,
        }),
      t('row.numberSaved'),
      (ok) => {
        if (!ok) setNumber(row.number ?? '')
      },
    )
  }

  function move(areaId: string | undefined, position: number, done: string) {
    run(() => moveTableAction({ venueId, tableId: row.id, areaId, position }), done)
  }

  return (
    <li
      className="grid min-w-0 gap-3 rounded-lg border bg-card p-4 text-card-foreground shadow-xs"
      data-testid="table-card"
      data-table-id={row.id}
      data-number={row.number ?? undefined}
      data-has-code={hasCode}
      data-hidden={!row.isPublic}
      onClickCapture={managed?.onRowClick}
    >
      {passwordAgain}
      <div className="flex items-start gap-3">
        {/* No empty picture for somebody who may not see the codes (#70). */}
        {can('codes.see') ? (
          <div className="size-16 shrink-0">
            {row.qrSvg !== null ? (
              <button
                type="button"
                className="block size-16 overflow-hidden rounded-md border bg-white focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:outline-none"
                aria-label={t('row.enlarge', { table: shown })}
                onClick={() => setEnlarged(true)}
                data-testid="qr-thumb"
              >
                <QrPicture
                  svg={row.qrSvg}
                  alt={t('row.qrAlt', { table: shown })}
                  className="size-full"
                />
              </button>
            ) : (
              <div
                className="grid size-16 place-items-center rounded-md border border-dashed text-muted-foreground"
                aria-hidden
              >
                <QrCodeIcon className="size-6" />
              </div>
            )}
          </div>
        ) : null}

        <div className="grid min-w-0 flex-1 gap-1.5">
          <span className="text-xs text-muted-foreground">{t('row.nameLabel')}</span>
          {renaming ? (
            <RenameField
              initial={row.label ?? ''}
              label={t('row.nameLabel')}
              placeholder={namePlaceholder}
              maxLength={40}
              allowEmpty
              testId="table-rename"
              onCancel={() => setRenaming(false)}
              onSave={saveName}
            />
          ) : (
            <div className="flex min-w-0 items-center gap-1">
              <p className="min-w-0 font-medium break-words" data-testid="table-name-text">
                {shown}
              </p>
              {canEdit ? (
                <RenamePencil
                  name={shown}
                  editing={renaming}
                  disabled={pending}
                  onClick={() => setRenaming(true)}
                  testId="table-rename-open"
                />
              ) : null}
            </div>
          )}
          {fromTill ? (
            renamed ? (
              <span className="text-xs text-muted-foreground" data-testid="table-number">
                {t('row.fromSource', { source, number: row.number ?? t('row.noNumber') })}
              </span>
            ) : null
          ) : canEdit ? (
            <div className="flex items-center gap-2">
              <Label htmlFor={numberId} className="text-xs text-muted-foreground">
                {t('row.numberLabel')}
              </Label>
              <Input
                id={numberId}
                value={number}
                onChange={(event) => setNumber(event.target.value)}
                onBlur={saveNumber}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.currentTarget.blur()
                  if (event.key === 'Escape') setNumber(row.number ?? '')
                }}
                maxLength={40}
                disabled={pending}
                autoComplete="off"
                className="h-8 max-w-28"
                data-testid="table-number-input"
              />
            </div>
          ) : renamed ? (
            <span className="text-xs text-muted-foreground" data-testid="table-number">
              {t('row.numberLabel')}: {row.number ?? t('row.noNumber')}
            </span>
          ) : null}
        </div>

        {hasMenu ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                ref={menuButton}
                type="button"
                variant="ghost"
                size="icon"
                className="size-8 shrink-0"
                aria-label={t('row.actions', { table: shown })}
                disabled={pending}
                data-testid="table-menu"
              >
                <MoreHorizontalIcon aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-52">
              {canRenewCode ? (
                <DropdownMenuItem onSelect={() => setConfirm('new')} data-testid="new-code">
                  {t('row.newCode')}
                </DropdownMenuItem>
              ) : null}
              {canRenewCode && managed === undefined ? (
                <DropdownMenuItem onSelect={() => setConfirm('off')} data-testid="turn-off-code">
                  {t('row.turnOff')}
                </DropdownMenuItem>
              ) : null}
              {canCreateCode ? (
                <DropdownMenuItem
                  disabled={!active}
                  onSelect={() =>
                    run(() => issueCodeAction({ venueId, tableId: row.id }), t('row.codeCreated'))
                  }
                  data-testid="create-code"
                >
                  {t('row.createCode')}
                </DropdownMenuItem>
              ) : null}
              {canMark ? (
                <DropdownMenuItem
                  onSelect={() => (isPaymentTable ? paymentTable.unmark() : setConfirm('payment'))}
                  data-testid={isPaymentTable ? 'unmark-payment-table' : 'mark-payment-table'}
                >
                  <LandmarkIcon aria-hidden />
                  {isPaymentTable ? tp('pt_unmark') : tp('pt_mark')}
                </DropdownMenuItem>
              ) : null}
              {canPickMenu ? (
                <>
                  {codeItems ? <DropdownMenuSeparator /> : null}
                  <DropdownMenuItem onSelect={() => setPicking('menu')} data-testid="pick-menu">
                    {t('route.label', { target: targetName })}
                  </DropdownMenuItem>
                </>
              ) : null}
              {canHide ? (
                <>
                  {codeItems || canPickMenu ? <DropdownMenuSeparator /> : null}
                  <DropdownMenuItem
                    onSelect={() =>
                      run(
                        () =>
                          setTableHiddenAction({ venueId, tableId: row.id, hidden: row.isPublic }),
                        row.isPublic ? t('row.hiddenDone') : t('row.shownDone'),
                      )
                    }
                    data-testid="toggle-hidden"
                  >
                    {row.isPublic ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
                    {row.isPublic ? t('row.hide') : t('row.show')}
                  </DropdownMenuItem>
                </>
              ) : null}
              {canMove ? (
                <>
                  <DropdownMenuItem
                    disabled={index === 0}
                    onSelect={() => move(undefined, index - 1, t('row.moved'))}
                    data-testid="move-up"
                  >
                    <ArrowUpIcon aria-hidden />
                    {t('row.moveUp')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={index >= count - 1}
                    onSelect={() => move(undefined, index + 1, t('row.moved'))}
                    data-testid="move-down"
                  >
                    <ArrowDownIcon aria-hidden />
                    {t('row.moveDown')}
                  </DropdownMenuItem>
                  {fromTill || otherAreas.length === 0 ? null : (
                    <DropdownMenuSub>
                      <DropdownMenuSubTrigger data-testid="move-to">
                        <MoveRightIcon aria-hidden />
                        {t('moveTo')}
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent className="max-h-80 min-w-52 overflow-y-auto">
                        {otherAreas.map((area) => (
                          <DropdownMenuItem
                            key={area.id}
                            onSelect={() => move(area.id, area.tableCount, t('row.moved'))}
                            data-testid="move-to-area"
                          >
                            {area.name}
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>
                  )}
                </>
              ) : null}
              {canDelete ? (
                <>
                  {codeItems || canPickMenu || canHide || canMove ? (
                    <DropdownMenuSeparator />
                  ) : null}
                  <DropdownMenuItem
                    variant="destructive"
                    onSelect={() => setConfirm('delete')}
                    data-testid="delete-table"
                  >
                    <Trash2Icon aria-hidden />
                    {t('row.delete')}
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        {isPaymentTable ? (
          <Badge variant="secondary" data-testid="payment-table-badge">
            {tp('pt_badge')}
          </Badge>
        ) : (
          <>
            {row.isPublic ? null : (
              <Badge variant="outline" data-testid="table-hidden">
                {t('row.hidden')}
              </Badge>
            )}
            {codeStatus === null ? null : (
              <Badge variant="outline" data-testid="code-status">
                {t(`row.${codeStatus}`)}
              </Badge>
            )}
          </>
        )}
        {payment !== null ? (
          <Badge variant="outline" className="h-auto whitespace-normal" data-testid="table-bar">
            {row.bar === null ? tp('pt_no_bar', { source }) : tp('pt_bar', { bar: row.bar.name })}
          </Badge>
        ) : null}
      </div>

      <PaymentLooks looks={row.looks ?? []} source={source === '' ? null : source} />

      {ownMenu === undefined ? null : (
        <div className="grid gap-0.5 text-xs text-muted-foreground">
          <p data-testid="table-own-menu">{t('route.value', { menu: ownMenu.name })}</p>
          {row.menu !== null && row.menu.id === ownMenu.id ? null : (
            <p data-testid="table-own-menu-fallback">
              {row.menu === null
                ? t('route.notPublishedNone')
                : t('route.notPublished', { menu: row.menu.name })}
            </p>
          )}
        </div>
      )}
      {canPickPayFirst && payFirst !== null && row.payFirst !== null ? (
        <PayFirstPicker
          venueId={venueId}
          target={{ tableId: row.id }}
          targetName={targetName}
          payFirst={row.payFirst}
          canSet
          email={payFirst.email}
        />
      ) : null}
      {ownPayFirst === null ? null : (
        <p className="text-xs text-muted-foreground" data-testid="table-own-pay-first">
          {tp('pf_t_value', { value: ownPayFirst ? tp('pf_t_on') : tp('pf_t_off') })}
        </p>
      )}

      {managed?.footer}

      <Dialog open={picking !== null} onOpenChange={(open) => setPicking(open ? picking : null)}>
        <DialogContent
          className="sm:max-w-md"
          aria-describedby={undefined}
          data-testid="picker-dialog"
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            menuButton.current?.focus()
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('route.label', { target: targetName })}</DialogTitle>
          </DialogHeader>
          {picking === 'menu' ? (
            <RoutePicker
              venueId={venueId}
              target={{ tableId: row.id }}
              targetName={targetName}
              menus={menus}
              value={row.routeMenuId}
              effective={row.menu}
              canManage={canPickMenu}
              onSaved={() => setPicking(null)}
            />
          ) : null}
        </DialogContent>
      </Dialog>
      <QrDialog row={row} open={enlarged} onOpenChange={setEnlarged} />
      {paymentTable.dialog}
      <ConfirmDialog
        open={confirm === 'payment'}
        onOpenChange={(open) => setConfirm(open ? 'payment' : null)}
        title={tp('pt_mark_t', { table: shown })}
        description={tp(hasCode ? 'pt_mark_b' : 'pt_mark_b_nocode', { bar: barName })}
        confirmLabel={tp('pt_mark_ok')}
        cancelLabel={tp('pt_mark_keep')}
        pending={pending}
        testId="confirm-payment-table"
        onConfirm={() => {
          setConfirm(null)
          paymentTable.mark()
        }}
      />
      <ConfirmDialog
        open={confirm === 'new'}
        onOpenChange={(open) => setConfirm(open ? 'new' : null)}
        title={t('confirmNew.title', { table: shown })}
        description={t('confirmNew.description')}
        confirmLabel={t('confirmNew.confirm')}
        cancelLabel={t('confirmNew.cancel')}
        pending={pending}
        testId="confirm-new-code"
        onConfirm={() =>
          run(
            () => issueCodeAction({ venueId, tableId: row.id }),
            t('row.codeRenewed'),
            () => setConfirm(null),
          )
        }
      />
      <ConfirmDialog
        open={confirm === 'off'}
        onOpenChange={(open) => setConfirm(open ? 'off' : null)}
        title={t('confirmOff.title', { table: shown })}
        description={t('confirmOff.description')}
        confirmLabel={t('confirmOff.confirm')}
        cancelLabel={t('confirmOff.cancel')}
        pending={pending}
        testId="confirm-turn-off-code"
        onConfirm={() =>
          run(
            () => turnOffCodeAction({ venueId, tableId: row.id }),
            t('row.codeOff'),
            () => setConfirm(null),
          )
        }
      />
      <ConfirmDialog
        open={confirm === 'delete'}
        onOpenChange={(open) => setConfirm(open ? 'delete' : null)}
        title={t('confirmDeleteTable.title', { table: shown })}
        description={t('confirmDeleteTable.description')}
        confirmLabel={t('confirmDeleteTable.confirm')}
        cancelLabel={t('confirmDeleteTable.cancel')}
        pending={pending}
        testId="confirm-delete-table"
        onConfirm={() =>
          run(
            () => deleteTableAction({ venueId, tableId: row.id }),
            t('row.deleted'),
            () => setConfirm(null),
          )
        }
      />
    </li>
  )
}
