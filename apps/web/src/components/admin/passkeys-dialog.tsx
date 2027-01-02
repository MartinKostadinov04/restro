'use client'

// Somebody's own passkeys (#1280), from their name menu: what they are for, the ones they have, one
// more for the device in hand, and ending one. A shared device's menu has no such item; on a paired
// tablet where somebody signed in themselves it says why none can be added.
import { useRouter } from 'next/navigation'
import { useFormatter, useTranslations } from 'next-intl'
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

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
  addPasskey,
  type MyPasskey,
  type MyPasskeys,
  myPasskeys,
  type PhoneTrouble,
  passkeysHere,
  removePasskey,
} from '@/service/own-phone'

import { stopPushOnThisBrowser } from '@/service/push-device'
import { STAYS, useSignInAgain } from '@/service/use-settings-run'

interface PasskeysDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  /** Puts the focus back: the menu the dialog was opened from is gone by then. */
  readonly onClosed: () => void
}

export function PasskeysDialog({ open, onOpenChange, onClosed }: PasskeysDialogProps) {
  const t = useTranslations('user')
  const phones = useTranslations('ownerSettings')
  const screen = useTranslations('tonight')
  const trouble = useTranslations('phone.error')
  const format = useFormatter()
  const router = useRouter()
  const [mine, setMine] = useState<MyPasskeys | 'loading' | 'failed'>('loading')
  const [busy, setBusy] = useState(false)
  const [ending, setEnding] = useState<MyPasskey | null>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const again = useSignInAgain()

  const read = useCallback(async () => {
    const answer = await myPasskeys()
    setMine(answer.ok ? answer : 'failed')
  }, [])
  useEffect(() => {
    if (!open) return
    setMine('loading')
    void read()
  }, [open, read])

  const device = (passkey: MyPasskey) => passkey.device ?? t('passkey_device_other')
  const date = (passkey: MyPasskey) =>
    format.dateTime(new Date(passkey.addedAt), {
      dateStyle: 'medium',
      // Nobody's venue: the day where the person is.
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    })
  const sentence = (error: PhoneTrouble) => {
    if (error === 'already_here') return t('passkey_already_here')
    if (error === 'no_lock_or_unsupported') return t('passkey_no_lock')
    // Where the list offers to add one, only a tablet paired since then is refused so.
    if (error === 'unsupported') return t('passkey_on_tablet')
    return trouble(error === 'cancelled' || error === 'too_many' ? error : 'failed')
  }

  async function add() {
    setBusy(true)
    const answer = await addPasskey()
    if (answer.ok) {
      await read()
      toast.success(t('passkey_added'))
    } else if (answer.error === 'sign_in_again') again.ask(() => void add())
    else toast.error(sentence(answer.error), STAYS)
    setBusy(false)
  }

  async function remove(passkey: MyPasskey) {
    setBusy(true)
    const answer = await removePasskey(passkey.id)
    if (answer.ok && answer.signedOut) {
      // This sign-in went with it.
      await stopPushOnThisBrowser()
      router.replace('/login')
      router.refresh()
      return
    }
    // One that ended meanwhile is as gone as they wanted it.
    if (answer.ok || answer.error === 'phone_gone') {
      await read()
      toast.success(t('passkey_removed'))
    } else if (answer.error === 'sign_in_again') again.ask(() => void remove(passkey))
    else if (answer.error === 'too_many') toast.error(trouble('too_many'), STAYS)
    else toast.error(phones('err.failed'), STAYS)
    setBusy(false)
  }

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          data-testid="passkeys-dialog"
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            onClosed()
          }}
        >
          <DialogHeader>
            <DialogTitle ref={title} tabIndex={-1} className="outline-none">
              {t('passkeys')}
            </DialogTitle>
            <DialogDescription>{t('passkey_line')}</DialogDescription>
          </DialogHeader>
          {mine === 'loading' ? (
            <div className="h-11 animate-pulse rounded-lg bg-muted" aria-hidden />
          ) : mine === 'failed' ? (
            <div className="flex flex-wrap items-center gap-2" role="alert">
              <p className="flex-1 text-sm">{screen('sh_fail_t')}</p>
              <Button
                variant="outline"
                size="sm"
                className="phone:min-h-11"
                onClick={() => {
                  setMine('loading')
                  void read()
                }}
              >
                {screen('retry')}
              </Button>
            </div>
          ) : mine.passkeys.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('passkey_none')}</p>
          ) : (
            <ul className="max-h-[50dvh] divide-y overflow-y-auto rounded-lg border bg-card">
              {mine.passkeys.map((passkey) => (
                <li key={passkey.id} className="flex min-h-11 items-center gap-2 px-3 py-1">
                  <span className="min-w-0 flex-1 break-words">
                    <span className="font-medium">{device(passkey)}</span>
                    <span className="block text-xs text-muted-foreground">
                      {phones('sf_dev_since', { date: date(passkey) })}
                    </span>
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    className="phone:min-h-11"
                    disabled={busy}
                    aria-label={phones('sf_ph_end_label', {
                      device: device(passkey),
                      date: date(passkey),
                    })}
                    onClick={() => setEnding(passkey)}
                  >
                    {phones('sf_ph_end')}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {typeof mine === 'object' && mine.onTablet ? (
            <p className="text-sm">{t('passkey_on_tablet')}</p>
          ) : typeof mine === 'object' && mine.mayAdd && passkeysHere() ? (
            <DialogFooter>
              <Button disabled={busy} onClick={() => void add()}>
                {t('passkey_add')}
              </Button>
            </DialogFooter>
          ) : null}
        </DialogContent>
      </Dialog>
      <Dialog open={ending !== null} onOpenChange={(next) => !next && setEnding(null)}>
        <DialogContent
          onCloseAutoFocus={(event) => {
            // The passkey's own button may be gone with it.
            event.preventDefault()
            title.current?.focus()
          }}
        >
          {ending === null ? null : (
            <>
              <DialogHeader>
                <DialogTitle>{t('passkey_remove_q')}</DialogTitle>
                <DialogDescription>
                  {t(
                    typeof mine === 'object' && mine.byCode
                      ? 'passkey_remove_body_no_email'
                      : 'passkey_remove_body',
                  )}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setEnding(null)}>
                  {t('passkey_keep')}
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => {
                    setEnding(null)
                    void remove(ending)
                  }}
                >
                  {t('passkey_remove_go')}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
      {again.dialog}
    </>
  )
}
