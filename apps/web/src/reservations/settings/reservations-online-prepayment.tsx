'use client'

// A booking's prepayment on Settings › Reservations › Online booking (#582; spec #322,
// Implementation Decisions 4; D136): the guest's card is held when he books, Confirm takes it and
// Decline lets it go.
//
//   - "Ask for a prepayment" and its amount are one reversible write, saved at once with Undo (the
//     previous values sent again). While the switch is off the typed amount is a draft that goes
//     with the switch; while it is on the amount saves on Enter or when the field is left (not when
//     it is left for the switch, whose write carries it: a save then would disable the switch under
//     the press). Escape puts the saved value back. An amount below the smallest the venue's
//     payment account takes is refused, naming that smallest.
//   - The club's own prepayment and refund wording (D136: a lawyer's text goes here), one field per
//     language, each saved when it is left.
//   - Without Paying set up the switch is not offered: one line, "Set up Paying first", leads there.
//   - "Take the prepayment off the bill when guests pay in the app" (D181, #682): off by default,
//     offered only while the prepayment is on, Paying is set up and a POS of the venue can take a
//     prepayment off a close; saved at once with Undo.
//
// The rows show only where the platform lets them (`prepaymentsAllowed`: off by default, always off
// in production). A role without `booking_settings.prepay` sees the values as text.
import { decimalToMinor, MoneyError, minorToDecimal, venuePath } from '@restro/core'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useEffect, useState } from 'react'

import { FieldError } from '@/components/ui/field-error'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import {
  saveOnlinePrepaymentAction,
  savePrepaymentOffBillAction,
} from '@/server/settings/reservations-actions'
import type { ReservationsView } from '@/server/settings/reservations-view'
import { useMoney } from '@/service/money'
import { SettingRow, SettingValue } from '@/service/settings-row'
import type { useSettingsRun } from '@/service/use-settings-run'

/** The languages the booking page is worded in, each with its own field. */
const LANGUAGES = ['bg', 'en'] as const
type Language = (typeof LANGUAGES)[number]

/** The two wordings, by the key the command takes. */
type WordingKey = 'prepaymentWording' | 'refundWording'

/** What the amount field says is wrong with it. */
type AmountProblem = 'bad' | 'below_minimum' | 'missing'

/** One language's wording field: kept as typed, saved when it is left. */
function WordingField({
  id,
  label,
  saved,
  disabled,
  onSave,
}: {
  id: string
  label: string
  saved: string
  disabled: boolean
  onSave: (text: string) => void
}) {
  const [text, setText] = useState(saved)
  useEffect(() => setText(saved), [saved])
  return (
    <div className="grid grid-cols-1 gap-1">
      <Label htmlFor={id} className="break-words font-normal text-muted-foreground">
        {label}
      </Label>
      <Textarea
        id={id}
        value={text}
        rows={3}
        maxLength={2000}
        disabled={disabled}
        data-testid={id}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => {
          if (text !== saved) onSave(text)
        }}
      />
    </div>
  )
}

export function OnlinePrepaymentRows({
  view,
  runner,
  enabled,
}: {
  view: ReservationsView
  runner: ReturnType<typeof useSettingsRun>
  /** The person may change it and the venue's settings row exists. */
  enabled: boolean
}) {
  const t = useTranslations('ownerSettings')
  const money = useMoney()
  const { pending, run } = runner
  const terms = view.prepayment
  const saved = view.settings.prepayment
  const [on, setOn] = useState(saved.on)
  useEffect(() => setOn(saved.on), [saved.on])
  const [offBill, setOffBill] = useState(saved.offBill)
  useEffect(() => setOffBill(saved.offBill), [saved.offBill])
  const savedText = saved.amountMinor === null ? '' : minorToDecimal(saved.amountMinor)
  const [amountText, setAmountText] = useState(savedText)
  const [problem, setProblem] = useState<AmountProblem | null>(null)
  useEffect(() => {
    setAmountText(savedText)
    setProblem(null)
  }, [savedText])

  if (!terms.allowed) return null

  const minimum = money(terms.minimumMinor, terms.currency)
  const amountWord = (minor: number) => money(minor, terms.currency)
  const words = (error: string): string | undefined => {
    if (error === 'below_minimum') return t('rs_prepay_min', { min: minimum })
    if (error === 'paying_not_set_up') return t('rs_prepay_paying_first')
    if (error === 'amount_missing') return t('rs_prepay_amount_missing')
    if (error === 'prepayment_not_on') return t('rs_off_bill_prepay_first')
    if (error === 'not_supported') return t('rs_off_bill_not_supported')
    return undefined
  }
  const previous = {
    prepayment: saved.on,
    ...(saved.amountMinor === null ? {} : { prepaymentMinor: saved.amountMinor }),
  }

  /** The typed amount in minor units (rule 8: through the money module), or its problem. */
  function typedMinor(): number | AmountProblem {
    const text = amountText.trim()
    if (text === '') return 'missing'
    let minor: number
    try {
      minor = decimalToMinor(text.replace(',', '.'))
    } catch (error) {
      if (!(error instanceof MoneyError)) throw error
      return 'bad'
    }
    if (minor < 1) return 'bad'
    if (minor < terms.minimumMinor) return 'below_minimum'
    return minor
  }

  function setSwitch(next: boolean) {
    const typed = typedMinor()
    if (next && typeof typed !== 'number') {
      setProblem(typed)
      return
    }
    // The amount it shows goes with the switch when it changed: one write.
    const amount =
      typeof typed === 'number' && amountText.trim() !== savedText ? { prepaymentMinor: typed } : {}
    setOn(next)
    setProblem(null)
    run(
      () =>
        saveOnlinePrepaymentAction({
          venueId: view.venueId,
          prepayment: next,
          ...(next && typeof typed === 'number' ? { prepaymentMinor: typed } : amount),
        }),
      {
        done: t(next ? 'rs_done_prepay_on' : 'rs_done_prepay_off'),
        words,
        onFail: () => setOn(saved.on),
        undo: () => saveOnlinePrepaymentAction({ venueId: view.venueId, ...previous }),
      },
    )
  }

  function setOffBillSwitch(next: boolean) {
    setOffBill(next)
    run(() => savePrepaymentOffBillAction({ venueId: view.venueId, on: next }), {
      done: t(next ? 'rs_done_off_bill_on' : 'rs_done_off_bill_off'),
      words,
      onFail: () => setOffBill(saved.offBill),
      undo: () => savePrepaymentOffBillAction({ venueId: view.venueId, on: saved.offBill }),
    })
  }

  function saveAmount() {
    if (amountText.trim() === savedText) {
      setProblem(null)
      return
    }
    const typed = typedMinor()
    if (typeof typed !== 'number') {
      setProblem(typed)
      return
    }
    setProblem(null)
    // Off, the amount is a draft: it is saved with the switch.
    if (!saved.on) return
    run(() => saveOnlinePrepaymentAction({ venueId: view.venueId, prepaymentMinor: typed }), {
      done: t('rs_done_prepay_amount', { amount: amountWord(typed) }),
      words,
      onFail: () => setAmountText(savedText),
      ...(saved.amountMinor === null
        ? {}
        : {
            undo: () =>
              saveOnlinePrepaymentAction({
                venueId: view.venueId,
                prepaymentMinor: saved.amountMinor ?? undefined,
              }),
          }),
    })
  }

  function saveWording(key: WordingKey, language: Language, text: string) {
    const before = (key === 'prepaymentWording' ? saved.wording : saved.refundWording)[language]
    run(
      () => saveOnlinePrepaymentAction({ venueId: view.venueId, [key]: { language, text: text } }),
      {
        done: t(key === 'prepaymentWording' ? 'rs_done_prepay_wording' : 'rs_done_refund_wording'),
        words,
        undo: () =>
          saveOnlinePrepaymentAction({
            venueId: view.venueId,
            [key]: { language, text: before ?? '' },
          }),
      },
    )
  }

  const problemText =
    problem === null
      ? null
      : problem === 'below_minimum'
        ? t('rs_prepay_min', { min: minimum })
        : problem === 'missing'
          ? t('rs_prepay_amount_missing')
          : t('rs_prepay_amount_bad')

  return (
    <div className="grid grid-cols-1" data-testid="rs-prepay">
      <h3 className="px-3 pt-3 text-sm font-medium">{t('rs_prepay_title')}</h3>
      <SettingRow label={t('rs_prepay')} htmlFor="rs-prepay-on" description={t('rs_prepay_d')}>
        {enabled && terms.payingOn ? (
          <Switch
            id="rs-prepay-on"
            checked={on}
            disabled={pending}
            onCheckedChange={setSwitch}
            aria-describedby="rs-prepay-on-description"
            data-testid="rs-prepay-on"
          />
        ) : (
          <SettingValue testId="rs-prepay-value">
            {saved.on ? t('rs_on') : t('rs_off')}
          </SettingValue>
        )}
      </SettingRow>
      {/* The filing line (#585, D175): a reminder only, with none of Restro's company details,
          and the venue's booking page link the filing names, where the page has an address. */}
      <p
        className="break-words px-3 pb-3 text-sm text-muted-foreground"
        data-testid="rs-prepay-filing"
      >
        {t('rs_prepay_filing')}
        {view.bookingAddress === null ? null : (
          <>
            {' '}
            {t('rs_prepay_filing_page')}{' '}
            <a
              href={view.bookingAddress}
              className="break-all underline underline-offset-2"
              data-testid="rs-prepay-filing-page"
            >
              {view.bookingAddress}
            </a>
          </>
        )}
      </p>
      {terms.payingOn ? null : (
        <p className="break-words px-3 pb-3 text-sm" data-testid="rs-prepay-paying">
          <Link
            href={venuePath(view.venueId, 'ordering-settings', { section: 'paying' })}
            className="tap-area underline underline-offset-2"
          >
            {t('rs_prepay_paying_first')}
          </Link>
        </p>
      )}
      <SettingRow
        label={t('rs_prepay_amount')}
        htmlFor="rs-prepay-amount"
        description={t('rs_prepay_min', { min: minimum })}
      >
        {enabled && terms.payingOn ? (
          <div className="grid grid-cols-1 gap-1">
            <div className="flex items-center gap-2">
              <Input
                id="rs-prepay-amount"
                inputMode="decimal"
                className="w-28 max-w-full"
                value={amountText}
                disabled={pending}
                aria-invalid={problem === null ? undefined : true}
                // What went wrong first, then the smallest amount the account takes (#997).
                aria-describedby={[
                  problem === null ? null : 'rs-prepay-amount-problem',
                  'rs-prepay-amount-description',
                ]
                  .filter((each) => each !== null)
                  .join(' ')}
                data-testid="rs-prepay-amount"
                onChange={(event) => {
                  setAmountText(event.target.value)
                  setProblem(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') saveAmount()
                  if (event.key === 'Escape') {
                    setAmountText(savedText)
                    setProblem(null)
                  }
                }}
                onBlur={(event) => {
                  // Left for the switch: its write carries the amount.
                  if (event.relatedTarget?.id === 'rs-prepay-on') return
                  saveAmount()
                }}
              />
              <span className="text-sm text-muted-foreground">{terms.currency}</span>
            </div>
            {/* The shared error line (#450): it takes its room once the press that left the field is over. */}
            <FieldError id="rs-prepay-amount-problem">{problemText}</FieldError>
          </div>
        ) : (
          <SettingValue testId="rs-prepay-amount-value">
            {saved.amountMinor === null
              ? t('rs_prepay_amount_unset')
              : amountWord(saved.amountMinor)}
          </SettingValue>
        )}
      </SettingRow>
      {terms.payingOn && saved.on && saved.offBillOffered ? (
        <SettingRow label={t('rs_off_bill')} htmlFor="rs-off-bill" description={t('rs_off_bill_d')}>
          {enabled ? (
            <Switch
              id="rs-off-bill"
              checked={offBill}
              disabled={pending}
              onCheckedChange={setOffBillSwitch}
              aria-describedby="rs-off-bill-description"
              data-testid="rs-off-bill"
            />
          ) : (
            <SettingValue testId="rs-off-bill-value">
              {saved.offBill ? t('rs_on') : t('rs_off')}
            </SettingValue>
          )}
        </SettingRow>
      ) : null}
      {(
        [
          ['prepaymentWording', 'rs_prepay_wording', saved.wording],
          ['refundWording', 'rs_refund_wording', saved.refundWording],
        ] as const
      ).map(([key, label, texts]) => (
        <div key={key} className="grid grid-cols-1 gap-2 p-3" data-testid={`rs-${key}`}>
          <p className="text-sm">{t(label)}</p>
          {enabled
            ? LANGUAGES.map((language) => (
                <WordingField
                  key={language}
                  id={`rs-${key}-${language}`}
                  label={t(`rs_lang_${language}`)}
                  saved={texts[language] ?? ''}
                  disabled={pending}
                  onSave={(text) => saveWording(key, language, text)}
                />
              ))
            : LANGUAGES.map((language) =>
                texts[language] === undefined ? null : (
                  <p
                    key={language}
                    className="whitespace-pre-line break-words text-sm text-muted-foreground"
                  >
                    {t(`rs_lang_${language}`)}: {texts[language]}
                  </p>
                ),
              )}
        </div>
      ))}
    </div>
  )
}
