'use client'

// "Online booking" on Settings › Reservations (#577): one switch that opens the venue's booking page
// to guests. It saves at once with Undo (the previous value sent again),
// like the rules above it. Without `booking_settings.online` one sees the value as text; the
// switch waits for the hold time like the other rules (the command needs the settings row).
// Under it, what guests may do and whether bookings confirm themselves (#580, `OnlineGuestsRows`),
// the booking's prepayment where the platform allows one (#582, `OnlinePrepaymentRows`), the club's
// own websites that may show the page in a frame (#609, `WebsitesBlock`), then the page's address
// and embed code (#581, `EmbedBlock`), which says which of those sites may show it.
import { useTranslations } from 'next-intl'
import { useEffect, useState } from 'react'

import { Switch } from '@/components/ui/switch'
import { saveOnlineBookingAction } from '@/server/settings/reservations-actions'
import type { ReservationsView } from '@/server/settings/reservations-view'
import { SettingRow, SettingValue } from '@/service/settings-row'
import type { useSettingsRun } from '@/service/use-settings-run'
import { EmbedBlock } from './reservations-embed'
import { OnlineGuestsRows } from './reservations-online-guests'
import { OnlinePrepaymentRows } from './reservations-online-prepayment'
import { WebsitesBlock } from './reservations-websites'

export function OnlineBookingCard({
  view,
  runner,
}: {
  view: ReservationsView
  runner: ReturnType<typeof useSettingsRun>
}) {
  const t = useTranslations('ownerSettings')
  const { pending, run } = runner
  const saved = view.settings.bookingPage
  // A change needs its permission and the venue's settings row.
  const enabled = view.may.online && view.settings.saved
  const prepayEnabled = view.may.prepay && view.settings.saved
  // The choice shows at once; it follows the saved value and returns to it if a save fails.
  const [shown, setShown] = useState(saved)
  useEffect(() => setShown(saved), [saved])

  function setBooking(next: boolean) {
    setShown(next)
    run(() => saveOnlineBookingAction({ venueId: view.venueId, bookingPage: next }), {
      done: t(next ? 'rs_done_booking_on' : 'rs_done_booking_off'),
      onFail: () => setShown(saved),
      undo: () => saveOnlineBookingAction({ venueId: view.venueId, bookingPage: saved }),
    })
  }

  return (
    // One group whose switch row names it: a heading above would say "Online booking" twice.
    <section className="grid grid-cols-1" data-testid="rs-booking-card">
      <div className="grid grid-cols-1 divide-y rounded-lg border bg-card">
        <SettingRow label={t('rs_booking')} htmlFor="rs-booking" description={t('rs_booking_d')}>
          {enabled ? (
            <Switch
              id="rs-booking"
              checked={shown}
              disabled={pending}
              onCheckedChange={setBooking}
              aria-describedby="rs-booking-description"
              data-testid="rs-booking"
            />
          ) : (
            <SettingValue testId="rs-booking-value">
              {saved ? t('rs_on') : t('rs_off')}
            </SettingValue>
          )}
        </SettingRow>
        <OnlineGuestsRows view={view} runner={runner} enabled={enabled} />
        {/* A booking's prepayment (#582): shown only where the platform allows it. */}
        <OnlinePrepaymentRows view={view} runner={runner} enabled={prepayEnabled} />
        <WebsitesBlock view={view} runner={runner} enabled={enabled} />
        {view.bookingAddress === null ? null : (
          <EmbedBlock address={view.bookingAddress} on={shown} websites={view.settings.websites} />
        )}
      </div>
    </section>
  )
}
