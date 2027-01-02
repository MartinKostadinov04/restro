'use client'

// Staff and roles › Shared devices (#87, plan §3). A shared device is listed here: a paired one with
// the role it holds, which whoever may add tablets gives it with the one-time code (D153, #311),
// shown once and never again, and may change later.
import { useFormatter, useTranslations } from 'next-intl'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  addDeviceAction,
  cancelDeviceCodeAction,
  revokeSharedDeviceAction,
  setDeviceRoleAction,
} from '@/server/settings/staff-actions'
import type { StaffView } from '@/server/settings/staff-view'

import type { useSettingsRun } from '@/service/use-settings-run'

type Runner = ReturnType<typeof useSettingsRun>

export function StaffDevices({ view, runner }: { view: StaffView; runner: Runner }) {
  const t = useTranslations('ownerSettings')
  const format = useFormatter()
  const { pending, run } = runner
  const [stopping, setStopping] = useState<StaffView['devices'][number] | null>(null)
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  // The shipped "Shared tablet" role comes first in the list, and is preselected.
  const preselected = view.tabletRoles[0]?.ref
  const [picked, setPicked] = useState<string | undefined>(undefined)
  const roleId = picked ?? preselected
  const adds = view.may.includes('devices.add')
  const removes = view.may.includes('devices.remove')
  // The code, shown once (#311): kept only in this dialog's state, never stored or sent again.
  const [code, setCode] = useState<{ readonly code: string; readonly expiresAt: string } | null>(
    null,
  )
  const [address, setAddress] = useState('/pair')
  useEffect(() => setAddress(`${window.location.origin}/pair`), [])
  const { timeZone } = view
  const time = (at: string) => format.dateTime(new Date(at), { timeStyle: 'short', timeZone })
  const closeAdding = () => {
    setAdding(false)
    setCode(null)
    setName('')
    setPicked(undefined)
  }

  return (
    <section className="grid grid-cols-1 gap-3" aria-labelledby="staff-devices">
      <div className="flex flex-wrap items-center gap-3">
        <h3 id="staff-devices" className="flex-1 text-lg font-medium">
          {t('sf_devices')}
        </h3>
        {adds ? (
          <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
            {t('sf_dev_add')}
          </Button>
        ) : null}
      </div>
      {view.devices.length === 0 && view.pendingDevices.length === 0 ? null : (
        <ul className="divide-y rounded-lg border bg-card" data-testid="staff-devices">
          {view.devices.map((device) => (
            <li key={device.id} className="flex flex-wrap items-center gap-3 p-3">
              <div className="min-w-0 flex-1 basis-40">
                <p className="break-words font-medium">{device.name}</p>
                <p className="text-xs text-muted-foreground">
                  {device.paired ? `${t('sf_dev_paired')} · ` : ''}
                  {t('sf_dev_since', {
                    date: format.dateTime(new Date(device.since), {
                      dateStyle: 'medium',
                      timeZone,
                    }),
                  })}
                </p>
              </div>
              {/* One with no role does nothing until somebody picks another (`roleOfCode`). */}
              {!device.paired ? null : adds &&
                view.tabletRoles.length > 0 &&
                (device.role === null ||
                  view.tabletRoles.some((role) => role.ref === device.role?.ref)) ? (
                <Select
                  value={device.role?.ref ?? ''}
                  onValueChange={(next) =>
                    run(
                      () =>
                        setDeviceRoleAction({
                          venueId: view.venueId,
                          deviceId: device.id,
                          roleId: next,
                        }),
                      { done: t('st_saved') },
                    )
                  }
                  disabled={pending}
                >
                  <SelectTrigger
                    className="w-44 max-w-full"
                    aria-label={`${t('sf_role')}: ${device.name}`}
                  >
                    <SelectValue placeholder={t('sf_role')} />
                  </SelectTrigger>
                  <SelectContent>
                    {view.tabletRoles.map((role) => (
                      <SelectItem key={role.ref} value={role.ref}>
                        {role.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <span className="text-sm text-muted-foreground">{device.role?.name}</span>
              )}
              {device.isThisSession || !removes || (device.paired && !adds) ? null : (
                <Button variant="outline" size="sm" onClick={() => setStopping(device)}>
                  {device.paired ? t('sf_dev_remove') : t('sf_dev_stop')}
                </Button>
              )}
            </li>
          ))}
          {view.pendingDevices.map((device) => (
            <li
              key={device.id}
              className="flex flex-wrap items-center gap-3 p-3"
              data-testid="staff-device-pending"
            >
              <div className="min-w-0 flex-1 basis-40">
                <p className="break-words font-medium">{device.name}</p>
                <p className="text-xs text-muted-foreground">
                  {t('sf_dev_waiting', { time: time(device.expiresAt) })}
                </p>
              </div>
              {adds ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() =>
                    run(
                      () => cancelDeviceCodeAction({ venueId: view.venueId, deviceId: device.id }),
                      { done: t('st_saved') },
                    )
                  }
                >
                  {t('sf_dev_cancel')}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      <Dialog open={adding} onOpenChange={(open) => !open && closeAdding()}>
        <DialogContent>
          {code === null ? (
            <form
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault()
                const picked = roleId === undefined ? {} : { roleId }
                run(
                  () => addDeviceAction({ venueId: view.venueId, name: name.trim(), ...picked }),
                  {
                    onOk: (answer) => {
                      if (answer.ok) setCode({ code: answer.code, expiresAt: answer.expiresAt })
                    },
                  },
                )
              }}
            >
              <DialogHeader>
                <DialogTitle>{t('sf_dev_add')}</DialogTitle>
                <DialogDescription>{t('sf_dev_add_body')}</DialogDescription>
              </DialogHeader>
              <div className="grid gap-2">
                <Label htmlFor="device-name">{t('sf_dev_name')}</Label>
                <Input
                  id="device-name"
                  value={name}
                  maxLength={40}
                  placeholder={t('sf_dev_example')}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="device-role">{t('sf_role')}</Label>
                <Select value={roleId ?? ''} onValueChange={setPicked}>
                  <SelectTrigger id="device-role" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {view.tabletRoles.map((role) => (
                      <SelectItem key={role.ref} value={role.ref}>
                        {role.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={closeAdding}>
                  {t('st_cancel')}
                </Button>
                <Button type="submit" disabled={pending || name.trim() === ''}>
                  {t('sf_dev_add_go')}
                </Button>
              </DialogFooter>
            </form>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>{t('sf_dev_code_title')}</DialogTitle>
                <DialogDescription>
                  {t('sf_dev_code_body', { address, time: time(code.expiresAt) })}
                </DialogDescription>
              </DialogHeader>
              <p
                className="text-center font-mono text-3xl font-semibold tracking-widest"
                data-testid="staff-device-code"
              >
                {code.code}
              </p>
              <DialogFooter>
                <Button onClick={closeAdding}>{t('sf_dev_code_done')}</Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={stopping !== null} onOpenChange={(open) => !open && setStopping(null)}>
        <DialogContent>
          {stopping === null ? null : (
            <>
              <DialogHeader>
                <DialogTitle>{stopping.paired ? t('sf_dev_remove') : t('sf_dev_stop')}</DialogTitle>
                <DialogDescription>
                  {stopping.paired
                    ? t('sf_dev_remove_body', { device: stopping.name })
                    : t('sf_dev_stop_body', { device: stopping.name })}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setStopping(null)}>
                  {t('sf_keep')}
                </Button>
                <Button
                  disabled={pending}
                  onClick={() => {
                    const device = stopping
                    setStopping(null)
                    run(
                      () =>
                        revokeSharedDeviceAction({ venueId: view.venueId, deviceId: device.id }),
                      { done: t('st_saved') },
                    )
                  }}
                >
                  {stopping.paired ? t('sf_dev_remove') : t('sf_dev_stop')}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </section>
  )
}
