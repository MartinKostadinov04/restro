'use client'

// One person (#1279): their roles and where each counts, giving and ending one, their own phones
// (#1280), and "what they can do, and through which role". All of it is read when the sheet opens and again after every change,
// so core decides what this viewer may be told of it. A read that fails says so; it is never an
// empty list.
import { PERMISSION_GROUPS, PERMISSION_LIST, type PermissionKey } from '@restro/core'
import { XIcon } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { keepOpenOnToast } from '@/components/ui/keep-open-on-toast'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { useIsMobile } from '@/hooks/use-mobile'
import {
  endRoleAction,
  giveRoleAction,
  type PersonRead,
  readPersonAction,
} from '@/server/settings/staff-actions'
import type { StaffView } from '@/server/settings/staff-view'
import type { TeamView } from '@/server/settings/team-view'
import { SectionFailed } from '@/service/section-notices'
import { STAYS, type useSettingsRun } from '@/service/use-settings-run'

import { PersonPhones } from './person-phones'
import { roleName } from './role-names'
import { type Lang, searchKeys } from './role-ticks'

type Runner = ReturnType<typeof useSettingsRun>

export interface Who {
  readonly id: string
  readonly name: string
}

/** Shows the PIN a person has from now on, where a role drew them another one. */
export type OnNewPin = (fresh: {
  name: string
  pin: string | null
  seesPins: boolean
  undoable: boolean
}) => void

/** 'failed': no answer. `refused`: an answer that says no, with its code. */
type Read = PersonRead | 'failed' | { readonly refused: string } | null
type PersonRole = PersonRead['roles'][number]

export function PersonSheet({
  person,
  view,
  team,
  runner,
  onNewPin,
  onClose,
}: {
  person: Who | null
  view: StaffView
  team: TeamView
  runner: Runner
  onNewPin: OnNewPin
  onClose: () => void
}) {
  const phone = useIsMobile()
  const last = useRef<string | null>(null)
  if (person !== null) last.current = person.id
  return (
    <Sheet open={person !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side={phone ? 'bottom' : 'right'}
        className="max-h-[90dvh] overflow-y-auto data-[side=right]:max-h-dvh sm:max-w-lg"
        aria-describedby={undefined}
        onInteractOutside={keepOpenOnToast()}
        onCloseAutoFocus={(event) => {
          // Their name, wherever their row is now; ending a role can move it or take it away.
          const row = document.querySelector<HTMLElement>(`[data-person="${last.current}"]`)
          const target = row ?? document.getElementById('staff-people')
          if (target === null) return
          event.preventDefault()
          target.focus()
        }}
      >
        {person === null ? null : (
          <Person
            key={person.id}
            person={person}
            view={view}
            team={team}
            runner={runner}
            onNewPin={onNewPin}
            onGone={onClose}
          />
        )}
      </SheetContent>
    </Sheet>
  )
}

function Person({
  person,
  view,
  team,
  runner,
  onNewPin,
  onGone,
}: {
  person: Who
  view: StaffView
  team: TeamView
  runner: Runner
  onNewPin: OnNewPin
  onGone: () => void
}) {
  const t = useTranslations('ownerSettings')
  const router = useRouter()
  const { pending, run } = runner
  const [read, setRead] = useState<Read>(null)
  const [giving, setGiving] = useState(false)

  const gone = useRef(onGone)
  gone.current = onGone
  // A change revalidates the page, which gives a new `view`: the person is then read again.
  useEffect(() => {
    let stale = false
    readPersonAction({ venueId: view.venueId, staffMemberId: person.id }).then(
      (answer) => {
        if (stale) return
        if (answer.ok && 'person' in answer) return setRead(answer.person)
        const refused = 'error' in answer ? String(answer.error) : 'failed'
        if (refused !== 'staff_missing') return setRead({ refused })
        // Removed meanwhile: said, and the list is read again.
        toast.error(t('err.staff_missing'), STAYS)
        router.refresh()
        gone.current()
      },
      () => {
        if (!stale) setRead('failed')
      },
    )
    return () => {
      stale = true
    }
  }, [view, person.id, t, router])

  const known = read === null || read === 'failed' || 'refused' in read ? null : read
  const refused = read !== null && read !== 'failed' && 'refused' in read ? read.refused : null
  const name = (role: PersonRole) => roleName(t, role.name, role.kind)
  const place = (role: PersonRole) => role.venue?.name ?? t('sf_whole_org')
  const words = (error: string) =>
    error === 'permission_denied' ? t('sf_e_denied', { name: person.name }) : undefined
  const mayGive = known?.mayChange === true && view.may.includes('people.give_role')

  function take(role: PersonRole) {
    const where = role.venue === null ? ('organization' as const) : [role.venue.id]
    const input = { venueId: view.venueId, staffMemberId: person.id, roleId: role.roleId, where }
    const returns = role.venue === null || !role.venue.deleted
    run((endsPhones) => endRoleAction({ ...input, endsPhones }), {
      done: t('sf_role_taken', { name: person.name, role: name(role) }),
      words,
      ...(returns
        ? {
            undoGives: person.name,
            undo: async (endsPhones?: string) => {
              const answer = await giveRoleAction({ ...input, endsPhones })
              if (answer.ok && 'pin' in answer && answer.pin !== undefined) {
                onNewPin({
                  name: person.name,
                  pin: answer.pin as string | null,
                  seesPins: 'seesPin' in answer && answer.seesPin === true,
                  undoable: false,
                })
              }
              return answer
            },
          }
        : {}),
    })
  }

  return (
    <>
      <SheetHeader>
        <SheetTitle className="break-words">{person.name}</SheetTitle>
      </SheetHeader>
      <div className="grid grid-cols-1 gap-6 px-4 pb-6" data-testid="person-sheet">
        {read === 'failed' ? <SectionFailed what="staff" /> : null}
        {refused === null ? null : (
          <p className="text-sm text-muted-foreground" data-testid="person-refused">
            {runner.sentence(refused, words)}
          </p>
        )}
        {known === null ? null : (
          <>
            <section className="grid grid-cols-1 gap-2">
              {known.mayChange ? null : (
                <p className="text-sm text-muted-foreground" data-testid="person-locked">
                  {t('sf_cant_manage')}
                </p>
              )}
              <ul className="divide-y rounded-lg border bg-card empty:hidden">
                {known.roles.map((role) => (
                  <li
                    key={`${role.roleId}:${role.venue?.id ?? ''}`}
                    className="flex min-h-11 items-center gap-2 px-3 py-1"
                  >
                    <span className="min-w-0 flex-1 break-words">
                      <span className="font-medium">{name(role)}</span>
                      <span className="block text-xs text-muted-foreground">{place(role)}</span>
                    </span>
                    {role.mayEnd ? (
                      <Button
                        variant="ghost"
                        size="icon"
                        disabled={pending}
                        aria-label={`${t('sf_role_take', { role: name(role), name: person.name })}: ${place(role)}`}
                        onClick={() => take(role)}
                      >
                        <XIcon aria-hidden />
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
              {known.rolesElsewhere ? (
                <p className="text-sm text-muted-foreground">{t('sf_other_venues')}</p>
              ) : null}
              {mayGive ? (
                <div>
                  <Button variant="outline" size="sm" onClick={() => setGiving(true)}>
                    {t('sf_give')}
                  </Button>
                </div>
              ) : null}
            </section>
            <PersonPhones
              known={known}
              venueId={view.venueId}
              timeZone={view.timeZone}
              runner={runner}
              words={words}
            />
            <CanDo person={person} known={known} view={view} team={team} />
          </>
        )}
      </div>
      {giving && known !== null ? (
        <GiveDialog
          person={person}
          known={known}
          view={view}
          team={team}
          runner={runner}
          onNewPin={onNewPin}
          onClose={() => setGiving(false)}
        />
      ) : null}
    </>
  )
}

function CanDo({
  person,
  known,
  view,
  team,
}: {
  person: Who
  known: PersonRead
  view: StaffView
  team: TeamView
}) {
  const t = useTranslations('ownerSettings')
  const lang = useLocale() as Lang
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState(view.venueId)
  const venues = team.venues.filter((venue) => venue.id === view.venueId || holdsAt(venue.id))
  function holdsAt(venueId: string) {
    return known.roles.some((role) => role.venue === null || role.venue.id === venueId)
  }
  const venue = venues.find(({ id }) => id === picked) ?? venues[0]
  const roleNames = new Map(
    known.roles.map((role) => [role.roleId, roleName(t, role.name, role.kind)]),
  )

  const held = new Map<PermissionKey, string>()
  for (const { key, from } of known.permissions) {
    const module = PERMISSION_LIST[key].module
    if (module !== null && venue?.modulesOff.includes(module as never)) continue
    const through = from.filter(({ venueId }) => venueId === null || venueId === venue?.id)
    if (through.length === 0) continue
    const names = through.map(({ roleId }) => roleNames.get(roleId) ?? '').filter(Boolean)
    held.set(key, [...new Set(names)].join(', '))
  }
  const groups = (Object.keys(PERMISSION_GROUPS) as (keyof typeof PERMISSION_GROUPS)[])
    .map((group) => ({
      group,
      keys: searchKeys(
        query,
        lang,
        group,
        [...held.keys()].filter((key) => PERMISSION_LIST[key].group === group),
      ),
    }))
    .filter(({ keys }) => keys.length > 0)

  return (
    <section className="grid grid-cols-1 gap-2" data-testid="person-can-do">
      <h4 className="break-words font-medium">{t('sf_can_do', { name: person.name })}</h4>
      {venues.length > 1 ? (
        <Select value={venue?.id ?? ''} onValueChange={setPicked}>
          <SelectTrigger className="w-full" aria-label={t('sf_venue')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {venues.map((one) => (
              <SelectItem key={one.id} value={one.id}>
                {one.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
      <Input
        type="search"
        value={query}
        placeholder={t('sf_search_perm')}
        aria-label={t('sf_search_perm')}
        onChange={(event) => setQuery(event.target.value)}
      />
      {groups.length === 0 && query.trim() !== '' ? (
        <p className="text-sm text-muted-foreground">{t('sf_search_none', { query })}</p>
      ) : null}
      {groups.map(({ group, keys }) => (
        <div key={group}>
          <h5 className="text-sm font-medium text-muted-foreground">
            {PERMISSION_GROUPS[group].label[lang]}
          </h5>
          <ul className="divide-y">
            {keys.map((key) => (
              <li key={key} className="py-1.5">
                <span className="block break-words text-sm">
                  {PERMISSION_LIST[key].label[lang]}
                </span>
                <span className="block break-words text-xs text-muted-foreground">
                  {t('sf_through', { roles: held.get(key) ?? '' })}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  )
}

/** A role the viewer may give, and where. */
interface Offer {
  readonly ref: string
  readonly name: string
  readonly venues: readonly string[]
  readonly organization: boolean
}

function GiveDialog({
  person,
  known,
  view,
  team,
  runner,
  onNewPin,
  onClose,
}: {
  person: Who
  known: PersonRead
  view: StaffView
  team: TeamView
  runner: Runner
  onNewPin: OnNewPin
  onClose: () => void
}) {
  const t = useTranslations('ownerSettings')
  const { pending, run } = runner
  // Without `roles.see` the page has only this venue's roles, each with whether they may give it.
  const offers: readonly Offer[] =
    team.roles === null || team.roles.length === 0
      ? view.roles
          .filter((role) => role.givable)
          .map(({ ref, name }) => ({ ref, name, venues: [view.venueId], organization: false }))
      : team.roles
          .filter((role) => role.kind !== 'shared_tablet')
          .filter((role) => role.viewer.mayGiveEverywhere || role.viewer.mayGiveAt.length > 0)
          .map((role) => ({
            ref: role.ref,
            name: roleName(t, role.name, role.kind),
            venues: role.viewer.mayGiveAt,
            organization: role.viewer.mayGiveEverywhere,
          }))
  const [ref, setRef] = useState<string>()
  const offer = offers.find((one) => one.ref === ref) ?? offers[0]
  const venues = team.venues.filter((venue) => offer?.venues.includes(venue.id))
  const [everywhere, setEverywhere] = useState(false)
  const [ticked, setTicked] = useState<readonly string[]>([view.venueId])
  const whole = everywhere && offer?.organization === true
  const chosen =
    venues.length === 1 && !offer?.organization
      ? venues
      : venues.filter((venue) => ticked.includes(venue.id))
  const asks = venues.length > 1 || offer?.organization === true
  const has = (venueId: string | null) =>
    known.roles.some(
      (role) => role.roleId === offer?.ref && (role.venue === null || role.venue.id === venueId),
    )
  const places = chosen.filter((venue) => !has(venue.id))
  const nothing = offer === undefined || (whole ? has(null) : places.length === 0)

  function give() {
    if (offer === undefined || nothing) return
    const where = whole ? ('organization' as const) : places.map(({ id }) => id)
    const input = { venueId: view.venueId, staffMemberId: person.id, roleId: offer.ref, where }
    // A default role the venue lacks yet has no id to end it by.
    const undoable = offer.ref.startsWith('rl_')
    run((endsPhones) => giveRoleAction({ ...input, endsPhones }), {
      gives: person.name,
      done: t('sf_given', { name: person.name, role: offer.name }),
      words: (error) =>
        error === 'permission_denied' ? t('sf_e_denied', { name: person.name }) : undefined,
      onOk: (answer) => {
        onClose()
        if (answer.ok && 'pin' in answer && answer.pin !== undefined) {
          onNewPin({
            name: person.name,
            pin: answer.pin as string | null,
            seesPins: 'seesPin' in answer && answer.seesPin === true,
            undoable,
          })
        }
      },
      ...(undoable
        ? { undo: (endsPhones?: string) => endRoleAction({ ...input, endsPhones }) }
        : {}),
    })
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto" aria-describedby={undefined}>
        <form
          className="grid grid-cols-1 gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            give()
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('sf_give')}</DialogTitle>
          </DialogHeader>
          {team.roles === null ? <SectionFailed what="staff" /> : null}
          <div className="grid grid-cols-1 gap-2">
            <Label htmlFor="give-role">{t('sf_role')}</Label>
            <Select value={offer?.ref ?? ''} onValueChange={setRef}>
              <SelectTrigger id="give-role" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {offers.map((one) => (
                  <SelectItem key={one.ref} value={one.ref}>
                    {one.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {asks ? (
            <fieldset className="grid grid-cols-1">
              <legend className="text-sm font-medium">{t('sf_where')}</legend>
              {venues.map((venue) => (
                <label
                  key={venue.id}
                  htmlFor={`give-at-${venue.id}`}
                  className="flex min-h-11 items-center gap-3 text-sm"
                >
                  <Checkbox
                    id={`give-at-${venue.id}`}
                    checked={whole || ticked.includes(venue.id)}
                    disabled={whole}
                    onCheckedChange={(next) =>
                      setTicked((now) =>
                        next === true ? [...now, venue.id] : now.filter((id) => id !== venue.id),
                      )
                    }
                  />
                  <span className="min-w-0 break-words">{venue.name}</span>
                </label>
              ))}
              {offer?.organization ? (
                <label
                  htmlFor="give-everywhere"
                  className="flex min-h-11 items-center gap-3 text-sm"
                >
                  <Checkbox
                    id="give-everywhere"
                    checked={everywhere}
                    onCheckedChange={(next) => setEverywhere(next === true)}
                  />
                  {t('sf_whole_org')}
                </label>
              ) : null}
            </fieldset>
          ) : null}
          {whole ? (
            <p className="text-sm text-muted-foreground">{t('sf_counts_org')}</p>
          ) : chosen.length > 0 ? (
            <p className="text-sm text-muted-foreground">
              {t('sf_counts_at', { places: chosen.map(({ name }) => name).join(', ') })}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('st_cancel')}
            </Button>
            <Button type="submit" disabled={pending || nothing}>
              {t('sf_give_go')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
