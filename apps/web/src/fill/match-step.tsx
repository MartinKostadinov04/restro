'use client'

// Step 2, "What is what" (D208): what each column means, which item each picture shows and which
// item or section each row is about, with what Restro suggests and what the person changes. What
// waits for a choice comes first.
import { type FillListName, fillColumns, fillsIn } from '@restro/core'
import { useTranslations } from 'next-intl'
import { type ReactNode, useMemo, useState } from 'react'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import type { UploadFailure } from '@/composer/item-sheet-support'
import { cn } from '@/lib/utils'

import {
  type FillDraft,
  type FillPart,
  type FillPictureView,
  type FillRowView,
  orderedColumns,
  orderedRows,
  rowWaits,
} from './draft'
import { useFieldName } from './field-name'
import { ItemPicker, type PickerItem } from './item-picker'
import { ChoiceTag, ShowAll, useShowAll } from './list-parts'
import type { FillKey } from './rows'
import { Thumbnail } from './thumbnail'
import type { PictureStates } from './upload-queue'

/** The value of "Not used" in a Select, which takes no empty one. */
const NOT_USED = 'none'

const columnId = (list: FillListName, at: number) =>
  list === 'items' ? `fill-column-${at}` : `fill-section-column-${at}`
const rowId = (list: FillListName, index: number) =>
  list === 'items' ? `fill-row-${index}` : `fill-section-row-${index}`
const pictureId = (index: number) => `fill-picture-${index}`
/** The cells that only find the item: they come first among the meanings. */
const FINDS: readonly FillKey[] = ['name', 'code', 'section', 'price']
/** Those of them the POS gave. */
const FROM_SOURCE: ReadonlySet<string | null> = new Set(['name', 'section', 'price'])

/** A group of a step: its name, what still waits in it (undefined = nothing can), and a line about it. */
export function Group({
  id,
  title,
  hint,
  waiting,
  children,
}: {
  id: string
  title: string
  hint?: string | undefined
  waiting: number | undefined
  children?: ReactNode
}) {
  const t = useTranslations('fill')
  return (
    <section aria-labelledby={id} data-testid={id}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id={id} className="text-base font-semibold">
          {title}
        </h2>
        {waiting === undefined ? null : (
          <span
            className={cn('text-sm', waiting > 0 ? 'font-semibold text-warning' : 'text-success')}
          >
            {waiting > 0 ? t('toChoose', { count: waiting }) : t('done')}
          </span>
        )}
      </div>
      {hint === undefined ? null : <p className="text-sm text-muted-foreground">{hint}</p>}
      {children}
    </section>
  )
}

/** One line of a group: what the file has, and the choice beside it (under it on a phone). */
export function Line({
  from,
  sample,
  picture,
  note,
  problem,
  id,
  children,
}: {
  from: string
  sample?: string | undefined
  picture?: File | undefined
  /** What is good to know about it. */
  note?: string | undefined
  /** Why the picture did not go up, or the column is left out. */
  problem?: string | undefined
  id: string
  children?: ReactNode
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
          {note === undefined ? null : (
            <p id={`${id}-note`} className="text-sm text-muted-foreground">
              {note}
            </p>
          )}
          {problem === undefined ? null : (
            <p id={`${id}-note`} className="text-sm text-warning">
              {problem}
            </p>
          )}
        </div>
      </div>
      <span aria-hidden className="hidden text-muted-foreground sm:block">
        →
      </span>
      {children === undefined ? null : <div className="min-w-0">{children}</div>}
    </li>
  )
}

/** The name of a group: the one of the sections says so. */
function useTitle(list: FillListName) {
  const tComposer = useTranslations('composer')
  return (title: string) => (list === 'items' ? title : `${title} · ${tComposer('sections')}`)
}

/** What each column of one table means. */
function Columns({
  list,
  part: { table, columns },
  languages,
  refused,
  may,
  source,
  onColumn,
}: {
  list: FillListName
  part: FillPart
  languages: FillDraft['list']['languages']
  refused: FillDraft['refused']
  may: FillDraft['may']
  source: string
  onColumn: (at: number, meaning: FillKey | null) => void
}) {
  const t = useTranslations('fill')
  const title = useTitle(list)
  const fieldName = useFieldName()
  const [last, setLast] = useState<number>()
  const meanings = fillColumns(list, languages)
  // The order of the ticket: what finds the item, then what fills it in.
  const offered = [
    ...FINDS.filter((key) => meanings.includes(key)),
    ...meanings.filter((key) => !FINDS.includes(key)),
  ]
  const ordered = useShowAll(
    orderedColumns(columns),
    (at) => columnId(list, at),
    (at) => at === last,
  )
  return (
    <Group
      id={list === 'items' ? 'fill-columns' : 'fill-section-columns'}
      title={title(t('columnsTitle'))}
      hint={t('columnsHint')}
      waiting={columns.filter((column) => column.meaning === 'ask').length}
    >
      <ul className="mt-3 divide-y rounded-lg border bg-card">
        {ordered.shown.map((at) => {
          const column = columns[at]
          if (column === undefined) return null
          const { meaning, chosen } = column
          const id = columnId(list, at)
          const sample = table.rows.map((row) => row[at]?.trim()).find(Boolean)
          const notAllowed = meaning !== null && meaning !== 'ask' && refused.has(meaning)
          // Two kinds in one column: whoever may fill in one of them is told about the other.
          const other =
            meaning !== 'labels'
              ? undefined
              : !may('dietary')
                ? t('dietaryNotAllowed')
                : !may('tags')
                  ? t('tagsNotAllowed')
                  : undefined
          const fromSource = list === 'items' && source !== '' && FROM_SOURCE.has(meaning)
          return (
            <Line
              key={at}
              id={id}
              from={table.headings[at] ?? ''}
              sample={sample}
              note={fromSource ? t('fromSource', { source }) : undefined}
              problem={notAllowed ? t('notAllowed') : other}
            >
              <Select
                value={meaning === 'ask' ? '' : (meaning ?? NOT_USED)}
                onValueChange={(value) => {
                  setLast(at)
                  onColumn(at, value === NOT_USED ? null : (value as FillKey))
                }}
              >
                <SelectTrigger
                  id={id}
                  aria-labelledby={`${id}-from ${id}`}
                  aria-describedby={`${id}-tag ${id}-note`}
                  className="w-full scroll-mb-32 text-left whitespace-normal data-[size=default]:h-auto data-[size=default]:min-h-9 phone:data-[size=default]:h-auto phone:data-[size=default]:min-h-11"
                >
                  <SelectValue placeholder={t('choose')}>
                    {meaning === 'ask'
                      ? undefined
                      : meaning === null
                        ? t('notUsed')
                        : fieldName(meaning, false, list)}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NOT_USED}>{t('notUsed')}</SelectItem>
                  {offered.map((key) => (
                    <SelectItem key={key} value={key} disabled={refused.has(key)}>
                      {fieldName(key, false, list)}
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
      {ordered.hidden > 0 ? <ShowAll count={columns.length} onClick={ordered.expand} /> : null}
    </Group>
  )
}

/** Which item, or which section, each row of one table is about. */
function Rows({
  list,
  table,
  views,
  items,
  onRow,
}: {
  list: FillListName
  table: FillPart['table']
  views: readonly FillRowView[]
  /** What a row can be about. */
  items: readonly PickerItem[]
  onRow: (index: number, itemId: string | null) => void
}) {
  const t = useTranslations('fill')
  const title = useTitle(list)
  const [last, setLast] = useState<number>()
  const rows = useShowAll(
    orderedRows(views),
    (view) => rowId(list, view.index),
    (view) => view.index === last,
  )
  const finds = list === 'items' ? 'name' : 'section'
  return (
    <Group
      id={list === 'items' ? 'fill-rows' : 'fill-section-rows'}
      title={title(t('rowsTitle'))}
      hint={t(list === 'items' ? 'rowsHint' : 'sectionRowsHint')}
      waiting={views.filter(rowWaits).length}
    >
      {views.length === 0 ? null : (
        <ul className="mt-3 divide-y rounded-lg border bg-card">
          {rows.shown.map((view) => {
            const id = rowId(list, view.index)
            const { cells } = view
            const raw = table.rows[view.index] ?? []
            const from = cells[finds] ?? cells.code ?? raw.find((cell) => cell.trim() !== '') ?? ''
            const sample = Object.entries(cells).find(
              ([key, text]) =>
                key !== 'picture' && !key.startsWith('alt.') && fillsIn(key) && text !== from,
            )?.[1]
            return (
              <Line key={view.index} id={id} from={from} sample={sample}>
                <ItemPicker
                  id={id}
                  labelledBy={`${id}-from`}
                  describedBy={`${id}-tag`}
                  items={items}
                  value={view.itemId}
                  placeholder={view.tag === 'chosen' ? t('notUsed') : t('choose')}
                  allowNone
                  {...(list === 'sections' ? { noneFound: t('noSection') } : {})}
                  onChoose={(itemId) => {
                    setLast(view.index)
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
  )
}

export function MatchStep({
  draft,
  views,
  sectionViews,
  pictures,
  uploads,
  source,
  onColumn,
  onPicture,
  onRow,
}: {
  draft: FillDraft
  views: readonly FillRowView[]
  sectionViews: readonly FillRowView[]
  pictures: readonly FillPictureView[]
  uploads: PictureStates
  /** The POS by its name; '' for a venue without one. */
  source: string
  onColumn: (list: FillListName, at: number, meaning: FillKey | null) => void
  onPicture: (index: number, itemId: string | null) => void
  onRow: (list: FillListName, index: number, itemId: string | null) => void
}) {
  const t = useTranslations('fill')
  const tUpload = useTranslations('itemSheet.media.errors')
  const [lastPicture, setLastPicture] = useState<number>()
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
  const { list, refused, may, sections } = draft
  // A file of sections alone has no table of items.
  const items = draft.table.headings.length > 0
  const tComposer = useTranslations('composer')
  const asPicked = useMemo(
    () =>
      list.sections.map(({ code, section, names, inside }, at, all) => {
        const twin = all.some(
          (one) => one.code !== code && one.section === section && one.inside === inside,
        )
        // The section above it tells two of one name apart, else its place in the menu.
        const place = { n: at + 1, m: all.length }
        const about = [inside, twin ? tComposer('tagsView.count', place) : undefined]
        return { code, name: section, names, section: about.filter(Boolean).join(' · ') }
      }),
    [list, tComposer],
  )
  const common = { languages: list.languages, refused, may, source }

  return (
    <div className="space-y-8">
      {items ? (
        <Columns
          list="items"
          part={draft}
          {...common}
          onColumn={(at, meaning) => onColumn('items', at, meaning)}
        />
      ) : null}
      {sections === undefined ? null : (
        <Columns
          list="sections"
          part={sections}
          {...common}
          onColumn={(at, meaning) => onColumn('sections', at, meaning)}
        />
      )}

      {draft.pictures.length === 0 ? null : draft.refused.has('picture') ? (
        <Group
          id="fill-pictures"
          title={t('picturesTitle')}
          hint={t('notAllowed')}
          waiting={undefined}
        />
      ) : (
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

      {items ? (
        <Rows
          list="items"
          table={draft.table}
          views={views}
          items={list.items}
          onRow={(index, itemId) => onRow('items', index, itemId)}
        />
      ) : null}
      {sections === undefined ? null : (
        <Rows
          list="sections"
          table={sections.table}
          views={sectionViews}
          items={asPicked}
          onRow={(index, itemId) => onRow('sections', index, itemId)}
        />
      )}
    </div>
  )
}
