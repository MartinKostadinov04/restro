'use client'

// Staff and roles › People (#87, plan §3): a list of the venue's people with a role Select, the PIN
// behind an eye (shown 30 seconds, then hidden again), and "…" for the rest. A PIN is drawn by
// Restro and appears only in the add and new-PIN results and through `pin.reveal` (logged); this
// file keeps it in memory for those 30 seconds and nowhere else.
import { EllipsisIcon, EyeIcon, EyeOffIcon, PlusIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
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
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader } from '@/components/ui/empty'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { WRAPS_FORM } from '@/lib/wrapping'
import {
  addPersonAction,
  giveRoleAction,
  linkAccountAction,
  newPinAction,
  newPinsAction,
  removeForGoodAction,
  removeFromVenueAction,
  renamePersonAction,
  revealPinAction,
} from '@/server/settings/staff-actions'
import type { StaffLeavingView, StaffPersonView, StaffView } from '@/server/settings/staff-view'
import type { TeamView } from '@/server/settings/team-view'
import { SectionFailed } from '@/service/section-notices'

import type { useSettingsRun } from '@/service/use-settings-run'

import { PersonSheet, type Who } from './person-sheet'
import { roleName as wordedRole } from './role-names'

type Runner = ReturnType<typeof useSettingsRun>

/** How long a PIN stays on the screen. */
export const PIN_SHOWN_MS = 30_000
/** A search field appears above the list once it is longer than this (plan §5). */
const SEARCH_FROM = 12

/** Keeps PINs on the screen for 30 seconds each, then forgets them. */
function useShownPins() {
  const [shown, setShown] = useState<ReadonlyMap<string, string>>(new Map())
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const hide = useCallback((id: string) => {
    clearTimeout(timers.current.get(id))
    timers.current.delete(id)
    setShown((current) => {
      const next = new Map(current)
      next.delete(id)
      return next
    })
  }, [])
  const show = useCallback(
    (id: string, pin: string) => {
      clearTimeout(timers.current.get(id))
      timers.current.set(
        id,
        setTimeout(() => hide(id), PIN_SHOWN_MS),
      )
      setShown((current) => new Map(current).set(id, pin))
    },
    [hide],
  )
  useEffect(() => {
    const pending = timers.current
    return () => {
      for (const timer of pending.values()) clearTimeout(timer)
    }
  }, [])
  return { shown, show, hide }
}

type Ask =
  | { readonly kind: 'rename'; readonly person: StaffPersonView }
  | { readonly kind: 'link'; readonly person: StaffPersonView }
  | { readonly kind: 'forGood'; readonly person: StaffLeavingView }

interface Fresh {
  readonly name: string
  readonly pin: string | null
  /** With no PIN: whether their role shows this person's, so what its absence means. */
  readonly seesPins?: boolean
  /** The role that drew the PIN can be taken back, the PIN cannot. */
  readonly undoable?: boolean
}

export function StaffPeople({
  view,
  team,
  runner,
}: {
  view: StaffView
  team: TeamView
  runner: Runner
}) {
  const t = useTranslations('ownerSettings')
  const { pending, run } = runner
  const pins = useShownPins()
  const [adding, setAdding] = useState(false)
  const [ask, setAsk] = useState<Ask | null>(null)
  const [fresh, setFresh] = useState<Fresh | null>(null)
  const [opened, setOpened] = useState<Who | null>(null)
  const [newMany, setNewMany] = useState<
    readonly { id: string; name: string; pin: string | null }[] | null
  >(null)
  const seen = team.seenPins ?? []
  const resettable = seen.filter((person) => person.mayReset)
  const [search, setSearch] = useState('')

  const may = (key: StaffView['may'][number]) => view.may.includes(key)
  const givable = view.roles.filter((role) => role.givable)
  const acts =
    may('people.edit') || may('people.pin') || may('people.phone') || may('people.remove')
  const changes = acts || may('people.give_role')
  // Somebody new gets a role with their name, so adding them asks for both.
  const adds = may('people.edit') && may('people.give_role')
  const roleName = (ref: string) => view.roles.find((role) => role.ref === ref)?.name ?? ''
  const visible =
    view.people.length > SEARCH_FROM && search.trim() !== ''
      ? view.people.filter((person) =>
          person.name.toLowerCase().includes(search.trim().toLowerCase()),
        )
      : view.people

  function showPin(person: StaffPersonView) {
    run(() => revealPinAction({ venueId: view.venueId, staffMemberId: person.id }), {
      onOk: (answer) => {
        if (answer.ok && answer.pin !== null) pins.show(person.id, answer.pin)
      },
    })
  }

  function newPin(person: StaffPersonView) {
    run(() => newPinAction({ venueId: view.venueId, staffMemberId: person.id }), {
      onOk: (answer) => {
        pins.hide(person.id)
        if (answer.ok) setFresh({ name: person.name, pin: answer.pin })
      },
    })
  }

  /** Gives the role here, and shows the PIN they have from now on where that drew another one. */
  async function assign({ id, name }: Who, ref: string) {
    const answer = await giveRoleAction({
      venueId: view.venueId,
      staffMemberId: id,
      roleId: ref,
      where: [view.venueId],
    })
    if (answer.ok && 'pin' in answer && answer.pin !== undefined) {
      pins.hide(id)
      setFresh({
        name,
        pin: answer.pin as string | null,
        seesPins: 'seesPin' in answer && answer.seesPin === true,
      })
    }
    return answer
  }

  /** Gives somebody with no role anywhere a role here again. */
  function giveRole(person: StaffLeavingView, ref: string) {
    run(() => assign(person, ref), {
      done: t('st_saved'),
      words: (error) => deniedWords(error, person.name),
    })
  }

  function newPins() {
    run(
      () =>
        newPinsAction({
          venueId: view.venueId,
          staffMemberIds: resettable.map(({ id }) => id),
        }),
      {
        onOk: (answer) => {
          if (!answer.ok || !('pins' in answer)) return
          for (const { staffMemberId } of answer.pins) pins.hide(staffMemberId)
          setNewMany(
            answer.pins.map(({ staffMemberId, pin }) => ({
              id: staffMemberId,
              name: resettable.find(({ id }) => id === staffMemberId)?.name ?? '',
              pin,
            })),
          )
        },
      },
    )
  }

  function removeHere(person: StaffPersonView) {
    // Undo gives back the role alone: what their own account had here has to be set up again
    // (#1252). Somebody with a role for the whole organisation loses nothing of it, and stays in the
    // Telegram group.
    const { name, everywhere } = person
    run(() => removeFromVenueAction({ venueId: view.venueId, staffMemberId: person.id }), {
      done:
        !person.hasAccount || everywhere
          ? t('st_saved')
          : t('sf_removed_here', { name, venue: view.venueName }),
      ...(view.telegramGroup && !everywhere ? { note: t('sf_remove_telegram', { name }) } : {}),
      undo: async () => {
        let answer = await assign(person, person.roleRefs[0] ?? '')
        for (const ref of person.roleRefs.slice(1)) {
          if (!answer.ok) break
          answer = await assign(person, ref)
        }
        return answer
      },
      words: (error) => deniedWords(error, person.name),
    })
  }

  function deniedWords(error: string, name: string): string | undefined {
    return error === 'permission_denied' ? t('sf_e_denied', { name }) : undefined
  }

  function accountWords(error: string, name: string): string | undefined {
    return error === 'last_owner'
      ? t('sf_e_last_owner_account', { name })
      : deniedWords(error, name)
  }

  return (
    <section className="grid grid-cols-1 gap-3" aria-labelledby="staff-people">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id="staff-people" tabIndex={-1} className="text-lg font-medium">
          {t('sf_people')}
        </h3>
        {view.people.length > 0 && adds ? (
          <Button
            variant="outline"
            size="sm"
            className={WRAPS_FORM}
            onClick={() => setAdding(true)}
          >
            <PlusIcon aria-hidden />
            {t('sf_add')}
          </Button>
        ) : null}
      </div>

      {team.seenPins === null ? <SectionFailed what="staff" /> : null}
      {seen.length > 0 ? (
        <div className="grid grid-cols-1 justify-items-start gap-2 rounded-lg border bg-card p-3">
          <p className="break-words text-sm" data-testid="pins-seen">
            {t('sf_pins_banner', { names: seen.map(({ name }) => name).join(', ') })}
          </p>
          {resettable.length > 0 ? (
            <Button
              variant="outline"
              size="sm"
              className={WRAPS_FORM}
              disabled={pending}
              onClick={newPins}
            >
              {t('sf_pins_go')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {view.people.length === 0 ? (
        <Empty data-testid="staff-empty">
          <EmptyHeader>
            <EmptyDescription>{t('sf_empty', { venue: view.venueName })}</EmptyDescription>
          </EmptyHeader>
          {adds ? (
            <EmptyContent>
              <Button onClick={() => setAdding(true)}>{t('sf_add')}</Button>
            </EmptyContent>
          ) : null}
        </Empty>
      ) : (
        <>
          {view.people.length > SEARCH_FROM ? (
            <Input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t('sf_search')}
              aria-label={t('sf_search')}
            />
          ) : null}
          <ul className="divide-y rounded-lg border bg-card" data-testid="staff-people">
            {visible.map((person) => {
              const pin = pins.shown.get(person.id)
              return (
                <li key={person.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 p-3">
                  <div className="min-w-0 flex-1 basis-40">
                    <button
                      type="button"
                      data-person={person.id}
                      className="block min-h-11 w-full break-words text-left font-medium underline-offset-4 hover:underline"
                      aria-label={t('sf_can_do', { name: person.name })}
                      onClick={() => setOpened(person)}
                    >
                      {person.name}
                    </button>
                    <p className="break-words text-sm text-muted-foreground">
                      {person.roleRefs.map(roleName).filter(Boolean).join(', ')}
                    </p>
                    {seen.some(({ id }) => id === person.id) ? (
                      <p className="text-xs text-muted-foreground">{t('sf_pin_seen')}</p>
                    ) : null}
                    {person.manageable || !changes ? (
                      !person.hasAccount ? null : (
                        <p className="text-xs text-muted-foreground">{t('sf_own_phone')}</p>
                      )
                    ) : (
                      <p className="text-xs text-muted-foreground">{t('sf_cant_manage')}</p>
                    )}
                  </div>
                  {person.manageable && may('people.pin') ? (
                    <>
                      <span
                        className="min-w-[4ch] font-mono tabular-nums"
                        data-testid={`pin-${person.id}`}
                      >
                        {pin ?? (person.hasPin ? '••••' : '')}
                      </span>
                      {person.hasPin ? (
                        <Button
                          variant="ghost"
                          size="icon"
                          disabled={pending}
                          aria-label={`${pin === undefined ? t('sf_show_pin') : t('sf_hide_pin')}: ${person.name}`}
                          onClick={() =>
                            pin === undefined ? showPin(person) : pins.hide(person.id)
                          }
                        >
                          {pin === undefined ? <EyeIcon aria-hidden /> : <EyeOffIcon aria-hidden />}
                        </Button>
                      ) : null}
                    </>
                  ) : null}
                  {person.manageable && acts ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon" aria-label={person.name}>
                          <EllipsisIcon aria-hidden />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {may('people.edit') ? (
                          <DropdownMenuItem onSelect={() => setAsk({ kind: 'rename', person })}>
                            {t('sf_rename')}
                          </DropdownMenuItem>
                        ) : null}
                        {may('people.pin') ? (
                          <DropdownMenuItem onSelect={() => newPin(person)}>
                            {t('sf_newpin')}
                          </DropdownMenuItem>
                        ) : null}
                        {!may('people.phone') ? null : !person.hasAccount ? (
                          <DropdownMenuItem onSelect={() => setAsk({ kind: 'link', person })}>
                            {t('sf_link')}
                          </DropdownMenuItem>
                        ) : (
                          <DropdownMenuItem
                            onSelect={() =>
                              run(
                                () =>
                                  linkAccountAction({
                                    venueId: view.venueId,
                                    staffMemberId: person.id,
                                    userId: null,
                                  }),
                                {
                                  done: (answer) =>
                                    answer.ok && answer.details.signIn === 'ended'
                                      ? t('sf_unlinked', { name: person.name })
                                      : t('st_saved'),
                                  words: (error) => accountWords(error, person.name),
                                },
                              )
                            }
                          >
                            {t('sf_unlink')}
                          </DropdownMenuItem>
                        )}
                        {may('people.remove') ? (
                          <>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem onSelect={() => removeHere(person)}>
                              {t('sf_remove_here', { venue: view.venueName })}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              variant="destructive"
                              onSelect={() => setAsk({ kind: 'forGood', person })}
                            >
                              {t('sf_remove_all')}
                            </DropdownMenuItem>
                          </>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </>
      )}

      {view.withoutRole.length > 0 ? (
        <section className="grid grid-cols-1 gap-2" aria-labelledby="staff-without-role">
          <h4 id="staff-without-role" className="text-sm font-medium text-muted-foreground">
            {t('sf_no_role_title')}
          </h4>
          <ul className="divide-y rounded-lg border bg-card" data-testid="staff-without-role">
            {view.withoutRole.map((person) => (
              <li key={person.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 p-3">
                <div className="min-w-0 flex-1 basis-40 break-words">
                  {person.organizationRoles.length === 0 ? (
                    <p className="font-medium">{person.name}</p>
                  ) : (
                    <>
                      <button
                        type="button"
                        data-person={person.id}
                        className="block min-h-11 w-full break-words text-left font-medium underline-offset-4 hover:underline"
                        aria-label={t('sf_can_do', { name: person.name })}
                        onClick={() => setOpened(person)}
                      >
                        {person.name}
                      </button>
                      <p className="text-xs text-muted-foreground">
                        {person.organizationRoles
                          .map((role) => wordedRole(t, role.name, role.kind))
                          .join(', ')}
                      </p>
                    </>
                  )}
                </div>
                {person.manageable && may('people.give_role') ? (
                  <Select
                    value=""
                    onValueChange={(ref) => giveRole(person, ref)}
                    disabled={pending}
                  >
                    <SelectTrigger
                      className="w-44 max-w-full"
                      aria-label={`${t('sf_role')}: ${person.name}`}
                    >
                      <SelectValue placeholder={t('sf_role')} />
                    </SelectTrigger>
                    <SelectContent>
                      {givable.map((role) => (
                        <SelectItem key={role.ref} value={role.ref}>
                          {role.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : null}
                {person.removable && may('people.remove') ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className={WRAPS_FORM}
                    disabled={pending}
                    aria-label={`${t('sf_remove_all')}: ${person.name}`}
                    onClick={() => setAsk({ kind: 'forGood', person })}
                  >
                    {t('sf_remove_all')}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <AddPersonDialog
        view={view}
        runner={runner}
        open={adding}
        onOpenChange={setAdding}
        onAdded={(name, pin) => setFresh({ name, pin })}
      />
      <PersonSheet
        person={opened}
        view={view}
        team={team}
        runner={runner}
        onNewPin={setFresh}
        onClose={() => setOpened(null)}
      />
      <PinResultDialog fresh={fresh} seesPins={may('people.pin')} onClose={() => setFresh(null)} />
      <Dialog open={newMany !== null} onOpenChange={(open) => !open && setNewMany(null)}>
        <DialogContent className="max-h-[85dvh] overflow-y-auto" aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>{t('sf_pins_go')}</DialogTitle>
          </DialogHeader>
          <ul className="grid grid-cols-1 gap-2" data-testid="pins-new">
            {(newMany ?? []).map(({ id, name, pin }) => (
              <li key={id} className="break-words text-sm">
                {pin === null ? (
                  <>
                    <span className="block font-medium">{name}</span>
                    {t('sf_pin_hidden')}
                  </>
                ) : (
                  t('sf_pin_new', { name, pin })
                )}
              </li>
            ))}
          </ul>
          <DialogFooter>
            <Button onClick={() => setNewMany(null)}>{t('sf_done')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <RenameDialog
        person={ask?.kind === 'rename' ? ask.person : null}
        view={view}
        runner={runner}
        onClose={() => setAsk(null)}
      />
      <LinkDialog
        person={ask?.kind === 'link' ? ask.person : null}
        view={view}
        runner={runner}
        onClose={() => setAsk(null)}
      />
      <Dialog open={ask?.kind === 'forGood'} onOpenChange={(open) => !open && setAsk(null)}>
        <DialogContent>
          {ask?.kind === 'forGood' ? (
            <>
              <DialogHeader>
                <DialogTitle>{t('sf_remove_all')}</DialogTitle>
                <DialogDescription>
                  {t(removalWords(ask.person), { name: ask.person.name })}
                </DialogDescription>
                {ask.person.telegramGroup ? (
                  <p className="text-sm text-muted-foreground">
                    {t('sf_remove_telegram', { name: ask.person.name })}
                  </p>
                ) : null}
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setAsk(null)}>
                  {t('sf_keep')}
                </Button>
                <Button
                  variant="destructive"
                  disabled={pending}
                  onClick={() => {
                    const person = ask.person
                    setAsk(null)
                    run(
                      () =>
                        removeForGoodAction({ venueId: view.venueId, staffMemberId: person.id }),
                      {
                        done: t('st_saved'),
                        words: (error) =>
                          error === 'last_owner'
                            ? t('sf_e_last_owner', { name: person.name })
                            : deniedWords(error, person.name),
                      },
                    )
                  }}
                >
                  {t('sf_remove_all_go', { name: ask.person.name })}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </section>
  )
}

/** What removing somebody for good ends depends on the account they sign in with (#1252). */
function removalWords(person: StaffLeavingView) {
  return person.hasAccount ? 'sf_remove_all_account' : 'sf_remove_all_body'
}

function AddPersonDialog({
  view,
  runner,
  open,
  onOpenChange,
  onAdded,
}: {
  view: StaffView
  runner: Runner
  open: boolean
  onOpenChange: (open: boolean) => void
  onAdded: (name: string, pin: string | null) => void
}) {
  const t = useTranslations('ownerSettings')
  const { pending, run } = runner
  const [name, setName] = useState('')
  const givable = view.roles.filter((candidate) => candidate.givable)
  const preselected = (givable.find((candidate) => candidate.defaultKind === 'staff') ?? givable[0])
    ?.ref
  const [role, setRole] = useState(preselected ?? 'staff')
  useEffect(() => {
    if (open) {
      setName('')
      setRole(preselected ?? 'staff')
    }
  }, [open, preselected])
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form
          className="grid grid-cols-1 gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            const displayName = name.trim()
            if (displayName === '') return
            onOpenChange(false)
            run(() => addPersonAction({ venueId: view.venueId, displayName, roleId: role }), {
              onOk: (answer) => {
                if (answer.ok) onAdded(displayName, answer.pin)
              },
            })
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('sf_add')}</DialogTitle>
          </DialogHeader>
          <div className="grid grid-cols-1 gap-2">
            <Label htmlFor="staff-name">{t('sf_name')}</Label>
            <Input
              id="staff-name"
              value={name}
              maxLength={60}
              autoFocus
              autoComplete="off"
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="grid grid-cols-1 gap-2">
            <Label htmlFor="staff-role">{t('sf_role')}</Label>
            <Select value={role} onValueChange={setRole}>
              <SelectTrigger id="staff-role" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {givable.map((candidate) => (
                  <SelectItem key={candidate.ref} value={candidate.ref}>
                    {candidate.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t('st_cancel')}
            </Button>
            <Button type="submit" disabled={pending || name.trim() === ''}>
              {t('sf_add_go')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** "{name}'s PIN is 4821. They use it on the bar tablet." until Done; it is not kept. */
function PinResultDialog({
  fresh,
  seesPins,
  onClose,
}: {
  fresh: Fresh | null
  /** Whether the eye button is there for them. */
  seesPins: boolean
  onClose: () => void
}) {
  const t = useTranslations('ownerSettings')
  return (
    <Dialog open={fresh !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        {fresh === null ? null : (
          <>
            <DialogHeader>
              <DialogTitle>{fresh.name}</DialogTitle>
              <DialogDescription data-testid="pin-result">
                {fresh.pin !== null
                  ? t('sf_pin_new', { name: fresh.name, pin: fresh.pin })
                  : (fresh.seesPins ?? seesPins)
                    ? t('sf_pin_hidden')
                    : t('sf_pin_not_yours', { name: fresh.name })}
              </DialogDescription>
              {fresh.undoable ? (
                <p className="text-sm text-muted-foreground">{t('sf_pin_stays')}</p>
              ) : null}
            </DialogHeader>
            <DialogFooter>
              <Button onClick={onClose}>{t('sf_done')}</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function RenameDialog({
  person,
  view,
  runner,
  onClose,
}: {
  person: StaffPersonView | null
  view: StaffView
  runner: Runner
  onClose: () => void
}) {
  const t = useTranslations('ownerSettings')
  const { pending, run } = runner
  const [name, setName] = useState('')
  useEffect(() => setName(person?.name ?? ''), [person])
  return (
    <Dialog open={person !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form
          className="grid grid-cols-1 gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (person === null || name.trim() === '') return
            onClose()
            run(
              () =>
                renamePersonAction({
                  venueId: view.venueId,
                  staffMemberId: person.id,
                  displayName: name.trim(),
                }),
              { done: t('st_saved') },
            )
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('sf_rename')}</DialogTitle>
          </DialogHeader>
          <div className="grid grid-cols-1 gap-2">
            <Label htmlFor="staff-rename">{t('sf_name')}</Label>
            <Input
              id="staff-rename"
              value={name}
              maxLength={60}
              autoFocus
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('st_cancel')}
            </Button>
            <Button type="submit" disabled={pending || name.trim() === ''}>
              {t('st_save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** Links a person to an account of the organisation, so a manager can use their own phone. */
function LinkDialog({
  person,
  view,
  runner,
  onClose,
}: {
  person: StaffPersonView | null
  view: StaffView
  runner: Runner
  onClose: () => void
}) {
  const t = useTranslations('ownerSettings')
  const { pending, run } = runner
  const [userId, setUserId] = useState('')
  const close = () => {
    setUserId('')
    onClose()
  }
  return (
    <Dialog open={person !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent>
        <form
          className="grid grid-cols-1 gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (person === null || userId === '') return
            close()
            run(
              () =>
                linkAccountAction({
                  venueId: view.venueId,
                  staffMemberId: person.id,
                  userId,
                }),
              {
                done: t('st_saved'),
                words: (error) => {
                  if (error === 'account_taken') {
                    // Without a name to give, the sentence that names nobody.
                    const other = view.accounts.find((account) => account.userId === userId)
                    return other?.linkedTo
                      ? t('sf_e_account', { other: other.linkedTo })
                      : undefined
                  }
                  return error === 'last_owner'
                    ? t('sf_e_last_owner_account', { name: person.name })
                    : undefined
                },
              },
            )
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('sf_link')}</DialogTitle>
          </DialogHeader>
          <Select value={userId} onValueChange={setUserId}>
            <SelectTrigger className="w-full" aria-label={t('sf_link')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {view.accounts.map((account) => (
                <SelectItem key={account.userId} value={account.userId}>
                  {account.name} · {account.email}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              {t('st_cancel')}
            </Button>
            <Button type="submit" disabled={pending || userId === ''}>
              {t('st_save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
