'use client'

// "To finish" at the top of the item panel (#1371): a line for each thing Structure counts this
// item under (`finishGaps`), each a press that lands on its field. A line whose change waits for
// Save has a tick; after Save the list is what the composer then finds.
import type { Locale } from '@restro/core'
import { CheckIcon, CircleAlertIcon } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'

import { pickLocalized } from '@/fields/localized'
import { isAdminLocale, toDataLocale } from '@/i18n/locales'
import type { ItemSheetData } from '@/server/item-sheet/types'

import { type Draft, gapSettled } from './item-panel-draft'
import { languageName } from './item-sheet-support'
import { type FinishGap, languageOfKind } from './to-finish'

export function ItemPanelFinish({
  data,
  languages,
  draft,
  gaps,
  onJump,
}: {
  data: ItemSheetData
  /** The venue's menu languages. */
  languages: readonly Locale[]
  draft: Draft
  gaps: readonly FinishGap[]
  onJump: (gap: FinishGap) => void
}) {
  const t = useTranslations('itemSheet.panel')
  const issues = useTranslations('itemSheet.issues')
  const design = useTranslations('design')
  const uiLanguage = useLocale()
  if (gaps.length === 0) return null
  const dataLocale = toDataLocale(isAdminLocale(uiLanguage) ? uiLanguage : 'bg')
  const till = data.tillLabel

  function words({ kind, field }: FinishGap): string {
    if (kind === 'allergens') return t('allergensMissing')
    if (kind === 'ownname') return t('noGuestName')
    const locale = languageOfKind(kind)
    if (locale) {
      const language = languageName(locale, uiLanguage)
      return t(field === 'description' ? 'noDescription' : 'noName', { language })
    }
    if (field === 'name') return t('nameChanged', { source: till })
    if (field === 'description') return t('descriptionChanged', { source: till })
    // Another field the POS changed under ours: the sentence "Things to check" has for it.
    const definition = data.fields.find((candidate) => candidate.key === field)?.definition
    const label = definition ? (pickLocalized(definition.label, dataLocale) ?? field) : field
    return issues('stale_override', { source: till, field: label })
  }

  return (
    <section
      className="grid min-w-0 gap-2 rounded-lg border bg-card p-3"
      aria-labelledby="item-panel-to-finish"
      data-testid="panel-finish"
    >
      <h2 id="item-panel-to-finish" className="text-sm font-semibold">
        {t('toFinish')}
      </h2>
      <ul className="grid min-w-0 gap-1">
        {gaps.map((gap) => {
          const done = gapSettled(data, draft, gap, languages)
          const Icon = done ? CheckIcon : CircleAlertIcon
          return (
            <li key={`${gap.kind}:${gap.field}`} className="min-w-0">
              <button
                type="button"
                className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-sm hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:outline-none"
                data-testid="finish-gap"
                data-kind={gap.kind}
                data-field={gap.field}
                data-done={done}
                onClick={() => onJump(gap)}
              >
                <Icon
                  className={done ? 'size-4 shrink-0 text-success' : 'size-4 shrink-0 text-warning'}
                  aria-hidden
                />
                <span className="min-w-0 flex-1 break-words">{words(gap)}</span>
                {done ? <span className="sr-only">{design('done')}</span> : null}
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
