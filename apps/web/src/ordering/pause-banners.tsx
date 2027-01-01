'use client'

// The state of the whole page (Patterns: "A state of the whole page", plan §3, §12 B): one banner
// per active pause, stacked at the top and not dismissible. Restro's own pause has a button for
// Restro's admin team only (nobody at the venue can lift it, D120, D122 §6); a staff pause has
// "Resume ordering": a manager's PIN on the shared tablet, one tap for a manager on their own
// session, no button for anyone else.
import type { PauseCause } from '@restro/core'
import { CirclePauseIcon, OctagonAlertIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { WRAPS } from '@/lib/wrapping'
import {
  liftOrderingAction,
  liftRestroPauseAction,
  pauseOrderingAction,
} from '@/server/tonight/actions'
import type { PauseBanner, TonightView } from '@/server/tonight/view'
import { PayingFlag } from '@/service/paying-flag'
import { offered, pinFor } from '@/service/tonight-asks'

import { useTonightRun, wroteSomething } from './run'

function StaffBanner({ banner, view }: { banner: PauseBanner; view: TonightView }) {
  const t = useTranslations('tonight')
  const { run, busy } = useTonightRun()
  const scope = banner.barName ?? t('p_all')
  const who = banner.restroTeam ? t('b_who_restro_team') : (banner.who ?? t('who_t'))
  // On a shared device the PIN decides; on a personal session the role does.
  const mayLift = offered(view, 'lift')
  return (
    <div
      role="status"
      className="flex flex-col gap-3 rounded-lg border bg-info/10 p-4 sm:flex-row sm:items-center"
      data-testid="pause-banner"
      data-kind="staff"
    >
      <CirclePauseIcon aria-hidden className="size-5 shrink-0 text-info" />
      <p className="min-w-0 flex-1 text-base [overflow-wrap:anywhere]">
        {t('b_staff', { scope, who, time: banner.at })}
      </p>
      {mayLift ? (
        <Button
          type="button"
          variant="outline"
          className={WRAPS}
          disabled={busy}
          onClick={() =>
            run({
              id: `lift:${banner.id}`,
              ...(view.device
                ? { pin: { level: pinFor('lift'), title: t('lift'), body: t('lift_b') } }
                : {}),
              act: (pin) => liftOrderingAction({ venueId: view.venueId, pauseId: banner.id, pin }),
              done: t('lift_toast'),
              // Undo pauses the same scope again (it only makes the menu more cautious).
              undo: (_, undo) =>
                pauseOrderingAction({ venueId: view.venueId, barId: banner.barId, undo }),
              undoWhen: wroteSomething,
            })
          }
        >
          {t('lift')}
        </Button>
      ) : null}
    </div>
  )
}

/** The banner's words for each cause (#921); a cause with none reads `b_restro_other`. */
const RESTRO_WORDS: Readonly<Record<PauseCause, string>> = {
  pos_unreachable: 'b_restro',
  unconfirmed_orders: 'b_restro_unconfirmed_orders',
  training_mode: 'b_restro_training_mode',
  fiscal_device: 'b_restro_fiscal_device',
  credentials: 'b_restro_credentials',
  no_rights: 'b_restro_no_rights',
  cash_desk_missing: 'b_restro_cash_desk_missing',
  period_closed: 'b_restro_period_closed',
  pos_answer_unreadable: 'b_restro_pos_answer_unreadable',
}

/**
 * Restro's own pause. Its button lifts it for Restro's admin team, with no Undo: only the worker's
 * breaker starts such a pause, and nothing puts it back as it was.
 */
function RestroBanner({ banner, view }: { banner: PauseBanner; view: TonightView }) {
  const t = useTranslations('tonight')
  const { run, busy } = useTonightRun()
  return (
    <div
      role="status"
      className="flex flex-col gap-3 rounded-lg border bg-info/10 p-4 sm:flex-row sm:items-center"
      data-testid="pause-banner"
      data-kind="restro"
    >
      <OctagonAlertIcon aria-hidden className="size-5 shrink-0 text-info" />
      <p className="min-w-0 flex-1 text-base [overflow-wrap:anywhere]">
        {t(banner.cause === null ? 'b_restro_other' : RESTRO_WORDS[banner.cause], {
          source: view.source,
        })}
      </p>
      {view.operator ? (
        <Button
          type="button"
          variant="outline"
          className={WRAPS}
          disabled={busy}
          onClick={() =>
            run({
              id: `lift:${banner.id}`,
              act: () => liftRestroPauseAction({ venueId: view.venueId, pauseId: banner.id }),
              done: t('lift_toast'),
            })
          }
        >
          {t('lift')}
        </Button>
      ) : null}
    </div>
  )
}

/** The banners at the top of Tonight. */
export function PauseBanners({ view }: { view: TonightView }) {
  if (view.banners.length === 0 && view.paying === null) return null
  return (
    <div className="space-y-2" data-testid="pause-banners">
      {view.banners.map((banner) =>
        banner.kind === 'restro' ? (
          <RestroBanner key={banner.id} banner={banner} view={view} />
        ) : (
          <StaffBanner key={banner.id} banner={banner} view={view} />
        ),
      )}
      {view.paying === null ? null : (
        <PayingFlag
          venueId={view.venueId}
          source={view.source}
          provider={view.provider}
          {...view.paying}
        />
      )}
    </div>
  )
}
