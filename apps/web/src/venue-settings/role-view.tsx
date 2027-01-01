'use client'

// One role, opened in place (#1279): every permission of the list in its groups, with a search, and
// per group "None", "View only" and "Everything". Each tick or choice is one `role.save` with Undo,
// sent with the version on the screen, so a change somebody else made meanwhile is never written
// over. What the viewer may not change is locked and says why.
import {
  PERMISSION_GROUPS,
  PERMISSION_LIST,
  type PermissionGroup,
  type PermissionKey,
  shippedRole,
} from '@restro/core'
import { ChevronDownIcon, ChevronLeftIcon } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { useEffect, useId, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { WRAPS_FORM } from '@/lib/wrapping'
import { archiveRoleAction, resetRoleAction, saveRoleAction } from '@/server/settings/staff-actions'
import type { StaffView } from '@/server/settings/staff-view'
import type { TeamRoleView, TeamVenueView, TeamView } from '@/server/settings/team-view'
import type { useSettingsRun } from '@/service/use-settings-run'

import { onlyHere, placesText } from './places'
import { roleName } from './role-names'
import {
  AREAS,
  blockedBy,
  type Choice,
  groupChoices,
  groupKeys,
  type Lang,
  type Limits,
  listedKeys,
  searchKeys,
} from './role-ticks'
import { CopyDialog, usedLine } from './roles-list'

type Runner = ReturnType<typeof useSettingsRun>

const CHOICE_WORDS = { none: 'sf_none', view: 'sf_view_only', all: 'sf_everything' } as const
const MODULE_WORDS = {
  ordering: 'md_ordering',
  reservations: 'md_reservations',
  song_requests: 'md_song_requests',
} as const

export function RoleView({
  view,
  team,
  role,
  runner,
  onBack,
  onRef,
}: {
  view: StaffView
  team: TeamView
  role: TeamRoleView
  runner: Runner
  onBack: () => void
  /** A default role gets its id with its first save. */
  onRef: (ref: string) => void
}) {
  const t = useTranslations('ownerSettings')
  const lang = useLocale() as Lang
  const { pending, run } = runner
  const heading = useRef<HTMLHeadingElement>(null)
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<ReadonlySet<PermissionGroup>>(new Set())
  const [draft, setDraft] = useState<string | null>(null)
  const [copying, setCopying] = useState(false)
  const [resetting, setResetting] = useState(false)
  useEffect(() => heading.current?.focus(), [])

  const name = roleName(t, role.name, role.kind)
  const here = view.venueId
  const owner = role.kind === 'owner'
  const edits = view.may.includes('roles.edit')
  const editable = !owner && edits && role.viewer.cantEditAt === null
  const limits: Limits = {
    held: new Set(role.permissions),
    cantAdd: role.viewer.cantAdd,
    holderHoldsMore: role.viewer.holderHoldsMore,
  }

  /** Why nothing here can be changed, or what can't. */
  function notice(): string | null {
    if (owner) return t('sf_owner_fixed')
    const at = role.viewer.cantEditAt
    if (!edits || (at !== null && onlyHere(at, here) && role.onlyAt !== null)) {
      return t('sf_look_only')
    }
    if (at !== null) {
      if (at.organization) {
        return t(
          team.copyable.includes(role.ref) ? 'sf_org_role_locked' : 'sf_org_role_locked_only',
        )
      }
      return onlyHere(at, here)
        ? t('sf_look_only')
        : t('sf_used_elsewhere', { places: placesText(t, at) })
    }
    return role.viewer.holderHoldsMore ? t('sf_holder_more') : null
  }

  /** The toast's second line: what came or went along, and what had to stay. */
  function also(details: Record<string, unknown>, leftLine: string | null) {
    const labels = (keys: readonly PermissionKey[]) =>
      keys.map((key) => PERMISSION_LIST[key].label[lang]).join(', ')
    const added = listedKeys(details, 'alsoAdded')
    const removed = listedKeys(details, 'alsoRemoved')
    return [
      added.length === 0 ? null : t('sf_also_added', { list: labels(added) }),
      removed.length === 0 ? null : t('sf_also_removed', { list: labels(removed) }),
      leftLine,
    ]
      .filter(Boolean)
      .join(' ')
  }

  function save(
    add: readonly PermissionKey[],
    remove: readonly PermissionKey[],
    leftLine: string | null = null,
  ) {
    if (pending) return
    let saved: Record<string, unknown> = {}
    run(
      () =>
        saveRoleAction({
          venueId: here,
          roleId: role.ref,
          version: role.version,
          add: [...add],
          remove: [...remove],
        }),
      {
        done: t('st_saved'),
        note: (answer) => (answer.ok ? also(answer.details, leftLine) : ''),
        onOk: (answer) => {
          if (!answer.ok) return
          saved = answer.details
          if (saved.roleId !== role.ref) onRef(String(saved.roleId))
        },
        undo: () =>
          saveRoleAction({
            venueId: here,
            roleId: String(saved.roleId),
            version: Number(saved.version),
            add: listedKeys(saved, 'removed'),
            remove: listedKeys(saved, 'added'),
            exactly: true,
          }),
      },
    )
  }

  function rename(next: string) {
    if (pending) return
    if (next === role.name || next === '') return setDraft(null)
    run(
      () =>
        saveRoleAction({
          venueId: here,
          roleId: role.ref,
          version: role.version,
          name: next,
          add: [],
          remove: [],
        }),
      {
        done: t('st_saved'),
        onOk: () => setDraft(null),
        words: (error) =>
          error === 'role_name_taken' ? t('sf_e_taken', { name: next }) : undefined,
      },
    )
  }

  const used = usedLine(t, role)
  const top = notice()
  // The venues a switched-off module is named for: where the role is used, else this one.
  const places: readonly TeamVenueView[] = team.venues.filter((venue) =>
    role.usedAt.organization || role.usedAt.venues.length === 0
      ? role.usedAt.organization || venue.id === here
      : role.usedAt.venues.some(({ id }) => id === venue.id),
  )
  const found = AREAS.map((area) => ({
    ...area,
    groups: area.groups
      .map((group) => {
        const keys = groupKeys(group, owner)
        return { group, keys, shown: searchKeys(query, lang, group, keys) }
      })
      .filter(({ shown }) => shown.length > 0),
  })).filter((area) => area.groups.length > 0)

  return (
    <div className="grid grid-cols-1 gap-4" data-testid="role-view">
      <div>
        <Button variant="ghost" size="sm" className={WRAPS_FORM} onClick={onBack}>
          <ChevronLeftIcon aria-hidden />
          {t('sf_title')}
        </Button>
      </div>
      <div className="grid grid-cols-1 gap-2">
        <h3 ref={heading} tabIndex={-1} className="break-words text-lg font-semibold outline-none">
          {name}
        </h3>
        <p className="text-sm text-muted-foreground" data-testid="role-used">
          {[used, t('sf_role_people', { n: role.people })].filter(Boolean).join(' · ')}
        </p>
        {role.kind === 'shared_tablet' ? (
          <p className="text-sm text-muted-foreground">{t('sf_tablet_line')}</p>
        ) : null}
        {top === null ? null : (
          <p className="text-sm text-muted-foreground" data-testid="role-notice">
            {top}
          </p>
        )}
        {editable && role.kind === null ? (
          <form
            onSubmit={(event) => {
              event.preventDefault()
              rename((draft ?? role.name).trim())
            }}
          >
            <Input
              aria-label={t('sf_name')}
              value={draft ?? role.name}
              maxLength={40}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setDraft(null)
              }}
            />
          </form>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {team.copyable.includes(role.ref) ? (
            <Button variant="outline" size="sm" onClick={() => setCopying(true)}>
              {t('sf_copy')}
            </Button>
          ) : null}
          {editable && role.kind !== null && role.edited ? (
            <Button
              variant="outline"
              size="sm"
              className={WRAPS_FORM}
              onClick={() => setResetting(true)}
            >
              {t('sf_reset')}
            </Button>
          ) : null}
          {edits && role.viewer.mayDelete ? (
            <Button
              variant="outline"
              size="sm"
              className={WRAPS_FORM}
              disabled={pending}
              onClick={() =>
                run(() => archiveRoleAction({ venueId: here, roleId: role.ref }), {
                  done: t('st_saved'),
                  onOk: onBack,
                  words: (error) => (error === 'role_in_use' ? t('sf_e_in_use') : undefined),
                })
              }
            >
              {t('sf_archive_role')}
            </Button>
          ) : null}
        </div>
      </div>

      <Input
        type="search"
        className="sticky top-14 z-10 bg-background"
        value={query}
        placeholder={t('sf_search_perm')}
        aria-label={t('sf_search_perm')}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setQuery('')
        }}
      />
      {found.length === 0 ? (
        <div className="grid grid-cols-1 justify-items-start gap-2" data-testid="role-no-match">
          <p className="text-sm text-muted-foreground">{t('sf_search_none', { query })}</p>
          <Button variant="outline" size="sm" onClick={() => setQuery('')}>
            {t('sf_search_clear')}
          </Button>
        </div>
      ) : null}

      {found.map((area) => (
        <section key={area.id} className="grid grid-cols-1 gap-2">
          <h4 className="text-sm font-medium text-muted-foreground">{area.label[lang]}</h4>
          <div className="divide-y rounded-lg border bg-card">
            {area.groups.map(({ group, keys, shown }) => (
              <Group
                key={group}
                group={group}
                keys={keys}
                shown={shown}
                open={query.trim() !== '' || open.has(group)}
                onOpenChange={(next) =>
                  setOpen((now) => {
                    const after = new Set(now)
                    if (next) after.add(group)
                    else after.delete(group)
                    return after
                  })
                }
                role={role}
                limits={limits}
                owner={owner}
                editable={editable}
                pending={pending}
                places={places}
                here={here}
                onSave={save}
              />
            ))}
          </div>
        </section>
      ))}

      {copying ? (
        <CopyDialog role={role} view={view} runner={runner} onClose={() => setCopying(false)} />
      ) : null}
      <Dialog open={resetting} onOpenChange={setResetting}>
        <DialogContent className="max-h-[85dvh] overflow-y-auto">
          {resetting && role.kind !== null ? (
            <>
              <DialogHeader>
                <DialogTitle>{t('sf_reset_q', { role: name })}</DialogTitle>
                <DialogDescription data-testid="role-reset-body">
                  {t('sf_reset_body', {
                    role: name,
                    list: shippedRole(role.kind as Parameters<typeof shippedRole>[0])
                      .permissions.map((key) => PERMISSION_LIST[key].label[lang])
                      .join(', '),
                  })}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setResetting(false)}>
                  {t('sf_reset_keep')}
                </Button>
                <Button
                  disabled={pending}
                  onClick={() => {
                    setResetting(false)
                    run(() => resetRoleAction({ venueId: here, roleId: role.ref }), {
                      done: t('st_saved'),
                    })
                  }}
                >
                  {t('sf_reset_go')}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  )
}

function Group({
  group,
  keys,
  shown,
  open,
  onOpenChange,
  role,
  limits,
  owner,
  editable,
  pending,
  places,
  here,
  onSave,
}: {
  group: PermissionGroup
  /** All of the group the role view shows, and those of them the search found. */
  keys: readonly PermissionKey[]
  shown: readonly PermissionKey[]
  open: boolean
  onOpenChange: (open: boolean) => void
  role: TeamRoleView
  limits: Limits
  owner: boolean
  editable: boolean
  pending: boolean
  places: readonly TeamVenueView[]
  here: string
  onSave: (
    add: readonly PermissionKey[],
    remove: readonly PermissionKey[],
    leftLine?: string | null,
  ) => void
}) {
  const t = useTranslations('ownerSettings')
  const lang = useLocale() as Lang
  const id = useId()
  const has = (key: PermissionKey) => owner || limits.held.has(key)
  const held = keys.filter(has).length
  const { selected, choices } = groupChoices(group, limits)
  const count = t('sf_group_count', { held, total: keys.length })
  const fresh = keys.some((key) => role.newPermissions.includes(key))

  function choose(choice: Choice) {
    const picked = choices.find((one) => one.choice === choice)
    if (picked === undefined || picked.locked !== null || choice === selected) return
    const leftLine =
      picked.left === 0
        ? null
        : t(choice === 'all' ? 'sf_left_out' : 'sf_left_as_is', { n: picked.left })
    if (picked.add.length === 0 && picked.remove.length === 0) return
    onSave(picked.add, picked.remove, leftLine)
  }

  /** Why an unticked box can't be ticked. */
  function why(key: PermissionKey): string | null {
    if (!editable || has(key)) return null
    const blocked = blockedBy(limits, key)
    if (blocked === null) return null
    const at = role.viewer.cantAdd[blocked]
    return at === undefined || onlyHere(at, here)
      ? t('sf_cant_give')
      : t('sf_missing_there', { places: placesText(t, at) })
  }

  return (
    <Collapsible open={open} onOpenChange={onOpenChange} data-testid={`group-${group}`}>
      <CollapsibleTrigger className="flex min-h-11 w-full flex-wrap items-center gap-x-3 p-3 text-left">
        <span className="min-w-0 flex-1 break-words font-medium">
          {PERMISSION_GROUPS[group].label[lang]}
          {fresh ? <span className="ml-2 text-xs text-muted-foreground">{t('sf_new')}</span> : null}
        </span>
        <span className="text-sm text-muted-foreground">{count}</span>
        <ChevronDownIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      </CollapsibleTrigger>
      <CollapsibleContent className="grid grid-cols-1 gap-1 px-3 pb-3">
        {editable ? (
          <div
            role="radiogroup"
            aria-label={PERMISSION_GROUPS[group].label[lang]}
            aria-describedby={`${id}-count`}
            className="flex flex-wrap gap-x-4"
          >
            <span id={`${id}-count`} className="sr-only">
              {count}
            </span>
            {choices.map((choice) => (
              <label key={choice.choice} className="flex min-h-11 items-center gap-2 text-sm">
                <input
                  type="radio"
                  name={id}
                  checked={selected === choice.choice}
                  aria-disabled={choice.locked !== null}
                  aria-describedby={choice.locked === null ? undefined : `${id}-${choice.choice}`}
                  onChange={() => choose(choice.choice)}
                  className="size-4 accent-primary aria-disabled:opacity-50"
                />
                <span className={choice.locked === null ? '' : 'text-muted-foreground'}>
                  {t(CHOICE_WORDS[choice.choice])}
                </span>
                {choice.locked === null ? null : (
                  <span id={`${id}-${choice.choice}`} className="sr-only">
                    {t(choice.locked)}
                  </span>
                )}
              </label>
            ))}
          </div>
        ) : null}
        <ul className="grid grid-cols-1">
          {shown.map((key) => {
            const entry = PERMISSION_LIST[key]
            const ticked = has(key)
            const reason = why(key)
            const locked = !editable || reason !== null || (ticked && limits.holderHoldsMore)
            const added = role.newPermissions.includes(key)
            const notes = [
              added ? t('sf_perm_new') : null,
              entry.place === 'org' ? t('sf_org_only') : null,
              entry.signIn === 'own' || entry.signIn === 'fresh' ? t('sf_counts_none_own') : null,
              ...(entry.module === null
                ? []
                : places
                    .filter((venue) => venue.modulesOff.includes(entry.module as never))
                    .map((venue) =>
                      t('sf_module_off', {
                        module: t(MODULE_WORDS[entry.module as keyof typeof MODULE_WORDS]),
                        venue: venue.name,
                      }),
                    )),
              reason,
            ].filter((note): note is string => note !== null)
            return (
              <li key={key}>
                <label
                  htmlFor={`${id}-box-${key}`}
                  className="flex min-h-11 items-start gap-3 py-2"
                >
                  <Checkbox
                    id={`${id}-box-${key}`}
                    checked={ticked}
                    aria-disabled={locked}
                    aria-describedby={notes.length === 0 ? undefined : `${id}-${key}`}
                    aria-label={entry.label[lang]}
                    className="mt-0.5 aria-disabled:opacity-50"
                    onCheckedChange={(next) => {
                      if (locked || pending) return
                      if (next === true) onSave([key], [])
                      else onSave([], [key])
                    }}
                  />
                  <span className="min-w-0">
                    <span className="block break-words text-sm">
                      {entry.label[lang]}
                      {added ? (
                        <span className="ml-2 text-xs text-muted-foreground">{t('sf_new')}</span>
                      ) : null}
                    </span>
                    {notes.length === 0 ? null : (
                      <span id={`${id}-${key}`} className="block text-xs text-muted-foreground">
                        {notes.join(' ')}
                      </span>
                    )}
                  </span>
                </label>
              </li>
            )
          })}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
}
