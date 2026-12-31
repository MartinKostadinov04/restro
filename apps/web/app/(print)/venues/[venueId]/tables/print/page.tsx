// /venues/<id>/tables/print: the print sheet of a venue's table codes (briefs S3-07, S5). A page of its
// own, outside the admin frame (no sidebar), so what the browser prints is only the cards. It is
// behind the sign-in like the rest of the admin: the proxy sends a visitor without a session to
// /login, and this page checks the session and the venue itself. Read-only: the codes are revealed
// only for an owner or admin; anyone else is told so (S25).
import { venuePath } from '@restro/core'
import { ArrowLeftIcon } from 'lucide-react'
import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { getTranslations } from 'next-intl/server'
import { TeamBar } from '@/components/admin/team-bar'
import { getAssetStore } from '@/server/assets'
import { getPool } from '@/server/db'
import { loadVenueLogo } from '@/server/design/service'
import { defaultQrBaseUrl } from '@/server/env'
import { revealConfig, revealFor } from '@/server/reveal'
import { canManageIntegration } from '@/server/roles'
import { requireTenant } from '@/server/session'
import { tablesReadsOf } from '@/server/tables/access'
import { loadTablesView } from '@/server/tables/service'
import { venuePageGuard } from '@/server/venue-page-guard'
import { getVenue } from '@/server/venues'
import { PrintButton } from '@/tables/print-button'
import { CARDS_PER_SHEET, chunkCards, PRINT_CSS, PrintSheets } from '@/tables/print-sheet'

/**
 * The tab's title names what the sheet holds, so "Save as PDF" offers a file named after it
 * ("QR codes · <venue> · Restro") instead of "Restro" (screen review 11-18, R4).
 */
export async function generateMetadata({
  params,
}: PageProps<'/venues/[venueId]/tables/print'>): Promise<Metadata> {
  const { organization } = await requireTenant()
  const venue = await getVenue(organization.id, (await params).venueId)
  const robots = { index: false, follow: false }
  if (!venue) return { robots }
  const t = await getTranslations('tables.print')
  return { title: t('documentTitle', { venue: venue.name }), robots }
}

export default async function PrintTablesPage({
  params,
}: PageProps<'/venues/[venueId]/tables/print'>) {
  // Another tenant's venue and a made-up id are a 404; a shared tablet works Tonight, as the codes
  // need the person's own sign-in (RR-84), as on the design page.
  const { organization, user, sessionId, venue } = await venuePageGuard(
    (await params).venueId,
    'tables-print',
  )
  const { restroTeam } = await requireTenant()

  const t = await getTranslations('tables')
  // The sheet prints the codes the worker reveals for the signed-in owner or admin (#70),
  // or for Restro's team, and writes in the Log who asked (D211).
  const actor = { userId: user.id, sessionId, operator: restroTeam }
  const { see, codes } = await tablesReadsOf({
    tenantId: organization.id,
    venueId: venue.id,
    userId: user.id,
    sessionId,
  })
  if (see === null) notFound()
  const view = await loadTablesView(
    {
      pool: getPool(),
      tenantId: organization.id,
      see,
      venue,
      canManage: canManageIntegration(organization.role),
      actor,
    },
    defaultQrBaseUrl(),
    undefined,
    revealFor(revealConfig(), { codes, actor }),
  )
  const logo = await loadVenueLogo(getPool(), organization.id, venue, getAssetStore)

  // By area, in the areas' and the tables' order; a hidden area or table is left out (D95).
  const cards = view.halls
    .filter((hall) => hall.isPublic)
    .flatMap((hall) =>
      hall.tables
        .filter((row) => row.isPublic)
        .flatMap((row) =>
          row.qrSvg !== null && row.address !== null && row.shownAs !== null
            ? [
                {
                  id: row.id,
                  label: row.shownAs,
                  area: hall.name,
                  address: row.address,
                  qrSvg: row.qrSvg,
                },
              ]
            : [],
        ),
    )

  return (
    <div className="pc-root" data-testid="print-page">
      <style>{PRINT_CSS}</style>
      {restroTeam ? <TeamBar organization={organization.name} /> : null}
      <header className="pc-toolbar">
        <div style={{ maxWidth: '110mm' }}>
          <h1 style={{ margin: 0, fontSize: '1.125rem', fontWeight: 600 }}>
            {t('print.title', { venue: venue.name })}
          </h1>
          {/* Only an owner or admin has a sheet and the Print button the intro speaks of (S25). */}
          {view.canManage ? (
            <p style={{ margin: '4px 0 0', fontSize: '0.8125rem', color: '#52525b' }}>
              {t('print.intro')}
            </p>
          ) : null}
          {cards.length > 0 ? (
            <p
              style={{ margin: '4px 0 0', fontSize: '0.8125rem', color: '#52525b' }}
              data-testid="print-pages"
            >
              {t('print.pages', {
                cards: cards.length,
                pages: chunkCards(cards, CARDS_PER_SHEET).length,
              })}
            </p>
          ) : null}
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <Link
            href={venuePath(venue.id, 'tables')}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              fontSize: '0.875rem',
            }}
          >
            <ArrowLeftIcon size={16} aria-hidden />
            {t('print.back')}
          </Link>
          {cards.length > 0 ? <PrintButton /> : null}
        </div>
      </header>
      {cards.length > 0 ? (
        <PrintSheets venueName={venue.name} logoUrl={logo?.url ?? null} cards={cards} />
      ) : !view.canManage ? (
        // Only owners and admins are given the codes (#70; S25): say so, not "try again".
        <p style={{ padding: '16px', textAlign: 'center' }} data-testid="print-codes-hidden">
          {t('codesOwnersOnly')}
        </p>
      ) : (
        // Codes exist but the worker gave none: say that, not "create the codes first" (#441).
        <p
          style={{ padding: '16px', textAlign: 'center' }}
          data-testid={view.coded > 0 ? 'print-unavailable' : 'print-empty'}
        >
          {view.coded > 0 ? t('codesUnavailable') : t('print.empty')}
        </p>
      )}
    </div>
  )
}
