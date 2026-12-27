'use client'

// What stands under a name field: one hint at most (#1370, `name-hint.ts`). Every answer goes
// into the panel's draft and waits for Save.
import type { Locale, LocalizedText } from '@restro/core'
import { CheckIcon } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { type ReactNode, useId } from 'react'

import { Button } from '@/components/ui/button'
import { useFieldLabel } from '@/fields/field-row'
import { useTillLabel } from '@/fields/till-label'
import type { ItemSheetData } from '@/server/item-sheet/types'

import {
  choiceKey,
  choose,
  type Draft,
  fieldOf,
  originalText,
  setText,
  shownText,
} from './item-panel-draft'
import { languageName } from './item-sheet-support'
import { type NameHint, namedForGuests, nameHint } from './name-hint'

interface Props {
  data: ItemSheetData
  draft: Draft
  onDraft: (change: (draft: Draft) => Draft) => void
  readOnly: boolean
  busy: boolean
  languages: readonly Locale[]
  language: Locale
  /** The translation to look at again (D24), which is then the hint; null when there is none. */
  review: ReactNode
}

const wrap = 'h-auto min-h-11 whitespace-normal'

/** The one hint under a name field, in words, with its way back to the POS's name. */
export function HintLine({
  hint,
  locale,
  readOnly,
  busy,
  onUseTill,
}: {
  hint: NameHint
  locale: Locale
  readOnly: boolean
  busy: boolean
  onUseTill: () => void
}) {
  const t = useTranslations('itemSheet.nameHint')
  const source = useTillLabel()
  const uiLanguage = useLocale()
  const text =
    hint.kind === 'guestsSee'
      ? t('guestsSee', { language: languageName(locale, uiLanguage), name: hint.text })
      : t(hint.kind, { source, name: hint.till })
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
      data-testid="name-hint"
      data-kind={hint.kind}
      data-locale={locale}
    >
      <p className="min-w-0 break-words text-xs text-muted-foreground">{text}</p>
      {hint.kind === 'tillName' && !readOnly ? (
        <Button
          type="button"
          variant="link"
          className={`${wrap} px-1`}
          disabled={busy}
          onClick={(event) => {
            // The button goes with the name it undoes: the focus goes to the field, not the page.
            const name = event.currentTarget.parentElement?.parentElement
            name?.querySelector<HTMLInputElement>('input')?.focus()
            onUseTill()
          }}
        >
          {t('useTill')}
        </Button>
      ) : null}
    </div>
  )
}

/** The POS changed its name after ours was written: both names, and the two ways to answer. */
export function ChangedName({
  locale,
  heading,
  own,
  theirs,
  canKeep,
  chosen,
  readOnly,
  busy,
  onChoose,
}: {
  locale: Locale
  /** The language, where the field above does not say which one this is about. */
  heading?: string
  own: string
  theirs: string
  canKeep: boolean
  chosen: 'keep' | 'take' | undefined
  readOnly: boolean
  busy: boolean
  onChoose: (choice: 'keep' | 'take') => void
}) {
  const t = useTranslations('itemSheet.nameHint')
  const source = useTillLabel()
  const id = useId()
  const answer = (choice: 'keep' | 'take', name: string, label: string) => (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
      <p id={`${id}-${choice}`} className="min-w-0 flex-1 basis-40 break-words text-sm">
        {name}
      </p>
      {readOnly || (choice === 'keep' && !canKeep) ? null : (
        <Button
          type="button"
          variant={chosen === choice ? 'default' : 'outline'}
          className={wrap}
          disabled={busy}
          aria-pressed={chosen === choice}
          aria-describedby={`${id}-${choice}`}
          onClick={() => onChoose(choice)}
        >
          {chosen === choice ? <CheckIcon aria-hidden /> : null}
          {label}
        </Button>
      )}
    </div>
  )
  return (
    <div
      className="grid min-w-0 gap-2 rounded-md border bg-muted/30 p-2.5 text-xs"
      data-testid="name-hint"
      data-kind="changed"
      data-locale={locale}
    >
      {heading === undefined ? null : <p className="font-medium">{heading}</p>}
      <p className="text-warning">{t('changed', { source })}</p>
      {answer('keep', own, t('keep'))}
      {answer('take', t('tillName', { source, name: theirs }), t('use'))}
    </div>
  )
}

export function NameBeside(props: Props) {
  const { data, draft, onDraft, readOnly, busy, languages, language, review } = props
  const translations = useTranslations('itemSheet.translations')
  const details = useTranslations('itemSheet.details')
  const source = useTillLabel()
  const uiLanguage = useLocale()
  const field = fieldOf(data, 'name')
  const fieldLabel = useFieldLabel((field ?? data.fields[0]!).definition)
  if (!field) return null
  const till = data.linkedToTill ? ((field.tillValue as LocalizedText | null) ?? {}) : {}
  const chosen = (locale: Locale) => draft.choices[choiceKey('name', locale)]
  const untouched = (locale: Locale) =>
    chosen(locale) !== undefined ||
    shownText(data, draft, 'name', locale) === originalText(data, 'name', locale)
  // The language looked at first, then any the venue no longer lists: its mark could not be
  // cleared otherwise.
  const over = (field.overTill ?? []).filter(
    ({ locale }) => locale === language || !languages.includes(locale),
  )
  const changed = over.find(
    (text) => text.stale && text.tillText !== null && untouched(text.locale),
  )

  if (changed) {
    const picked = chosen(changed.locale)
    return (
      <ChangedName
        locale={changed.locale}
        {...(changed.locale === language
          ? {}
          : { heading: languageName(changed.locale, uiLanguage) })}
        own={
          (field.value as LocalizedText | null)?.[changed.locale] ??
          originalText(data, 'name', changed.locale)
        }
        theirs={changed.tillText ?? ''}
        canKeep={changed.canKeep}
        chosen={picked === 'keep' || picked === 'take' ? picked : undefined}
        readOnly={readOnly}
        busy={busy}
        onChoose={(choice) =>
          onDraft((current) => choose(data, current, choice, 'name', changed.locale))
        }
      />
    )
  }

  // Ours over a name the POS no longer writes in this language: it can only be given back.
  const gone = over.find((text) => text.tillText === null)
  if (gone) {
    const named = `${fieldLabel} (${languageName(gone.locale, uiLanguage)})`
    const press = () => onDraft((current) => choose(data, current, 'take', 'name', gone.locale))
    return (
      <div
        className="grid min-w-0 gap-2 rounded-md border bg-muted/30 p-2.5 text-xs"
        data-testid="text-over-till"
        data-locale={gone.locale}
      >
        <p className="font-medium">{languageName(gone.locale, uiLanguage)}</p>
        <p className="text-muted-foreground">{translations('tillGone', { source })}</p>
        {readOnly ? null : (
          <Button
            type="button"
            variant={chosen(gone.locale) === 'take' ? 'default' : 'outline'}
            className={`${wrap} justify-self-start`}
            disabled={busy}
            aria-pressed={chosen(gone.locale) === 'take'}
            aria-label={details(gone.stale ? 'takeTillFor' : 'revertFor', { field: named, source })}
            onClick={press}
          >
            {chosen(gone.locale) === 'take' ? <CheckIcon aria-hidden /> : null}
            {gone.stale ? details('takeTill', { source }) : details('revert')}
          </Button>
        )}
      </div>
    )
  }
  if (review) return review

  const own = shownText(data, draft, 'name', language)
  const ownByLanguage = Object.fromEntries(
    languages.map((locale) => [locale, shownText(data, draft, 'name', locale)]),
  )
  const hint = nameHint({
    own,
    till: till[language] || null,
    nameFromTill: data.nameFromTill,
    changed: false,
    guests: namedForGuests(language, data.defaultLocale, languages, ownByLanguage, till),
  })
  if (!hint) return null
  return (
    <HintLine
      hint={hint}
      locale={language}
      readOnly={readOnly}
      busy={busy}
      onUseTill={() => onDraft((current) => setText(data, current, 'name', language, ''))}
    />
  )
}
