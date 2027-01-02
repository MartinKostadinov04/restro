'use client'

// One person's own phones (#1280), in their sheet: the phones, a one-time code for another one, and
// ending one. The code is shown once and kept only here, never stored or sent again; closing the
// dialog leaves it working, and the list shows the phone once it is in.
import { useRouter } from 'next/navigation'
import { useFormatter, useTranslations } from 'next-intl'
import { useEffect, useRef, useState } from 'react'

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
  addPhoneAction,
  cancelPhoneCodeAction,
  endPhoneAction,
  type PersonRead,
  readPhoneCodeAction,
} from '@/server/settings/staff-actions'
import type { useSettingsRun } from '@/service/use-settings-run'

type Runner = ReturnType<typeof useSettingsRun>
type Phone = PersonRead['phones'][number]

/** How often the dialog asks whether the phone is in. */
export const PHONE_CODE_ASKED_MS = 3000

interface Code {
  readonly codeId: string
  readonly code: string
  readonly expiresAt: string
  readonly state: 'waiting' | 'added' | 'over'
}

export function PersonPhones({
  known,
  venueId,
  timeZone,
  runner,
  words,
}: {
  known: PersonRead
  venueId: string
  /** The venue's. */
  timeZone: string
  runner: Runner
  words: (error: string) => string | undefined
}) {
  const t = useTranslations('ownerSettings')
  const log = useTranslations('tonight')
  const format = useFormatter()
  const router = useRouter()
  const { pending, run } = runner
  const { name } = known
  const [code, setCode] = useState<Code | null>(null)
  const [open, setOpen] = useState(false)
  const [ending, setEnding] = useState<Phone | null>(null)
  const adding = useRef<HTMLButtonElement>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const [address, setAddress] = useState('/phone')
  useEffect(() => setAddress(`${window.location.origin}/phone`), [])

  const time = (at: string) => format.dateTime(new Date(at), { timeStyle: 'short', timeZone })
  const device = (phone: Phone) => phone.device ?? t('sf_ph_kind_other')
  const date = (phone: Phone) =>
    format.dateTime(new Date(phone.addedAt), { dateStyle: 'medium', timeZone })
  const added = ({ givenBy, ...phone }: Phone) =>
    givenBy === null
      ? t('sf_dev_since', { date: date({ givenBy, ...phone }) })
      : t('sf_ph_added_by', {
          date: date({ givenBy, ...phone }),
          giver: givenBy === 'restro' ? log('lg_restro_team') : givenBy.name,
        })

  // Asked until the phone is in or the code is over, with the dialog closed too: the list waits for it.
  const waiting = code?.state === 'waiting' ? code.codeId : null
  const until = code === null ? 0 : Date.parse(code.expiresAt)
  useEffect(() => {
    if (waiting === null) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const ask = () => {
      timer = setTimeout(async () => {
        const answer = await readPhoneCodeAction({ venueId, codeId: waiting }).catch(() => null)
        if (stopped) return
        // No answer says nothing of the code, until its time is up.
        const silent = Date.now() > until ? 'over' : 'waiting'
        const state = answer?.ok === true && 'state' in answer ? answer.state : silent
        if (state === 'waiting') return ask()
        setCode((now) => (now?.codeId === waiting ? { ...now, state } : now))
        if (state === 'added') router.refresh()
      }, PHONE_CODE_ASKED_MS)
    }
    ask()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [waiting, until, venueId, router])

  function add() {
    run(() => addPhoneAction({ venueId, staffMemberId: known.id }), {
      words: (error) => (error === 'too_many_codes' ? t('sf_ph_e_many') : words(error)),
      onOk: (answer) => {
        if (!answer.ok) return
        const { codeId, code, expiresAt } = answer
        setCode({ codeId, code, expiresAt, state: 'waiting' })
        setOpen(true)
      },
    })
  }

  function cancel({ codeId }: Code) {
    run(() => cancelPhoneCodeAction({ venueId, codeId }), {
      words,
      onOk: () => {
        setOpen(false)
        setCode(null)
      },
    })
  }

  // Somebody with an account of their own adds phones themselves, which only helps whoever manages them.
  const addsOwn = known.ownAccount && known.mayEndPhone
  if (known.ownAccount && known.phones.length === 0 && !addsOwn) return null
  return (
    <section className="grid grid-cols-1 gap-2" data-testid="person-phones">
      <h4 ref={title} tabIndex={-1} className="font-medium outline-none">
        {t('sf_ph_title')}
      </h4>
      {addsOwn ? (
        <p className="text-sm text-muted-foreground">{t('sf_ph_own_account', { name })}</p>
      ) : null}
      {known.phones.length === 0 ? (
        known.ownAccount ? null : (
          <p className="text-sm text-muted-foreground">{t('sf_ph_none')}</p>
        )
      ) : (
        <ul className="divide-y rounded-lg border bg-card">
          {known.phones.map((phone) => (
            <li key={phone.id} className="flex min-h-11 items-center gap-2 px-3 py-1">
              <span className="min-w-0 flex-1 break-words">
                <span className="font-medium">{device(phone)}</span>
                <span className="block text-xs text-muted-foreground">{added(phone)}</span>
              </span>
              {known.mayEndPhone ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="phone:min-h-11"
                  disabled={pending}
                  aria-label={t('sf_ph_end_label', { device: device(phone), date: date(phone) })}
                  onClick={() => setEnding(phone)}
                >
                  {t('sf_ph_end')}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {known.mayAddPhone ? (
        <div>
          <Button
            ref={adding}
            variant="outline"
            size="sm"
            className="phone:min-h-11"
            disabled={pending}
            onClick={add}
          >
            {t('sf_ph_add')}
          </Button>
        </div>
      ) : null}

      <Dialog open={open && code !== null} onOpenChange={setOpen}>
        <DialogContent
          // What to do with a code is said only while there is one.
          {...(code?.state === 'waiting' ? {} : { 'aria-describedby': undefined })}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            adding.current?.focus()
          }}
        >
          {code === null ? null : (
            <>
              <DialogHeader>
                <DialogTitle className="break-words">{t('sf_ph_code_title', { name })}</DialogTitle>
                {code.state === 'waiting' ? (
                  <DialogDescription>
                    {t('sf_ph_code_body', { name, address, time: time(code.expiresAt) })}
                  </DialogDescription>
                ) : null}
              </DialogHeader>
              {code.state !== 'waiting' ? null : (
                <p
                  className="text-center font-mono text-3xl font-semibold tracking-widest"
                  data-testid="person-phone-code"
                >
                  {code.code}
                </p>
              )}
              <p className="text-sm text-muted-foreground" role="status">
                {code.state === 'added'
                  ? t('sf_ph_done_line')
                  : code.state === 'over'
                    ? t('sf_ph_code_over')
                    : t('sf_ph_waiting', { time: time(code.expiresAt) })}
              </p>
              <DialogFooter>
                {code.state === 'waiting' ? (
                  <Button variant="outline" disabled={pending} onClick={() => cancel(code)}>
                    {t('sf_dev_cancel')}
                  </Button>
                ) : null}
                <Button onClick={() => setOpen(false)}>{t('sf_dev_code_done')}</Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={ending !== null} onOpenChange={(next) => !next && setEnding(null)}>
        <DialogContent
          onCloseAutoFocus={(event) => {
            // The phone's own button may be gone with it.
            event.preventDefault()
            title.current?.focus()
          }}
        >
          {ending === null ? null : (
            <>
              <DialogHeader>
                <DialogTitle>{t('sf_ph_end_q')}</DialogTitle>
                <DialogDescription>{t('sf_ph_end_body', { name })}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setEnding(null)}>
                  {t('sf_ph_keep')}
                </Button>
                <Button
                  variant="destructive"
                  disabled={pending}
                  onClick={() => {
                    const phoneId = ending.id
                    setEnding(null)
                    run(() => endPhoneAction({ venueId, phoneId }), {
                      done: t('sf_ph_ended'),
                      words,
                      // Ended by somebody else meanwhile: the list is read again.
                      onFail: () => router.refresh(),
                    })
                  }}
                >
                  {t('sf_ph_end_go')}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </section>
  )
}
