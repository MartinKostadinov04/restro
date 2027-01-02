'use client'

// The sentence for a write that did not work: `tonight.errors.<code>`, else the general one that
// names the fix (copy-rules: an error says what to do next). Two payment refusals carry what
// happened beside their code: someone answered first (their answer is named, `m_err_answered`) and
// the payment moved on (`m_err_moved`).
import { useTranslations } from 'next-intl'
import { useCallback } from 'react'

import { PAYMENT_ANSWER_WORDS } from './payment-state-words'

/** What a person recorded of a refund nobody knew the end of (#1290), as its button says it. */
const REFUND_ANSWER_WORDS: Readonly<Record<string, string | undefined>> = {
  refunded: 'ru_yes',
  not_refunded: 'ru_no',
}

/**
 * The question left the screen before the answer (#1290): the provider's word or a receipt came. That
 * word can be that it still holds the refund (`refund_held`, #1398).
 */
const REFUND_MOVED: ReadonlySet<string> = new Set([
  'receipt_known',
  'refund_failed',
  'refund_held',
  'refund_not_asked',
  'refund_settled',
])

export function useFailureText(source?: string) {
  const t = useTranslations('tonight')
  return useCallback(
    (error: string, retryAfterSeconds?: number, details?: Readonly<Record<string, unknown>>) => {
      const key = `errors.${error}`
      if (error === 'device_waiting') return t(key, { seconds: retryAfterSeconds ?? 60 })
      if (error === 'payment_answered') {
        const code = details?.answer
        const word = typeof code === 'string' ? PAYMENT_ANSWER_WORDS[code] : undefined
        // An answer's words may name the POS (`lg_pay_close_on_till`): the venue's, or "the POS".
        const pos = source === undefined || source === '' ? t('source_none') : source
        return word === undefined
          ? t('errors.failed')
          : t('m_err_answered', { answer: t(word, { source: pos }) })
      }
      if (error === 'payment_not_unconfirmed') return t('m_err_moved')
      // The storno was answered first (#222): the second answer is refused, in the same words.
      if (error === 'storno_answered') return t('m_err_answered', { answer: t('st_ok') })
      // So are a second answer about a refund nobody knew the end of and about its receipt (#1290).
      if (error === 'refund_answered') {
        const word = REFUND_ANSWER_WORDS[String(details?.answer)]
        return word === undefined ? t('errors.failed') : t('m_err_answered', { answer: t(word) })
      }
      if (error === 'no_receipt_answered') return t('m_err_answered', { answer: t('nr_ok') })
      if (REFUND_MOVED.has(error)) return t('m_err_moved')
      return t.has(key) ? t(key) : t('errors.failed')
    },
    [t, source],
  )
}
