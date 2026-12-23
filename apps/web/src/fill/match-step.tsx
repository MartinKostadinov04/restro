'use client'

// Step 2, "What is what" (D208): what each column means, which item each picture shows and which
// item each row is about, with what Restro suggests and what the person changes. What waits for a choice comes first.
import { useTranslations } from 'next-intl'
import { type ReactNode, useState } from 'react'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import type { UploadFailure } from '@/composer/item-sheet-support'
import { cn } from '@/lib/utils'

import { fillColumnKeys } from './columns'
import {
  type FillDraft,
  type FillPictureView,
  type FillRowView,
  orderedColumns,
  orderedRows,
  rowWaits,
} from './draft'
import { useFieldName } from './field-name'
import { ItemPicker } from './item-picker'
import { ChoiceTag, ShowAll, useShowAll } from './list-parts'
import type { FillKey } from './rows'
import { Thumbnail } from './thumbnail'
import type { PictureStates } from './upload-queue'

/** The value of "Not used" in a Select, which takes no empty one. */
const NOT_USED = 'none'

const columnId = (at: number) => `fill-column-${at}`
const rowId = (index: number) => `fill-row-${index}`
const pictureId = (index: number) => `fill-picture-${index}`
/** The cells that only find the item: they come first among the meanings. */
const FINDS: readonly FillKey[] = ['name', 'code', 'section', 'price']

/** A group: its name, what still waits in it, and a line about it. */
function Group({
  id,
  title,
  hint,
  waiting,
  children,
}: {
  id: string
  title: string
  hint: string
  waiting: number
  children: ReactNode
}) {
  const t = useTranslations('fill')
  return (
    <section aria-labelledby={id} data-testid={id}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id={id} className="text-base font-semibold">
          {title}
        </h2>
        <span
          className={cn('text-sm', waiting > 0 ? 'font-semibold text-warning' : 'text-success')}
        >
          {waiting > 0 ? t('toChoose', { count: waiting }) : t('done')}
        </span>
      </div>
      <p className="text-sm text-muted-foreground">{hint}</p>
      {children}
    </section>
  )
}

/** One line of a group: what the file has, and the choice beside it (under it on a phone). */
function Line({
  from,
  sample,
  picture,
  problem,
  id,
  children,
}: {
  from: string
  sample?: string | undefined
  picture?: File | undefined
  /** Why the picture did not go up. */
  problem?: string | undefined
  id: string
  children: ReactNode
}) {
  return (
    <li className="grid gap-2 p-3 sm:grid-cols-[minmax(0,1fr)_1.25rem_minmax(0,15rem)] sm:items-center sm:gap-3">
      <div className="flex min-w-0 items-center gap-3 [overflow-wrap:anywhere]">
        {picture === undefined ? null : (
          <Thumbnail file={picture} className="size-13 flex-none rounded-md" />
        )}
        <div className="min-w-0">
          <p id={`${id}-from`} className="font-medium">
            {from}
          </p>
          {sample === undefined ? null : (
            <p className="line-clamp-2 text-sm text-muted-foreground">{sample}</p>
          )}
          {problem === undefined ? null : <p className="text-sm text-warning">{problem}</p>}
        </div>
      </div>
      <span aria-hidden className="hidden text-muted-foreground sm:block">
        →
      </span>
      <div className="min-w-0">{children}</div>
    </li>
  )
}

export function MatchStep({
  draft,
  views,
  pictures,
  uploads,
  onColumn,
  onPicture,
  onRow,
}: {
  draft: FillDraft
  views: readonly FillRowView[]
  pictures: readonly FillPictureView[]
  uploads: PictureStates
  onColumn: (at: number, meaning: FillKey | null) => void
  onPicture: (index: number, itemId: string | null) => void
  onRow: (index: number, itemId: string | null) => void
}) {
  const t = useTranslations('fill')
  const tUpload = useTranslations('itemSheet.media.errors')
  const fieldName = useFieldName()
  const [lastColumn, setLastColumn] = useState<number>()
  const [lastPicture, setLastPicture] = useState<number>()
  const [lastRow, setLastRow] = useState<number>()
  // The order of the ticket: what finds the item, then what fills it in.
  const offered = FINDS.concat(
    fillColumnKeys(draft.list.languages).filter((key) => !FINDS.includes(key)),
  )
  const columns = useShowAll(orderedColumns(draft.columns), columnId, (at) => at === lastColumn)
  const shownPictures = useShowAll(
    orderedRows(pictures),
    (view) => pictureId(view.index),
    (view) => view.index === lastPicture,
  )
  const problemOf = (index: number, file: string) => {
    const state = uploads.get(index)
    return state?.at === 'failed'
      ? t('pictureFailed', { file, reason: tUpload(state.reason as UploadFailure) })
      : undefined
  }
  const rows = useShowAll(
    orderedRows(views),
    (view) => rowId(view.index),
    (view) => view.index === lastRow,
  )

  return (
    <div className="space-y-8">
      {draft.fileName === undefined ? null : (
        <Group
          id="fill-columns"
          title={t('columnsTitle')}
          hint={t('columnsHint')}
          waiting={draft.columns.filter((column) => column.meaning === 'ask').length}
        >
          <ul className="mt-3 divide-y rounded-lg border bg-card">
            {columns.shown.map((at) => {
              const column = draft.columns[at]
              if (column === undefined) return null
              const { meaning, chosen } = column
              const id = columnId(at)
              const sample = draft.table.rows.map((row) => row[at]?.trim()).find(Boolean)
              return (
                <Line key={at} id={id} from={draft.table.headings[at] ?? ''} sample={sample}>
                  <Select
                    value={meaning === 'ask' ? '' : (meaning ?? NOT_USED)}
                    onValueChange={(value) => {
                      setLastColumn(at)
                      onColumn(at, value === NOT_USED ? null : (value as FillKey))
                    }}
                  >
                    <SelectTrigger
                      id={id}
                      aria-labelledby={`${id}-from ${id}`}
                      aria-describedby={`${id}-tag`}
                      className="w-full scroll-mb-32 text-left whitespace-normal data-[size=default]:h-auto data-[size=default]:min-h-9 phone:data-[size=default]:h-auto phone:data-[size=default]:min-h-11"
                    >
                      <SelectValue placeholder={t('choose')}>
                        {meaning === 'ask'
                          ? undefined
                          : meaning === null
                            ? t('notUsed')
                            : fieldName(meaning)}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NOT_USED}>{t('notUsed')}</SelectItem>
                      {offered.map((key) => (
                        <SelectItem key={key} value={key}>
                          {fieldName(key)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <ChoiceTag
                    id={`${id}-tag`}
                    of="column"
                    tag={
                      chosen
                        ? 'chosen'
                        : meaning === 'ask'
                          ? 'unsure'
                          : meaning === null
                            ? 'unknown'
                            : 'suggested'
                    }
                  />
                </Line>
              )
            })}
          </ul>
          {columns.hidden > 0 ? (
            <ShowAll count={draft.columns.length} onClick={columns.expand} />
          ) : null}
        </Group>
      )}

      {pictures.length === 0 ? null : (
        <Group
          id="fill-pictures"
          title={t('picturesTitle')}
          hint={t('picturesHint')}
          waiting={pictures.filter(rowWaits).length}
        >
          <ul className="mt-3 divide-y rounded-lg border bg-card">
            {shownPictures.shown.map((view) => {
              const id = pictureId(view.index)
              return (
                <Line
                  key={view.index}
                  id={id}
                  from={view.name}
                  picture={draft.pictures[view.index]}
                  problem={problemOf(view.index, view.name)}
                >
                  <ItemPicker
                    id={id}
                    labelledBy={`${id}-from`}
                    describedBy={`${id}-tag`}
                    items={draft.list.items}
                    value={view.itemId}
                    placeholder={view.tag === 'chosen' ? t('notUsed') : t('choose')}
                    allowNone
                    onChoose={(itemId) => {
                      setLastPicture(view.index)
                      onPicture(view.index, itemId)
                    }}
                  />
                  <ChoiceTag id={`${id}-tag`} of="picture" tag={view.tag} />
                </Line>
              )
            })}
          </ul>
          {shownPictures.hidden > 0 ? (
            <ShowAll count={pictures.length} onClick={shownPictures.expand} />
          ) : null}
        </Group>
      )}

      {draft.fileName === undefined ? null : (
        <Group
          id="fill-rows"
          title={t('rowsTitle')}
          hint={t('rowsHint')}
          waiting={views.filter(rowWaits).length}
        >
          {views.length === 0 ? null : (
            <ul className="mt-3 divide-y rounded-lg border bg-card">
              {rows.shown.map((view) => {
                const id = rowId(view.index)
                const raw = draft.table.rows[view.index] ?? []
                const from =
                  view.cells.name ?? view.cells.code ?? raw.find((cell) => cell.trim() !== '') ?? ''
                const sample = Object.entries(view.cells).find(
                  ([key]) => key.startsWith('description.') || key === 'portion',
                )?.[1]
                return (
                  <Line key={view.index} id={id} from={from} sample={sample}>
                    <ItemPicker
                      id={id}
                      labelledBy={`${id}-from`}
                      describedBy={`${id}-tag`}
                      items={draft.list.items}
                      value={view.itemId}
                      placeholder={view.tag === 'chosen' ? t('notUsed') : t('choose')}
                      allowNone
                      onChoose={(itemId) => {
                        setLastRow(view.index)
                        onRow(view.index, itemId)
                      }}
                    />
                    <ChoiceTag id={`${id}-tag`} of="row" tag={view.tag} />
                  </Line>
                )
              })}
            </ul>
          )}
          {rows.hidden > 0 ? <ShowAll count={views.length} onClick={rows.expand} /> : null}
        </Group>
      )}
    </div>
  )
}
