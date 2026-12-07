'use client'

// Settings › Ordering › "For guests" (#462, D155, D156): the guest services of the Ordering module,
// call a waiter with its request kinds, the bill, ordering and paying from the phone. They moved
// here from the Studio's Guest features card, which keeps the menu's filters only. Each switch (and
// each request kind) saves at once, says so with Undo, and a refusal is an error toast that names the
// fix, like Modules (#461). A switch says what the venue wants; a guest sees a service only once the
// venue has published, the platform supports it, the channel is interactive and a table is confirmed
// (D71, D72, the shell's R15): the toast says "after the next publish". The writer is
// `setGuestFeatures` (core/apply, rule 1), through `saveGuestFeaturesAction`.
import {
  CALL_WAITER_KINDS,
  type CallWaiterKind,
  DEFAULT_CALL_WAITER_KINDS,
  type GuestFeatures,
} from '@restro/core'
import { useTranslations } from 'next-intl'
import { type ReactNode, useId, useOptimistic } from 'react'

import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { saveGuestFeaturesAction } from '@/server/composer/guest-features-actions'
import { useSettingsRun } from '@/service/use-settings-run'
import { PrivacyLine } from './privacy-line'

/** Which of the venue's connections the guest services lean on are in place. */
export interface GuestConnections {
  /** A POS instance serves the venue's tables, so a sent order or a bill request has somewhere to go. */
  readonly pos: boolean
  /** The venue's payment account is connected (not connecting, lost or disconnected). */
  readonly card: boolean
}

/** Whether the venue has a privacy notice link, and where it is set. */
export interface PrivacyNotice {
  readonly onFile: boolean
  readonly href: string
}

export interface GuestFeaturesCardProps {
  readonly venueId: string
  /** The signed-in person's email, for the password asked again after 15 minutes (D122 §7). */
  readonly email: string
  /** The venue's guest features as saved (`readGuestFeatures`). */
  readonly features: GuestFeatures
  /** Owners and admins only (`canManageIntegration`); for anyone else every switch is read-only. */
  readonly canEdit: boolean
  /** The privacy notice link (RR-O44): ordering turns on only once it is on file. */
  readonly privacy: PrivacyNotice
  /**
   * What is connected for this venue, from the database: the notes saying a service needs the POS
   * or card payments show only while that part is not (walk P3).
   */
  readonly connections: GuestConnections
}

/** The card's sentence for each refusal the action can answer. */
const REFUSALS: Readonly<Record<string, string>> = {
  forbidden: 'gf_forbidden',
  ordering_off: 'gf_ordering_off',
}

export function GuestFeaturesCard({
  venueId,
  email,
  features,
  canEdit,
  privacy,
  connections,
}: GuestFeaturesCardProps) {
  const t = useTranslations('ownerSettings')
  const ids = useId()
  const { pending, run, dialog } = useSettingsRun(email)
  const [shown, show] = useOptimistic(features)
  const locked = !canEdit || pending
  const callWaiter = shown.call_waiter

  const words = (error: string) => {
    const key = REFUSALS[error]
    return key === undefined ? undefined : t(key)
  }

  /** Saves the whole set with one part changed; Undo saves the set as it was. */
  function change(next: GuestFeatures) {
    const previous = features
    run(
      async () => {
        show(next)
        return saveGuestFeaturesAction({ venueId, features: next })
      },
      {
        done: t('gf_saved'),
        undo: () => saveGuestFeaturesAction({ venueId, features: previous }),
        words,
      },
    )
  }

  function setCallWaiter(enabled: boolean) {
    change({
      ...shown,
      call_waiter: {
        enabled,
        // Switching it on ticks every kind but the card terminal (#180); "Call the waiter" stays on.
        kinds:
          enabled && callWaiter.kinds.length === 0
            ? [...DEFAULT_CALL_WAITER_KINDS]
            : callWaiter.kinds,
      },
    })
  }

  function setKind(kind: CallWaiterKind, on: boolean) {
    if (kind === 'waiter') return
    const kinds = new Set<CallWaiterKind>(callWaiter.kinds)
    if (on) kinds.add(kind)
    else kinds.delete(kind)
    change({
      ...shown,
      call_waiter: {
        enabled: callWaiter.enabled,
        kinds: CALL_WAITER_KINDS.filter((known) => kinds.has(known)),
      },
    })
  }

  // The privacy notice line under the ordering switch, and whether it is drawn at all. Its id is
  // named twice on purpose: the line is a child here, so the switch cannot find it by itself.
  const privacyId = `${ids}-ordering-privacy`
  const needsPrivacy = !privacy.onFile && !features.ordering

  return (
    <section
      className="grid grid-cols-1 divide-y rounded-lg border bg-card"
      data-testid="guest-features-card"
      aria-labelledby={`${ids}-title`}
      aria-busy={pending}
    >
      <div className="p-3">
        <h3 id={`${ids}-title`} className="text-base font-semibold">
          {t('gf_title')}
        </h3>
        <p className="mt-1 text-sm text-muted-foreground">{t('gf_line')}</p>
        {canEdit ? null : (
          <p className="mt-2 text-sm text-muted-foreground" data-testid="guest-features-read-only">
            {t('gf_read_only')}
          </p>
        )}
      </div>

      <SwitchRow
        id={`${ids}-call`}
        label={t('gf_call_waiter')}
        checked={callWaiter.enabled}
        disabled={locked}
        testId="feature-call-waiter"
        onChange={setCallWaiter}
      >
        <fieldset className="grid min-w-0 gap-1 border-0 p-0 ps-4">
          <legend className="mb-1 text-sm text-muted-foreground">{t('gf_kinds_legend')}</legend>
          {CALL_WAITER_KINDS.map((kind) => (
            <div key={kind} className="flex items-center gap-2 phone:min-h-11">
              <Checkbox
                id={`${ids}-kind-${kind}`}
                checked={kind === 'waiter' || callWaiter.kinds.includes(kind)}
                disabled={locked || !callWaiter.enabled || kind === 'waiter'}
                onCheckedChange={(checked) => setKind(kind, checked === true)}
                data-testid={`call-kind-${kind}`}
              />
              <Label htmlFor={`${ids}-kind-${kind}`} className="font-normal">
                {t(`gf_kind_${kind}`)}
              </Label>
            </div>
          ))}
        </fieldset>
      </SwitchRow>
      <SwitchRow
        id={`${ids}-bill`}
        label={t('gf_bill')}
        description={connections.pos ? undefined : t('gf_needs_pos')}
        checked={shown.bill}
        disabled={locked}
        testId="feature-bill"
        onChange={(on) => change({ ...shown, bill: on })}
      />
      <SwitchRow
        id={`${ids}-ordering`}
        label={t('gf_ordering')}
        description={connections.pos ? undefined : t('gf_needs_pos')}
        // Both reasons, in the order they are read on the screen.
        describedBy={needsPrivacy ? [privacyId] : []}
        checked={shown.ordering}
        // Ordering turns on only once the venue has a privacy notice link (RR-O44); ordering
        // already on stays on, and can be turned off.
        disabled={locked || (!privacy.onFile && !features.ordering)}
        testId="feature-ordering"
        onChange={(on) => change({ ...shown, ordering: on })}
      >
        {/* Ordering already on without the link is said once, at the top of Settings › Ordering. */}
        {needsPrivacy ? (
          <PrivacyLine
            id={privacyId}
            state="need"
            href={privacy.href}
            testId="feature-ordering-privacy"
          />
        ) : null}
      </SwitchRow>
      <SwitchRow
        id={`${ids}-pay`}
        label={t('gf_pay')}
        description={connections.card ? undefined : t('gf_needs_card')}
        checked={shown.pay}
        disabled={locked}
        testId="feature-pay"
        onChange={(on) => change({ ...shown, pay: on })}
      />
      {dialog}
    </section>
  )
}

function SwitchRow({
  id,
  label,
  description,
  describedBy,
  checked,
  disabled,
  testId,
  onChange,
  children,
}: {
  id: string
  label: string
  /**
   * Why the switch cannot be used yet, where it cannot. The switch names it, so a screen reader
   * reads it with the switch instead of hearing a dimmed control and no reason (#997); as a child
   * it had no id and nothing could point at it.
   */
  description?: string
  /** Ids of other lines beside the switch that it should name too, in the order they are read. */
  describedBy?: readonly string[]
  checked: boolean
  disabled: boolean
  testId: string
  onChange: (on: boolean) => void
  children?: ReactNode
}) {
  return (
    <div className="grid min-w-0 gap-1.5 p-3">
      <div className="flex min-h-11 items-center justify-between gap-3">
        {/* The words are the switch's label: the whole line is a 44 px target (D123). */}
        <Label htmlFor={id} className="min-w-0 flex-1 cursor-pointer py-1 font-medium">
          {label}
        </Label>
        <Switch
          id={id}
          checked={checked}
          disabled={disabled}
          onCheckedChange={onChange}
          aria-describedby={
            [description === undefined ? null : `${id}-description`, ...(describedBy ?? [])]
              .filter((each) => each !== null)
              .join(' ') || undefined
          }
          data-testid={testId}
        />
      </div>
      {description === undefined ? null : (
        <p id={`${id}-description`} className="text-sm text-muted-foreground">
          {description}
        </p>
      )}
      {children}
    </div>
  )
}
