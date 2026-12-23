'use client'

// The lines every owner-settings section shares (#87, plans' States tables): the section could not
// be read (it asks again by itself) and a role that may read but not change.
import { useTranslations } from 'next-intl'

import { Alert, AlertDescription } from '@/components/ui/alert'
import { useTimedRefresh } from '@/hooks/use-timed-refresh'

/** How long a section that failed to load waits before it asks again. */
const RETRY_MS = 10_000

/** "Couldn't load the …. Check the connection; it tries again by itself." */
export function SectionFailed({ what }: { what: 'settings' | 'staff' | 'alerts' }) {
  const t = useTranslations('ownerSettings')
  // Offline it does not ask (the page would be replaced by the browser's own); the line already says
  // to check the connection.
  useTimedRefresh({ every: RETRY_MS, quiet: true })
  return (
    <Alert variant="destructive" role="alert" data-testid={`settings-failed-${what}`}>
      <AlertDescription>
        {t(what === 'staff' ? 'sf_fail' : what === 'alerts' ? 'al_fail' : 'st_fail')}
      </AlertDescription>
    </Alert>
  )
}

/** One line at the top of a section a role may read but not change (never disabled controls). */
export function ReadOnlyLine() {
  const t = useTranslations('ownerSettings')
  return (
    <p className="text-sm text-muted-foreground" data-testid="settings-readonly">
      {t('st_readonly')}
    </p>
  )
}
