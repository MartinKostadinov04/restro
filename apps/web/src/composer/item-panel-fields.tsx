'use client'

// The item panel's page (#1369): what guests see (language, photo, name, description, price),
// allergens, diet, tags, and three folded lines. Every control writes into the panel's draft, and
// one Save sends it. What belongs to one field (revert, keep or take the POS's, a disagreement, a
// translation to review) stands beside that field.
import {
  isAttributeKey,
  type Locale,
  type LocalizedText,
  MAX_ATTRIBUTE_VALUE_LENGTH,
  type MeasurementUnit,
} from '@restro/core'
import { CheckIcon, ChevronDownIcon, LockIcon, TriangleAlertIcon } from 'lucide-react'
import { useFormatter, useLocale, useTranslations } from 'next-intl'
import { type ReactNode, useId } from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { FieldHelp, useFieldLabel } from '@/fields/field-row'
import { moneyToInput } from '@/fields/money-input'
import { useOptionLabel } from '@/fields/option-label'
import { ProvenanceBadge } from '@/fields/provenance-badge'
import { FieldEditor, FieldValueView } from '@/fields/registry'
import { useTillLabel } from '@/fields/till-label'
import { isAdminLocale, toDataLocale } from '@/i18n/locales'
import { cn } from '@/lib/utils'
import type { ItemSheetData, SheetAttribute, SheetField } from '@/server/item-sheet/types'

import { useFieldMay } from './field-may'
import {
  abvOf,
  choiceKey,
  choose,
  codesOf,
  type Draft,
  fieldOf,
  languageMark,
  noteOf,
  orderModeOf,
  paymentModeOf,
  portionOf,
  portionUnits,
  setText,
  setValue,
  shownText,
  shownValue,
  toggleConfirm,
  unwrittenIn,
} from './item-panel-draft'
import { paymentChoiceOf } from './item-sheet-payment-mode'
import { badgeProvenance, languageName } from './item-sheet-support'
import { NameBeside } from './name-beside'
import { TagGap } from './tag-gap'

export type Fold = 'photo' | 'portion' | 'attributes' | 'ordering' | 'note'

/** The fold a field stands in, when it stands in one. */
const FOLD_OF: Readonly<Record<string, Fold>> = {
  portion: 'portion',
  abv: 'portion',
  order_mode: 'ordering',
  payment_mode: 'ordering',
  internal_note: 'note',
}
export const foldOf = (fieldKey: string): Fold | undefined =>
  isAttributeKey(fieldKey) ? 'attributes' : FOLD_OF[fieldKey]

export interface ItemPanelFieldsProps {
  data: ItemSheetData
  draft: Draft
  onDraft: (change: (draft: Draft) => Draft) => void
  readOnly: boolean
  busy: boolean
  /** Every language of the menu, the main one first. */
  languages: readonly Locale[]
  /** The language the texts are shown and typed in. */
  language: Locale
  onLanguage: (language: Locale) => void
  /** The sentence under a field whose value cannot be saved. */
  errors: Readonly<Record<string, string | undefined>>
  folds: ReadonlySet<Fold>
  onFold: (fold: Fold) => void
  /** The photo, part of the same draft. */
  photo: ReactNode
}

type Props = Omit<ItemPanelFieldsProps, 'photo' | 'folds' | 'onFold' | 'onLanguage'>

const touch = 'min-h-11'
const wrap = 'h-auto min-h-11 whitespace-normal'

// --- beside a field -------------------------------------------------------------------------

function KeepOrTake({
  field,
  label,
  heading,
  locale,
  tillValue,
  stale,
  canKeep,
  draft,
  data,
  onDraft,
  readOnly,
  busy,
}: Props & {
  field: SheetField
  label: string
  heading?: string
  locale?: Locale
  tillValue: unknown | null
  stale: boolean
  canKeep: boolean
}) {
  const t = useTranslations('itemSheet.details')
  const translations = useTranslations('itemSheet.translations')
  const source = useTillLabel()
  const chosen = draft.choices[choiceKey(field.key, locale)]
  const press = (choice: 'keep' | 'take') =>
    onDraft((current) => choose(data, current, choice, field.key, locale))
  return (
    <div className="grid w-full min-w-0 gap-2 rounded-md border bg-muted/30 p-2.5 text-xs">
      {heading ? <p className="font-medium">{heading}</p> : null}
      <p className="text-muted-foreground">
        {tillValue === null && locale !== undefined
          ? translations('tillGone', { source })
          : stale
            ? t('staleHint', { source })
            : t('tillValueHint', { source })}
      </p>
      {tillValue !== null ? (
        <div className="min-w-0 break-words text-sm" data-testid="till-value">
          <FieldValueView definition={field.definition} value={tillValue} />
        </div>
      ) : null}
      {readOnly ? null : (
        <div className="flex flex-wrap gap-2">
          {stale && canKeep ? (
            <Button
              type="button"
              variant={chosen === 'keep' ? 'default' : 'outline'}
              className={wrap}
              disabled={busy}
              aria-pressed={chosen === 'keep'}
              aria-label={t('keepFor', { field: label })}
              onClick={() => press('keep')}
            >
              {chosen === 'keep' ? <CheckIcon aria-hidden /> : null}
              {t('keep')}
            </Button>
          ) : null}
          <Button
            type="button"
            variant={chosen === 'take' ? 'default' : 'outline'}
            className={wrap}
            disabled={busy}
            aria-pressed={chosen === 'take'}
            aria-label={
              stale
                ? t('takeTillFor', { field: label, source })
                : t('revertFor', { field: label, source })
            }
            onClick={() => press('take')}
          >
            {chosen === 'take' ? <CheckIcon aria-hidden /> : null}
            {stale ? t('takeTill', { source }) : t('revert')}
          </Button>
        </div>
      )}
    </div>
  )
}

function Beside({ fieldKey, language, ...props }: Props & { fieldKey: string; language: Locale }) {
  const { data } = props
  const may = useFieldMay()
  const readOnly = props.readOnly || !may(fieldKey, language)
  const field = fieldOf(data, fieldKey)
  const t = useTranslations('itemSheet.details')
  const source = useTillLabel()
  const uiLanguage = useLocale()
  const label = useFieldLabel((field ?? data.fields[0]!).definition)
  if (!field) return null
  // The language looked at, and any the venue no longer lists: its mark could not be cleared.
  const texts = field.overTill?.filter(
    ({ locale }) => locale === language || !props.languages.includes(locale),
  )
  return (
    <>
      {field.conflict ? (
        <p className="flex items-start gap-1.5 text-xs text-warning">
          <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
          <span>{t(readOnly ? 'conflictReadOnly' : 'conflict', { source })}</span>
        </p>
      ) : null}
      {field.access.kind === 'readonly' && field.access.reason === 'till_decides' ? (
        <p className="text-xs text-muted-foreground" data-testid="read-only-note">
          {t('readOnly.till_decides', { source })}
        </p>
      ) : null}
      {texts ? (
        texts.map(({ locale, tillText, stale, canKeep }) => {
          const name = languageName(locale, uiLanguage)
          return (
            <div
              key={locale}
              className="min-w-0"
              data-testid="text-over-till"
              data-locale={locale}
              data-stale={stale}
            >
              <KeepOrTake
                {...props}
                readOnly={readOnly}
                language={language}
                field={field}
                locale={locale}
                label={`${label} (${name})`}
                heading={name}
                tillValue={tillText === null ? null : { [locale]: tillText }}
                stale={stale}
                canKeep={canKeep}
              />
            </div>
          )
        })
      ) : field.canRevert ? (
        <KeepOrTake
          {...props}
          readOnly={readOnly}
          language={language}
          field={field}
          label={label}
          tillValue={field.tillValue}
          stale={field.provenance === 'stale' || field.canKeep}
          canKeep={field.canKeep}
        />
      ) : null}
    </>
  )
}

/** A field's label with its help and where its value comes from. */
function Head({
  field,
  htmlFor,
  id,
  label,
  provenance,
}: {
  field: SheetField
  htmlFor?: string
  id?: string
  label?: string
  provenance?: SheetField['provenance']
}) {
  const own = useFieldLabel(field.definition)
  const shown = label ?? own
  const badge = badgeProvenance(provenance ?? field.provenance)
  const Tag = htmlFor ? 'label' : 'h3'
  // Tall enough that the help button's 44 px tap area stays clear of the controls under it.
  return (
    <div className="flex min-h-11 min-w-0 flex-wrap items-center gap-2">
      <Tag
        {...(htmlFor ? { htmlFor } : {})}
        id={id}
        className="min-w-0 break-words text-sm font-semibold"
      >
        {shown}
      </Tag>
      <FieldHelp definition={field.definition} label={shown} />
      {badge ? <ProvenanceBadge provenance={badge} /> : null}
    </div>
  )
}

function Problem({ id, children }: { id: string; children: ReactNode }) {
  return children ? (
    <p id={id} className="text-sm text-destructive">
      {children}
    </p>
  ) : null
}

// --- the texts ------------------------------------------------------------------------------

function LanguageSwitch({
  data,
  draft,
  languages,
  language,
  onLanguage,
}: Pick<ItemPanelFieldsProps, 'data' | 'draft' | 'languages' | 'language' | 'onLanguage'>) {
  const t = useTranslations('itemSheet.panel')
  const translations = useTranslations('itemSheet.translations')
  const uiLanguage = useLocale()
  const locales = languages
  if (locales.length < 2) return null
  const dot = (mark: ReturnType<typeof languageMark>) =>
    mark ? (
      <span className="inline-flex items-center" data-testid="language-dot" data-mark={mark}>
        <span aria-hidden className="size-2 rounded-full bg-warning" />
        <span className="sr-only">
          {mark === 'missing' ? t('textMissing') : translations('review')}
        </span>
      </span>
    ) : null
  if (locales.length === 2) {
    return (
      <div className="flex flex-wrap gap-2" data-testid="language-switch">
        {locales.map((locale) => (
          <Button
            key={locale}
            type="button"
            variant={locale === language ? 'default' : 'outline'}
            className={wrap}
            aria-pressed={locale === language}
            data-locale={locale}
            onClick={() => onLanguage(locale)}
          >
            {languageName(locale, uiLanguage)}
            {dot(languageMark(data, draft, locale))}
          </Button>
        ))}
      </div>
    )
  }
  const others = locales
    .filter((locale) => locale !== language)
    .map((locale) => languageMark(data, draft, locale))
  return (
    <div data-testid="language-switch">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="outline"
            className={wrap}
            aria-label={t('languageOf', { language: languageName(language, uiLanguage) })}
          >
            {languageName(language, uiLanguage)}
            {dot(others.includes('missing') ? 'missing' : (others.find(Boolean) ?? null))}
            <ChevronDownIcon aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-80 overflow-y-auto">
          <DropdownMenuRadioGroup
            value={language}
            onValueChange={(value) => onLanguage(value as Locale)}
          >
            {locales.map((locale) => (
              <DropdownMenuRadioItem key={locale} value={locale} className={touch}>
                {languageName(locale, uiLanguage)}
                {dot(languageMark(data, draft, locale))}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

function TextField({ fieldKey, ...props }: Props & { fieldKey: 'name' | 'description' }) {
  const { data, draft, onDraft, readOnly, busy, language, errors } = props
  const t = useTranslations('itemSheet.panel')
  const translations = useTranslations('itemSheet.translations')
  const source = useTillLabel()
  const uiLanguage = useLocale()
  const id = useId()
  const may = useFieldMay()
  const field = fieldOf(data, fieldKey)
  if (!field) return null
  const cell = data.translations.find((row) => row.fieldKey === fieldKey)?.cells[language]
  const value = shownText(data, draft, fieldKey, language)
  const typed = draft.texts[fieldKey]?.[language] !== undefined
  const confirmed = draft.confirms[choiceKey(fieldKey, language)] === true
  const editable = !readOnly && may(fieldKey, language) && field.access.kind === 'edit'
  // Where the POS writes this name, the box left empty shows it.
  const tillName =
    fieldKey === 'name' && data.linkedToTill
      ? (field.tillValue as LocalizedText | null)?.[language]
      : undefined
  const longText = fieldKey === 'description'
  const controlProps = {
    id,
    lang: language.split('_')[0],
    value,
    readOnly: !editable,
    disabled: busy,
    'aria-invalid': errors[fieldKey] ? true : undefined,
    'aria-describedby': errors[fieldKey] ? `${id}-problem` : undefined,
    // Where the POS's text is only the fallback, it shows greyed until ours replaces it.
    placeholder: tillName
      ? tillName
      : cell?.ourText === null && cell.text
        ? cell.text
        : longText
          ? t('descriptionPlaceholder')
          : translations('placeholder'),
  }
  const onChange = (next: string) =>
    onDraft((current) => setText(data, current, fieldKey, language, next))
  const review = cell?.review ? (
    <div className="grid gap-2">
      <Badge variant="warning" className="justify-self-start">
        {translations('review')}
      </Badge>
      <p className="text-xs text-muted-foreground">{translations('reviewHint', { source })}</p>
      {editable && !typed && cell.ourText !== null ? (
        <Button
          type="button"
          variant={confirmed ? 'default' : 'outline'}
          className={cn(wrap, 'justify-self-start')}
          disabled={busy}
          aria-pressed={confirmed}
          onClick={() => onDraft((current) => toggleConfirm(data, current, fieldKey, language))}
        >
          {confirmed ? <CheckIcon aria-hidden /> : null}
          {translations('confirm')}
        </Button>
      ) : null}
    </div>
  ) : null
  return (
    <div
      className="grid min-w-0 gap-2"
      data-panel-field={fieldKey}
      data-testid="translation-cell"
      data-field-key={fieldKey}
      data-field={fieldKey}
      data-locale={language}
      data-missing={cell?.missing}
      data-editable={cell?.editable}
    >
      <Head
        field={field}
        htmlFor={id}
        {...(longText
          ? {}
          : { label: t('nameIn', { language: languageName(language, uiLanguage) }) })}
        provenance={field.localeProvenance?.[language] ?? cell?.provenance ?? field.provenance}
      />
      {longText ? (
        <Textarea rows={3} {...controlProps} onChange={(event) => onChange(event.target.value)} />
      ) : (
        <Input
          autoComplete="off"
          className={touch}
          {...controlProps}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      <Problem id={`${id}-problem`}>{errors[fieldKey]}</Problem>
      {cell?.missing && value === '' ? (
        <Badge variant="warning" className="justify-self-start">
          {translations('missing')}
        </Badge>
      ) : null}
      {fieldKey === 'name' ? (
        <NameBeside
          data={data}
          draft={draft}
          onDraft={onDraft}
          readOnly={!editable}
          busy={busy}
          languages={props.languages}
          language={language}
          review={review}
        />
      ) : (
        <>
          {review}
          <Beside {...props} fieldKey={fieldKey} />
        </>
      )}
    </div>
  )
}

function Price(props: Props) {
  const { data, draft, onDraft, readOnly, busy, errors } = props
  const t = useTranslations('itemSheet.panel')
  const fieldsText = useTranslations('fields')
  const source = useTillLabel()
  const uiLanguage = useLocale()
  const id = useId()
  const may = useFieldMay()
  const field = fieldOf(data, 'price')
  if (!field) return null
  const dataLocale = toDataLocale(isAdminLocale(uiLanguage) ? uiLanguage : 'bg')
  const value = shownValue(data, draft, 'price') as { amount_minor: number } | null
  const editable = !readOnly && may('price') && field.access.kind === 'edit'
  const locked = field.access.kind === 'readonly' && field.access.reason === 'locked_to_till'
  const text =
    draft.values.price ??
    moneyToInput(
      value ? { amount_minor: value.amount_minor, currency: data.currency as 'EUR' } : undefined,
      dataLocale,
    )
  return (
    <div
      className="grid min-w-0 gap-2"
      data-panel-field="price"
      data-testid="field-row"
      data-field-key="price"
    >
      <Head field={field} {...(editable ? { htmlFor: id } : {})} />
      {editable ? (
        <div className="flex items-center gap-2">
          <Input
            id={id}
            inputMode="decimal"
            autoComplete="off"
            className={cn(touch, 'max-w-40')}
            value={text}
            disabled={busy}
            aria-invalid={errors.price ? true : undefined}
            aria-describedby={errors.price ? `${id}-problem` : undefined}
            onChange={(event) =>
              onDraft((current) => setValue(data, current, 'price', event.target.value))
            }
          />
          <span className="text-sm text-muted-foreground">{data.currency}</span>
        </div>
      ) : value ? (
        <FieldValueView definition={field.definition} value={value} />
      ) : (
        <span className="text-sm text-muted-foreground italic">{fieldsText('noValue')}</span>
      )}
      <Problem id={`${id}-problem`}>{errors.price}</Problem>
      {locked ? (
        <p
          className="flex items-center gap-1.5 text-xs text-muted-foreground"
          data-testid="read-only-note"
        >
          <LockIcon className="size-3 shrink-0" aria-hidden />
          {t('changedIn', { source })}
        </p>
      ) : null}
      <Beside {...props} fieldKey="price" />
    </div>
  )
}

// --- chips ----------------------------------------------------------------------------------

function Chip({
  pressed,
  disabled,
  onClick,
  children,
}: {
  pressed: boolean
  disabled: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'tap-area min-h-9 max-w-full rounded-lg border px-3 py-1 text-sm break-words transition-colors focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:outline-none disabled:opacity-60',
        pressed
          ? 'border-primary bg-primary text-primary-foreground'
          : 'border-input bg-background text-foreground enabled:hover:bg-accent',
      )}
    >
      {children}
    </button>
  )
}

function Chips({ fieldKey, ...props }: Props & { fieldKey: 'allergens' | 'dietary' }) {
  const { data, draft, onDraft, readOnly, busy } = props
  const field = fieldOf(data, fieldKey)
  const t = useTranslations('itemSheet.panel')
  const option = useOptionLabel((field ?? data.fields[0]!).definition)
  const headingId = useId()
  const may = useFieldMay()
  if (!field) return null
  const codes = codesOf(data, draft, fieldKey)
  const options = field.definition.options ?? []
  const disabled = readOnly || !may(fieldKey) || busy || field.access.kind !== 'edit'
  const set = (next: readonly string[] | null) =>
    onDraft((current) => setValue(data, current, fieldKey, next))
  const toggle = (code: string) => {
    const chosen = codes ?? []
    const next = options.filter((other) =>
      other === code ? !chosen.includes(code) : chosen.includes(other),
    )
    // The last allergen unticked says nothing again, not "none": that has a chip of its own. A
    // diet cleared of a stored choice stays a stored "none", as the old editor saved it.
    const empty = fieldKey === 'allergens' || field.value === null ? null : []
    set(next.length > 0 ? next : empty)
  }
  return (
    <section
      className="grid min-w-0 gap-3"
      aria-labelledby={headingId}
      data-panel-field={fieldKey}
      data-testid="field-row"
      data-field-key={fieldKey}
    >
      <Head field={field} id={headingId} />
      {fieldKey === 'allergens' && codes === null ? (
        <p className="text-sm text-warning">{t('allergensUnsaid')}</p>
      ) : null}
      {/* The rows stand apart so that each chip's 44 px tap area is its own. */}
      <div className="flex flex-wrap gap-x-2 gap-y-4">
        {fieldKey === 'allergens' ? (
          <Chip
            pressed={codes !== null && codes.length === 0}
            disabled={disabled}
            onClick={() => set(codes !== null && codes.length === 0 ? null : [])}
          >
            {t('noAllergens')}
          </Chip>
        ) : null}
        {options.map((code) => (
          <Chip
            key={code}
            pressed={codes?.includes(code) === true}
            disabled={disabled}
            onClick={() => toggle(code)}
          >
            {option(code)}
          </Chip>
        ))}
      </div>
      <Beside {...props} fieldKey={fieldKey} />
    </section>
  )
}

function Tags(props: Props) {
  const { data, draft, onDraft, readOnly, busy } = props
  const id = useId()
  const may = useFieldMay()
  const field = fieldOf(data, 'tags')
  if (!field) return null
  const codes = codesOf(data, draft, 'tags')
  return (
    <section
      className="grid min-w-0 gap-3"
      data-panel-field="tags"
      data-testid="field-row"
      data-field-key="tags"
    >
      <Head field={field} />
      {readOnly || !may('tags') || field.access.kind !== 'edit' ? (
        <FieldValueView definition={field.definition} value={codes ?? []} />
      ) : (
        <fieldset className="m-0 min-w-0 border-0 p-0" disabled={busy}>
          <FieldEditor
            definition={field.definition}
            value={codes ?? undefined}
            inputId={id}
            onChange={(next) =>
              onDraft((current) =>
                setValue(data, current, 'tags', (next as string[] | undefined) ?? null),
              )
            }
          />
        </fieldset>
      )}
      <Beside {...props} fieldKey="tags" />
    </section>
  )
}

// --- the folded lines -----------------------------------------------------------------------

export function Folded({
  fold,
  title,
  summary,
  open,
  onFold,
  children,
}: {
  fold: Fold
  title: string
  summary: string
  open: boolean
  onFold: (fold: Fold) => void
  children: ReactNode
}) {
  const id = useId()
  return (
    <div className="border-t" data-testid="panel-fold" data-fold={fold}>
      <button
        type="button"
        className="flex min-h-12 w-full items-center gap-3 py-2 text-left focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:outline-none"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => onFold(fold)}
      >
        <span className="text-sm font-semibold">{title}</span>
        <span className="min-w-0 flex-1 truncate text-right text-sm text-muted-foreground">
          {summary}
        </span>
        <ChevronDownIcon
          className={cn('size-4 shrink-0 transition-transform', open && 'rotate-180')}
          aria-hidden
        />
      </button>
      <div id={id} hidden={!open} className="grid min-w-0 gap-4 pt-1 pb-4">
        {children}
      </div>
    </div>
  )
}

function PortionAndAlcohol(props: Props & { open: boolean; onFold: (fold: Fold) => void }) {
  const { open, onFold, ...rest } = props
  const { data, draft, onDraft, readOnly, busy, errors } = rest
  const t = useTranslations('itemSheet.panel')
  const units = useTranslations('fields.units')
  const uiLanguage = useLocale()
  const id = useId()
  const may = useFieldMay()
  // Both are the item's text (`menu.item_text`).
  const fixed = readOnly || !may('portion')
  const portionField = fieldOf(data, 'portion')
  const abvField = fieldOf(data, 'abv')
  if (!portionField || !abvField) return null
  const comma = uiLanguage === 'bg'
  const portion = portionOf(data, draft, comma)
  const abv = abvOf(data, draft, comma)
  const summary =
    [portion.n && `${portion.n} ${units(portion.unit)}`, abv && `${abv}%`]
      .filter(Boolean)
      .join(', ') || t('notFilledIn')
  const set = (next: typeof portion) =>
    onDraft((current) => setValue(data, current, 'portion', next))
  return (
    <Folded
      fold="portion"
      title={t('portionAndAlcohol')}
      summary={summary}
      open={open}
      onFold={onFold}
    >
      <div
        className="grid min-w-0 gap-2"
        data-panel-field="portion"
        data-testid="field-row"
        data-field-key="portion"
      >
        <Head field={portionField} htmlFor={`${id}-portion`} label={t('portion')} />
        <div className="flex min-w-0 gap-2">
          <Input
            id={`${id}-portion`}
            inputMode="decimal"
            autoComplete="off"
            className={cn(touch, 'min-w-0 max-w-40')}
            value={portion.n}
            readOnly={fixed}
            disabled={busy}
            aria-invalid={errors.portion ? true : undefined}
            aria-describedby={errors.portion ? `${id}-portion-problem` : undefined}
            onChange={(event) => set({ ...portion, n: event.target.value })}
          />
          <Select
            value={portion.unit}
            disabled={fixed || busy}
            onValueChange={(unit) => set({ ...portion, unit: unit as MeasurementUnit })}
          >
            <SelectTrigger className="w-24 data-[size=default]:h-11" aria-label={t('unit')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {portionUnits(portionField).map((unit) => (
                <SelectItem key={unit} value={unit} className={touch}>
                  {units(unit)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Problem id={`${id}-portion-problem`}>{errors.portion}</Problem>
        <Beside {...rest} fieldKey="portion" />
      </div>
      <div
        className="grid min-w-0 gap-2"
        data-panel-field="abv"
        data-testid="field-row"
        data-field-key="abv"
      >
        <Head field={abvField} htmlFor={`${id}-abv`} label={t('alcohol')} />
        <Input
          id={`${id}-abv`}
          inputMode="decimal"
          autoComplete="off"
          className={cn(touch, 'max-w-40')}
          value={abv}
          readOnly={fixed}
          disabled={busy}
          aria-invalid={errors.abv ? true : undefined}
          aria-describedby={errors.abv ? `${id}-abv-problem` : undefined}
          onChange={(event) =>
            onDraft((current) => setValue(data, current, 'abv', event.target.value))
          }
        />
        <Problem id={`${id}-abv-problem`}>{errors.abv}</Problem>
        <Beside {...rest} fieldKey="abv" />
      </div>
    </Folded>
  )
}

/** An item's text under one of the venue's attributes, in the language the panel shows. */
function AttributeValue({
  attribute,
  field,
  ...props
}: Props & { attribute: SheetAttribute; field: SheetField }) {
  const { data, draft, onDraft, readOnly, busy, languages, language } = props
  const view = useTranslations('composer.tagsView')
  const words = useTranslations('composer.attributes')
  const format = useFormatter()
  const uiLanguage = useLocale()
  const id = useId()
  const may = useFieldMay()
  const { key, guestsSee, unnamedIn } = attribute
  const label = useFieldLabel(field.definition)
  const listed = (locales: readonly Locale[]) =>
    format.list(
      locales.map((locale) => languageName(locale, uiLanguage)),
      { type: 'conjunction' },
    )
  const unwritten = unwrittenIn(data, draft, attribute)
  const written = languages.some((locale) => shownText(data, draft, key, locale).trim() !== '')
  return (
    <div
      className="grid min-w-0 gap-2"
      data-panel-field={key}
      data-testid="attribute-value"
      data-field-key={key}
      data-locale={language}
    >
      <label htmlFor={id} className="min-w-0 text-sm font-semibold [overflow-wrap:anywhere]">
        {label}
        {languages.length > 1 ? (
          <span className="font-normal text-muted-foreground">
            {` (${languageName(language, uiLanguage)})`}
          </span>
        ) : null}
      </label>
      <Textarea
        id={id}
        rows={1}
        lang={language.split('_')[0]}
        className={touch}
        maxLength={MAX_ATTRIBUTE_VALUE_LENGTH}
        value={shownText(data, draft, key, language)}
        readOnly={readOnly || !may(key, language) || field.access.kind !== 'edit'}
        disabled={busy}
        aria-describedby={`${id}-said`}
        // One line of text, however long: guests read it beside its name.
        onChange={(event) =>
          onDraft((current) =>
            setText(data, current, key, language, event.target.value.replace(/\s*\n\s*/g, ' ')),
          )
        }
      />
      <div id={`${id}-said`} className="grid gap-2 text-xs empty:hidden">
        {guestsSee ? null : <p className="text-muted-foreground">{words('staffSee')}</p>}
        {unwritten.length > 0 ? (
          <TagGap>{view('notTranslated', { languages: listed(unwritten) })}</TagGap>
        ) : null}
        {written && unnamedIn.length > 0 ? (
          <TagGap>{words('notSeen', { languages: listed(unnamedIn) })}</TagGap>
        ) : null}
      </div>
    </div>
  )
}

/** The venue's attributes (#1447), open from the start: a text in one is changed in three taps. */
function Attributes(props: Props & { open: boolean; onFold: (fold: Fold) => void }) {
  const { open, onFold, ...rest } = props
  const { data, draft, language } = rest
  const t = useTranslations('itemSheet.panel')
  const words = useTranslations('composer.attributes')
  if (data.attributes.length === 0) return null
  const texts = data.attributes
    .map(({ key }) => shownText(data, draft, key, language).trim())
    .filter(Boolean)
  return (
    <Folded
      fold="attributes"
      title={words('title')}
      summary={texts.join(', ') || t('notFilledIn')}
      open={open}
      onFold={onFold}
    >
      {data.attributes.map((attribute) => {
        const field = fieldOf(data, attribute.key)
        return field ? (
          <AttributeValue key={attribute.key} {...rest} attribute={attribute} field={field} />
        ) : null
      })}
    </Folded>
  )
}

function Radios({
  legend,
  value,
  options,
  disabled,
  onChange,
}: {
  legend: string
  value: string
  options: readonly { value: string; title: string; detail?: string; testId: string }[]
  disabled: boolean
  onChange: (value: string) => void
}) {
  const name = useId()
  return (
    <fieldset className="grid min-w-0 gap-2 border-0 p-0" disabled={disabled}>
      <legend className="mb-2 text-sm font-medium">{legend}</legend>
      {options.map((option) => (
        <label
          key={option.value}
          className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border px-4 py-3 has-checked:border-primary has-checked:bg-accent has-disabled:cursor-not-allowed has-disabled:opacity-60"
        >
          <input
            type="radio"
            name={name}
            checked={value === option.value}
            onChange={() => onChange(option.value)}
            className="mt-1 accent-primary"
            data-testid={option.testId}
          />
          <span className="grid min-w-0 gap-0.5">
            <span className="break-words text-sm font-medium">{option.title}</span>
            {option.detail ? (
              <span className="break-words text-xs text-muted-foreground">{option.detail}</span>
            ) : null}
          </span>
        </label>
      ))}
    </fieldset>
  )
}

function OrderingAndPaying(props: Props & { open: boolean; onFold: (fold: Fold) => void }) {
  const { open, onFold, ...rest } = props
  const { data, draft, onDraft, readOnly, busy } = rest
  const t = useTranslations('itemSheet.panel')
  const modes = useTranslations('options.order_mode')
  const paymentModes = useTranslations('options.payment_mode')
  const owner = useTranslations('ownerSettings')
  const source = useTillLabel()
  const uiLanguage = useLocale()
  const may = useFieldMay()
  const orderField = fieldOf(data, 'order_mode')
  if (!orderField) return null
  const paymentField = fieldOf(data, 'payment_mode')
  const schedule = fieldOf(data, 'availability')
  const venueMode = data.payFirstDefault
  const mode = orderModeOf(data, draft)
  const payment = paymentChoiceOf(paymentModeOf(data, draft))
  const lower = (text: string) => text.toLocaleLowerCase(uiLanguage)
  const orderShort =
    mode === 'orderable'
      ? t('canBeOrderedShort')
      : mode === 'ask_waiter'
        ? t('askWaiterShort')
        : lower(modes('hidden'))
  const paid = payment ?? venueMode
  const summary =
    mode === 'orderable' && paymentField && paid
      ? `${orderShort}, ${t(paid === 'pay_first' ? 'upFrontShort' : 'onBillShort')}`
      : orderShort
  return (
    <Folded
      fold="ordering"
      title={t('orderingAndPaying')}
      summary={summary}
      open={open}
      onFold={onFold}
    >
      <div
        className="grid min-w-0 gap-2"
        data-panel-field="order_mode"
        data-testid="field-row"
        data-field-key="order_mode"
      >
        <Radios
          legend={t('howOrdered')}
          value={mode}
          disabled={readOnly || !may('order_mode') || busy || orderField.access.kind !== 'edit'}
          onChange={(next) => onDraft((current) => setValue(data, current, 'order_mode', next))}
          options={[
            { value: 'orderable', title: t('canBeOrdered'), testId: 'order-mode-orderable' },
            {
              value: 'ask_waiter',
              title: t('askWaiter'),
              detail: t('askWaiterHint'),
              testId: 'order-mode-ask_waiter',
            },
          ]}
        />
        <Beside {...rest} fieldKey="order_mode" />
      </div>
      {paymentField && venueMode ? (
        <div
          className="grid min-w-0 gap-2"
          data-panel-field="payment_mode"
          data-testid="field-row"
          data-field-key="payment_mode"
        >
          <Radios
            legend={t('howPaid')}
            value={payment ?? 'same'}
            disabled={
              readOnly || !may('payment_mode') || busy || paymentField.access.kind !== 'edit'
            }
            onChange={(next) =>
              onDraft((current) =>
                setValue(data, current, 'payment_mode', next === 'same' ? null : next),
              )
            }
            options={[
              {
                value: 'same',
                ...(venueMode === 'on_bill'
                  ? { title: t('sameAsVenue'), detail: t('nowOnBill') }
                  : { title: owner('pf_i_same', { mode: lower(paymentModes(venueMode)) }) }),
                testId: 'payment-mode-same',
              },
              {
                value: 'pay_first',
                title: t('upFront'),
                detail: t('upFrontHint'),
                testId: 'payment-mode-pay_first',
              },
              {
                value: 'on_bill',
                title: t('onBill'),
                detail: t('onBillHint'),
                testId: 'payment-mode-on_bill',
              },
            ]}
          />
          <Beside {...rest} fieldKey="payment_mode" />
        </div>
      ) : null}
      {schedule?.value != null ? (
        <div
          className="flex min-w-0 flex-wrap items-center gap-2 text-sm"
          data-testid="field-row"
          data-field-key="availability"
        >
          <span>{data.linkedToTill ? t('scheduleFrom', { source }) : null}</span>
          <FieldValueView definition={schedule.definition} value={schedule.value} />
        </div>
      ) : null}
    </Folded>
  )
}

function InternalNote(props: Props & { open: boolean; onFold: (fold: Fold) => void }) {
  const { open, onFold, ...rest } = props
  const { data, draft, onDraft, readOnly, busy } = rest
  const t = useTranslations('itemSheet.panel')
  const common = useTranslations('common')
  const id = useId()
  const may = useFieldMay()
  if (!fieldOf(data, 'internal_note')) return null
  const note = noteOf(data, draft)
  return (
    <Folded
      fold="note"
      title={t('internalNote')}
      summary={note.trim() || common('none')}
      open={open}
      onFold={onFold}
    >
      <div
        className="grid min-w-0 gap-2"
        data-panel-field="internal_note"
        data-testid="field-row"
        data-field-key="internal_note"
      >
        <Textarea
          rows={3}
          aria-label={t('internalNote')}
          aria-describedby={`${id}-hint`}
          value={note}
          readOnly={readOnly || !may('internal_note')}
          disabled={busy}
          onChange={(event) =>
            onDraft((current) => setValue(data, current, 'internal_note', event.target.value))
          }
        />
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {t('internalNoteHint')}
        </p>
        <Beside {...rest} fieldKey="internal_note" />
      </div>
    </Folded>
  )
}

export function ItemPanelFields({
  photo,
  folds,
  onFold,
  onLanguage,
  ...props
}: ItemPanelFieldsProps) {
  const t = useTranslations('itemSheet.panel')
  return (
    <div className="grid min-w-0 gap-6">
      <section className="grid min-w-0 gap-4" aria-labelledby="item-panel-guests">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <h2 id="item-panel-guests" className="text-base font-semibold">
            {t('whatGuestsSee')}
          </h2>
          <LanguageSwitch
            data={props.data}
            draft={props.draft}
            languages={props.languages}
            language={props.language}
            onLanguage={onLanguage}
          />
        </div>
        {photo}
        <TextField {...props} fieldKey="name" />
        <TextField {...props} fieldKey="description" />
        <Price {...props} />
      </section>
      <Chips {...props} fieldKey="allergens" />
      <Chips {...props} fieldKey="dietary" />
      <Tags {...props} />
      <div className="min-w-0 border-b">
        <PortionAndAlcohol {...props} open={folds.has('portion')} onFold={onFold} />
        <Attributes {...props} open={folds.has('attributes')} onFold={onFold} />
        <OrderingAndPaying {...props} open={folds.has('ordering')} onFold={onFold} />
        <InternalNote {...props} open={folds.has('note')} onFold={onFold} />
      </div>
    </div>
  )
}
