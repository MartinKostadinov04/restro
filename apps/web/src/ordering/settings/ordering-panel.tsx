'use client'

// Settings › Ordering (#87, plan `2026-10-27-settings-hours-ordering-plan.md` §4, D118's box): open
// tables only, the cap per sent order, the venue's spot (only by "I'm at the venue – use this spot",
// no map library, Martin 10-27) and, under "More", the location check, its radius and pass, the
// pace limit and how long a waiter call waits. Every control saves at once with Undo; the labels say
// "order". Writes go through `settings.ordering_set`. Last, the venue's legal details with its
// privacy notice link, the form Settings › Paying draws too (#288): the location check and ordering
// from the phone turn on only once it is filled in. First, under the lede, the "For guests" card
// (#462): the guest services of this module, call a waiter, the bill, ordering and paying.
import { decimalToMinor, MoneyError, minorToDecimal } from '@restro/core'
import { ChevronDownIcon, PencilIcon } from 'lucide-react'
import { useFormatter, useTranslations } from 'next-intl'
import { type ReactNode, useRef, useState } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Segmented } from '@/design/segmented'
import { saveOrderingAction } from '@/server/settings/ordering-actions'
import type { OrderingView } from '@/server/settings/ordering-view'
import { CHOICES, SPOT_ACCURACY_LIMIT_METRES } from '@/service/hours'
import { useMoney } from '@/service/money'
import { ReadOnlyLine } from '@/service/section-notices'
import { useSettingsRun } from '@/service/use-settings-run'
import { MinutesSelect } from './hours-panel'
import { LegalDetailsCard } from './legal-details-card'
import { privacyHref } from './privacy-href'
import { PrivacyLine } from './privacy-line'

/** The cap a switched-on cap starts at: D118's €150. */
const DEFAULT_CAP_MINOR = 15_000

/** A place on the map for a plain "See on a map" link (a link only: no map library, no tiles). */
function mapLink(lat: number, lng: number): string {
  return `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=18/${lat}/${lng}`
}

export function OrderingPanel({
  view,
  guests,
  guestsEditable = false,
}: {
  view: OrderingView
  /** The person may change the "For guests" card. */
  guestsEditable?: boolean
  /** The "For guests" card (#462), drawn under the lede: Ordering's own switches come first. */
  guests?: ReactNode
}) {
  const t = useTranslations('ownerSettings')
  const money = useMoney()
  const runner = useSettingsRun(view.email)
  const { pending, run } = runner
  const settings = view.settings
  const can = view.canChange
  const privacyLink = privacyHref(view.venueId)
  // The location check turns on only once the venue has a privacy notice link (RR-O15); one already
  // on stays on.
  const locationLocked = !view.privacyNotice && !settings.locationCheck
  const [editingCap, setEditingCap] = useState(false)
  // Enter or Escape has answered: the blur of the field going away is no second answer.
  const capAnswered = useRef(false)
  const [capText, setCapText] = useState('')
  const [capProblem, setCapProblem] = useState(false)
  const [reading, setReading] = useState(false)

  /** Saves some keys; Undo puts the same keys back to what they were. */
  function save(changes: Record<string, unknown>, previous: Record<string, unknown>) {
    run(() => saveOrderingAction({ venueId: view.venueId, changes }), {
      done: t('st_saved'),
      undo: () => saveOrderingAction({ venueId: view.venueId, changes: previous }),
    })
  }

  function startCap() {
    setCapText(minorToDecimal(settings.capMinor ?? DEFAULT_CAP_MINOR))
    setCapProblem(false)
    capAnswered.current = false
    setEditingCap(true)
  }

  /**
   * Leaving the field keeps what was typed (RR-58): a change saves as Enter does, and one that is no
   * amount stays there with its problem shown. Only Escape discards it.
   */
  function leaveCap() {
    if (capAnswered.current) return
    if (capText.trim() === minorToDecimal(settings.capMinor ?? DEFAULT_CAP_MINOR)) {
      setEditingCap(false)
      return
    }
    saveCap()
  }

  function saveCap() {
    let minor: number
    try {
      minor = decimalToMinor(capText.trim().replace(',', '.'))
    } catch (error) {
      if (!(error instanceof MoneyError)) throw error
      setCapProblem(true)
      return
    }
    if (minor < 1 || minor > 1_000_000) {
      setCapProblem(true)
      return
    }
    capAnswered.current = true
    setEditingCap(false)
    if (minor !== settings.capMinor) save({ capMinor: minor }, { capMinor: settings.capMinor })
  }

  function useThisSpot() {
    if (!('geolocation' in navigator)) {
      toast.error(t('st_loc_denied'), { duration: Number.POSITIVE_INFINITY })
      return
    }
    setReading(true)
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setReading(false)
        const { latitude, longitude, accuracy } = position.coords
        if (accuracy > SPOT_ACCURACY_LIMIT_METRES) {
          toast.error(t('st_loc_rough', { n: Math.round(accuracy) }), {
            duration: Number.POSITIVE_INFINITY,
          })
          return
        }
        save({ spot: { lat: round6(latitude), lng: round6(longitude) } }, { spot: settings.spot })
      },
      () => {
        setReading(false)
        toast.error(t('st_loc_denied'), { duration: Number.POSITIVE_INFINITY })
      },
      { enableHighAccuracy: true, timeout: 20_000, maximumAge: 0 },
    )
  }

  return (
    <div className="grid grid-cols-1 gap-4" data-testid="ordering-panel" aria-busy={pending}>
      <div>
        <h2 className="text-xl font-semibold tracking-tight">{t('st_ordering')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('st_ordering_lede')}</p>
      </div>
      {/* Only where the person can change nothing on this screen. */}
      {can || view.canEditLegal || guestsEditable ? null : <ReadOnlyLine />}
      {view.orderingOn && !view.privacyNotice ? (
        <PrivacyLine state="ordering" href={privacyLink} testId="ord-privacy-ordering" />
      ) : null}

      {guests}

      <div className="grid grid-cols-1 divide-y rounded-lg border bg-card">
        <Row label={t('st_cap')} htmlFor="ord-cap">
          {editingCap ? (
            <div className="grid grid-cols-1 gap-1">
              <Input
                id="ord-cap"
                inputMode="decimal"
                className="w-32 max-w-full"
                value={capText}
                autoFocus
                aria-invalid={capProblem ? true : undefined}
                aria-describedby={capProblem ? 'ord-cap-problem' : undefined}
                onChange={(event) => {
                  setCapText(event.target.value)
                  setCapProblem(false)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') saveCap()
                  if (event.key === 'Escape') {
                    capAnswered.current = true
                    setEditingCap(false)
                  }
                }}
                onBlur={leaveCap}
              />
              {capProblem ? (
                <p id="ord-cap-problem" className="text-sm text-destructive" role="alert">
                  {t('st_cap_bad', { max: money(1_000_000, view.currency) })}
                </p>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {settings.capMinor === null ? (
                <Value>{t('st_cap_off')}</Value>
              ) : (
                <>
                  <Value testId="ord-cap-value">{money(settings.capMinor, view.currency)}</Value>
                  {can ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={startCap}
                      aria-label={t('st_cap_edit')}
                      disabled={pending}
                    >
                      <PencilIcon aria-hidden />
                    </Button>
                  ) : null}
                </>
              )}
              {can ? (
                <Switch
                  checked={settings.capMinor !== null}
                  disabled={pending}
                  aria-label={t('st_cap')}
                  onCheckedChange={(on) =>
                    save(
                      { capMinor: on ? DEFAULT_CAP_MINOR : null },
                      { capMinor: settings.capMinor },
                    )
                  }
                />
              ) : null}
            </div>
          )}
        </Row>

        <div className="grid grid-cols-1 gap-2 p-3">
          {settings.spot === null ? (
            // Without the location check nothing needs the spot, so there is nothing to warn about.
            settings.locationCheck ? (
              <p className="text-sm text-destructive" data-testid="ord-spot-unset">
                {t('st_spot_unset')}
              </p>
            ) : null
          ) : (
            <SpotLine view={view} />
          )}
          {can ? (
            <div>
              <Button
                variant={settings.spot === null ? 'default' : 'outline'}
                className="h-auto max-w-full whitespace-normal py-2 text-left"
                disabled={pending || reading}
                onClick={useThisSpot}
              >
                {settings.spot === null ? t('st_spot_use') : t('st_spot_again')}
              </Button>
            </div>
          ) : null}
        </div>
      </div>

      <Collapsible defaultOpen className="rounded-lg border bg-card">
        <CollapsibleTrigger className="flex w-full items-center justify-between p-3 text-left font-medium">
          {t('st_more')}
          <ChevronDownIcon aria-hidden className="size-4" />
        </CollapsibleTrigger>
        <CollapsibleContent className="grid grid-cols-1 divide-y border-t">
          <Row label={t('st_loc')} htmlFor="ord-loc">
            {can ? (
              <Switch
                id="ord-loc"
                checked={settings.locationCheck}
                disabled={pending || locationLocked}
                // Why it cannot be moved first, then what leaving it off means (#1003, #1004): a
                // reason is no use read after the explanation of a switch nobody can reach.
                aria-describedby={
                  [
                    view.privacyNotice ? null : 'ord-loc-privacy',
                    settings.locationCheck ? null : 'ord-loc-off',
                  ]
                    .filter((each) => each !== null)
                    .join(' ') || undefined
                }
                onCheckedChange={(on) =>
                  save({ locationCheck: on }, { locationCheck: settings.locationCheck })
                }
              />
            ) : (
              <Value>{settings.locationCheck ? t('st_open') : t('st_off')}</Value>
            )}
          </Row>
          {settings.locationCheck ? null : (
            <p
              id="ord-loc-off"
              className="p-3 text-sm text-muted-foreground"
              data-testid="ord-loc-off"
            >
              {t('st_loc_off')}
            </p>
          )}
          {view.privacyNotice ? null : (
            <div className="p-3">
              <PrivacyLine
                id="ord-loc-privacy"
                state={settings.locationCheck ? 'missing' : 'need'}
                href={privacyLink}
                testId="ord-loc-privacy"
              />
            </div>
          )}
          <Row label={t('st_radius')} htmlFor="ord-radius">
            {can ? (
              <Segmented
                label={t('st_radius')}
                value={String(settings.radiusMetres)}
                options={CHOICES.radiusMetres.map((n) => ({
                  value: String(n),
                  label: t('st_m', { n }),
                }))}
                disabled={pending}
                onChange={(next) =>
                  save({ radiusMetres: Number(next) }, { radiusMetres: settings.radiusMetres })
                }
              />
            ) : (
              <Value>{t('st_m', { n: settings.radiusMetres })}</Value>
            )}
          </Row>
          <Row label={t('st_pass')} htmlFor="ord-pass">
            {can ? (
              <div className="w-40 max-w-full">
                <MinutesSelect
                  id="ord-pass"
                  label=""
                  value={settings.passMinutes}
                  choices={CHOICES.passMinutes}
                  onChange={(n) => save({ passMinutes: n }, { passMinutes: settings.passMinutes })}
                />
              </div>
            ) : (
              <MinutesValue minutes={settings.passMinutes} />
            )}
          </Row>
          <Row label={t('st_pace')} htmlFor="ord-pace">
            <ChoiceSelect
              id="ord-pace"
              can={can}
              pending={pending}
              value={settings.pacePer15Minutes}
              choices={CHOICES.pace}
              off={t('st_off')}
              word={(n) => String(n)}
              onChange={(n) =>
                save({ pacePer15Minutes: n }, { pacePer15Minutes: settings.pacePer15Minutes })
              }
            />
          </Row>
          <Row label={t('st_call')} htmlFor="ord-call">
            {can ? (
              <div className="w-40 max-w-full">
                <MinutesSelect
                  id="ord-call"
                  describedBy="ord-call-description"
                  label=""
                  value={settings.callLapseMinutes}
                  choices={CHOICES.callLapseMinutes}
                  onChange={(n) =>
                    save({ callLapseMinutes: n }, { callLapseMinutes: settings.callLapseMinutes })
                  }
                />
              </div>
            ) : (
              <MinutesValue minutes={settings.callLapseMinutes} />
            )}
          </Row>
          <p
            id="ord-call-description"
            className="p-3 text-sm text-muted-foreground"
            data-testid="ord-call-where"
          >
            {t('st_call_where')}
          </p>
        </CollapsibleContent>
      </Collapsible>
      <LegalDetailsCard
        place="ordering"
        venueId={view.venueId}
        legal={view.legal}
        canEdit={view.canEditLegal}
        runner={runner}
      />
      {runner.dialog}
    </div>
  )
}

/** Six decimals: about a tenth of a metre, plenty for a venue's spot. */
function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

/** "Set on 27 Oct, 21:40 · See on a map". */
function SpotLine({ view }: { view: OrderingView }) {
  const t = useTranslations('ownerSettings')
  const format = useFormatter()
  const spot = view.settings.spot
  if (spot === null) return null
  // `tap-area`: a 44 px hit area on a phone (D123); the link ends its line, with room around it.
  const link = (chunks: React.ReactNode) => (
    <a
      href={mapLink(spot.lat, spot.lng)}
      target="_blank"
      rel="noopener noreferrer"
      className="tap-area underline underline-offset-2"
    >
      {chunks}
    </a>
  )
  return (
    <p className="text-sm" data-testid="ord-spot-set">
      {view.spotSetAt === null
        ? t.rich('st_spot_set_nodate', { map: link })
        : t.rich('st_spot_set', {
            date: format.dateTime(new Date(view.spotSetAt), {
              day: 'numeric',
              month: 'short',
              hour: '2-digit',
              minute: '2-digit',
              timeZone: view.timezone,
            }),
            map: link,
          })}
    </p>
  )
}

/** A label above its control on a phone and beside it on a wide screen. */
function Row({
  label,
  htmlFor,
  children,
}: {
  label: string
  htmlFor: string
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 p-3">
      <Label htmlFor={htmlFor} className="min-w-0 flex-1 basis-56 break-words font-normal">
        {label}
      </Label>
      {children}
    </div>
  )
}

function Value({ children, testId }: { children: React.ReactNode; testId?: string }) {
  return (
    <span className="font-medium tabular-nums" data-testid={testId}>
      {children}
    </span>
  )
}

function MinutesValue({ minutes }: { minutes: number }) {
  const t = useTranslations('ownerSettings')
  return (
    <Value>{minutes < 60 ? t('st_min', { n: minutes }) : t('st_h', { n: minutes / 60 })}</Value>
  )
}

/** A Select of numbers, optionally with "Off" for null. */
function ChoiceSelect({
  id,
  can,
  pending,
  value,
  choices,
  word,
  off,
  onChange,
}: {
  id: string
  can: boolean
  pending: boolean
  value: number | null
  choices: readonly number[]
  word: (n: number) => string
  off?: string
  onChange: (value: number | null) => void
}) {
  const current = value === null ? 'off' : String(value)
  if (!can) return <Value>{value === null ? (off ?? '') : word(value)}</Value>
  return (
    <Select
      value={current}
      disabled={pending}
      onValueChange={(next) => onChange(next === 'off' ? null : Number(next))}
    >
      <SelectTrigger id={id} className="w-40 max-w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {off === undefined ? null : <SelectItem value="off">{off}</SelectItem>}
        {choices.map((n) => (
          <SelectItem key={n} value={String(n)}>
            {word(n)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
