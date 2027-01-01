'use client'

// Step 2, "What is what" (D208): what each column means, which item each picture shows and which
// item or section each row is about, with what Restro suggests and what the person changes. What
// waits for a choice comes first.
import {
  attributeColumn,
  type FillListName,
  fillColumns,
  fillsIn,
  type Locale,
  MAX_ATTRIBUTE_NAME_LENGTH,
} from '@restro/core'
import { useLocale, useTranslations } from 'next-intl'
import { type ReactNode, useMemo, useState } from 'react'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { languageName, type UploadFailure } from '@/composer/item-sheet-support'
import { Segmented } from '@/design/segmented'
import { cn } from '@/lib/utils'

import { type FillColumnOffer, headingAt } from './columns'
import {
  attributeOf,
  type FillDraft,
  type FillPart,
  type FillPictureView,
  type FillRowView,
  orderedColumns,
  orderedRows,
  rowWaits,
} from './draft'
import type { FieldName } from './field-name'
import { ItemPicker, type PickerItem } from './item-picker'
import { ChoiceTag, ShowAll, useShowAll } from './list-parts'
import {
  type AttributeProblem,
  type AttributeProblems,
  type NewAttribute,
  nameAt,
} from './new-attributes'
import type { FillKey } from './rows'
import { Thumbnail } from './thumbnail'
import type { PictureStates } from './upload-queue'

/** The value of "Not used" in a Select, which takes no empty one. */
const NOT_USED = 'none'
/** And that of "New attribute". */
const NEW = 'new'

/** A section has no attributes. */
const NO_OFFERS: readonly never[] = []
const NO_PROBLEMS: AttributeProblems['of'] = new Map()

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
  below,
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
  /** What the choice opens, over the width of the line. */
  below?: ReactNode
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
      {below ? <div className="min-w-0 sm:col-span-3">{below}</div> : null}
    </li>
  )
}

/** The name of a group: the one of the sections says so. */
function useTitle(list: FillListName) {
  const tComposer = useTranslations('composer')
  return (title: string) => (list === 'items' ? title : `${title} · ${tComposer('sections')}`)
}

/** What the person does with the attributes the upload would make. */
export interface AttributeChanges {
  readonly onNew: (at: number) => void
  readonly onName: (at: number, name: string) => void
  readonly onSees: (attribute: NewAttribute, guestsSee: boolean) => void
}

/** A new attribute, under the line of its column: what it is called, in which language, for whom. */
function AttributeFields({
  id,
  attribute,
  first,
  name,
  language,
  languages,
  problem,
  onName,
  onLanguage,
  onSees,
}: {
  id: string
  attribute: NewAttribute
  /** Who sees it is asked once, under the first of its columns. */
  first: boolean
  name: string
  language: Locale
  languages: readonly Locale[]
  problem: AttributeProblem | undefined
  onName: (name: string) => void
  onLanguage: (language: Locale) => void
  onSees: (guestsSee: boolean) => void
}) {
  const t = useTranslations('fill')
  const tAttributes = useTranslations('composer.attributes')
  const tVenue = useTranslations('venues.new')
  const locale = useLocale()
  const said =
    problem === 'no_name'
      ? tVenue('nameRequired')
      : problem === 'price_name'
        ? t('priceNoAttribute')
        : problem === 'name_taken'
          ? t('attributeTaken')
          : undefined
  return (
    <div
      className="grid gap-4 rounded-md bg-muted/50 p-3 sm:grid-cols-2"
      data-testid={`${id}-attribute`}
    >
      <div className="min-w-0 space-y-2">
        <Label htmlFor={`${id}-name`}>{t('attributeName')}</Label>
        <Input
          id={`${id}-name`}
          className="bg-background"
          value={name}
          maxLength={MAX_ATTRIBUTE_NAME_LENGTH}
          aria-invalid={said !== undefined || undefined}
          aria-describedby={said === undefined ? undefined : `${id}-name-problem`}
          onChange={(event) => onName(event.target.value)}
        />
        {said === undefined ? null : (
          <p id={`${id}-name-problem`} className="text-sm text-destructive">
            {said}
          </p>
        )}
      </div>
      <div className="min-w-0 space-y-2">
        <Label htmlFor={`${id}-language`}>{t('columnLanguage')}</Label>
        <Select value={language} onValueChange={(value) => onLanguage(value as Locale)}>
          <SelectTrigger id={`${id}-language`} className="w-full bg-background">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {languages.map((one) => (
              <SelectItem key={one} value={one}>
                {languageName(one, locale)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {!first ? null : (
        <div className="min-w-0 space-y-2 sm:col-span-2">
          <p aria-hidden className="text-sm font-medium">
            {tAttributes('whoSees')}
          </p>
          <Segmented
            label={tAttributes('whoSees')}
            value={attribute.guestsSee ? 'guests' : 'staff'}
            options={[
              { value: 'guests', label: tAttributes('guestsSee') },
              { value: 'staff', label: tAttributes('staffSee') },
            ]}
            onChange={(value) => onSees(value === 'guests')}
          />
          <p role="status" className="text-sm text-muted-foreground">
            {t(attribute.guestsSee ? 'guestsWillSee' : 'staffWillSee')}
          </p>
        </div>
      )}
    </div>
  )
}

/** What each column of one table means. */
function Columns({
  list,
  part,
  draft,
  offers,
  problems,
  made,
  fieldName,
  source,
  onColumn,
  onNew,
  onName,
  onSees,
}: {
  list: FillListName
  part: FillPart
  draft: FillDraft
  /** What each column offers of attributes, by its place. */
  offers: readonly FillColumnOffer[]
  problems: AttributeProblems['of']
  made: readonly NewAttribute[]
  fieldName: FieldName
  source: string
  onColumn: (at: number, meaning: FillKey | null) => void
} & AttributeChanges) {
  const t = useTranslations('fill')
  const title = useTitle(list)
  const [last, setLast] = useState<number>()
  const { table, columns } = part
  const { refused, may } = draft
  const { languages, attributes } = draft.list
  const meanings = fillColumns(list, languages)
  // The order of the ticket: what finds the item, then what fills it in.
  const offered = [
    ...FINDS.filter((key) => meanings.includes(key)),
    ...meanings.filter((key) => !FINDS.includes(key)),
  ]
  const columnsOf = (some: readonly Pick<NewAttribute, 'key'>[]) =>
    some.flatMap(({ key }) => languages.map((language) => attributeColumn(key, language)))
  const ordered = useShowAll(
    orderedColumns(columns),
    (at) => columnId(list, at),
    (at) => at === last || problems.has(at),
  )
  return (
    <Group
      id={list === 'items' ? 'fill-columns' : 'fill-section-columns'}
      title={title(t('columnsTitle'))}
      hint={t('columnsHint')}
      waiting={columns.filter((column) => column.meaning === 'ask').length + problems.size}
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
          const offer = offers[at] ?? 'none'
          const problem = problems.get(at)
          const ofAttribute = attributeOf(meaning)
          const attribute = made.find(({ key }) => key === ofAttribute)
          const first = attribute?.columns[0] === at
          const there = attributes.find(({ key }) => key === ofAttribute)
          // Every attribute the column may be of: the venue's, and the others this upload makes.
          const choices = [
            ...offered,
            ...(offer === 'new' || offer === 'existing' || there ? columnsOf(attributes) : []),
            ...(offer === 'new'
              ? columnsOf(made.filter((one) => one !== attribute || !first))
              : []),
          ]
          const mayMake = may('new_attributes')
          const notes = [
            fromSource ? t('fromSource', { source }) : undefined,
            offer === 'price' && problem !== 'prices' ? t('priceNoAttribute') : undefined,
            there && problem === undefined
              ? t(there.guestsSee ? 'guestsWillSee' : 'staffWillSee')
              : undefined,
          ].filter((note) => note !== undefined)
          return (
            <Line
              key={at}
              id={id}
              from={headingAt(table, at)}
              sample={sample}
              note={notAllowed || notes.length === 0 ? undefined : notes.join(' ')}
              problem={
                notAllowed ? t('notAllowed') : problem === 'prices' ? t('priceNoAttribute') : other
              }
              below={
                attribute === undefined || ofAttribute === undefined ? null : (
                  <AttributeFields
                    id={id}
                    attribute={attribute}
                    first={first}
                    name={nameAt(draft, at)}
                    language={(meaning ?? '').split('.')[1] as Locale}
                    languages={languages}
                    problem={problem}
                    onName={(name) => onName(at, name)}
                    onLanguage={(language) => onColumn(at, attributeColumn(ofAttribute, language))}
                    onSees={(guestsSee) => onSees(attribute, guestsSee)}
                  />
                )
              }
            >
              <Select
                value={meaning === 'ask' ? '' : first ? NEW : (meaning ?? NOT_USED)}
                onValueChange={(value) => {
                  setLast(at)
                  if (value === NEW) onNew(at)
                  else onColumn(at, value === NOT_USED ? null : (value as FillKey))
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
                        : first
                          ? t('newAttribute')
                          : fieldName(meaning, false, list)}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NOT_USED}>{t('notUsed')}</SelectItem>
                  {offer !== 'new' ? null : (
                    <SelectItem value={NEW} disabled={!mayMake}>
                      {t('newAttribute')}
                      {mayMake ? null : (
                        <span className="text-muted-foreground">{t('attributesNotAllowed')}</span>
                      )}
                    </SelectItem>
                  )}
                  {choices.map((key) => (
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
  offers,
  problems,
  made,
  fieldName,
  onNew,
  onName,
  onSees,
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
  /** What each column of the items offers of attributes. */
  offers: readonly FillColumnOffer[]
  problems: AttributeProblems['of']
  /** The attributes the upload would make. */
  made: readonly NewAttribute[]
  fieldName: FieldName
  onColumn: (list: FillListName, at: number, meaning: FillKey | null) => void
  onPicture: (index: number, itemId: string | null) => void
  onRow: (list: FillListName, index: number, itemId: string | null) => void
} & AttributeChanges) {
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
  const { list, sections } = draft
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
  const common = { draft, fieldName, source, onNew, onName, onSees }

  return (
    <div className="space-y-8">
      {items ? (
        <Columns
          list="items"
          part={draft}
          offers={offers}
          problems={problems}
          made={made}
          {...common}
          onColumn={(at, meaning) => onColumn('items', at, meaning)}
        />
      ) : null}
      {sections === undefined ? null : (
        <Columns
          list="sections"
          part={sections}
          offers={NO_OFFERS}
          problems={NO_PROBLEMS}
          made={NO_OFFERS}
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
