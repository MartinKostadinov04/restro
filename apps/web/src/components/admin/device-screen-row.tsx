'use client'

// A shared device's row of screens (D122 §7, D161): Tonight, Reservations where the device's
// account works them (D141, #326), and the song requests where it holds `songs.queue` (#717).
// Each is a page of its own (`/venues/<id>/<screen>`, #460): a tap shows the chosen tab at once
// while its page comes, and the page draws the screen.
import { type VenueModules, type VenueScreen, venuePath } from '@restro/core'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { type ReactNode, useOptimistic, useTransition } from 'react'
import {
  type DeviceTabValue,
  NO_WORKSPACE_RIGHTS,
  screenOfDeviceTab,
  sharedDeviceTabsOf,
  type WorkspaceRights,
} from './workspace-tab-defs'
import { UrlTabs } from './workspace-tabs'

export function DeviceScreenRow({
  venueId,
  current,
  rights = NO_WORKSPACE_RIGHTS,
  modules,
  children,
}: {
  venueId: string
  /** The screen the page draws (the guard has sent a device anywhere else to Tonight). */
  current: VenueScreen
  /** What the device's account holds: Reservations shows only with its key (#326). */
  rights?: WorkspaceRights
  /** The venue's modules (D155): an off module's tab is not there. */
  modules: Pick<VenueModules, 'ordering' | 'reservations' | 'song_requests'>
  /** The open screen. */
  children: ReactNode
}) {
  const t = useTranslations('workspace')
  const router = useRouter()
  const [, startTransition] = useTransition()
  const defs = sharedDeviceTabsOf(rights, modules)
  const open: DeviceTabValue =
    defs.find((tab) => screenOfDeviceTab(tab.value) === current)?.value ??
    defs[0]?.value ??
    'tonight'
  const [shown, show] = useOptimistic<DeviceTabValue>(open)

  // The tabs activate on a click or Enter only (`activationMode="manual"`): one choice, one page.
  function select(value: string) {
    const tab = defs.find((one) => one.value === value)
    if (tab === undefined || tab.value === shown) return
    startTransition(() => {
      show(tab.value)
      router.push(venuePath(venueId, screenOfDeviceTab(tab.value)), { scroll: false })
    })
  }

  return (
    <UrlTabs
      defs={defs}
      current={shown}
      select={select}
      contents={{ [open]: children }}
      label={t('switchTab')}
    />
  )
}
