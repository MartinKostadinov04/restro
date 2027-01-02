'use client'

// Runs one of the owner-settings server actions the same way everywhere (#87): the control waits
// while it works, a refusal shows its sentence in an error toast that stays, a success shows its
// sentence with Undo where the change can be put back (plans: "single reversible writes"), and a
// settings change older than 15 minutes since the password asks for it again (D122 §7) and then
// does the change: the existing sign-in (Better Auth's `signIn.email`), not a new form. Somebody who
// signs in with their phone confirms with its lock instead (#1280). A change that would end people's
// phones says how many first, and is made once that is agreed to.
import { isPhoneAccountEmail } from '@restro/core'
import { unstable_rethrow } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { type ReactNode, useCallback, useEffect, useRef, useState, useTransition } from 'react'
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
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { authClient } from '@/lib/auth-client'
import { returnToOrganization } from '@/server/actions'
import { signInByPasskey, signInTrouble } from '@/service/own-phone'

/** An error toast stays until it is closed. */
export const STAYS = { duration: Number.POSITIVE_INFINITY, closeButton: true }

/** What every action answers, as far as the runner reads it. */
export interface Answer {
  readonly ok: boolean
  readonly error?: string
  /** What a refusal carries for its sentence, such as the one thing that holds the change back. */
  readonly details?: unknown
}

/** What a run may ask for besides the action itself. */
export interface RunOptions<R extends Answer> {
  /** The success toast, or how to word it from the answer; none for a change that needs none. */
  readonly done?: string | ((answer: R) => string)
  /** A line of its own under the success toast. */
  readonly note?: string | ((answer: R) => string)
  /** Puts the change back; the toast then carries "Undo", unless the change ended phones for good. */
  readonly undo?: (endsPhones?: string) => Promise<R>
  /**
   * The name of the person the change, or its "Undo", gives more: the phones it would end are then
   * theirs, and not those of somebody who got a code from a person losing something.
   */
  readonly gives?: string
  readonly undoGives?: string
  /** The change is to a role itself: whoever holds it gains or loses, on either side of a code. */
  readonly editsRole?: boolean
  /** Called with the accepted answer. */
  readonly onOk?: (answer: R) => void
  /** Called when the change did not happen (the control returns to its saved value). */
  readonly onFail?: (error: string) => void
  /**
   * The password, or the yes to ending phones, was asked for and not given: the change will not be
   * made.
   */
  readonly onCancel?: () => void
  /**
   * Runs outside a transition, and `pending` stays false: a transition that lasts as long as the
   * action holds back every other one, the router's move to another screen with it.
   */
  readonly background?: boolean
  /** A sentence for a refusal this screen words itself (it names a person or a role). */
  readonly words?: Words
}

type Words = (error: string, details?: unknown) => string | undefined

/**
 * A change as `run` makes it. `endsPhones` says which phones somebody agreed to end with it, for an
 * action that can (`phones_would_end`).
 */
type Action<R extends Answer> = (endsPhones?: string) => Promise<R>

/** Refusal codes with a sentence of their own under `ownerSettings.err`. */
const KNOWN = new Set([
  'permission_denied',
  'own_sign_in_required',
  'pin_required',
  'actor_unknown',
  'venue_missing',
  'venue_archived',
  'busy',
  'invalid',
  'pin_unavailable',
  'staff_missing',
  'role_missing',
  'device_missing',
  'own_session_required',
  'role_read_only',
  'role_name_taken',
  'already_shared',
  'role_in_use',
  'role_changed',
  'permission_not_held',
  'pins_exhausted',
  'telegram_taken',
  'invalid_settings',
  'telegram_off',
  'telegram_failed',
  'no_group',
  'privacy_missing',
  'settings_missing',
  'closed_dates_full',
  'websites_full',
  'spot_missing',
  'module_off',
  'no_price',
  'owner_only',
  'too_many_codes',
  'account_missing',
])

/**
 * `run(action, options)` and the dialog that asks for the password again (render `dialog` once).
 * `email` is the signed-in person's.
 */
export function useSettingsRun(email: string) {
  const t = useTranslations('ownerSettings')
  const [pending, startTransition] = useTransition()
  const [asking, setAsking] = useState(false)
  // Every change the password is asked for, not only the latest: two can be on their way at once.
  const waiting = useRef<{ retry: () => void; cancel: (() => void) | undefined }[]>([])
  const taken = () => waiting.current.splice(0)
  // Changes that would end phones, asked about one after the other.
  const [ending, setEnding] = useState<
    readonly {
      phones: number
      gives: string | undefined
      editsRole: boolean | undefined
      go: () => void
      cancel: (() => void) | undefined
    }[]
  >([])
  const first = ending[0]
  const asked = useRef<typeof first>(undefined)
  const answerEnding = (go: boolean) => {
    // Once: closing the dialog says no too.
    if (first === undefined || asked.current === first) return
    asked.current = first
    setEnding((all) => all.slice(1))
    if (go) first.go()
    else first.cancel?.()
  }

  const sentence = useCallback(
    (error: string, words?: Words, details?: unknown): string => {
      const own = words?.(error, details)
      if (own !== undefined) return own
      return t(`err.${KNOWN.has(error) ? error : 'failed'}`)
    },
    [t],
  )

  const run = useCallback(
    <R extends Answer>(action: Action<R>, options: RunOptions<R> = {}, endsPhones?: string) => {
      const start = options.background
        ? (work: () => Promise<void>) => void work()
        : startTransition
      start(async () => {
        let answer: R
        try {
          answer = await action(endsPhones)
        } catch (error) {
          // A redirect or a not-found is the router's. Anything else (the connection is down, the
          // server failed) is a failed save: the screen and what was typed stay (RR-76).
          unstable_rethrow(error)
          toast.error(sentence('failed', options.words), STAYS)
          options.onFail?.('failed')
          return
        }
        if (!answer.ok) {
          const error = answer.error ?? 'failed'
          if (error === 'sign_in_again') {
            waiting.current.push({
              retry: () => run(action, options, endsPhones),
              cancel: options.onCancel,
            })
            setAsking(true)
            options.onFail?.(error)
            return
          }
          const phones = phonesIn(answer.details)
          if (error === 'phones_would_end' && phones !== null) {
            const go = () => run(action, options, phones.which)
            const { gives, editsRole, onCancel: cancel } = options
            setEnding((all) => [...all, { phones: phones.count, gives, editsRole, go, cancel }])
            options.onFail?.(error)
            return
          }
          toast.error(sentence(error, options.words, answer.details), STAYS)
          options.onFail?.(error)
          return
        }
        options.onOk?.(answer)
        if (options.done === undefined) return
        const undo = endsPhones === undefined ? options.undo : undefined
        const note =
          typeof options.note === 'function' ? options.note(answer) || undefined : options.note
        toast.success(typeof options.done === 'string' ? options.done : options.done(answer), {
          ...(note === undefined ? {} : { description: note }),
          ...(undo === undefined
            ? {}
            : {
                action: {
                  label: t('st_undo'),
                  onClick: () => run(undo, { words: options.words, gives: options.undoGives }),
                },
              }),
        })
      })
    },
    [sentence, t],
  )

  const dialog = (
    <>
      <SignInAgain
        open={asking}
        email={email}
        onOpenChange={(open) => {
          setAsking(open)
          if (!open) for (const one of taken()) one.cancel?.()
        }}
        onSignedIn={() => {
          setAsking(false)
          for (const one of taken()) one.retry()
        }}
      />
      <Dialog open={first !== undefined} onOpenChange={(open) => !open && answerEnding(false)}>
        <DialogContent>
          {first === undefined ? null : (
            <>
              <DialogHeader>
                <DialogTitle>{t('sf_phones_end_q', { n: first.phones })}</DialogTitle>
                <DialogDescription>
                  {first.gives !== undefined
                    ? t('sf_phones_end_given', { n: first.phones, name: first.gives })
                    : t(first.editsRole ? 'sf_phones_end_role' : 'sf_phones_end_body', {
                        n: first.phones,
                      })}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => answerEnding(false)}>
                  {t('sf_keep_role')}
                </Button>
                <Button variant="destructive" onClick={() => answerEnding(true)}>
                  {t('sf_phones_end_go', { n: first.phones })}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
  return { pending, run, dialog, sentence }
}

/** The phones a refused change would end, from what it answered: how many, and which. */
function phonesIn(details: unknown): { readonly count: number; readonly which: string } | null {
  const { phones, which } = (details ?? {}) as { phones?: unknown; which?: unknown }
  return typeof phones === 'number' && typeof which === 'string' ? { count: phones, which } : null
}

/**
 * The same password dialog for a screen that runs its actions itself (the organisation, POS
 * instances, a venue's name, address, deletion and purge, table codes): `ask(retry)` when an
 * action answers `sign_in_again`; after a fresh sign-in `retry` runs. Render `dialog` once.
 *
 * A form passes its submit as `latest` and calls `ask()`: the retry then runs the submit of the
 * latest render, so it sends what the form holds after the sign-in, not what it held when the
 * dialog opened (a closure from that render would save a value the person has since changed).
 */
export function useSignInAgain(latest?: () => void) {
  const t = useTranslations('ownerSettings')
  const [email, setEmail] = useState<string | null>(null)
  const again = useRef<(() => void) | null>(null)
  const current = useRef(latest)
  useEffect(() => {
    current.current = latest
  })
  const ask = useCallback(
    (retry?: () => void) => {
      again.current = retry ?? (() => current.current?.())
      // The address to sign in with is the signed-in person's own; read it only when needed. When
      // it cannot be read the dialog would never accept a password: say the change failed instead.
      const failed = () => {
        again.current = null
        toast.error(t('err.failed'), STAYS)
      }
      authClient.getSession().then(({ data }) => {
        if (data?.user.email) setEmail(data.user.email)
        else failed()
      }, failed)
    },
    [t],
  )
  const dialog = (
    <SignInAgain
      open={email !== null}
      email={email ?? ''}
      onOpenChange={(open) => {
        if (open) return
        setEmail(null)
        again.current = null
      }}
      onSignedIn={() => {
        setEmail(null)
        const retry = again.current
        again.current = null
        retry?.()
      }}
    />
  )
  return { ask, dialog }
}

interface SignInAgainProps {
  readonly open: boolean
  readonly email: string
  readonly onOpenChange: (open: boolean) => void
  readonly onSignedIn: () => void
}

/** A fresh sign-in, the way this person signs in, then the change goes through. */
function SignInAgain(props: SignInAgainProps): ReactNode {
  return isPhoneAccountEmail(props.email) ? <PhoneAgain {...props} /> : <PasswordAgain {...props} />
}

/**
 * Signs in again and stays in the same organisation. `again` answers what went wrong, or null; so does
 * `submit`, which has called `onSignedIn` by then.
 */
function useSameOrganization<Wrong extends string>({
  open,
  onSignedIn,
}: Pick<SignInAgainProps, 'open' | 'onSignedIn'>) {
  const [wrong, setWrong] = useState<Wrong | 'unknown' | null>(null)
  const [busy, setBusy] = useState(false)
  // The organisation the change is for, read once per opening: after a sign-in whose switch back
  // failed, the session reads the first organisation, so a second press must not read it again.
  const kept = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    if (!open) kept.current = undefined
  }, [open])

  async function submit(again: () => Promise<Wrong | 'unknown' | null>) {
    setBusy(true)
    setWrong(null)
    try {
      // A new session starts in the person's first organisation (auth.ts), so note the one in
      // use now and put the new session back there before the change is retried (C1). Without
      // it the change could land in another organisation: stop instead.
      if (kept.current === undefined) {
        const { data: before } = await authClient.getSession()
        if (!before) {
          setWrong('unknown')
          return
        }
        kept.current = before.session.activeOrganizationId ?? null
      }
      const organizationId = kept.current
      const trouble = await again()
      if (trouble !== null) {
        setWrong(trouble)
        return
      }
      if (organizationId !== null) {
        // Through our action: Better Auth's own route is closed over HTTP (auth.ts).
        const kept = await returnToOrganization(organizationId)
        if (!kept.ok) {
          setWrong('unknown')
          return
        }
      }
    } catch {
      // The connection dropped: say so and let the button be pressed again (C2, as RR-88).
      setWrong('unknown')
      return
    } finally {
      setBusy(false)
    }
    onSignedIn()
  }
  return { wrong, busy, submit }
}

/** "Confirm it's you": the lock of the phone they signed in with. */
function PhoneAgain({ open, onOpenChange, onSignedIn }: SignInAgainProps): ReactNode {
  const t = useTranslations('auth')
  const cancel = useTranslations('ownerSettings')('st_cancel')
  const { wrong, busy, submit } = useSameOrganization<'tooMany' | 'phone_gone'>({
    open,
    onSignedIn,
  })
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{t('confirm_title')}</DialogTitle>
        </DialogHeader>
        {wrong === null ? null : (
          <p className="text-sm text-destructive" role="alert">
            {t(`error.${wrong}`)}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {cancel}
          </Button>
          <Button
            disabled={busy}
            onClick={() =>
              void submit(async () => {
                const answer = await signInByPasskey('confirm')
                return answer.ok ? null : signInTrouble(answer.error)
              })
            }
          >
            {t('confirm_phone')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** "Enter your password to change settings". */
function PasswordAgain({ open, email, onOpenChange, onSignedIn }: SignInAgainProps): ReactNode {
  const t = useTranslations('ownerSettings')
  const [password, setPassword] = useState('')
  const { wrong, busy, submit } = useSameOrganization<'invalid' | 'tooMany'>({
    open,
    onSignedIn: () => {
      setPassword('')
      onSignedIn()
    },
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form
          method="post"
          onSubmit={(event) => {
            event.preventDefault()
            // The dialog may sit inside a screen's own form (a portal still bubbles in React).
            event.stopPropagation()
            void submit(async () => {
              const { error } = await authClient.signIn.email({ email, password })
              if (!error) return null
              return error.status === 429 ? 'tooMany' : error.status === 401 ? 'invalid' : 'unknown'
            })
          }}
          className="grid grid-cols-1 gap-4"
        >
          <DialogHeader>
            <DialogTitle>{t('st_password_title')}</DialogTitle>
            <DialogDescription>{t('st_password_line', { email })}</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-1 gap-2">
            <Label htmlFor="settings-password">{t('st_password')}</Label>
            <Input
              id="settings-password"
              type="password"
              autoComplete="current-password"
              autoFocus
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              aria-invalid={wrong === null ? undefined : true}
            />
            {wrong === null ? null : (
              <p className="text-sm text-destructive" role="alert">
                {t(`st_password_${wrong}`)}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t('st_cancel')}
            </Button>
            <Button type="submit" disabled={busy || password === ''}>
              {t('st_password_go')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
