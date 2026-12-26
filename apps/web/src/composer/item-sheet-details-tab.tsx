'use client'

// The Details tab of the item sheet: one FieldRow for every Item field of the template, in
// template order, grouped under dividers (the Platform's category pills), each with the
// resolver's provenance, and an editor that saves through a server action and `apply()`.
// Ported from the Platform's ValueField / DrawerInput (see fields/field-row.tsx and
// fields/field-editor-sheet.tsx); the rows here add what the Platform could not show: where a
// value comes from, the till's value beside an override, Revert, and "keep mine / take the till's",
// for a text one language at a time (#1381).
import type { Locale } from '@restro/core'
import { LockIcon, TriangleAlertIcon } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { FieldEditorSheet } from '@/fields/field-editor-sheet'
import { FieldGroupDivider, FieldRow, useFieldLabel } from '@/fields/field-row'
import { ITEM_GROUPS } from '@/fields/item-groups'
import { localeChip } from '@/fields/localized'
import { ProvenanceBadge } from '@/fields/provenance-badge'
import { FieldValueView } from '@/fields/registry'
import { useTillLabel } from '@/fields/till-label'
import type { ItemSheetData, SheetField } from '@/server/item-sheet/types'

import { NameFromTillNotice } from './badges'
import { ItemSheetIssues } from './item-sheet-issues'
import { type ItemPaymentChoice, ItemPaymentModeRow } from './item-sheet-payment-mode'
import { ItemSheetSale } from './item-sheet-sale'
import { badgeProvenance, languageName } from './item-sheet-support'

export interface ItemSheetDetailsTabProps {
  data: ItemSheetData
  /** True while a save is under way. */
  busy: boolean
  /** The person may not change the menu (RR-70): no edit, Revert, keep or payment-mode cards. */
  readOnly?: boolean
  /** Saves a field's whole value (`null` = cleared); resolves true when it was saved. */
  onSave: (fieldKey: string, value: unknown | null) => Promise<boolean>
  /**
   * Removes our value (revert, or take the till's), of a text in `locale` alone; resolves true when
   * done.
   */
  onRevert: (fieldKey: string, locale?: Locale) => Promise<boolean>
  /** Keeps ours over a till value that changed, of a text in `locale` alone; true when done. */
  onKeep: (fieldKey: string, locale?: Locale) => Promise<boolean>
  /** The image is edited on the Media tab. */
  onOpenMedia: () => void
  /** Marks the item sold out tonight (`true`) or takes our mark off (`false`, D46). */
  onSoldOut: (soldOut: boolean) => Promise<boolean>
  /** Saves the item's payment mode (`null` = same as the venue); resolves true when saved (#218). */
  onPaymentMode: (mode: ItemPaymentChoice) => Promise<boolean>
}

/** Languages whose text comes from different places: shown one by one under the badge. */
function LocaleProvenance({ field }: { field: SheetField }) {
  const provenances = Object.entries(field.localeProvenance ?? {})
  if (new Set(provenances.map(([, provenance]) => provenance)).size < 2) return null
  return (
    <ul className="flex flex-wrap gap-x-3 gap-y-1" data-testid="locale-provenance">
      {provenances.map(([locale, provenance]) => (
        <li key={locale} className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span className="font-mono">{localeChip(locale)}</span>
          {provenance === 'none' ? null : <ProvenanceBadge provenance={provenance} />}
        </li>
      ))}
    </ul>
  )
}

interface TillChoiceProps {
  /** What the choice is about, as the buttons name it: the field, with its language for a text. */
  label: string
  /** The language of a text: its name, above the hint. */
  heading?: string
  definition: SheetField['definition']
  /** What the till holds now; null shows none. */
  tillValue: unknown | null
  /** The till changed since ours was last chosen: "keep mine / take the till's", not Revert. */
  stale: boolean
  canKeep: boolean
  busy: boolean
  readOnly: boolean
  onRevert: () => void
  onKeep: () => void
}

/** The till's value under ours, and the choice between the two. */
function TillChoice({
  label,
  heading,
  definition,
  tillValue,
  stale,
  canKeep,
  busy,
  readOnly,
  onRevert,
  onKeep,
}: TillChoiceProps) {
  const t = useTranslations('itemSheet.details')
  const source = useTillLabel()
  return (
    <div className="grid w-full gap-2 rounded-md border bg-muted/30 p-2.5 text-xs">
      {heading ? <p className="font-medium">{heading}</p> : null}
      <p className="text-muted-foreground">
        {stale ? t('staleHint', { source }) : t('tillValueHint', { source })}
      </p>
      {tillValue !== null ? (
        <div className="text-sm" data-testid="till-value">
          <FieldValueView definition={definition} value={tillValue} />
        </div>
      ) : null}
      {readOnly ? null : (
        <div className="flex flex-wrap gap-2">
          {stale && canKeep ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              aria-label={t('keepFor', { field: label })}
              onClick={onKeep}
            >
              {t('keep')}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant={stale ? 'default' : 'outline'}
            disabled={busy}
            aria-label={
              stale
                ? t('takeTillFor', { field: label, source })
                : t('revertFor', { field: label, source })
            }
            onClick={onRevert}
          >
            {stale ? t('takeTill', { source }) : t('revert')}
          </Button>
        </div>
      )}
    </div>
  )
}

interface RowExtrasProps {
  field: SheetField
  busy: boolean
  /** No Revert or keep / take buttons (a member, RR-70); the values are still shown. */
  readOnly: boolean
  /** The sale card above has a mark button: "For sale" may point at it (S3). */
  markable: boolean
  onRevert: (locale?: Locale) => void
  onKeep: (locale?: Locale) => void
}

/** What goes under a row's value and badge: why it is read-only, the conflict, Revert, keep / take. */
function RowExtras({ field, busy, readOnly, markable, onRevert, onKeep }: RowExtrasProps) {
  const t = useTranslations('itemSheet.details')
  const source = useTillLabel()
  const label = useFieldLabel(field.definition)
  const uiLanguage = useLocale()
  // Without a mark button the sale card says why; a note pointing at the button would contradict it.
  // A member has no show / hide switch in Structure either: no note sends them there.
  const note =
    field.access.kind === 'readonly' &&
    (field.access.reason !== 'sold_out_control' || markable) &&
    !(readOnly && field.access.reason === 'composer_toggle')
  return (
    <>
      <LocaleProvenance field={field} />
      {note && field.access.kind === 'readonly' ? (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
          <LockIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
          <span data-testid="read-only-note">
            {t(`readOnly.${field.access.reason}`, { source })}
          </span>
        </p>
      ) : null}
      {field.conflict ? (
        <p className="flex items-start gap-1.5 text-xs text-warning">
          <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
          <span>{t(readOnly ? 'conflictReadOnly' : 'conflict', { source })}</span>
        </p>
      ) : null}
      {field.overTill ? (
        field.overTill.map(({ locale, tillText, stale, canKeep }) => {
          const language = languageName(locale, uiLanguage)
          return (
            <div
              key={locale}
              className="w-full"
              data-testid="text-over-till"
              data-locale={locale}
              data-stale={stale}
            >
              <TillChoice
                label={`${label} (${language})`}
                heading={language}
                definition={field.definition}
                tillValue={tillText === null ? null : { [locale]: tillText }}
                stale={stale}
                canKeep={canKeep}
                busy={busy}
                readOnly={readOnly}
                onRevert={() => onRevert(locale)}
                onKeep={() => onKeep(locale)}
              />
            </div>
          )
        })
      ) : field.canRevert ? (
        <TillChoice
          label={label}
          definition={field.definition}
          tillValue={field.tillValue}
          stale={field.provenance === 'stale' || field.canKeep}
          canKeep={field.canKeep}
          busy={busy}
          readOnly={readOnly}
          onRevert={() => onRevert()}
          onKeep={() => onKeep()}
        />
      ) : null}
    </>
  )
}

export function ItemSheetDetailsTab({
  data,
  busy,
  readOnly = false,
  onSave,
  onRevert,
  onKeep,
  onOpenMedia,
  onSoldOut,
  onPaymentMode,
}: ItemSheetDetailsTabProps) {
  const t = useTranslations('itemSheet.details')
  const [editing, setEditing] = useState<string | null>(null)
  const byKey = new Map(data.fields.map((field) => [field.key, field]))
  const editingField = editing === null ? undefined : byKey.get(editing)
  const markable = data.sale.canMark && data.sale.offSale === null

  return (
    <div className="grid gap-4" data-testid="item-sheet-details">
      <ItemSheetIssues data={data} />
      {/* The name is the till's own, for want of a public one (D75): says so, never blocks. */}
      {data.nameFromTill ? <NameFromTillNotice readOnly={readOnly} /> : null}
      <ItemSheetSale sale={data.sale} busy={busy} onChange={onSoldOut} />
      {/* One <dl> per group, with the group label outside it, so every dl holds only row
          wrappers around dt/dd pairs. */}
      <div className="rounded-lg border bg-card py-2">
        {ITEM_GROUPS.map((group) => (
          <section key={group.id} aria-label={t(`groups.${group.id}`)}>
            <FieldGroupDivider>{t(`groups.${group.id}`)}</FieldGroupDivider>
            <dl>
              {group.keys.map((key) => {
                const field = byKey.get(key)
                if (!field) return null
                const editable = !readOnly && field.access.kind === 'edit'
                // Radio cards instead of the generic editor: one tap, saved at once (#218).
                if (key === 'payment_mode' && editable && data.payFirstDefault !== null) {
                  return (
                    <ItemPaymentModeRow
                      key={key}
                      field={field}
                      venueMode={data.payFirstDefault}
                      busy={busy}
                      onChange={onPaymentMode}
                    />
                  )
                }
                return (
                  <FieldRow
                    key={key}
                    definition={field.definition}
                    value={
                      // A flag nothing set is true: no layer says otherwise (S16).
                      field.value ?? (field.definition.combinator === 'all_true' ? true : undefined)
                    }
                    provenance={badgeProvenance(field.provenance)}
                    onEdit={
                      editable
                        ? () => setEditing(key)
                        : field.access.kind === 'media' && !readOnly
                          ? onOpenMedia
                          : undefined
                    }
                    footer={
                      <RowExtras
                        field={field}
                        busy={busy}
                        readOnly={readOnly}
                        markable={markable}
                        onRevert={(...language) => void onRevert(key, ...language)}
                        onKeep={(...language) => void onKeep(key, ...language)}
                      />
                    }
                  />
                )
              })}
            </dl>
          </section>
        ))}
      </div>
      {editingField ? (
        <FieldEditorSheet
          key={editingField.key}
          definition={editingField.definition}
          value={editingField.value ?? undefined}
          open
          saving={busy}
          description={t('editorDescription')}
          onOpenChange={(open) => {
            if (!open) setEditing(null)
          }}
          onSave={async (value) => {
            if (await onSave(editingField.key, value ?? null)) setEditing(null)
          }}
        />
      ) : null}
    </div>
  )
}
