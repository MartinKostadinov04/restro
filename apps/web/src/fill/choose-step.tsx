'use client'

// Step 3, "Which items" (D208): what each item would get, a tick each. An item where something
// would be replaced starts unticked, with now and after. Nothing is written before Save.
import { InfoIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'

import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import type { FillAnswer } from '@/server/fill/plan'

import { changesOf, type FillUnusable, unusableOf } from './draft'
import { useFieldName } from './field-name'
import { ShowAll, useShowAll } from './list-parts'
import { FILL_LIMITS, type FillRow } from './rows'

/** One item the list says something about, with the preview's answers. */
export interface FillEntry {
  readonly itemId: string
  readonly name: string
  readonly cells: readonly FillAnswer[]
  /** The cells sent for it: the file's own text, for a value that cannot be used. */
  readonly sent: FillRow
  readonly ticked: boolean
}

export type FillCheck = 'checking' | 'failed' | 'ready'

/**
 * The reasons the page has words for. The picture ones cannot happen while pictures are out; a
 * language switched off after the list was read has no words, and its text is left out unsaid.
 */
const SAID = new Set(['not_a_portion', 'till_portion_gone', 'too_long'])

const saidOf = (cells: readonly FillAnswer[]): FillUnusable[] =>
  unusableOf(cells).filter((cell) => SAID.has(cell.reason))

/** Whether the item is in the list: it would change, or something of it cannot be used. */
export const isListed = (cells: readonly FillAnswer[]): boolean =>
  changesOf(cells).length > 0 || saidOf(cells).length > 0

const entryId = (itemId: string) => `fill-item-${itemId}`

function Entry({
  entry,
  source,
  onTick,
}: {
  entry: FillEntry
  source: string
  onTick: (on: boolean) => void
}) {
  const t = useTranslations('fill')
  const fieldName = useFieldName()
  const id = entryId(entry.itemId)
  const changes = changesOf(entry.cells)
  const added = changes.filter((change) => change.answer === 'new')
  const replaced = changes.filter((change) => change.answer === 'replaces')

  return (
    <li
      className="grid grid-cols-[2rem_minmax(0,1fr)] items-start gap-2 p-3"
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
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <label htmlFor={changes.length === 0 ? undefined : id} className="block font-medium">
          {entry.name}
        </label>
        <div id={`${id}-detail`} className="space-y-1 text-sm">
          {added.length === 0 ? null : (
            <p className="text-muted-foreground">
              {added.map((change) => fieldName(change.cell)).join(' · ')}
            </p>
          )}
          {replaced.map((change) => (
            <div key={change.cell}>
              <p className="font-semibold text-warning">
                {t('replaces', { field: fieldName(change.cell) })}
              </p>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2">
                <dt className="text-muted-foreground">{t('now')}</dt>
                <dd className="whitespace-pre-line">{change.now}</dd>
                <dt className="text-muted-foreground">{t('after')}</dt>
                <dd className="whitespace-pre-line">{change.after}</dd>
              </dl>
            </div>
          ))}
          {saidOf(entry.cells).map(({ cell, reason }) => (
            <p key={cell} className="text-warning">
              {reason === 'not_a_portion'
                ? t('badPortion', { value: entry.sent.portion ?? '' })
                : reason === 'till_portion_gone'
                  ? t('tillPortionGone', { source })
                  : t('tooLong', { max: FILL_LIMITS.descriptionLength })}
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
  /** The names of the items with no change. */
  unchanged: readonly string[]
  /** The names of the items the menu no longer has. */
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
                  source={source}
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
