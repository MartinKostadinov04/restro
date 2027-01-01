// The warnings that need action, under the venue header on every tab (D97), a server component:
// a publish V11 held (approve or reject, one banner per menu that has one), the pause after a
// return to an older version ("Resume"), and the address switched off (D86: "publish to put it
// back"). Only what applies is shown (D96); while the files of a return are written it says so.
// It reads the page's one publish state
// (`venuePublishState`: the held rows, the pause and the address check), which the Publish bar
// shares; its buttons press through the header's publisher.
import { getTranslations } from 'next-intl/server'

import { publishKeysToShow, publishStateToShow } from '@/server/publish/access'
import { venuePublishState } from '@/server/publish/summary'
import { publishBlock, targetOf } from '@/server/publish/view'

import { AddressOffBanner } from './address-off-banner'
import { HeldBanner } from './held-banner'
import { PausedBanner } from './paused-banner'

export async function VenueWarnings({ venueId }: { venueId: string }) {
  const proof = await publishStateToShow(venueId)
  if (proof === null) return null
  const [state, keys] = await Promise.all([venuePublishState(proof), publishKeysToShow(venueId)])
  const canPublish = keys.includes('publish.now')
  const several = state.menus.length > 1
  const held = state.menus.flatMap((menu) =>
    menu.held === null ? [] : [{ menu, held: menu.held }],
  )
  // Files being written after a return to an earlier version (no person's publish waiting).
  const files =
    state.menus.some((menu) => menu.busy === 'files') &&
    !state.menus.some((menu) => menu.busy === 'publish')
  if (held.length === 0 && !state.paused && state.addressServed && !files) return null
  const t = await getTranslations('publish')
  return (
    <div className="grid gap-3" data-testid="venue-warnings">
      {files ? (
        <p role="status" className="text-sm text-muted-foreground" data-testid="publish-files">
          {t('updatingFiles')}
        </p>
      ) : null}
      {held.map(({ menu, held: hold }) => (
        <HeldBanner
          key={hold.snapshotId}
          held={hold}
          menuId={menu.menuId}
          menu={several ? menu.name : null}
          canDecide={keys.includes('publish.held')}
          canPublish={canPublish}
          canPublishNow={
            publishBlock(
              targetOf(menu, {
                canPublish,
                paused: state.paused,
                addressServed: state.addressServed,
              }),
              false,
            ) === null
          }
        />
      ))}
      {state.paused ? (
        <PausedBanner venueId={venueId} canResume={keys.includes('publish.auto')} />
      ) : null}
      {state.addressServed ? null : <AddressOffBanner />}
    </div>
  )
}
