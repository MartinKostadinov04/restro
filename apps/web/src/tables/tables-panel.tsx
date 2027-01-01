'use client'

// The Table manager (briefs S3-07, S5; D94, D95, D194): at a venue made by hand, the venue's areas
// as sections, each with its tables as a grid of cards, the menu each area and table shows, and
// the card that says where the codes lead; at a venue a POS serves, the tables the POS lists,
// grouped by bar, each with a tag (table-manager.tsx). An index of the areas at the top jumps to each (screen review 11-18, S14). Every
// control asks for its own permission (D212): somebody who holds none of them reads the tables and
// menus, without codes (S25). On a venue with a till the areas and tables are the
// till's (renamed, reordered and hidden here); on a venue made by hand the owner makes them. The
// data comes from the server component (tables-tab.tsx); every change is a server action that
// refreshes it. The codes themselves come from the worker once the page is up (use-revealed-codes).
// Where a connector takes payments, a banner at the top says, per bar, that it has no payment
// table yet; it stays while that holds (#215).
import { venuePath } from '@restro/core'
import { LandmarkIcon, PrinterIcon, QrCodeIcon, TableIcon } from 'lucide-react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useEffect, useTransition } from 'react'
import { toast } from 'sonner'

import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import { TillLabelProvider } from '@/fields/till-label'
import { canOf } from '@/lib/held'
import { createAllCodesAction } from '@/server/tables/actions'
import { type TablesKey, type TablesView, withRevealed } from '@/server/tables/view'
import { PayingFlag } from '@/service/paying-flag'
import { useSignInAgain } from '@/service/use-settings-run'

import { AddAreaDialog } from './add-area-dialog'
import { AreaSection, areaAnchor } from './area-section'
import { QrAddressCard } from './qr-address-card'
import { TableManager } from './table-manager'
import { useFailureText } from './use-failure-text'
import { useRevealedCodes } from './use-revealed-codes'

/** Whether a permission changes something on this tab, at a venue a POS serves or one made by hand. */
function changesTables(key: TablesKey, tagged: boolean): boolean {
  switch (key) {
    case 'codes.see':
    case 'account.connect':
      return false
    case 'tables.pos_tables':
      return tagged
    // The POS's own areas and tables are never deleted here, and a tag makes the code.
    case 'tables.area_delete':
    case 'tables.table_delete':
    case 'codes.create':
      return !tagged
    default:
      return true
  }
}

export function TablesPanel({ view }: { view: TablesView }) {
  return (
    <TillLabelProvider label={view.sourceLabel}>
      <Panel view={view} />
    </TillLabelProvider>
  )
}

/** The bars that still have no payment table, one line each, until none is left (not dismissible). */
export function PaymentTablesBanner({
  missing,
}: {
  missing: readonly { readonly name: string | null }[]
}) {
  const t = useTranslations('ownerSettings')
  const tt = useTranslations('tables')
  if (missing.length === 0) return null
  return (
    <Alert
      role="status"
      className="border-warning/40 [&>svg]:text-warning"
      data-testid="payment-tables-banner"
    >
      <LandmarkIcon aria-hidden />
      <AlertDescription className="grid gap-1 break-words text-foreground">
        {missing.map((queue) => (
          <p key={queue.name ?? ''} data-testid="payment-tables-missing">
            {t('pt_ready', { bar: queue.name ?? tt('manager.noBar') })}
          </p>
        ))}
      </AlertDescription>
    </Alert>
  )
}

/**
 * The tables "Create the missing codes" would give a code: shown, in a shown area, not a payment
 * table, and without one yet (as core's `issueAllTableTokens` picks them).
 */
export function missingCodes(view: TablesView): number {
  return view.halls
    .filter((hall) => hall.isPublic)
    .flatMap((hall) => hall.tables)
    .filter((row) => row.isPublic && !row.isPaymentTable && !row.hasCode).length
}

/**
 * The areas as jump links at the top, each with its table count (S14): one tap to an area. The
 * count is what the summary counts (no payment table), so the areas add up to it; the link's name
 * reads "Terrace, 5 tables", not the two spans run together. An area with no table guests sit
 * at (one that holds only payment tables, or none yet) is left out: its section stays below. With
 * fewer than two areas to jump to there is no index.
 */
function AreaIndex({ halls }: { halls: TablesView['halls'] }) {
  const t = useTranslations('tables')
  const entries = halls
    .map((hall) => ({ hall, count: hall.tables.filter((row) => !row.isPaymentTable).length }))
    .filter((entry) => entry.count > 0)
  if (entries.length < 2) return null
  return (
    <nav aria-label={t('index.label')} data-testid="area-index">
      <ul className="flex flex-wrap gap-2">
        {entries.map(({ hall, count }) => {
          return (
            <li key={hall.id} className="min-w-0 max-w-full">
              <Button
                asChild
                variant="outline"
                size="sm"
                className="h-auto min-h-8 max-w-full py-1.5 text-left whitespace-normal phone:h-auto phone:min-h-11"
              >
                <a
                  href={`#${areaAnchor(hall.id)}`}
                  aria-label={t('index.jump', { name: hall.name, count })}
                  data-testid="area-jump"
                >
                  <span className="[overflow-wrap:anywhere]">{hall.name}</span>
                  <span className="text-muted-foreground">{count}</span>
                </a>
              </Button>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}

function Panel({ view: given }: { view: TablesView }) {
  const t = useTranslations('tables')
  const failureText = useFailureText()
  const [pending, startTransition] = useTransition()
  const again = useSignInAgain()
  const { revealed, failed, retry } = useRevealedCodes(given)
  const view = withRevealed(given, revealed)
  // A wait that ends without a single code says so (#441); once one code is drawn, there is none.
  const codesUnavailable = failed && view.coded > 0 && view.sample === null

  // The failure is said once, as the error toast that stays, and goes when the codes come (#1037).
  useEffect(() => {
    if (!codesUnavailable) return
    const id = toast.error(t('codesUnavailable'), {
      id: 'codes-unavailable',
      duration: Number.POSITIVE_INFINITY,
      closeButton: true,
    })
    return () => {
      toast.dismiss(id)
    }
  }, [codesUnavailable, t])

  // Card payments are stopped (#1290): first on the tab, whatever it lists.
  const flag = view.flag === undefined ? null : <PayingFlag venueId={view.venueId} {...view.flag} />

  if (view.fromTill && view.total === 0) {
    return (
      <div className="space-y-8">
        {flag}
        <Empty className="min-h-72" data-testid="tables-empty">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <TableIcon aria-hidden />
            </EmptyMedia>
            <EmptyTitle>{t('empty.title')}</EmptyTitle>
            <EmptyDescription>
              {t('empty.description', { source: view.sourceLabel })}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button asChild variant="outline">
              <Link href={venuePath(view.venueId, 'settings', {}, 'menu-source')}>
                {t('empty.action')}
              </Link>
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    )
  }

  function createAll() {
    startTransition(async () => {
      const result = await createAllCodesAction({ venueId: view.venueId })
      if (!result.ok) {
        if (result.error === 'sign_in_again') {
          again.ask(createAll)
          return
        }
        toast.error(failureText(result))
        return
      }
      if ((result.issued ?? 0) > 0) toast.success(t('created', { count: result.issued ?? 0 }))
      else toast.message(t('createdNone'))
      if ((result.skippedNoLabel ?? 0) > 0) {
        toast.warning(t('skipped', { count: result.skippedNoLabel ?? 0 }))
      }
      if (!result.queued) toast.warning(t('queuedLate'))
    })
  }

  const areas = view.halls.map((hall) => ({
    id: hall.id,
    name: hall.name,
    tableCount: hall.tables.length,
  }))
  const live = view.menus.find((menu) => menu.live)
  const can = canOf(view.held)
  // At a POS venue the tag gives a table its code, so "Create the missing codes" is not offered.
  const tagged = view.tags !== null
  const canChange = view.held.some((key) => changesTables(key, tagged))
  const canAddAreas = can('tables.area_edit') && !view.fromTill
  // Codes are drawn only for somebody who may see them (#70): everyone else gets no code, no print
  // sheet and no address card, and one line that says so (S25).
  const seesCodes = can('codes.see')
  const missing = tagged || !can('codes.create') ? 0 : missingCodes(view)
  // One primary action: the missing codes while there are any, else the print sheet (R1).
  const printPrimary = seesCodes && missing === 0

  return (
    <div className="space-y-8" data-testid="tables-tab">
      {again.dialog}
      {flag}
      {view.paying === null ? null : <PaymentTablesBanner missing={view.paying.missing} />}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-2xl">
          <h2 className="text-lg font-medium">{t('title')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {tagged ? t('manager.introTill', { source: view.sourceLabel }) : t('intro')}
          </p>
          {live === undefined ? (
            <p className="mt-2 text-sm text-muted-foreground" data-testid="venue-menu">
              {t('venueMenuNone')}
            </p>
          ) : null}
          <p className="mt-2 text-sm font-medium" data-testid="tables-summary">
            {t('summary', { total: view.guestTotal, coded: view.coded })}
          </p>
          {canChange ? null : (
            <p className="mt-2 text-sm text-muted-foreground" data-testid="tables-read-only">
              {t('readOnly')}
            </p>
          )}
          {seesCodes ? null : (
            <p className="mt-2 text-sm text-muted-foreground" data-testid="tables-codes-hidden">
              {t('codesOwnersOnly')}
            </p>
          )}
        </div>
        {missing > 0 || (seesCodes && view.coded > 0) ? (
          <div className="flex flex-wrap items-center gap-2">
            {missing > 0 ? (
              <Button type="button" disabled={pending} onClick={createAll} data-testid="create-all">
                <QrCodeIcon aria-hidden />
                {pending ? t('createAllWorking') : t('createMissing', { count: missing })}
              </Button>
            ) : null}
            {/* No sheet to print before a code exists, so no button either (R2). */}
            {seesCodes && view.coded > 0 ? (
              <Button asChild variant={printPrimary ? 'default' : 'outline'}>
                <a
                  href={venuePath(view.venueId, 'tables-print')}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="print-sheet-link"
                  data-primary={printPrimary}
                >
                  <PrinterIcon aria-hidden />
                  {t('printSheet')}
                </a>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {seesCodes ? (
        <QrAddressCard view={view} codesUnavailable={codesUnavailable} onRetry={retry} />
      ) : null}

      {tagged ? null : <AreaIndex halls={view.halls} />}

      {tagged ? (
        <TableManager view={view} />
      ) : view.halls.length === 0 ? (
        <div className="space-y-1" data-testid="areas-empty">
          <p className="font-medium">{t('emptyHand.title')}</p>
          <p className="text-sm text-muted-foreground">{t('emptyHand.description')}</p>
        </div>
      ) : (
        <div className="space-y-8">
          {view.halls.map((hall, index) => (
            <AreaSection
              key={hall.id}
              hall={hall}
              index={index}
              count={view.halls.length}
              venueId={view.venueId}
              can={can}
              fromTill={view.fromTill}
              menus={view.menus}
              areas={areas}
              payment={view.paying}
              payFirst={view.payFirst}
            />
          ))}
        </div>
      )}

      {canAddAreas ? <AddAreaDialog venueId={view.venueId} /> : null}
    </div>
  )
}
