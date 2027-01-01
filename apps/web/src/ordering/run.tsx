'use client'

// How every write of Tonight runs (plan §3, §5): a quick one saves at once and answers with the
// 8-second toast; one that must name a person on a shared device first opens the PIN sheet, which
// is its confirmation — unless that person is already on the device, their own short session still
// live (D141 12.11, #324), in which case the write runs and the sheet opens only if the server asks
// for a PIN after all; only an answer that moves money gets no Undo (part 2's). A write, or an Undo,
// that would open a table outside opening hours is asked about first: only the server knows the
// hour, so its `outside_hours` answer opens the question, and a yes sends the same write again,
// confirmed, with the PIN already typed (#1338). The Undo sends the
// write's token back, and core refuses it after 30 seconds or when the thing changed (#219). A write
// that fails is the error toast that stays, with a close button, and the row stays where it was. A
// write that never reached the server (no connection, RR-78) is such a failure too.
import { unstable_rethrow } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react'
import { toast } from 'sonner'

import type { TonightResult, UndoToken } from '@/server/tonight/tables'

import { ConfirmDialog } from '@/service/confirm-dialog'
import { useFailureText } from '@/service/failure'
import { type PinLevel, PinSheet } from '@/service/pin-sheet'

type Accepted = Extract<TonightResult, { ok: true }>

/**
 * The token a write answered with (#219): the Log entry it wrote. The Undo sends it back, and core
 * refuses the Undo once the write is 30 seconds old or the thing was changed again since. Absent
 * when the write changed nothing.
 */
export function undoTokenOf(done: Accepted): UndoToken | undefined {
  const entry = done.details.undoEntry
  return typeof entry === 'number' ? { entry } : undefined
}

/** `undoWhen` for a write that offers Undo only when it wrote something (it has a token). */
export const wroteSomething = (done: Accepted) => undoTokenOf(done) !== undefined

/**
 * A write's answer, or `failed` when it never came: the action's promise rejected (RR-78). A redirect
 * (the sign-in ran out) is the router's, not a failed write.
 */
const attempt = (write: () => Promise<TonightResult>): Promise<TonightResult> =>
  write().catch((error: unknown): TonightResult => {
    unstable_rethrow(error)
    return { ok: false, error: 'failed' }
  })

/** One write. */
export interface RunSpec {
  /** A stable id built from the thing changed, so a second tap updates the toast. */
  readonly id: string
  /**
   * Present when a PIN must be entered first (a shared device, a write that names a person). With
   * `confirm`, the sheet is the confirmation of a money answer as well as the person's name, so it
   * opens even when the device remembers the person: nobody charges or releases a card by one tap
   * on a tablet (#324 keeps D141 12.11's "typed once" to the sheets that only name a person).
   */
  readonly pin?: {
    readonly level: PinLevel
    readonly title: string
    readonly body: string
    readonly confirm?: boolean
  }
  /** `confirmed` is set once the person said yes to opening outside opening hours (#1338). */
  readonly act: (pin?: string, confirmed?: true) => Promise<TonightResult>
  /** The table the write, or its Undo, may open: named in the question outside opening hours. */
  readonly table?: string
  /** The toast after it worked: a fixed line, or one read from what the write answered. */
  readonly done: string | ((done: Accepted) => string)
  /** A second line under the toast, read from the answer; none when it returns undefined. */
  readonly note?: (done: Accepted) => string | undefined
  /**
   * The inverse write, given what the write answered, its undo token and the PIN the write was
   * entered with (the same person undoes it, on a shared device); without one the toast has no
   * Undo. Send the token on, so core can refuse a late or stale Undo.
   */
  readonly undo?: (
    done: Accepted,
    token: UndoToken | undefined,
    pin: string | undefined,
    confirmed?: true,
  ) => Promise<TonightResult>
  /**
   * Whether the toast offers its Undo, given what the write answered: a repeat that changed
   * nothing (`changed: false`) must not undo someone else's mark. Left out: always.
   */
  readonly undoWhen?: (done: Accepted) => boolean
}

type Run = (spec: RunSpec) => void

/** The question before a table opens outside opening hours, and what a yes sends. */
interface OutsideAsk {
  readonly details: Readonly<Record<string, unknown>>
  /** The table's name; absent for "Open all", whose answer says how many it would open. */
  readonly table?: string | undefined
  readonly yes: () => void
}

/**
 * The write would open a table outside opening hours: the app asks, in its own dialog (#1338). The
 * reason comes from the server's answer; a no, or closing the dialog, changes nothing.
 */
function OutsideHoursDialog({ ask, onClose }: { ask: OutsideAsk; onClose: () => void }) {
  const t = useTranslations('tonight')
  const { reason, opensAt, count } = ask.details
  const why =
    reason === 'later'
      ? t('oh_later', { time: String(opensAt) })
      : reason === 'none'
        ? t('oh_none')
        : t('oh_closed')
  const words =
    typeof count === 'number'
      ? {
          title: t('oh_all_t', { k: count }),
          guests: t('oh_all_b', { k: count }),
          open: t('oh_all_do', { k: count }),
          keep: t('oh_all_no', { k: count }),
        }
      : {
          title: t('oh_t', { table: ask.table ?? '' }),
          guests: t('oh_b'),
          open: t('t_booked_do'),
          keep: t('t_booked_no'),
        }
  return (
    <ConfirmDialog
      title={words.title}
      body={`${why} ${words.guests}`}
      doLabel={words.open}
      keepLabel={words.keep}
      testId="tonight-outside-hours"
      busy={false}
      onDo={() => {
        onClose()
        ask.yes()
      }}
      onKeep={onClose}
    />
  )
}

const RunContext = createContext<{ readonly run: Run; readonly busy: boolean } | null>(null)

/** The runner of the screen's writes. */
export function useTonightRun() {
  const context = useContext(RunContext)
  if (context === null) throw new Error('useTonightRun outside <RunProvider>')
  return context
}

/**
 * The runner when there is one: a screen that only reads (a sheet opened where no write runs) has
 * none, and a control that writes is then left out instead of failing.
 */
export function useOptionalTonightRun() {
  return useContext(RunContext)
}

export function RunProvider({
  children,
  asks = true,
  device = false,
  source,
}: {
  children: ReactNode
  /**
   * Whether a write that names a person opens the PIN sheet before it runs. False on a shared
   * device whose person is still on it (their PIN started their own short session, D141 12.11,
   * #324): the write runs as that person and the sheet comes only if the server asks for a PIN —
   * the session ran out, or this one needs someone with more rights.
   */
  asks?: boolean
  /** A shared device: with nobody named, a refusal is about the tablet's own role. */
  device?: boolean
  /** The POS' name for `{source}` in a refusal's words. */
  source?: string
}) {
  const t = useTranslations('tonight')
  const failureText = useFailureText(source)
  const [asking, setAsking] = useState<{ spec: RunSpec; confirmed?: true } | null>(null)
  const [outside, setOutside] = useState<OutsideAsk | null>(null)
  const [busy, setBusy] = useState(false)

  const finish = useCallback(
    (spec: RunSpec, done: Accepted, pin?: string) => {
      const { undo } = spec
      // Whom a PIN named: the toast says so, on the tablet everyone shares (plan §5).
      const who = done.details.who
      const text = typeof spec.done === 'function' ? spec.done(done) : spec.done
      const note = spec.note?.(done)
      toast(typeof who === 'string' ? t('toast_who', { text, who }) : text, {
        id: spec.id,
        ...(note === undefined ? {} : { description: note }),
        ...(undo === undefined || spec.undoWhen?.(done) === false
          ? {}
          : {
              action: {
                label: t('undo'),
                onClick: () => {
                  const send = (confirmed?: true) => {
                    void attempt(() =>
                      confirmed === undefined
                        ? undo(done, undoTokenOf(done), pin)
                        : undo(done, undoTokenOf(done), pin, confirmed),
                    ).then((result) => {
                      if (result.ok) return
                      if (result.error === 'outside_hours') {
                        setOutside({
                          details: result.details ?? {},
                          table: spec.table,
                          yes: () => send(true),
                        })
                        return
                      }
                      toast.error(
                        failureText(result.error, result.retryAfterSeconds, result.details),
                        {
                          id: `${spec.id}:undo`,
                          duration: Number.POSITIVE_INFINITY,
                          closeButton: true,
                        },
                      )
                    })
                  }
                  send()
                },
              },
            }),
      })
    },
    [failureText, t],
  )

  const execute = useCallback(
    async (spec: RunSpec, pin?: string, confirmed?: true): Promise<TonightResult> => {
      setBusy(true)
      try {
        const result = await attempt(() =>
          confirmed === undefined ? spec.act(pin) : spec.act(pin, confirmed),
        )
        if (result.ok) finish(spec, result, pin)
        return result
      } finally {
        setBusy(false)
      }
    },
    [finish],
  )

  /** Sends the write, and says or asks what its answer needs. */
  const send = useCallback(
    (spec: RunSpec, pin?: string, confirmed?: true) => {
      void execute(spec, pin, confirmed).then((result) => {
        if (!result.ok) {
          // The person the device remembered may not do this one, or their session ran out: the
          // sheet opens now, so whoever may types theirs, instead of a dead end (#324).
          if (result.error === 'pin_required' && spec.pin !== undefined) {
            setAsking({ spec, ...(confirmed === undefined ? {} : { confirmed }) })
            return
          }
          if (result.error === 'outside_hours') {
            setOutside({
              details: result.details ?? {},
              table: spec.table,
              yes: () => send(spec, pin, true),
            })
            return
          }
          const error =
            device && pin === undefined && result.error === 'permission_denied'
              ? 'permission_denied_tablet'
              : result.error
          toast.error(failureText(error, result.retryAfterSeconds, result.details), {
            id: spec.id,
            duration: Number.POSITIVE_INFINITY,
            closeButton: true,
          })
        }
      })
    },
    [device, execute, failureText],
  )

  const run = useCallback<Run>(
    (spec) => {
      if (spec.pin !== undefined && (asks || spec.pin.confirm === true)) {
        setAsking({ spec })
        return
      }
      send(spec)
    },
    [asks, send],
  )

  const value = useMemo(() => ({ run, busy }), [run, busy])
  return (
    <RunContext.Provider value={value}>
      {children}
      {asking?.spec.pin === undefined ? null : (
        <PinSheet
          title={asking.spec.pin.title}
          body={asking.spec.pin.body}
          level={asking.spec.pin.level}
          onLeave={() => setAsking(null)}
          onSubmit={async (pin) => {
            const { spec, confirmed } = asking
            const result = await execute(spec, pin, confirmed)
            if (result.ok) setAsking(null)
            // The question takes the sheet's place, and a yes sends the PIN already typed.
            else if (result.error === 'outside_hours') {
              setAsking(null)
              setOutside({
                details: result.details ?? {},
                table: spec.table,
                yes: () => send(spec, pin, true),
              })
            }
            return result
          }}
        />
      )}
      {outside === null ? null : (
        <OutsideHoursDialog ask={outside} onClose={() => setOutside(null)} />
      )}
    </RunContext.Provider>
  )
}
