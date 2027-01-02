'use client'

// "Your website" under Online booking on Settings › Reservations (#609, story 31): the club's own
// sites that may show the booking page in a frame, besides its own origin and the sites the
// operator's setting names (#581). A list of records, as #581 first planned it: "Add your website"
// is a one-field dialog, and removing one is one tap with the undo toast (it comes back with Undo).
// At most three; an address that is not `https://`, or has anything after the domain, is refused in
// a line that names the fix, before anything is sent. Both save at once through the website
// commands, which queue the venue's booking file: the page's framing rule follows once it is
// published. A role without `booking_settings.online` sees the list without the controls.
import { VENUE_WEBSITES_MAX, websiteOriginOf } from '@restro/core'
import { XIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { type FormEvent, useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Empty, EmptyDescription, EmptyHeader } from '@/components/ui/empty'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { addWebsiteAction, removeWebsiteAction } from '@/server/settings/reservations-actions'
import type { ReservationsView } from '@/server/settings/reservations-view'
import type { useSettingsRun } from '@/service/use-settings-run'

export function WebsitesBlock({
  view,
  runner,
  enabled,
}: {
  view: ReservationsView
  runner: ReturnType<typeof useSettingsRun>
  /** The person may change it and the venue's settings row exists. */
  enabled: boolean
}) {
  const t = useTranslations('ownerSettings')
  const { pending, run } = runner
  const websites = view.settings.websites
  const full = websites.length >= VENUE_WEBSITES_MAX
  const [open, setOpen] = useState(false)

  function remove(origin: string) {
    run(() => removeWebsiteAction({ venueId: view.venueId, origin }), {
      done: t('rs_web_removed'),
      undo: () => addWebsiteAction({ venueId: view.venueId, origin }),
    })
  }

  const addButton = (primary: boolean) =>
    enabled && !full ? (
      <Button
        variant={primary ? 'default' : 'outline'}
        className="h-auto max-w-full whitespace-normal py-2 text-left"
        disabled={pending}
        onClick={() => setOpen(true)}
        data-testid="rs-web-add"
      >
        {t('rs_web_add')}
      </Button>
    ) : null

  return (
    <div className="grid grid-cols-1 gap-3 p-3" data-testid="rs-web">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h3 className="min-w-0 break-words text-sm font-medium">{t('rs_web_h')}</h3>
        {websites.length > 0 ? addButton(false) : null}
      </div>

      {websites.length === 0 ? (
        <Empty data-testid="rs-web-empty">
          <EmptyHeader>
            <EmptyDescription>{t('rs_web_empty')}</EmptyDescription>
          </EmptyHeader>
          {addButton(true)}
        </Empty>
      ) : (
        <>
          <ul className="grid grid-cols-1 divide-y rounded-lg border">
            {websites.map((origin) => (
              <li
                key={origin}
                className="flex items-center justify-between gap-3 p-3"
                data-testid="rs-web-row"
                data-origin={origin}
              >
                <span className="min-w-0 break-all">{origin}</span>
                {enabled ? (
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={pending}
                    aria-label={t('rs_web_remove', { site: origin })}
                    onClick={() => remove(origin)}
                    data-testid="rs-web-remove"
                  >
                    <XIcon aria-hidden />
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
          {enabled && full ? (
            <p className="text-sm text-muted-foreground" data-testid="rs-web-full">
              {t('rs_web_full')}
            </p>
          ) : null}
        </>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        {open ? (
          <AddWebsite
            websites={websites}
            pending={pending}
            onAdd={(origin) => {
              setOpen(false)
              run(() => addWebsiteAction({ venueId: view.venueId, origin }), {
                done: t('rs_web_added'),
                undo: () => removeWebsiteAction({ venueId: view.venueId, origin }),
              })
            }}
          />
        ) : null}
      </Dialog>
    </div>
  )
}

/** The one-field dialog: the site's address. It is mounted on every opening, so it starts empty. */
function AddWebsite({
  websites,
  pending,
  onAdd,
}: {
  websites: readonly string[]
  pending: boolean
  onAdd: (origin: string) => void
}) {
  const t = useTranslations('ownerSettings')
  const [text, setText] = useState('')
  const [problem, setProblem] = useState<'shape' | 'listed' | null>(null)

  function submit(event: FormEvent) {
    event.preventDefault()
    const origin = websiteOriginOf(text)
    if (origin === null) return setProblem('shape')
    // Adding a site already listed would offer an Undo that removes it: say so instead.
    if (websites.includes(origin)) return setProblem('listed')
    onAdd(origin)
  }

  return (
    <DialogContent data-testid="rs-web-dialog">
      <form onSubmit={submit} className="grid grid-cols-1 gap-4" noValidate>
        <DialogHeader>
          <DialogTitle>{t('rs_web_add')}</DialogTitle>
          <DialogDescription>{t('rs_web_dialog_d')}</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-1 gap-2">
          <Label htmlFor="rs-web-address">{t('rs_web_address')}</Label>
          <Input
            id="rs-web-address"
            type="url"
            inputMode="url"
            autoComplete="url"
            spellCheck={false}
            placeholder="https://"
            value={text}
            autoFocus
            aria-invalid={problem === null ? undefined : true}
            aria-describedby={problem === null ? undefined : 'rs-web-problem'}
            data-testid="rs-web-address"
            onChange={(event) => {
              setText(event.target.value)
              setProblem(null)
            }}
          />
          {problem === null ? null : (
            <p id="rs-web-problem" className="text-sm text-destructive" role="alert">
              {t(problem === 'shape' ? 'rs_web_bad' : 'rs_web_listed')}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button type="submit" disabled={pending} data-testid="rs-web-confirm">
            {t('rs_web_confirm')}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  )
}
