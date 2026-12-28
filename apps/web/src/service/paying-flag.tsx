'use client'

// The flag at the top of every staff panel while card payments in the app are stopped (#115, #1290;
// paying plan Q5). Shown to everyone, so whoever serves takes the payment at the till, and not
// dismissible. "Reconnect" only where connecting again helps (`reconnectHelps`) and for the person
// who may connect payments; anyone else reads who does (`pb_who`).
import { venuePath } from '@restro/core'
import { CreditCardIcon } from 'lucide-react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'

import { Button } from '@/components/ui/button'
import { WRAPS } from '@/lib/wrapping'
import type { PayingFlagView } from '@/server/paying-flag'

import { reconnectHelps } from './payment-state-words'

/** What the Paying setup still misses, for the end of `pb_setup` (RR-O1): one `tonight` key each. */
const SETUP_WORDS = {
  cardPayments: 'pb_s_card',
  cardTypeInTill: 'pb_s_till',
  paymentTables: 'pb_s_tables',
  receiptEmailsOff: 'pb_s_emails',
  legalDetails: 'pb_s_details',
} as const

/** The words of each reason card payments are stopped; an unfinished setup names what is missing. */
const STOPPED_WORDS = {
  paused: 'pb_paused',
  lost: 'pb_lost',
  restricted: 'pb_restricted',
  refused: 'pb_refused',
  closed: 'pb_closed',
  restro_key: 'pb_restro_key',
} as const

export function PayingFlag({
  venueId,
  source,
  provider,
  state,
  canReconnect,
  missing,
}: Omit<PayingFlagView, 'state'> & {
  venueId: string
  /** `setup` is Tonight's alone: paying is not on yet, told to whoever finishes the setup. */
  state: PayingFlagView['state'] | 'setup'
  missing?: keyof typeof SETUP_WORDS
}) {
  const t = useTranslations('tonight')
  const words = {
    source: source ?? t('source_none'),
    provider: provider ?? t('pb_provider_none'),
  }
  const text =
    state === 'setup'
      ? t('pb_setup', { what: t(SETUP_WORDS[missing ?? 'cardPayments'], words) })
      : t(STOPPED_WORDS[state], words)
  const reconnect = state === 'setup' || reconnectHelps(state)
  return (
    <div
      role="status"
      className="flex flex-col gap-3 rounded-lg border bg-info/10 p-4 sm:flex-row sm:items-center"
      data-testid="pause-banner"
      data-kind="paying"
      data-state={state}
    >
      <CreditCardIcon aria-hidden className="size-5 shrink-0 text-info" />
      <div className="min-w-0 flex-1 space-y-1">
        <p className="text-base [overflow-wrap:anywhere]">{text}</p>
        {reconnect && !canReconnect ? (
          <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{t('pb_who')}</p>
        ) : null}
      </div>
      {reconnect && canReconnect ? (
        <Button asChild variant="outline" className={WRAPS}>
          <Link href={venuePath(venueId, 'ordering-settings', { section: 'paying' })}>
            {t(state === 'setup' ? 'pb_finish' : 'pb_reconnect')}
          </Link>
        </Button>
      ) : null}
    </div>
  )
}
