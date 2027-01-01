'use client'

// The headings of options the POS sends, in the Studio's Tags view under the attributes (#1447):
// each once, whatever number of items has it, with the venue's translation of it. The words
// themselves are the POS's; only a translation is written here.
import { type Locale, type LocalizedText, MAX_HEADING_LENGTH } from '@restro/core'
import { useFormatter, useLocale, useTranslations } from 'next-intl'
import { useId, useState } from 'react'

import { Button } from '@/components/ui/button'

import { translateHeadingAction } from './heading-actions'
import { type HeadingRow, translatableLanguages, untranslatedLanguages } from './headings-data'
import { languageName } from './item-sheet-support'
import { NamesPanel } from './names-panel'
import { TagGap } from './tag-gap'
import { rescueFocus, useUndoable } from './use-undoable'

export interface HeadingsSectionProps {
  readonly venueId: string
  /** The POS's name, as the admin calls it. */
  readonly source: string
  readonly headings: readonly HeadingRow[]
  /** The venue's menu languages, the main one first. */
  readonly locales: readonly Locale[]
  /** The ones guests see. */
  readonly shownLocales: readonly Locale[]
  /** The person may translate a heading into the main language (`menu.item_options`). */
  readonly canMain: boolean
  /** The same for every other language (`menu.item_translate`). */
  readonly canOthers: boolean
}

const relabel = (rows: readonly HeadingRow[], changed: HeadingRow) =>
  rows.map((row) => (row.words === changed.words ? changed : row))

/** The label with these texts in it; an empty one takes its language away. */
function withTexts(label: LocalizedText, texts: LocalizedText): LocalizedText {
  return Object.fromEntries(
    Object.entries({ ...label, ...texts }).filter(([, text]) => text !== ''),
  )
}

export function HeadingsSection({
  venueId,
  source,
  headings,
  locales,
  shownLocales,
  canMain,
  canOthers,
}: HeadingsSectionProps) {
  const t = useTranslations('composer.headings')
  const view = useTranslations('composer.tagsView')
  const names = useTranslations('composer.names')
  const owner = useTranslations('ownerSettings')
  const uiLocale = useLocale()
  const format = useFormatter()
  const id = useId()
  const main = locales[0]
  const { data: rows, mutate, offerUndo } = useUndoable(headings, relabel)
  const [naming, setNaming] = useState<string | null>(null)

  const mine = (row: HeadingRow) =>
    translatableLanguages(row, main, { main: canMain, others: canOthers })
  const at = rows.findIndex((row) => row.words === naming)
  const open = rows[at]

  /** Saves the languages that changed, and no other; Undo saves those as they were. */
  function change(row: HeadingRow, texts: LocalizedText) {
    const before = Object.fromEntries(
      (Object.keys(texts) as Locale[]).map((language) => [language, row.label[language] ?? '']),
    )
    const write = (next: LocalizedText) => () =>
      translateHeadingAction({ venueId, words: row.words, texts: next })
    return mutate({ ...row, label: withTexts(row.label, texts) }, write(texts), () =>
      offerUndo({
        id: `heading:${row.words}`,
        text: owner('st_saved'),
        op: row,
        write: write(before),
        stillCurrent: (now) => {
          const label = now.find(({ words }) => words === row.words)?.label
          return (
            label !== undefined &&
            (Object.keys(texts) as Locale[]).every(
              (language) => (label[language] ?? '') === texts[language],
            )
          )
        },
      }),
    )
  }

  if (rows.length === 0) return null
  return (
    <section className="grid min-w-0 gap-3" data-testid="headings-section">
      <div className="grid gap-1">
        <h2 className="text-base font-semibold">{t('title', { source })}</h2>
        <p className="max-w-prose text-sm text-muted-foreground">{t('hint')}</p>
      </div>
      <ul className="grid min-w-0 divide-y border-y">
        {rows.map((row, index) => {
          const missing = untranslatedLanguages(row, shownLocales)
          const named = missing.map((language) => languageName(language, uiLocale))
          return (
            <li
              key={row.words}
              className="grid min-w-0 content-start gap-1 py-2.5"
              data-testid="heading-row"
            >
              <p id={`${id}-${index}`} className="text-sm font-medium [overflow-wrap:anywhere]">
                {row.words}
              </p>
              <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
                {row.open.map((language) =>
                  row.label[language] ? (
                    <span
                      key={language}
                      lang={language.split('_')[0]}
                      className="[overflow-wrap:anywhere]"
                    >
                      {row.label[language]}
                    </span>
                  ) : null,
                )}
                {mine(row).length > 0 ? (
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="h-auto p-0 phone:min-h-11"
                    onClick={() => setNaming(row.words)}
                    data-testid="heading-names"
                    aria-describedby={`${id}-${index}`}
                  >
                    {names('menu')}
                  </Button>
                ) : null}
              </p>
              {missing.length > 0 ? (
                <TagGap className="text-xs">
                  {view('notTranslated', {
                    languages: format.list(named, { type: 'conjunction' }),
                  })}
                </TagGap>
              ) : null}
            </li>
          )
        })}
      </ul>
      {open ? (
        <NamesPanel
          key={open.words}
          locales={mine(open)}
          main={main}
          values={open.label}
          // What guests read where a field is empty.
          posNames={Object.fromEntries(mine(open).map((language) => [language, open.words]))}
          maxLength={MAX_HEADING_LENGTH}
          onClose={() => {
            setNaming(null)
            rescueFocus(
              () => document.querySelectorAll<HTMLElement>('[data-testid="heading-names"]')[at],
            )
          }}
          onSave={(next, changed) =>
            changed.length === 0
              ? Promise.resolve(true)
              : change(
                  open,
                  Object.fromEntries(
                    changed.map((language) => [language, next[language]?.trim() ?? '']),
                  ),
                )
          }
        />
      ) : null}
    </section>
  )
}
