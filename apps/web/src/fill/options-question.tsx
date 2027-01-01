'use client'

// The step "Words" for the names of options (D220): an item with more or fewer names than the POS has
// options, or whose options are others, or in another order, than when its list was downloaded. Nothing is matched beforehand; the person says which name each option gets, group by group,
// or leaves the item's options as they are.
import { useTranslations } from 'next-intl'
import { memo } from 'react'

import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cn } from '@/lib/utils'

import { type FillOptionsAnswers, optionsSettled } from './draft'
import { useFieldName } from './field-name'
import { ShowAll, useShowAll } from './list-parts'
import { Group } from './match-step'
import {
  type FillOptionsItem,
  type FillOptionsQuestion,
  optionsCell,
  questionSettled,
} from './options'
import type { FillListOption } from './rows'

const NO_NAME = 'none'

/** The first choice of an item, by its id. */
const controlOf = (item: FillOptionsItem) => `fill-options-${item.itemId}`

/** The options of an item in their groups, in the POS's order. */
function grouped(options: readonly FillListOption[]) {
  const groups = new Map<string, FillListOption[]>()
  for (const option of options) {
    groups.set(option.groupId, [...(groups.get(option.groupId) ?? []), option])
  }
  return [...groups].map(([id, own]) => ({ id, heading: own[0]?.group, options: own }))
}

/** One cell of the file: the item's options, each with the names of the cell to choose from. */
function Question({
  id,
  first,
  question,
  options,
  said,
  source,
  onName,
}: {
  id: string
  /** The id of the first choice, which takes the focus when the item appears. */
  first: string | undefined
  question: FillOptionsQuestion
  options: readonly FillListOption[]
  said: ReadonlyMap<string, number | null> | undefined
  source: string
  onName: (optionId: string, name: number | null) => void
}) {
  const t = useTranslations('fill')
  const fieldName = useFieldName()
  const { names, language, places: inFile } = question
  const settled = questionSettled(question, options, new Map([[question.key, said ?? new Map()]]))
  const given = new Set(said?.values())
  const unused = settled ? names.filter((_, at) => !given.has(at)) : []
  const groups = grouped(options)
  const places = new Map(options.map((option, at) => [option.id, at]))
  return (
    <fieldset aria-labelledby={`${id}-column`} className="min-w-0 space-y-3">
      <div>
        <p id={`${id}-column`} className="text-sm font-medium">
          {fieldName(optionsCell(language))}
        </p>
        <p className="text-sm text-muted-foreground">
          {inFile === options.length
            ? t('optionsOrder')
            : t('optionsDiffer', { source, options: options.length, names: inFile })}
        </p>
      </div>
      {groups.map((group) => (
        <div key={group.id} className="space-y-2">
          {groups.length > 1 && group.heading !== undefined ? (
            <p id={`${id}-${group.id}`} className="text-sm font-semibold">
              {group.heading}
            </p>
          ) : null}
          <p
            id={`${id}-${group.id}-names`}
            aria-hidden
            className="text-xs text-muted-foreground sm:text-right"
          >
            {t('nameInFile')}
          </p>
          <ul className="space-y-2">
            {group.options.map((option) => {
              const at = places.get(option.id) ?? 0
              const line = `${id}-${at}`
              const name = said?.get(option.id)
              // Every name has its option, so this one gets none.
              const value = name === undefined && settled ? null : name
              return (
                <li
                  key={option.id}
                  className="grid gap-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,15rem)] sm:items-center sm:gap-3"
                >
                  <span id={`${line}-option`} className="min-w-0 text-sm">
                    {option.name ?? t('noOptionName')}
                  </span>
                  <Select
                    value={value === undefined ? '' : value === null ? NO_NAME : String(value)}
                    onValueChange={(next) =>
                      onName(option.id, next === NO_NAME ? null : Number(next))
                    }
                  >
                    <SelectTrigger
                      id={at === 0 && first !== undefined ? first : line}
                      aria-labelledby={[
                        ...(groups.length > 1 && group.heading !== undefined
                          ? [`${id}-${group.id}`]
                          : []),
                        `${line}-option`,
                        at === 0 && first !== undefined ? first : line,
                      ].join(' ')}
                      aria-describedby={`${id}-${group.id}-names ${id}-column`}
                      className="w-full scroll-mb-32 text-left whitespace-normal data-[size=default]:h-auto data-[size=default]:min-h-9 phone:data-[size=default]:h-auto phone:data-[size=default]:min-h-11"
                    >
                      <SelectValue placeholder={t('choose')} />
                    </SelectTrigger>
                    <SelectContent>
                      {names.map((one, place) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: two names of a cell may be the same
                        <SelectItem key={place} value={String(place)}>
                          {one}
                        </SelectItem>
                      ))}
                      <SelectItem value={NO_NAME}>{t('noOptionName')}</SelectItem>
                    </SelectContent>
                  </Select>
                </li>
              )
            })}
          </ul>
        </div>
      ))}
      {unused.length === 0 ? null : (
        <p className="text-sm text-warning">
          {t('notUsed')}: {unused.join(' · ')}
        </p>
      )}
    </fieldset>
  )
}

interface Answering {
  readonly answers: FillOptionsAnswers
  /** The POS by its name; '' for a menu made by hand, whose options are Restro's own. */
  readonly source: string
  readonly onName: (itemId: string, key: string, optionId: string, name: number | null) => void
  readonly onLeave: (item: FillOptionsItem) => void
}

/**
 * One item, drawn again only when something was said of it: with many items and many options the
 * step holds hundreds of choices.
 */
const Item = memo(
  function Item({
    item,
    answers,
    source,
    onName,
    onLeave,
  }: Answering & { readonly item: FillOptionsItem }) {
    const t = useTranslations('fill')
    const id = controlOf(item)
    const left = answers.left.has(item.itemId)
    const tag = optionsSettled(item, answers) ? 'chosen' : 'unsure'
    return (
      <li className="p-3">
        <fieldset
          aria-labelledby={`${id}-item`}
          aria-describedby={`${id}-tag`}
          className="min-w-0 space-y-4 [overflow-wrap:anywhere]"
        >
          <p id={`${id}-item`} className="font-medium">
            {item.name}
          </p>
          {item.questions.map((question, at) => (
            <Question
              key={question.key}
              id={`${id}-${question.language}`}
              first={at === 0 ? id : undefined}
              question={question}
              options={item.options}
              said={answers.said.get(question.key)}
              source={source === '' ? 'Restro' : source}
              onName={(optionId, name) => onName(item.itemId, question.key, optionId, name)}
            />
          ))}
          <Button
            type="button"
            variant={left ? 'secondary' : 'ghost'}
            className="h-auto min-h-9 scroll-mb-32 whitespace-normal phone:h-auto phone:min-h-11"
            aria-pressed={left}
            onClick={() => onLeave(item)}
          >
            {t('leaveOptions')}
          </Button>
        </fieldset>
        <p
          id={`${id}-tag`}
          className={cn(
            'mt-1 text-xs',
            tag === 'unsure' ? 'font-semibold text-warning' : 'text-success',
          )}
        >
          {t(tag)}
        </p>
      </li>
    )
  },
  (before, now) =>
    before.item === now.item &&
    before.source === now.source &&
    before.onName === now.onName &&
    before.onLeave === now.onLeave &&
    before.answers.left.has(now.item.itemId) === now.answers.left.has(now.item.itemId) &&
    now.item.questions.every(
      ({ key }) => before.answers.said.get(key) === now.answers.said.get(key),
    ),
)

/** The items whose options a person matches, 20 at first. */
export function OptionsQuestions({
  items,
  answers,
  source,
  onName,
  onLeave,
}: Answering & { readonly items: readonly FillOptionsItem[] }) {
  const t = useTranslations('fill')
  const listed = useShowAll(items, controlOf)
  if (items.length === 0) return null
  const differ = items.every(({ options, questions }) =>
    questions.every(({ places }) => places !== options.length),
  )
  return (
    <Group
      id="fill-options"
      title={differ ? t('numbersDiffer') : t('file.options_now')}
      waiting={items.filter((item) => !optionsSettled(item, answers)).length}
    >
      <ul className="mt-3 divide-y rounded-lg border bg-card">
        {listed.shown.map((item) => (
          <Item
            key={item.itemId}
            item={item}
            answers={answers}
            source={source}
            onName={onName}
            onLeave={onLeave}
          />
        ))}
      </ul>
      {listed.hidden > 0 ? <ShowAll count={items.length} onClick={listed.expand} /> : null}
    </Group>
  )
}
