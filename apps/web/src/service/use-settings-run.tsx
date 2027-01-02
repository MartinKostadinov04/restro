'use client'

// Runs one of the owner-settings server actions the same way everywhere (#87): the control waits
// while it works, a refusal shows its sentence in an error toast that stays, a success shows its
// sentence with Undo where the change can be put back (plans: "single reversible writes"), and a
// settings change older than 15 minutes since the password asks for it again (D122 §7) and then
// does the change: the existing sign-in (Better Auth's `signIn.email`), not a new form.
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
  /** Puts the change back; the toast then carries "Undo". */
  readonly undo?: () => Promise<R>
  /** Called with the accepted answer. */
  readonly onOk?: (answer: R) => void
  /** Called when the change did not happen (the control returns to its saved value). */
  readonly onFail?: (error: string) => void
  /** The password was asked for and not given: the change will not be made. */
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
  'account_unknown',
  'role_read_only',
  'role_name_taken',
  'account_taken',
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
  'staff_account_required',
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

  const sentence = useCallback(
    (error: string, words?: Words, details?: unknown): string => {
      const own = words?.(error, details)
      if (own !== undefined) return own
      return t(`err.${KNOWN.has(error) ? error : 'failed'}`)
    },
    [t],
  )

  const run = useCallback(
    <R extends Answer>(action: () => Promise<R>, options: RunOptions<R> = {}) => {
      const start = options.background
        ? (work: () => Promise<void>) => void work()
        : startTransition
      start(async () => {
        let answer: R
        try {
          answer = await action()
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
            waiting.current.push({ retry: () => run(action, options), cancel: options.onCancel })
            setAsking(true)
            options.onFail?.(error)
            return
          }
          toast.error(sentence(error, options.words, answer.details), STAYS)
          options.onFail?.(error)
          return
        }
        options.onOk?.(answer)
        if (options.done === undefined) return
        const { undo } = options
        const note =
          typeof options.note === 'function' ? options.note(answer) || undefined : options.note
        toast.success(typeof options.done === 'string' ? options.done : options.done(answer), {
          ...(note === undefined ? {} : { description: note }),
          ...(undo === undefined
            ? {}
            : {
                action: {
                  label: t('st_undo'),
                  onClick: () => run(undo, { words: options.words }),
                },
              }),
        })
      })
    },
    [sentence, t],
  )

  const dialog = (
    <PasswordAgain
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
  )
  return { pending, run, dialog, sentence }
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
    <PasswordAgain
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

/** "Enter your password to change settings": a fresh sign-in, then the change goes through. */
function PasswordAgain({
  open,
  email,
  onOpenChange,
  onSignedIn,
}: {
  open: boolean
  email: string
  onOpenChange: (open: boolean) => void
  onSignedIn: () => void
}): ReactNode {
  const t = useTranslations('ownerSettings')
  const [password, setPassword] = useState('')
  const [wrong, setWrong] = useState<'invalid' | 'tooMany' | 'unknown' | null>(null)
  const [busy, setBusy] = useState(false)
  // The organisation the change is for, read once per opening: after a sign-in whose switch back
  // failed, the session reads the first organisation, so a second press must not read it again.
  const kept = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    if (!open) kept.current = undefined
  }, [open])

  async function submit() {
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
      const { error } = await authClient.signIn.email({ email, password })
      if (error) {
        setWrong(error.status === 429 ? 'tooMany' : error.status === 401 ? 'invalid' : 'unknown')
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
    setPassword('')
    onSignedIn()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form
          method="post"
          onSubmit={(event) => {
            event.preventDefault()
            // The dialog may sit inside a screen's own form (a portal still bubbles in React).
            event.stopPropagation()
            void submit()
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
