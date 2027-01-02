'use client'

// Staff and roles › Roles (#1279): the organisation's roles as rows. A row opens the role in place;
// Copy makes a new one from it.
import { ChevronRightIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { WRAPS_FORM } from '@/lib/wrapping'
import { duplicateRoleAction } from '@/server/settings/staff-actions'
import type { StaffView } from '@/server/settings/staff-view'
import type { TeamRoleView, TeamView } from '@/server/settings/team-view'
import { SectionFailed } from '@/service/section-notices'
import type { useSettingsRun } from '@/service/use-settings-run'

import { placesText } from './places'
import { roleName } from './role-names'

type Runner = ReturnType<typeof useSettingsRun>

/** Where a role is used, as its own sentence; nothing for one nobody has. */
export function usedLine(
  t: ReturnType<typeof useTranslations<'ownerSettings'>>,
  role: TeamRoleView,
): string | null {
  if (role.usedAt.organization) return t('sf_used_org')
  const places = placesText(t, role.usedAt)
  return places === '' ? null : t('sf_used_at', { places })
}

export function RolesList({
  view,
  team,
  runner,
  onOpen,
}: {
  view: StaffView
  team: TeamView
  runner: Runner
  onOpen: (ref: string) => void
}) {
  const t = useTranslations('ownerSettings')
  const [copying, setCopying] = useState<TeamRoleView | null>(null)
  const names = (team.roles ?? []).map((role) => roleName(t, role.name, role.kind))
  return (
    <section className="grid grid-cols-1 gap-3" aria-labelledby="staff-roles">
      <h3 id="staff-roles" className="text-lg font-medium">
        {t('sf_roles')}
      </h3>
      {team.roles === null ? (
        <SectionFailed what="staff" />
      ) : (
        <ul className="divide-y rounded-lg border bg-card" data-testid="staff-roles">
          {team.roles.map((role) => {
            const name = roleName(t, role.name, role.kind)
            // Two rows that read the same are told apart by where they are used.
            const where = names.filter((other) => other === name).length > 1 && usedLine(t, role)
            return (
              <li key={role.ref} className="flex items-center gap-2 p-1 pr-3">
                <button
                  type="button"
                  data-role={role.ref}
                  className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-md p-2 text-left hover:bg-accent"
                  onClick={() => onOpen(role.ref)}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block break-words font-medium">{name}</span>
                    <span className="block text-xs text-muted-foreground">
                      {[
                        view.may.includes('people.see')
                          ? t('sf_role_people', { n: role.people })
                          : null,
                        role.kind === null ? null : t('sf_default'),
                        role.newPermissions.length === 0 ? null : t('sf_new'),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                    {where ? (
                      <span className="block text-xs text-muted-foreground">{where}</span>
                    ) : null}
                  </span>
                  <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                </button>
                {team.copyable.includes(role.ref) ? (
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={`${t('sf_copy')}: ${name}`}
                    onClick={() => setCopying(role)}
                  >
                    {t('sf_copy')}
                  </Button>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
      {copying === null ? null : (
        <CopyDialog role={copying} view={view} runner={runner} onClose={() => setCopying(null)} />
      )}
    </section>
  )
}

/** "Copy of {role}" and Save; it stays open, with what was typed, until the copy is made. */
export function CopyDialog({
  role,
  view,
  runner,
  onClose,
}: {
  role: TeamRoleView
  view: StaffView
  runner: Runner
  onClose: () => void
}) {
  const t = useTranslations('ownerSettings')
  const { pending, run } = runner
  const [name, setName] = useState(() =>
    t('sf_copy_name', { role: roleName(t, role.name, role.kind) }).slice(0, 40),
  )
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form
          className="grid grid-cols-1 gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (name.trim() === '' || pending) return
            run(
              () =>
                duplicateRoleAction({
                  venueId: view.venueId,
                  fromRoleId: role.ref,
                  name: name.trim(),
                }),
              {
                done: t('st_saved'),
                onOk: onClose,
                words: (error) =>
                  error === 'role_name_taken' ? t('sf_e_taken', { name: name.trim() }) : undefined,
              },
            )
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('sf_copy')}</DialogTitle>
          </DialogHeader>
          <div className="grid grid-cols-1 gap-2">
            <Label htmlFor="role-copy-name">{t('sf_name')}</Label>
            <Input
              id="role-copy-name"
              value={name}
              maxLength={40}
              autoFocus
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" className={WRAPS_FORM} onClick={onClose}>
              {t('st_cancel')}
            </Button>
            <Button type="submit" className={WRAPS_FORM} disabled={pending || name.trim() === ''}>
              {t('st_save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
