'use client'

// Settings › Paying (#116, plan `docs/deliverables/2026-10-29-settings-paying-plan.md`; D125, D127,
// D107, D123): connecting the venue's own card-provider account, what is still missing before card
// payments can start (each item with its fix), the smallest card payment and tips, pay first (#216)
// and the venue's legal details for the pay screen (#198). Every control saves at once with Undo, except Disconnect
// (a dialog: Undo cannot bring the connection back) and the details card (a form with Save). A role
// without the `account` permissions sees the same, read-only.
import {
  type AnyOwnerTick,
  decimalToMinor,
  MIN_CARD_MAX_MINOR,
  MoneyError,
  minorToDecimal,
  venuePath,
} from '@restro/core'
import { EllipsisIcon, PencilIcon } from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { OpenVenuePaymentSchema, useOpenPaymentWords } from '@/components/admin/open-payment-words'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { WRAPS_FORM } from '@/lib/wrapping'
import {
  disconnectPayingAction,
  finishConnectionAction,
  savePayingAction,
  startConnectionAction,
  tickPayingCheckAction,
} from '@/server/settings/paying-actions'
import type { PayingView } from '@/server/settings/paying-view'
import { useMoney } from '@/service/money'
import { useSettingsRun } from '@/service/use-settings-run'
import { LegalDetailsCard } from './legal-details-card'
import { PayingPayFirstCard } from './paying-pay-first'

/** The owner's two ticks. */
type Tick = 'cardTypeInTill' | 'receiptEmailsOff'

/** What the missing list can hold, in D125's order and then #198's details. */
type Missing = 'account' | 'card' | Tick | 'tables' | 'details'

/** The refusals that mean the provider's form could not be opened or read. */
const CONNECT_ERRORS = [
  'connection_failed',
  'provider_unavailable',
  'provider_refused',
  'no_provider',
  'no_address',
]

/** Where the Paying section lives, without `?connection=`. */

export function PayingPanel({
  view,
  connection,
}: {
  view: PayingView
  connection: 'return' | 'refresh' | undefined
}) {
  const t = useTranslations('ownerSettings')
  const tables = useTranslations('tables')
  const money = useMoney()
  const router = useRouter()
  const runner = useSettingsRun(view.email)
  const { pending, run } = runner
  const can = view.canConnect
  const venueId = view.venueId
  // Paying's own address, with the provider's `connection` dropped once it is read.
  const payingPath = venuePath(venueId, 'ordering-settings', { section: 'paying' })
  const provider = { provider: view.provider }
  const openPayment = useOpenPaymentWords()
  const [leaving, setLeaving] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)
  const [editingMin, setEditingMin] = useState(false)
  const [minText, setMinText] = useState('')
  const [minProblem, setMinProblem] = useState<'low' | 'high' | 'bad' | null>(null)
  const returned = useRef(false)
  // Enter or Escape has answered: the blur of the field going away is no second answer.
  const minAnswered = useRef(false)
  // The form's link timed out: shown once, then the address is cleaned like the return's.
  const [expiredSeen] = useState(connection === 'refresh')

  /** The words for the refusals this screen words itself (the others use the shared sentences). */
  const words = (error: string, details?: unknown): string | undefined => {
    if (error === 'payment_in_flight') {
      const open = OpenVenuePaymentSchema.safeParse(details)
      return open.success ? t('pa_err_inflight', { what: openPayment(open.data) }) : undefined
    }
    if (error === 'payments_off') return t('pa_err_off')
    if (CONNECT_ERRORS.includes(error)) return t('pa_err_connect', provider)
    return undefined
  }

  // Back from the provider's form: read the account back once, say what happened, drop the query.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per return; the rest only names sentences
  useEffect(() => {
    if (connection !== 'return' || returned.current || !can) return
    returned.current = true
    run(() => finishConnectionAction({ venueId }), {
      words,
      onOk: (answer) => {
        const ready = answer.ok && 'ready' in answer && answer.ready === true
        toast.success(ready ? t('pa_back_ok', provider) : t('pa_back_more', provider))
        router.replace(payingPath)
        router.refresh()
      },
      onFail: () => router.replace(payingPath),
    })
  }, [connection, can])

  // biome-ignore lint/correctness/useExhaustiveDependencies: once per refresh
  useEffect(() => {
    if (connection === 'refresh') router.replace(payingPath)
  }, [connection])

  /** Leaves for the provider's hosted form (connect, continue and reconnect are one call). */
  function leave() {
    run(() => startConnectionAction({ venueId }), {
      words,
      onOk: (answer) => {
        if (!answer.ok) return
        setLeaving(true)
        window.location.assign(answer.url)
      },
    })
  }

  function tick(check: AnyOwnerTick, done: boolean) {
    run(() => tickPayingCheckAction({ venueId, check, done }), {
      done: t('st_saved'),
      undo: () => tickPayingCheckAction({ venueId, check, done: !done }),
    })
  }

  function setMin(next: number | null) {
    const previous = view.minCardMinor
    run(() => savePayingAction({ venueId, changes: { minCardMinor: next } }), {
      done: t('st_saved'),
      undo: () => savePayingAction({ venueId, changes: { minCardMinor: previous } }),
    })
  }

  function startMin() {
    setMinText(minorToDecimal(view.minCardMinor ?? view.providerMinimumMinor))
    setMinProblem(null)
    minAnswered.current = false
    setEditingMin(true)
  }

  function cancelMin() {
    minAnswered.current = true
    setEditingMin(false)
  }

  /**
   * Leaving the field keeps what was typed, as the cap's field does (RR-58): a change saves as Enter
   * does, and one that is no amount stays there with its problem shown. Only Escape discards it.
   */
  function leaveMin() {
    if (minAnswered.current) return
    if (minText.trim() === minorToDecimal(view.minCardMinor ?? view.providerMinimumMinor)) {
      setEditingMin(false)
      return
    }
    saveMin()
  }

  function saveMin() {
    let minor: number
    try {
      minor = decimalToMinor(minText.trim().replace(',', '.'))
    } catch (error) {
      if (!(error instanceof MoneyError)) throw error
      setMinProblem('bad')
      return
    }
    if (minor < view.providerMinimumMinor) return setMinProblem('low')
    if (minor > MIN_CARD_MAX_MINOR) return setMinProblem('high')
    minAnswered.current = true
    setEditingMin(false)
    if (minor !== view.minCardMinor) setMin(minor)
  }

  const state = view.state
  const lost = state === 'lost_access'
  const connected = state === 'connected'
  const connecting = state === 'connecting'
  const never = state === null || state === 'disconnected'
  // No account row at all: `tickCheck` refuses a tick then (`account_missing`), so the two owner
  // ticks wait for Connect (#1129). A left account still has its row, so they stay ordinary there.
  const noAccount = state === null
  const providerAsks =
    connected && view.checks.find((standing) => standing.check === 'cardPayments')?.passed === false
  const missing = view.payingOn ? [] : missingItems(view)
  // The venue takes song requests (#883, D189): the exception the emails tick does not cover. The
  // other line this screen says about them, the public-details tick, is the server's own call
  // (`needsPublicDetails`), because it turns on the connection's state as well.
  const songNote = view.songRequests
  const expired = expiredSeen && (connecting || connected)

  return (
    <div className="grid grid-cols-1 gap-4" data-testid="paying-panel" aria-busy={pending}>
      <div>
        <h2 className="text-xl font-semibold tracking-tight">{t('pa_title')}</h2>
        {never ? (
          <p className="mt-1 text-sm text-muted-foreground">{t('pa_lede', provider)}</p>
        ) : null}
      </div>
      {/* Only where the person can change nothing on this screen. */}
      {can || view.canMinimum || view.canLegal || view.canPayFirst ? null : (
        <p className="text-sm text-muted-foreground" data-testid="paying-readonly">
          {t('pa_readonly')}
        </p>
      )}

      {lost ? (
        <Alert variant="destructive" data-testid="paying-lost">
          <AlertDescription className="grid grid-cols-1 gap-3">
            <span>
              {view.lostReason === 'account_restricted'
                ? t('pa_lost_restricted', provider)
                : view.lostReason === 'account_closed'
                  ? t('pa_lost_closed', provider)
                  : t('pa_lost_access', provider)}
            </span>
            {can ? (
              <div>
                <Button
                  className={WRAPS_FORM}
                  onClick={leave}
                  disabled={pending || leaving}
                  data-testid="paying-reconnect"
                >
                  {t('pa_reconnect')}
                </Button>
              </div>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {view.payingOn ? (
        <Alert data-testid="paying-on">
          <AlertDescription>{t('pa_on')}</AlertDescription>
        </Alert>
      ) : null}

      {never ? (
        <div className="grid grid-cols-1 gap-3 rounded-lg border bg-card p-3">
          <p className="text-sm text-muted-foreground">{t('pa_connect_d', provider)}</p>
          {can ? (
            <div>
              <Button
                className={WRAPS_FORM}
                onClick={leave}
                disabled={pending || leaving}
                data-testid="paying-connect"
              >
                {t('pa_connect', provider)}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {connecting || expired ? (
        <div
          className="grid grid-cols-1 gap-3 rounded-lg border bg-card p-3"
          data-testid="paying-connecting"
        >
          <p className="text-sm">
            {expired ? t('pa_expired', provider) : t('pa_connecting', provider)}
          </p>
          {can ? (
            <div>
              <Button
                className={WRAPS_FORM}
                onClick={leave}
                disabled={pending || leaving}
                data-testid="paying-continue"
              >
                {t('pa_continue', provider)}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {connected || lost ? (
        <div
          className="flex items-center justify-between gap-2 rounded-lg border bg-card p-3"
          data-testid="paying-account"
        >
          <p className="min-w-0 break-words font-medium">
            {view.accountName === null
              ? t('pa_back_ok', provider)
              : t('pa_connected', { name: view.accountName })}
          </p>
          {can ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t('st_more')}
                  disabled={pending}
                  data-testid="paying-account-menu"
                >
                  <EllipsisIcon aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => setDisconnecting(true)}>
                  {t('pa_disconnect')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      ) : null}

      {missing.length > 0 ? (
        <section
          className="grid grid-cols-1 gap-2 rounded-lg border bg-card p-3"
          data-testid="paying-missing"
        >
          <h3 className="font-medium">{t('pa_missing_t')}</h3>
          <ul className="grid grid-cols-1 divide-y">
            {missing.map((item) => (
              <li
                key={item}
                className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2"
                data-testid={`paying-missing-${item}`}
              >
                {item === 'cardTypeInTill' || item === 'receiptEmailsOff' ? (
                  <MissingTick
                    check={item}
                    label={
                      item === 'cardTypeInTill'
                        ? t('pa_m_till', { source: view.source })
                        : t('pa_m_emails', provider)
                    }
                    // Before an account exists the connect hint is the only line. After, the emails
                    // tick says what it turns off; song requests are the one thing it does not
                    // cover, which the owner must not have to find out from a guest (#883, D189).
                    hint={
                      noAccount
                        ? t('pa_m_after_connect', provider)
                        : item === 'receiptEmailsOff' && songNote
                          ? t('pa_m_emails_d', provider)
                          : undefined
                    }
                    waiting={noAccount}
                    can={can}
                    pending={pending}
                    onChange={(done) => tick(item, done)}
                  />
                ) : (
                  <p className="min-w-0 flex-1 basis-56 break-words text-sm">
                    {item === 'account'
                      ? t('pa_m_account', provider)
                      : item === 'card'
                        ? t('pa_m_card', provider)
                        : item === 'tables'
                          ? t('pa_m_tables')
                          : t('pa_m_details')}
                    {item === 'tables'
                      ? view.barsWithoutPaymentTable.map((bar) => (
                          <span
                            key={bar ?? ''}
                            className="mt-1 block text-muted-foreground"
                            data-testid="paying-missing-bar"
                          >
                            {t('pt_ready', { bar: bar ?? tables('manager.noBar') })}
                          </span>
                        ))
                      : null}
                  </p>
                )}
                {can && item === 'card' && providerAsks ? (
                  <Button
                    className={WRAPS_FORM}
                    variant="outline"
                    size="sm"
                    onClick={leave}
                    disabled={pending || leaving}
                  >
                    {t('pa_continue', provider)}
                  </Button>
                ) : null}
                {can && item === 'tables' ? (
                  <Button className={WRAPS_FORM} asChild variant="outline" size="sm">
                    <Link href={venuePath(venueId, 'tables')}>{t('pa_m_tables_go')}</Link>
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* The public-details tick stands apart from the checklist above (#883, D189 point 5a),
          because that card says what is needed *before card payments can start* and this holds
          nothing back — not before paying is on, and not after. It is a note the owner gives about
          his own account at the provider; nothing reads it, and nothing waits on it. */}
      {view.publicDetailsNeeded ? (
        <section
          className="grid grid-cols-1 gap-2 rounded-lg border bg-card p-3"
          data-testid="paying-song-note"
        >
          <h3 className="font-medium">{t('pa_song_t')}</h3>
          <div
            className="flex flex-wrap items-center gap-x-3 gap-y-2"
            data-testid="paying-song-public"
          >
            <MissingTick
              check="publicDetails"
              label={t('pa_m_public', provider)}
              hint={t('pa_m_public_d')}
              can={can}
              pending={pending}
              onChange={(done) => tick('publicDetails', done)}
            />
          </div>
        </section>
      ) : null}

      <div className="grid grid-cols-1 divide-y rounded-lg border bg-card">
        <div className="grid grid-cols-1 gap-2 p-3">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <Label htmlFor="pay-min" className="min-w-0 flex-1 basis-56 break-words font-normal">
              {t('pa_min')}
            </Label>
            {editingMin ? (
              <Input
                id="pay-min"
                inputMode="decimal"
                className="w-32 max-w-full"
                value={minText}
                autoFocus
                aria-invalid={minProblem === null ? undefined : true}
                aria-describedby={
                  minProblem === null
                    ? 'pay-min-description'
                    : 'pay-min-problem pay-min-description'
                }
                onChange={(event) => {
                  setMinText(event.target.value)
                  setMinProblem(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') saveMin()
                  if (event.key === 'Escape') cancelMin()
                }}
                onBlur={leaveMin}
              />
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium tabular-nums" data-testid="paying-min-value">
                  {view.minCardMinor === null
                    ? t('pa_min_default', {
                        amt: money(view.providerMinimumMinor, view.currency),
                        ...provider,
                      })
                    : money(view.minCardMinor, view.currency)}
                </span>
                {view.canMinimum ? (
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={startMin}
                    aria-label={t('pa_min')}
                    aria-describedby="pay-min-description"
                    disabled={pending}
                    data-testid="paying-min-edit"
                  >
                    <PencilIcon aria-hidden />
                  </Button>
                ) : null}
              </div>
            )}
          </div>
          {editingMin && minProblem !== null ? (
            <p id="pay-min-problem" className="text-sm text-destructive" role="alert">
              {minProblem === 'low'
                ? t('pa_min_err_low', {
                    amt: money(view.providerMinimumMinor, view.currency),
                    ...provider,
                  })
                : minProblem === 'high'
                  ? t('pa_min_err_high', { amt: money(MIN_CARD_MAX_MINOR, view.currency) })
                  : t('err.invalid')}
            </p>
          ) : null}
          <p id="pay-min-description" className="text-sm text-muted-foreground">
            {t('pa_min_d')}
          </p>
          {view.canMinimum && view.minCardMinor !== null && !editingMin ? (
            <div>
              <Button
                className={WRAPS_FORM}
                variant="ghost"
                size="sm"
                onClick={() => setMin(null)}
                disabled={pending}
              >
                {t('pa_min_reset', provider)}
              </Button>
            </div>
          ) : null}
        </div>
        <div className="grid grid-cols-1 gap-1 p-3">
          <p className="font-medium">{t('pa_tips')}</p>
          <p className="text-sm text-muted-foreground" data-testid="paying-tips">
            {view.tips
              ? t('pa_tips_on', { source: view.source })
              : t('pa_tips_off', { source: view.source })}
          </p>
        </div>
      </div>

      {view.payFirst === null ? null : (
        <PayingPayFirstCard view={view} card={view.payFirst} runner={runner} />
      )}

      <LegalDetailsCard
        place="paying"
        venueId={view.venueId}
        legal={view.legal}
        canEdit={view.canLegal}
        runner={runner}
      />

      <Dialog open={disconnecting} onOpenChange={setDisconnecting}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('pa_dc_t', provider)}</DialogTitle>
            <DialogDescription>{t('pa_dc_b', provider)}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              className={WRAPS_FORM}
              variant="outline"
              onClick={() => setDisconnecting(false)}
            >
              {t('pa_dc_keep')}
            </Button>
            <Button
              className={WRAPS_FORM}
              variant="destructive"
              disabled={pending}
              data-testid="paying-disconnect-confirm"
              onClick={() =>
                run(() => disconnectPayingAction({ venueId }), {
                  done: t('pa_dc_toast', provider),
                  words,
                  onOk: () => setDisconnecting(false),
                  onFail: () => setDisconnecting(false),
                })
              }
            >
              {t('pa_dc_ok')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {runner.dialog}
    </div>
  )
}

/** The server's missing list as items, in its order: D125's checks, then the venue's details. */
function missingItems(view: PayingView): Missing[] {
  return view.missing.map((check): Missing => {
    if (check === 'cardPayments') return view.state === 'connected' ? 'card' : 'account'
    if (check === 'paymentTables') return 'tables'
    if (check === 'legalDetails') return 'details'
    return check
  })
}

/**
 * One of the owner's ticks: saves at once, with Undo. The hint, where there is one, is a muted line
 * under the label and is read with the tick — it is on the checkbox's own `aria-describedby`, so a
 * reader hears what the tick means and not the label alone.
 */
function MissingTick({
  check,
  label,
  hint,
  waiting = false,
  can,
  pending,
  onChange,
}: {
  check: AnyOwnerTick
  label: string
  hint?: string | undefined
  /** No account yet: the tick is shown but cannot be ticked. */
  waiting?: boolean
  can: boolean
  pending: boolean
  onChange: (done: boolean) => void
}) {
  const id = `pay-tick-${check}`
  const hintId = `${id}-hint`
  if (!can) {
    return (
      <div className="min-w-0 flex-1 basis-56">
        <p className="break-words text-sm">{label}</p>
        {hint === undefined ? null : (
          <p className="mt-1 break-words text-sm text-muted-foreground">{hint}</p>
        )}
      </div>
    )
  }
  return (
    <div className="flex min-w-0 flex-1 basis-56 items-start gap-3">
      <Checkbox
        id={id}
        checked={false}
        disabled={pending || waiting}
        onCheckedChange={(value) => onChange(value === true)}
        className="mt-0.5"
        {...(hint === undefined ? {} : { 'aria-describedby': hintId })}
      />
      <div className="min-w-0">
        <Label htmlFor={id} className="min-w-0 break-words font-normal leading-snug">
          {label}
        </Label>
        {hint === undefined ? null : (
          <p id={hintId} className="mt-1 break-words text-sm text-muted-foreground">
            {hint}
          </p>
        )}
      </div>
    </div>
  )
}
