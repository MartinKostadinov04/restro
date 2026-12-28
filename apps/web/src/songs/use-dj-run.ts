'use client'

// How the DJ's writes run (#526), in the shape the other operational screens have:
//   - it worked: one short toast, with its Undo where the write can be taken back (the pattern's
//     "undo toast", fired by the client from the server action's result);
//   - it was refused: the error toast that stays, with a close button, and names the fix.
// Nothing here waits for a PIN: the DJ's taps are quick work on a shared booth device (D141's own
// test, `core/service/songs/commands.ts`). The screen reads the night again after every write, so
// it never keeps a guess.
import { unstable_rethrow } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useCallback, useState } from 'react'
import { toast } from 'sonner'

import type { SongWriteResult } from '@/server/songs/write'

/** How long a toast that worked and offers no Undo stays up: the admin's one duration. */
const DONE_MS = 8000

/** The write that puts a mark back, offered on the toast. */
export interface DjUndo {
  readonly act: () => Promise<SongWriteResult>
  readonly done: string | ((details: DjDetails) => string)
}

/** What the command answered, for a toast worded from what it did (#1088). */
export type DjDetails = Extract<SongWriteResult, { ok: true }>['details']

/** One write of the screen. */
export interface DjRunSpec {
  /** A stable id built from the thing changed, so a second tap updates the same toast. */
  readonly id: string
  /** The requests this write is about: their buttons wait while it runs. */
  readonly requestIds?: readonly string[]
  readonly act: () => Promise<SongWriteResult>
  /** The toast's line: fixed, or worded from the answer's details. */
  readonly done: string | ((details: DjDetails) => string)
  /** The Undo the toast offers, and for how long (a play-mark's own window). */
  readonly undo?: DjUndo
  readonly undoMs?: number
}

/** A write whose promise never came back is a refusal, not an unhandled rejection. */
async function attempt(write: () => Promise<SongWriteResult>): Promise<SongWriteResult> {
  try {
    return await write()
  } catch (error) {
    unstable_rethrow(error)
    return { ok: false, error: 'failed' }
  }
}

/** The sentence for a refused write: `songs.errors.<code>`, else the general one. */
export function useDjFailureText() {
  const t = useTranslations('songs')
  return useCallback(
    (error: string) => {
      const key = `errors.${error}`
      return t.has(key) ? t(key) : t('errors.failed')
    },
    [t],
  )
}

/**
 * The screen's write runner: `run` starts one; `waiting` holds the ids of the requests a write is
 * still running for; `after` reads the night again, whatever the answer was.
 */
export function useDjRun(after: () => void): {
  readonly run: (spec: DjRunSpec) => void
  readonly waiting: ReadonlySet<string>
} {
  const t = useTranslations('songs')
  const failureText = useDjFailureText()
  const [waiting, setWaiting] = useState<ReadonlySet<string>>(new Set())

  const run = useCallback(
    (spec: DjRunSpec) => {
      const ids = spec.requestIds ?? []
      setWaiting((now) => new Set([...now, ...ids]))
      void attempt(spec.act).then((result) => {
        setWaiting((now) => new Set([...now].filter((id) => !ids.includes(id))))
        if (!result.ok) {
          toast.error(failureText(result.error), {
            id: spec.id,
            duration: Number.POSITIVE_INFINITY,
            closeButton: true,
          })
          after()
          return
        }
        const undo = spec.undo
        toast.success(typeof spec.done === 'string' ? spec.done : spec.done(result.details), {
          id: spec.id,
          duration: spec.undoMs ?? DONE_MS,
          ...(undo === undefined
            ? {}
            : {
                action: {
                  label: t('toasts.undo'),
                  onClick: () => {
                    void attempt(undo.act).then((back) => {
                      if (back.ok) {
                        toast.success(
                          typeof undo.done === 'string' ? undo.done : undo.done(back.details),
                          { id: `${spec.id}:undo`, duration: DONE_MS },
                        )
                      } else {
                        toast.error(failureText(back.error), {
                          id: `${spec.id}:undo`,
                          duration: Number.POSITIVE_INFINITY,
                          closeButton: true,
                        })
                      }
                      after()
                    })
                  },
                },
              }),
        })
        after()
      })
    },
    [after, failureText, t],
  )

  return { run, waiting }
}
