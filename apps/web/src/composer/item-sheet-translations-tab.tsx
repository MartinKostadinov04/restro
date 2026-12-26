'use client'

import type { Locale } from '@restro/core'
// The Translations tab: the item's localized fields (name, description) as a grid of the venue's
// languages. A name the till holds in a language is shown read-only (it is renamed in Details); every
// other text is ours to write, one language at a time. Ours is what guests read, over a text of the
// till's too: emptying it brings the till's back (#1381). Cells with no text are highlighted, and a
// translation whose till text changed after it was written carries the review flag (D24; our text
// stays live meanwhile).
import { LockIcon } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { useId, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { useFieldLabel } from '@/fields/field-row'
import { localeChip } from '@/fields/localized'
import { ProvenanceBadge } from '@/fields/provenance-badge'
import { useTillLabel } from '@/fields/till-label'
import { cn } from '@/lib/utils'
import type { ItemSheetData, TranslationCell, TranslationRow } from '@/server/item-sheet/types'

import { badgeProvenance, languageName } from './item-sheet-support'

export interface ItemSheetTranslationsTabProps {
  data: ItemSheetData
  /** True while a save is under way. */
  busy: boolean
  /** The person may not change the menu (RR-70): every language is shown as text, nothing to save. */
  readOnly?: boolean
  /** Saves one language of a field (`null` = removed); resolves true when it was saved. */
  onSave: (fieldKey: string, locale: Locale, text: string | null) => Promise<boolean>
  /**
   * Confirms our translation flagged for review is still right (#828): `text` is the saved text
   * the person sees, unchanged. Resolves true when it was confirmed.
   */
  onConfirm: (fieldKey: string, locale: Locale, text: string) => Promise<boolean>
}

interface CellProps {
  fieldKey: string
  locale: Locale
  cell: TranslationCell
  busy: boolean
  readOnly: boolean
  onSave: ItemSheetTranslationsTabProps['onSave']
  onConfirm: ItemSheetTranslationsTabProps['onConfirm']
}

function TranslationCellEditor({
  fieldKey,
  locale,
  cell,
  busy,
  readOnly,
  onSave,
  onConfirm,
}: CellProps) {
  const t = useTranslations('itemSheet.translations')
  const source = useTillLabel()
  const uiLanguage = useLocale()
  const id = useId()
  const [draft, setDraft] = useState(cell.ourText ?? '')
  const dirty = draft !== (cell.ourText ?? '')
  const language = languageName(locale, uiLanguage)
  const langTag = locale.split('_')[0]

  function save() {
    if (!dirty || busy) return
    void onSave(fieldKey, locale, draft.trim() === '' ? null : draft)
  }

  // Flagged for review (D24) and not being edited: the saved text can be confirmed as it is.
  const confirmable = cell.review && !dirty && cell.ourText !== null
  function confirm() {
    if (!confirmable || busy || cell.ourText === null) return
    void onConfirm(fieldKey, locale, cell.ourText)
  }

  return (
    <div
      data-testid="translation-cell"
      data-field={fieldKey}
      data-locale={locale}
      data-missing={cell.missing}
      data-editable={cell.editable}
      className={cn(
        'grid content-start gap-2 rounded-lg border p-3',
        cell.missing && 'border-warning/60 bg-warning/5',
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Label htmlFor={id} className="font-medium">
          {language}
        </Label>
        <span className="font-mono text-xs text-muted-foreground">{localeChip(locale)}</span>
        {cell.missing ? <Badge variant="warning">{t('missing')}</Badge> : null}
        {cell.review ? <Badge variant="warning">{t('review')}</Badge> : null}
      </div>
      {cell.editable && !readOnly ? (
        <>
          <Textarea
            id={id}
            rows={3}
            lang={langTag}
            value={draft}
            // Where the till's text is only the fallback, it shows greyed until ours replaces it.
            placeholder={cell.ourText === null && cell.text ? cell.text : t('placeholder')}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                save()
              }
            }}
          />
          <div className="flex items-start justify-between gap-3">
            <div className="grid gap-1">
              {cell.provenance !== 'none' ? (
                <ProvenanceBadge provenance={badgeProvenance(cell.provenance) ?? 'owned'} />
              ) : null}
              {cell.review ? (
                <p className="text-xs text-muted-foreground">{t('reviewHint', { source })}</p>
              ) : null}
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              {confirmable ? (
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={confirm}>
                  {t('confirm')}
                </Button>
              ) : null}
              <Button type="button" size="sm" disabled={!dirty || busy} onClick={save}>
                {t('save')}
              </Button>
            </div>
          </div>
        </>
      ) : (
        <>
          <p
            id={id}
            lang={langTag}
            className="rounded-md bg-muted/50 px-3 py-2 text-sm whitespace-pre-line"
          >
            {/* What guests see today, as the provenance badge below says. */}
            {cell.text}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {cell.provenance !== 'none' ? (
              <ProvenanceBadge
                provenance={badgeProvenance(cell.provenance) ?? (cell.editable ? 'owned' : 'till')}
              />
            ) : null}
            {/* A member reading a language that is ours to write: no lock, it is not the till's. */}
            {cell.editable ? null : (
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <LockIcon className="size-3" aria-hidden />
                {t('heldByTill', { source })}
              </span>
            )}
          </div>
        </>
      )}
    </div>
  )
}

function TranslationFieldCard({
  row,
  data,
  busy,
  readOnly,
  onSave,
  onConfirm,
}: {
  row: TranslationRow
  data: ItemSheetData
  busy: boolean
  readOnly: boolean
  onSave: ItemSheetTranslationsTabProps['onSave']
  onConfirm: ItemSheetTranslationsTabProps['onConfirm']
}) {
  const label = useFieldLabel(row.definition)
  return (
    <section
      aria-label={label}
      data-testid="translation-row"
      data-field={row.fieldKey}
      className="grid gap-3 rounded-lg border bg-card p-4"
    >
      <h3 className="text-sm font-semibold">{label}</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        {data.enabledLocales.map((locale) => {
          const cell = row.cells[locale]
          if (!cell) return null
          return (
            // The key includes our saved text, so a cell starts from it again after a save.
            <TranslationCellEditor
              key={`${locale}:${cell.ourText ?? ''}`}
              fieldKey={row.fieldKey}
              locale={locale}
              cell={cell}
              busy={busy}
              readOnly={readOnly}
              onSave={onSave}
              onConfirm={onConfirm}
            />
          )
        })}
      </div>
    </section>
  )
}

export function ItemSheetTranslationsTab({
  data,
  busy,
  readOnly = false,
  onSave,
  onConfirm,
}: ItemSheetTranslationsTabProps) {
  const t = useTranslations('itemSheet.translations')
  const source = useTillLabel()
  return (
    <div className="grid gap-4" data-testid="item-sheet-translations">
      <p className="text-sm text-muted-foreground">
        {t(readOnly ? 'introReadOnly' : 'intro', { source })}
      </p>
      {data.translations.map((row) => (
        <TranslationFieldCard
          key={row.fieldKey}
          row={row}
          data={data}
          busy={busy}
          readOnly={readOnly}
          onSave={onSave}
          onConfirm={onConfirm}
        />
      ))}
    </div>
  )
}
