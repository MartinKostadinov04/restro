'use client'

// The step "Words" (D220): what Restro doesn't know of the allergens, each word once, with a
// suggestion only where one is close; then the items with more or fewer names than options; then the
// tags the upload would add, and those it leaves out.
// No word becomes an allergen here without a press.
import { ALLERGENS, type Allergen } from '@restro/core'
import { ChevronDownIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import type { ReactNode } from 'react'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useOptionLabel } from '@/fields/option-label'
import { cn } from '@/lib/utils'
import type { FillOptionsAnswers } from './draft'
import { ShowAll, useShowAll } from './list-parts'
import { Group, Line } from './match-step'
import type { FillOptionsItem } from './options'
import { OptionsQuestions } from './options-question'
import type { FillQuestion, FillWord, FillWordsFound } from './words'

const TALL = 'h-auto min-h-9 whitespace-normal phone:h-auto phone:min-h-11'

/** One word, and the ways to settle it: one allergen or several (#1446). */
function Question({
  id,
  question: { words, items, suggested },
  answer,
  onSettle,
}: {
  id: string
  question: FillQuestion
  /** What the person said; undefined = nothing yet. */
  answer: readonly Allergen[] | undefined
  /** undefined = the last allergen was taken back, and the word waits again. */
  onSettle: (allergens: readonly Allergen[] | undefined) => void
}) {
  const t = useTranslations('fill')
  const name = useOptionLabel({ key: 'allergens' })
  const means = suggested.map(name).join(', ')
  const yes = answer !== undefined && suggested.length > 0 && answer.join() === suggested.join()
  const said = answer ?? []
  const othersId = suggested.length === 0 ? id : `${id}-other`
  const turn = (allergen: Allergen, on: boolean) => {
    const next = ALLERGENS.filter((one) => (one === allergen ? on : said.includes(one)))
    onSettle(next.length === 0 ? undefined : next)
  }
  const tag = answer === undefined ? 'unsure' : answer.length === 0 ? 'leftOut' : 'chosen'
  return (
    <Line id={id} from={words} sample={t('wordItems', { count: items })}>
      <fieldset
        aria-labelledby={`${id}-from`}
        aria-describedby={`${id}-tag`}
        className="grid gap-2"
      >
        {suggested.length === 0 ? null : (
          <>
            <p className="text-sm">{t('didYouMean', { allergen: means })}</p>
            <Button
              id={id}
              type="button"
              variant={yes ? 'secondary' : 'outline'}
              className={cn(TALL, 'scroll-mb-32')}
              aria-pressed={yes}
              onClick={() => onSettle(suggested)}
            >
              {t('yesAllergen', { allergen: means })}
            </Button>
          </>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              id={othersId}
              type="button"
              variant="outline"
              aria-labelledby={`${id}-from ${othersId}`}
              className={cn(TALL, 'scroll-mb-32 justify-between text-left font-normal')}
            >
              <span className={cn('min-w-0', said.length === 0 && 'text-muted-foreground')}>
                {said.length === 0 ? t('otherAllergen') : said.map(name).join(', ')}
              </span>
              <ChevronDownIcon aria-hidden className="opacity-50" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {ALLERGENS.map((allergen) => (
              <DropdownMenuCheckboxItem
                key={allergen}
                checked={said.includes(allergen)}
                // It stays open: a word may mean several.
                onSelect={(event) => event.preventDefault()}
                onCheckedChange={(on) => turn(allergen, on)}
              >
                {name(allergen)}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <Button
          type="button"
          variant={tag === 'leftOut' ? 'secondary' : 'ghost'}
          className={cn(TALL, 'scroll-mb-32')}
          aria-pressed={tag === 'leftOut'}
          onClick={() => onSettle([])}
        >
          {t('leaveOut')}
        </Button>
      </fieldset>
      <p
        id={`${id}-tag`}
        className={cn(
          'mt-1 text-xs',
          tag === 'unsure'
            ? 'font-semibold text-warning'
            : tag === 'chosen'
              ? 'text-success'
              : 'text-muted-foreground',
        )}
      >
        {t(tag)}
      </p>
    </Line>
  )
}

/** Words that ask for nothing: each with the items that have it. */
function Words({
  id,
  title,
  hint,
  words,
  problem,
}: {
  id: string
  title: string
  hint?: string
  words: readonly FillWord[]
  problem?: string
}) {
  const t = useTranslations('fill')
  const wordId = (word: FillWord) => `${id}-${words.indexOf(word)}`
  const listed = useShowAll(words, wordId)
  if (words.length === 0) return null
  const line = (word: FillWord): ReactNode => (
    <li
      key={word.key}
      id={wordId(word)}
      tabIndex={-1}
      className="scroll-mb-32 p-3 [overflow-wrap:anywhere]"
    >
      <p className="font-medium">{word.words}</p>
      <p className="text-sm text-muted-foreground">{t('wordItems', { count: word.items })}</p>
      {problem === undefined ? null : <p className="text-sm text-warning">{problem}</p>}
    </li>
  )
  return (
    <Group id={id} title={title} hint={hint} waiting={undefined}>
      <ul className="mt-3 divide-y rounded-lg border bg-card">{listed.shown.map(line)}</ul>
      {listed.hidden > 0 ? <ShowAll count={words.length} onClick={listed.expand} /> : null}
    </Group>
  )
}

export function WordsStep({
  words: { questions, made, archived },
  answers,
  mayAdd,
  tooMany,
  onSettle,
  items,
  named,
  source,
  onName,
  onLeave,
}: {
  words: FillWordsFound
  answers: ReadonlyMap<string, readonly Allergen[]>
  /** They may add to the venue's tags. */
  mayAdd: boolean
  /** The file would add more tags than one may: there is no way on. */
  tooMany: boolean
  onSettle: (key: string, allergens: readonly Allergen[] | undefined) => void
  /** The items whose numbers of options and names differ, and what the person said of them. */
  items: readonly FillOptionsItem[]
  named: FillOptionsAnswers
  source: string
  onName: (itemId: string, key: string, optionId: string, name: number | null) => void
  onLeave: (item: FillOptionsItem) => void
}) {
  const t = useTranslations('fill')
  const wordId = (question: FillQuestion) => `fill-word-${questions.indexOf(question)}`
  const listed = useShowAll(questions, wordId)
  return (
    <div className="space-y-8">
      {questions.length === 0 ? null : (
        <Group
          id="fill-words"
          title={t('wordsTitle')}
          waiting={questions.filter(({ key }) => !answers.has(key)).length}
        >
          <ul className="mt-3 divide-y rounded-lg border bg-card">
            {listed.shown.map((question) => (
              <Question
                key={question.key}
                id={wordId(question)}
                question={question}
                answer={answers.get(question.key)}
                onSettle={(allergens) => onSettle(question.key, allergens)}
              />
            ))}
          </ul>
          {listed.hidden > 0 ? <ShowAll count={questions.length} onClick={listed.expand} /> : null}
        </Group>
      )}
      <OptionsQuestions
        items={items}
        answers={named}
        source={source}
        onName={onName}
        onLeave={onLeave}
      />
      <Words
        id="fill-new-tags"
        title={t('newTags')}
        hint={
          tooMany
            ? t('tooManyNewTags', { count: made.length })
            : t(mayAdd ? 'newTagsHint' : 'newTagsNotAllowed')
        }
        words={made}
      />
      <Words
        id="fill-archived-tags"
        title={t('meaning.labels')}
        words={archived}
        problem={t('tagArchived')}
      />
    </div>
  )
}
