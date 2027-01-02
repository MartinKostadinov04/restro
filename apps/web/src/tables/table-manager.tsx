'use client'

// The Table manager at a venue a POS serves (D194, D195; #961): every table the POS lists, grouped
// by bar and then by area, each with one tag, Not assigned, Guest or Payment.
// - Guest tables come first, as the cards the venue always had, with the tag control and Change at
//   their foot. Not assigned and Payment tables are two collapsible groups with their counts, one
//   compact row each; "Tick all" tags many Not assigned tables at once.
// - A table gone from the POS is never listed: one line counts them and offers Remove now.
// - A table read for the first time shows New until any button on its row is pressed.
// - The tag replaces "Create code" and "Turn off code": Guest issues the code, leaving Guest retires
//   it (after a question: the printed code stops working).
// The area's own settings (its name, menu, Pay first, Hide) stay below, one section per area.
import { ChevronDownIcon, TrashIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { type MouseEvent, useId, useRef, useState } from 'react'

import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { useTillLabel } from '@/fields/till-label'
import { canOf } from '@/lib/held'
import type { HallView, TableRowView, TablesView, TableTagView } from '@/server/tables/view'
import { PaymentLooks } from '@/service/payment-look'

import { AreaSection } from './area-section'
import { ConfirmDialog } from './confirm-dialog'
import { FoldedList, FoldedLook } from './folded-list'
import { compareTableNames, posNameOf } from './natural-sort'
import { TableCard } from './table-card'
import { TagControl } from './tag-control'
import { useTableName, useTableTags } from './use-table-tags'

/** One table with the area it is in. */
export interface Entry {
  readonly row: TableRowView
  readonly hall: HallView
  /** The area's place among the venue's areas. */
  readonly hallIndex: number
}

/** The tables of one bar, in the order the list shows them. */
export interface BarGroup {
  /** The bar's id; '' for the tables the POS gives no bar. */
  readonly key: string
  readonly name: string | null
  readonly entries: readonly Entry[]
}

/**
 * The venue's tables grouped by bar (named bars in natural order, the tables with no bar last),
 * each bar's tables by area (in the areas' order) and then in the natural order of the POS's name
 * (5, 5а, 5б, 10).
 */
export function groupByBar(halls: readonly HallView[]): BarGroup[] {
  const entries = halls.flatMap((hall, hallIndex) =>
    hall.tables.map((row): Entry => ({ row, hall, hallIndex })),
  )
  const groups = new Map<string, { name: string | null; entries: Entry[] }>()
  for (const entry of entries) {
    const key = entry.row.bar?.id ?? ''
    const group = groups.get(key) ?? { name: entry.row.bar?.name ?? null, entries: [] }
    group.entries.push(entry)
    groups.set(key, group)
  }
  return [...groups.entries()]
    .map(([key, group]) => ({
      key,
      name: group.name,
      entries: group.entries.sort(
        (a, b) =>
          a.hallIndex - b.hallIndex || compareTableNames(posNameOf(a.row), posNameOf(b.row)),
      ),
    }))
    .sort((a, b) => (a.key === '' ? 1 : b.key === '' ? -1 : compareTableNames(a.name, b.name)))
}

/** Clears New the first time any button on the row is pressed, but not the tag control (it sets the tag itself). */
function useClearNew(row: TableRowView, enabled: boolean, clear: (row: TableRowView) => void) {
  const sent = useRef(false)
  const clearNow = () => {
    if (!enabled || !row.isNew || sent.current) return
    sent.current = true
    clear(row)
  }
  return {
    clearNow,
    onRowClick: (event: MouseEvent<HTMLElement>) => {
      const target = event.target
      if (target instanceof Element && target.closest('[data-tag-control]') !== null) return
      clearNow()
    },
  }
}

export function TableManager({ view }: { view: TablesView }) {
  const t = useTranslations('tables')
  const source = useTillLabel()
  const tags = view.tags
  const run = useTableTags({ venueId: view.venueId, email: tags?.email ?? '', source })
  const [removing, setRemoving] = useState(false)
  if (tags === null) return null
  const can = canOf(view.held)
  const bars = groupByBar(view.halls)
  const allEntries = bars.flatMap((bar) => bar.entries)
  const gone = tags.goneIds

  return (
    <div className="space-y-8" data-testid="table-manager">
      {run.dialog}
      {gone.length > 0 ? (
        <Alert role="status" className="flex flex-wrap items-center gap-3" data-testid="gone-line">
          <AlertDescription className="min-w-0 flex-1 basis-64 break-words text-foreground">
            {t('gone.line', { count: gone.length, source })}
          </AlertDescription>
          {can('tables.pos_tables') ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={run.pending}
              aria-label={t('gone.removeNowLabel', { count: gone.length, source })}
              onClick={() => setRemoving(true)}
              data-testid="remove-gone"
            >
              <TrashIcon aria-hidden />
              {t('gone.removeNow')}
            </Button>
          ) : null}
        </Alert>
      ) : null}
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={t('manager.goneTitle', { source })}
        description={t('gone.confirm')}
        confirmLabel={t('gone.removeNow')}
        pending={run.pending}
        testId="confirm-remove-gone"
        onConfirm={() => run.removeGone(gone, () => setRemoving(false))}
      />

      {bars.map((bar) => (
        <BarSection key={bar.key} bar={bar} view={view} run={run} allEntries={allEntries} />
      ))}

      {view.halls.length === 0 ? null : (
        <section className="space-y-3" data-testid="areas-section" aria-labelledby="areas-heading">
          <div>
            <h3 id="areas-heading" className="text-sm font-semibold">
              {t('manager.areasTitle')}
            </h3>
            <p className="text-sm text-muted-foreground">{t('manager.areasHelp')}</p>
          </div>
          <div className="space-y-6">
            {view.halls.map((hall, index) => (
              <AreaSection
                key={hall.id}
                hall={hall}
                index={index}
                count={view.halls.length}
                venueId={view.venueId}
                can={can}
                fromTill
                menus={view.menus}
                areas={view.halls.map((other) => ({
                  id: other.id,
                  name: other.name,
                  tableCount: other.tables.length,
                }))}
                payment={null}
                payFirst={view.payFirst}
                withTables={false}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  )
}

type Run = ReturnType<typeof useTableTags>

function BarSection({
  bar,
  view,
  run,
  allEntries,
}: {
  bar: BarGroup
  view: TablesView
  run: Run
  allEntries: readonly Entry[]
}) {
  const t = useTranslations('tables')
  const canTag = canOf(view.held)('tables.payment_table')
  const guests = bar.entries.filter((entry) => entry.row.tag === 'guest')
  const unassigned = bar.entries.filter((entry) => entry.row.tag === 'not_assigned')
  const payments = bar.entries.filter((entry) => entry.row.tag === 'payment')
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set())
  // Both groups start folded and nothing opens them but a tap (#1172).
  const [unassignedOpen, setUnassignedOpen] = useState(false)
  const [paymentsOpen, setPaymentsOpen] = useState(false)
  // Which areas' Guest cards are open, kept here so that a table tagged Guest into a closed area can say where it went.
  const [openAreas, setOpenAreas] = useState<ReadonlySet<string>>(new Set())
  const openAreasNow = useRef(openAreas)
  openAreasNow.current = openAreas
  const nameOf = useTableName()
  /**
   * Where tables will go once saved as Guest, when at least one of their areas is folded (its card
   * is not in sight): the table and its area for one, the count and the area for several in one
   * area, the count alone for several areas. It takes the place of the "tagged" sentence, so a tap
   * gives one toast; null when every area is open (the "tagged" sentence stays).
   */
  const guestedInto = (moved: readonly { row: TableRowView; hall: HallView }[]): string | null => {
    const [first] = moved
    if (first === undefined) return null
    if (moved.every(({ hall }) => openAreasNow.current.has(hall.id))) return null
    const areas = new Set(moved.map(({ hall }) => hall.id))
    if (moved.length === 1) {
      return t('manager.nowIn', { table: nameOf.label(first.row), area: first.hall.name })
    }
    if (areas.size === 1) {
      return t('manager.nowInMany', { count: moved.length, area: first.hall.name })
    }
    return t('manager.nowInTheirAreas', { count: moved.length })
  }
  const tickedId = useId()
  const barName = bar.name ?? t('manager.noBar')
  const tickedRows = unassigned.filter((entry) => ticked.has(entry.row.id)).map((e) => e.row)
  const allTicked = unassigned.length > 0 && tickedRows.length === unassigned.length

  // Guest cards by area, in the areas' order.
  const guestAreas = guests.reduce<{ hall: HallView; entries: Entry[] }[]>((areas, entry) => {
    const last = areas.at(-1)
    if (last !== undefined && last.hall.id === entry.hall.id) last.entries.push(entry)
    else areas.push({ hall: entry.hall, entries: [entry] })
    return areas
  }, [])

  function toggle(id: string, on: boolean) {
    setTicked((current) => {
      const next = new Set(current)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }

  return (
    <section
      className="space-y-4"
      data-testid="bar-section"
      data-bar={bar.key}
      aria-label={barName}
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="text-base font-semibold" data-testid="bar-name">
          {barName}
        </h3>
        <span className="text-xs text-muted-foreground">
          {t('halls.count', { count: bar.entries.length })}
        </span>
      </div>

      {guests.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="no-guest-here">
          {t('manager.noGuestHere')}
        </p>
      ) : (
        <div className="space-y-4" data-testid="guest-group">
          <h4 className="text-sm font-medium">
            {t('manager.groupGuest', { count: guests.length })}
          </h4>
          {guestAreas.map(({ hall, entries }) => (
            <div key={hall.id} className="space-y-2" data-testid="guest-area">
              {guestAreas.length > 1 ? (
                <p className="text-xs font-medium text-muted-foreground">{hall.name}</p>
              ) : null}
              <FoldedList
                count={entries.length}
                needsLook={entries.some(marked)}
                open={openAreas.has(hall.id)}
                onOpenChange={(open) =>
                  setOpenAreas((current) => {
                    const next = new Set(current)
                    if (open) next.add(hall.id)
                    else next.delete(hall.id)
                    return next
                  })
                }
              >
                <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                  {entries.map(({ row }) => (
                    <GuestCard
                      key={row.id}
                      row={row}
                      hall={hall}
                      view={view}
                      run={run}
                      allEntries={allEntries}
                    />
                  ))}
                </ul>
              </FoldedList>
            </div>
          ))}
        </div>
      )}

      {unassigned.length > 0 ? (
        <Collapsible
          open={unassignedOpen}
          onOpenChange={setUnassignedOpen}
          className="space-y-2"
          data-testid="group-not-assigned"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <GroupTrigger
              label={t('manager.groupNotAssigned', { count: unassigned.length })}
              showNew={!unassignedOpen && unassigned.some((entry) => entry.row.isNew)}
              showLook={!unassignedOpen && unassigned.some(marked)}
            />
            {canTag ? (
              <div className="flex items-center gap-2">
                <Checkbox
                  id={`tick-all-${bar.key}`}
                  checked={allTicked ? true : tickedRows.length > 0 ? 'indeterminate' : false}
                  onCheckedChange={(on) =>
                    setTicked(on === true ? new Set(unassigned.map((e) => e.row.id)) : new Set())
                  }
                  aria-label={t('manager.tickAllLabel', { bar: barName })}
                  data-testid="tick-all"
                />
                <Label htmlFor={`tick-all-${bar.key}`} className="text-sm font-normal">
                  {t('manager.tickAll')}
                </Label>
              </div>
            ) : null}
          </div>
          {tickedRows.length > 0 ? (
            <fieldset
              aria-labelledby={`${tickedId}-count ${tickedId}-lead`}
              className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/40 p-2 text-sm m-0 min-w-0"
              data-testid="ticked-bar"
            >
              <span id={`${tickedId}-count`} className="font-medium">
                {t('manager.tickedCount', { count: tickedRows.length })}
              </span>
              <span id={`${tickedId}-lead`} className="text-muted-foreground">
                {t('manager.tagTicked')}
              </span>
              {(['guest', 'payment'] as const).map((tag) => (
                <Button
                  key={tag}
                  type="button"
                  size="sm"
                  variant={tag === 'guest' ? 'default' : 'outline'}
                  disabled={run.pending}
                  onClick={() => {
                    const moved = unassigned.filter((entry) => ticked.has(entry.row.id))
                    run.tagMany(
                      tickedRows,
                      tag,
                      () => setTicked(new Set()),
                      tag === 'guest' ? (guestedInto(moved) ?? undefined) : undefined,
                    )
                  }}
                  data-testid={`tag-ticked-${tag}`}
                >
                  {t(`manager.tag.${tag}`)}
                </Button>
              ))}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setTicked(new Set())}
                data-testid="untick"
              >
                {t('manager.untick')}
              </Button>
            </fieldset>
          ) : null}
          <CollapsibleContent>
            <ul className="divide-y rounded-lg border" data-testid="not-assigned-list">
              {unassigned.map(({ row, hall }) => (
                <CompactRow
                  key={row.id}
                  row={row}
                  hall={hall}
                  canTag={canTag}
                  run={run}
                  onGuest={guestedInto}
                  venueTick={
                    canTag ? { on: ticked.has(row.id), set: (on) => toggle(row.id, on) } : null
                  }
                />
              ))}
            </ul>
          </CollapsibleContent>
        </Collapsible>
      ) : null}

      {payments.length > 0 ? (
        <Collapsible
          open={paymentsOpen}
          onOpenChange={setPaymentsOpen}
          className="space-y-2"
          data-testid="group-payment"
        >
          <GroupTrigger
            label={t('manager.groupPayment', { count: payments.length })}
            showNew={!paymentsOpen && payments.some((entry) => entry.row.isNew)}
            showLook={!paymentsOpen && payments.some(marked)}
          />
          <CollapsibleContent>
            <ul className="divide-y rounded-lg border" data-testid="payment-list">
              {payments.map(({ row, hall }) => (
                <CompactRow
                  key={row.id}
                  row={row}
                  hall={hall}
                  canTag={canTag}
                  run={run}
                  onGuest={guestedInto}
                  venueTick={null}
                />
              ))}
            </ul>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </section>
  )
}

/** Whether a card payment of the table needs a look. */
const marked = ({ row }: { readonly row: TableRowView }) => (row.looks?.length ?? 0) > 0

function GroupTrigger({
  label,
  showNew,
  showLook,
}: {
  label: string
  showNew: boolean
  showLook: boolean
}) {
  const t = useTranslations('tables')
  return (
    <CollapsibleTrigger asChild>
      <button
        type="button"
        className="group flex items-center gap-1.5 rounded-md text-sm font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-ring phone:min-h-11"
        data-testid="group-trigger"
      >
        <ChevronDownIcon
          className="size-4 transition-transform group-data-[state=closed]:-rotate-90"
          aria-hidden
        />
        {label}
        {showNew ? (
          <Badge variant="info" data-testid="group-new-badge">
            {t('manager.new')}
          </Badge>
        ) : null}
        {showLook ? <FoldedLook /> : null}
      </button>
    </CollapsibleTrigger>
  )
}

/** A Guest table: the card the venue always had, with its tag and Change at the foot. */
function GuestCard({
  row,
  hall,
  view,
  run,
  allEntries,
}: {
  row: TableRowView
  hall: HallView
  view: TablesView
  run: Run
  allEntries: readonly Entry[]
}) {
  const t = useTranslations('tables')
  const name = useTableName()
  const source = useTillLabel()
  const can = canOf(view.held)
  const canTag = can('tables.payment_table')
  const [leaving, setLeaving] = useState<TableTagView | null>(null)
  const [changing, setChanging] = useState(false)
  const { clearNow, onRowClick } = useClearNew(row, canTag, run.clearNew)

  return (
    <TableCard
      row={row}
      venueId={view.venueId}
      can={can}
      fromTill
      areaPublic={hall.isPublic}
      payment={null}
      payFirst={view.payFirst}
      menus={view.menus}
      otherAreas={[]}
      index={0}
      count={1}
      managed={{
        onRowClick,
        footer: (
          <>
            <div
              className="flex flex-wrap items-center justify-between gap-2 border-t pt-3"
              data-testid="guest-footer"
            >
              <TagControl
                tag={row.tag}
                name={name.plain(row)}
                canTag={canTag}
                disabled={run.pending}
                onChoose={(tag) => setLeaving(tag)}
                onSame={clearNow}
              />
              {can('tables.pos_tables') ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={run.pending}
                  aria-label={t('manager.changeLabel', {
                    source,
                    name: name.plain(row),
                  })}
                  onClick={() => setChanging(true)}
                  data-testid="change-table"
                >
                  {t('manager.change')}
                </Button>
              ) : null}
            </div>
            <ConfirmDialog
              open={leaving !== null}
              onOpenChange={(open) => {
                if (!open) setLeaving(null)
              }}
              title={t('manager.leaveGuest.title', { name: name.plain(row) })}
              description={t('manager.leaveGuest.description', {
                name: name.plain(row),
              })}
              confirmLabel={t('manager.leaveGuest.confirm')}
              pending={run.pending}
              testId="confirm-leave-guest"
              onConfirm={() => {
                if (leaving !== null) run.setTag(row, leaving)
                setLeaving(null)
              }}
            />
            <ChangeDialog
              open={changing}
              onOpenChange={setChanging}
              row={row}
              allEntries={allEntries}
              run={run}
            />
          </>
        ),
      }}
    />
  )
}

/**
 * The POS tables a Guest table can stand for (D194 §9): the Not assigned ones of its own bar
 * first, then the rest. A Guest, a Payment or a gone table is never offered (a gone table is in no
 * row at all).
 */
export function changeCandidates(
  row: TableRowView,
  entries: readonly Entry[],
): { sameBar: Entry[]; otherBars: Entry[] } {
  const free = entries.filter((entry) => entry.row.tag === 'not_assigned')
  const barOf = (entry: Entry) => entry.row.bar?.id ?? ''
  const mine = row.bar?.id ?? ''
  const order = (a: Entry, b: Entry) =>
    a.hallIndex - b.hallIndex || compareTableNames(posNameOf(a.row), posNameOf(b.row))
  return {
    sameBar: free.filter((entry) => barOf(entry) === mine).sort(order),
    otherBars: free.filter((entry) => barOf(entry) !== mine).sort(order),
  }
}

function ChangeDialog({
  open,
  onOpenChange,
  row,
  allEntries,
  run,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  row: TableRowView
  allEntries: readonly Entry[]
  run: Run
}) {
  const t = useTranslations('tables')
  const source = useTillLabel()
  const name = useTableName()
  const { sameBar, otherBars } = changeCandidates(row, allEntries)
  const list = (entries: readonly Entry[], heading: string, testId: string) =>
    entries.length === 0 ? null : (
      <div className="space-y-1" data-testid={testId}>
        <p className="text-xs font-medium text-muted-foreground">{heading}</p>
        <ul className="grid gap-1">
          {entries.map(({ row: option, hall }) => (
            <li key={option.id}>
              <Button
                type="button"
                variant="outline"
                className="h-auto w-full justify-between py-2"
                disabled={run.pending}
                onClick={() => run.link(row, option, () => onOpenChange(false))}
                data-testid="change-option"
              >
                <span>{name.plain(option)}</span>
                <span className="text-xs font-normal text-muted-foreground">{hall.name}</span>
              </Button>
            </li>
          ))}
        </ul>
      </div>
    )
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="change-dialog">
        <DialogHeader>
          <DialogTitle>{t('manager.changeTitle', { source, table: name.label(row) })}</DialogTitle>
          <DialogDescription>{t('manager.changeHelp', { source })}</DialogDescription>
        </DialogHeader>
        <div className="max-h-[60vh] space-y-4 overflow-y-auto">
          {list(
            sameBar,
            t('manager.changeSameBar', { bar: row.bar?.name ?? t('manager.noBar') }),
            'change-same-bar',
          )}
          {list(otherBars, t('manager.changeOtherBars'), 'change-other-bars')}
          {sameBar.length + otherBars.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="change-none">
              {t('manager.changeNone')}
            </p>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** A Not assigned or Payment table: one compact row with its tag control. */
function CompactRow({
  row,
  hall,
  canTag,
  run,
  onGuest,
  venueTick,
}: {
  row: TableRowView
  hall: HallView
  canTag: boolean
  run: Run
  /** Where this one table goes when tagged Guest, if its area is folded: the toast's words, else null. */
  onGuest: (moved: readonly { row: TableRowView; hall: HallView }[]) => string | null
  /** The row's tick box, only for a Not assigned table of a person who may tag. */
  venueTick: { readonly on: boolean; readonly set: (on: boolean) => void } | null
}) {
  const t = useTranslations('tables')
  const name = useTableName()
  const { clearNow, onRowClick } = useClearNew(row, canTag, run.clearNew)
  const source = useTillLabel()
  return (
    <li
      className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2"
      data-testid="pos-row"
      data-table-id={row.id}
      data-tag={row.tag}
      data-new={row.isNew}
      onClickCapture={onRowClick}
    >
      {venueTick === null ? null : (
        <Checkbox
          checked={venueTick.on}
          onCheckedChange={(on) => venueTick.set(on === true)}
          aria-label={t('manager.tickRow', { name: name.plain(row) })}
          data-testid="tick-row"
        />
      )}
      <div className="flex min-w-0 flex-1 basis-40 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium break-words" data-testid="pos-row-name">
          {name.plain(row)}
        </span>
        {row.isNew ? (
          <Badge variant="info" data-testid="new-badge">
            {t('manager.new')}
          </Badge>
        ) : null}
        <span className="text-xs text-muted-foreground">{hall.name}</span>
        <Badge variant="outline" data-testid="code-status">
          {t('row.codeNone')}
        </Badge>
        <PaymentLooks
          looks={row.looks ?? []}
          source={source === '' ? null : source}
          className="basis-full"
        />
      </div>
      <TagControl
        tag={row.tag}
        name={name.plain(row)}
        canTag={canTag}
        disabled={run.pending}
        onChoose={(tag) =>
          run.setTag(
            row,
            tag,
            tag === 'guest' ? (onGuest([{ row, hall }]) ?? undefined) : undefined,
          )
        }
        onSame={clearNow}
      />
    </li>
  )
}
