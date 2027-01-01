'use client'

// The last step, "Which items" (D208): what each item would get, a tick each. An item where something
// would be replaced starts unticked, with now and after. Nothing is written before Save.
import { fillKindOf, MAX_ATTRIBUTE_VALUE_LENGTH, MAX_TAG_NAME_LENGTH } from '@restro/core'
import { InfoIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'

import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { useOptionLabel } from '@/fields/option-label'
import { cn } from '@/lib/utils'
import type { FillAnswer, FillListWord, FillOptionChange } from '@/server/fill/plan'

import { changesOf, type FillUnusable, unusableOf } from './draft'
import type { FieldName } from './field-name'
import { ShowAll, useShowAll } from './list-parts'
import { optionsFit } from './options'
import { FILL_LIMITS, type FillCell, type FillRow } from './rows'
import { Thumbnail } from './thumbnail'
import { wordsFit } from './words'

/** One item or section the list says something about, with the preview's answers. */
export interface FillEntry {
  readonly itemId: string
  readonly name: string
  readonly cells: readonly FillAnswer[]
  /** The cells sent for it: the file's own text, for a value that cannot be used. */
  readonly sent: FillRow
  readonly ticked: boolean
  /** The picture the item gets, and the one it shows now. */
  readonly picture?: { readonly file: File; readonly now: string | undefined } | undefined
  /** Why that picture did not go up. */
  readonly problem?: string | undefined
}

export type FillCheck = 'checking' | 'failed' | 'ready'

/**
 * The reasons the page has words for. A language switched off after the list was read has none,
 * and its text is left out unsaid; so is the alternative text of a picture that is missing, which
 * the line about the picture covers.
 */
const SAID = new Set([
  'not_allowed',
  'not_a_portion',
  'not_a_percent',
  'till_portion_gone',
  'too_long',
  'picture_missing',
  'no_own_picture',
  'dietary_not_allowed',
  'tags_not_allowed',
  'new_tags_not_allowed',
  'options_differ',
  'options_changed',
  'too_many_options',
  'is_a_price',
])

const saidOf = (cells: readonly FillAnswer[]): FillUnusable[] =>
  unusableOf(cells).filter((cell) => SAID.has(cell.reason))

/** Whether the item is in the list: it would change, or something of it cannot be used. */
export const isListed = (cells: readonly FillAnswer[]): boolean =>
  changesOf(cells).length > 0 || saidOf(cells).length > 0

const entryId = (itemId: string) => `fill-item-${itemId}`

function Entry({
  entry,
  fieldName,
  source,
  pictures,
  onTick,
}: {
  entry: FillEntry
  fieldName: FieldName
  source: string
  /** The upload has pictures: every item keeps a place for one. */
  pictures: boolean
  onTick: (on: boolean) => void
}) {
  const t = useTranslations('fill')
  const tHints = useTranslations('fields.hints')
  const allergenName = useOptionLabel({ key: 'allergens' })
  const dietaryName = useOptionLabel({ key: 'dietary' })
  /** The words of a list, as the page calls them. */
  const named = (words: readonly FillListWord[]) =>
    words
      .map(({ of, word }) =>
        of === 'allergens' ? allergenName(word) : of === 'dietary' ? dietaryName(word) : word,
      )
      .join(', ')
  /** The options a cell names, each with what it is called and what `text` says of it. */
  const optionNames = (
    names: readonly FillOptionChange[],
    text: (one: FillOptionChange) => string,
    between: string,
  ) =>
    names
      .map((one) => {
        const called = one.option ?? t('noOptionName')
        return `${one.group === undefined ? called : `${one.group}, ${called}`}: ${text(one)}`
      })
      .join(between)
  const nowOf = (one: FillOptionChange) => one.now ?? t('noOptionName')
  const afterOf = (one: FillOptionChange) => one.after ?? t('noOptionName')
  /** A line about one cell: its field, then what is wrong with it. */
  const about = (cell: FillCell, ...rest: string[]) =>
    `${fieldName(cell, true)}: ${rest.join(' · ')}`
  const id = entryId(entry.itemId)
  const changes = changesOf(entry.cells)
  const added = changes.filter((change) => change.answer === 'new')
  const replaced = changes.filter((change) => change.answer === 'replaces')
  const { picture } = entry
  const said = saidOf(entry.cells).map((one) => {
    const { cell, reason } = one
    if ('words' in one) {
      const why =
        one.reason === 'dietary_not_allowed'
          ? 'dietaryNotAllowed'
          : one.reason === 'tags_not_allowed'
            ? 'tagsNotAllowed'
            : 'newTagsNotAllowed'
      return about(cell, named(one.words), t(why))
    }
    if (reason === 'not_allowed') return about(cell, t('notAllowed'))
    if (reason === 'not_a_percent') return about(cell, entry.sent.abv ?? '', t('percentHint'))
    if (reason === 'not_a_portion') return t('badPortion', { value: entry.sent.portion ?? '' })
    if (reason === 'till_portion_gone') return t('tillPortionGone', { source })
    if (reason === 'picture_missing') {
      return t('pictureMissing', { file: entry.sent.picture ?? '' })
    }
    if (reason === 'no_own_picture') return t('altAlone')
    if (reason === 'options_differ') return about(cell, t('numbersDiffer'))
    if (reason === 'options_changed') return about(cell, t('changedSince', { item: entry.name }))
    if (reason === 'too_many_options') {
      return about(cell, t('tooManyOptions', { max: FILL_LIMITS.options }))
    }
    if (reason === 'is_a_price') return about(cell, t('priceNoAttribute'))
    if (fillKindOf(cell)?.kind.cell === 'attribute') {
      return about(cell, tHints('maxLength', { max: MAX_ATTRIBUTE_VALUE_LENGTH }))
    }
    if (fillKindOf(cell)?.kind.cell === 'options') {
      const fits = optionsFit(entry.sent[cell] ?? '')
      const max = fits ? FILL_LIMITS.nameLength : FILL_LIMITS.optionsLength
      return about(cell, tHints('maxLength', { max }))
    }
    if (fillKindOf(cell)?.kind.cell === 'line') {
      return about(cell, tHints('maxLength', { max: FILL_LIMITS.nameLength }))
    }
    if (cell === 'allergens' || cell === 'labels') {
      const max = wordsFit(entry.sent[cell] ?? '') ? MAX_TAG_NAME_LENGTH : FILL_LIMITS.wordsLength
      return about(cell, tHints('maxLength', { max }))
    }
    return cell.startsWith('alt.')
      ? t('altTooLong', { max: FILL_LIMITS.altLength })
      : t('tooLong', { max: FILL_LIMITS.descriptionLength })
  })
  // Two languages may be left out for one reason: it is said once.
  const warnings = new Set(entry.problem === undefined ? said : [...said, entry.problem])

  return (
    <li
      className={cn(
        'grid items-start gap-2 p-3',
        pictures ? 'grid-cols-[2rem_3.25rem_minmax(0,1fr)]' : 'grid-cols-[2rem_minmax(0,1fr)]',
      )}
      data-item={entry.name}
    >
      <div className="pt-0.5">
        {changes.length === 0 ? null : (
          <Checkbox
            id={id}
            className="size-5 scroll-mb-32"
            aria-describedby={`${id}-detail`}
            checked={entry.ticked}
            onCheckedChange={(on) => onTick(on === true)}
          />
        )}
      </div>
      {!pictures ? null : picture === undefined ? (
        <span aria-hidden className="size-13 rounded-md bg-muted" />
      ) : (
        <Thumbnail file={picture.file} className="size-13 rounded-md" />
      )}
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <label htmlFor={changes.length === 0 ? undefined : id} className="block font-medium">
          {entry.name}
        </label>
        <div id={`${id}-detail`} className="space-y-1 text-sm">
          {added.length === 0 ? null : (
            <p className="text-muted-foreground">
              {/* The words of a list are named: one the person settled is seen before Save. */}
              {added
                .map((change) =>
                  change.names !== undefined
                    ? about(change.cell, optionNames(change.names, afterOf, ', '))
                    : change.list === undefined
                      ? fieldName(change.cell, true)
                      : about(change.cell, named(change.list.after)),
                )
                .join(' · ')}
            </p>
          )}
          {replaced.map((change) => (
            <div key={change.cell}>
              <p className="font-semibold text-warning">
                {t('replaces', { field: fieldName(change.cell, true) })}
              </p>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1">
                <dt className="text-muted-foreground">{t('now')}</dt>
                <dd className="whitespace-pre-line">
                  {change.cell !== 'picture' ? (
                    change.names !== undefined ? (
                      optionNames(change.names, nowOf, '\n')
                    ) : change.list === undefined ? (
                      change.now
                    ) : (
                      named(change.list.now)
                    )
                  ) : picture?.now === undefined ? (
                    <span aria-hidden className="block size-13 rounded-md bg-muted" />
                  ) : (
                    // biome-ignore lint/performance/noImgElement: plain <img> by decision U7
                    <img
                      src={picture.now}
                      alt=""
                      loading="lazy"
                      decoding="async"
                      className="size-13 rounded-md object-cover"
                    />
                  )}
                </dd>
                <dt className="text-muted-foreground">{t('after')}</dt>
                <dd className="whitespace-pre-line">
                  {change.cell !== 'picture' ? (
                    change.names !== undefined ? (
                      optionNames(change.names, afterOf, '\n')
                    ) : change.list === undefined ? (
                      change.after
                    ) : (
                      named(change.list.after)
                    )
                  ) : picture === undefined ? null : (
                    <Thumbnail file={picture.file} className="size-13 rounded-md" />
                  )}
                </dd>
              </dl>
              {change.list === undefined || change.list.goes.length === 0 ? null : (
                <p className="text-warning">{t('goesAway', { list: named(change.list.goes) })}</p>
              )}
            </div>
          ))}
          {[...warnings].map((line) => (
            <p key={line} className="text-warning">
              {line}
            </p>
          ))}
        </div>
      </div>
    </li>
  )
}

export function ChooseStep({
  check,
  entries,
  fieldName,
  pictures,
  unchanged,
  gone,
  source,
  publishesItself,
  onTick,
  onTickAll,
  onRetry,
}: {
  check: FillCheck
  entries: readonly FillEntry[]
  fieldName: FieldName
  pictures: boolean
  /** The names of the items and sections with no change. */
  unchanged: readonly string[]
  /** The names of those the menu no longer has. */
  gone: readonly string[]
  source: string
  publishesItself: boolean
  onTick: (entry: FillEntry, on: boolean) => void
  onTickAll: (on: boolean) => void
  onRetry: () => void
}) {
  const t = useTranslations('fill')
  const tickable = entries.filter((entry) => changesOf(entry.cells).length > 0)
  const allTicked = tickable.every((entry) => entry.ticked)
  const listed = useShowAll(entries, (entry) => entryId(entry.itemId))
  const none = useShowAll(unchanged, () => 'fill-unchanged')

  return (
    <section aria-labelledby="fill-choose" className="space-y-3" data-testid="fill-choose">
      {publishesItself ? (
        <Alert role="note" data-testid="fill-publishes">
          <InfoIcon aria-hidden />
          <AlertDescription>{t('autoPublish', { source })}</AlertDescription>
        </Alert>
      ) : null}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="fill-choose" className="text-base font-semibold">
            {t('pickTitle')}
          </h2>
          {check === 'ready' && tickable.length > 0 ? (
            <Button type="button" variant="outline" onClick={() => onTickAll(!allTicked)}>
              {allTicked ? t('clearAll') : t('tickAll')}
            </Button>
          ) : null}
        </div>
        <p className="text-sm text-muted-foreground">{t('pickHint')}</p>
      </div>

      {check === 'checking' ? (
        <p role="status" className="text-sm">
          {t('checking')}
        </p>
      ) : check === 'failed' ? (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">
            {t('checkFailed')}
          </p>
          <Button type="button" variant="outline" onClick={onRetry}>
            {t('tryAgain')}
          </Button>
        </div>
      ) : (
        <>
          {tickable.length === 0 ? <p className="text-sm font-medium">{t('nothing')}</p> : null}
          {entries.length === 0 ? null : (
            <ul className="divide-y rounded-lg border bg-card">
              {listed.shown.map((entry) => (
                <Entry
                  key={entry.itemId}
                  entry={entry}
                  fieldName={fieldName}
                  source={source}
                  pictures={pictures}
                  onTick={(on) => onTick(entry, on)}
                />
              ))}
            </ul>
          )}
          {listed.hidden > 0 ? <ShowAll count={entries.length} onClick={listed.expand} /> : null}
          {gone.map((name) => (
            <p key={name} className="text-sm text-warning">
              {t('itemGone', { item: name })}
            </p>
          ))}
          {unchanged.length === 0 ? null : (
            <div>
              <p
                id="fill-unchanged"
                tabIndex={-1}
                className="text-sm text-muted-foreground [overflow-wrap:anywhere]"
              >
                {t('noChange', { items: none.shown.join(', ') })}
              </p>
              {none.hidden > 0 ? <ShowAll count={unchanged.length} onClick={none.expand} /> : null}
            </div>
          )}
        </>
      )}
    </section>
  )
}
