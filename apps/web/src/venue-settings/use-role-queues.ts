'use client'

// Sends what `role-queue.ts` keeps, one save at a time (#1279). It lives with the page, not with an
// opened role, so going back to the list drops nothing; a reload or closing the tab is warned about.
import type { PermissionKey } from '@restro/core'
import { useTranslations } from 'next-intl'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

import { resetRoleAction, saveRoleAction } from '@/server/settings/staff-actions'
import { STAYS, type useSettingsRun } from '@/service/use-settings-run'
import {
  adopt,
  type Change,
  cancel,
  inverse,
  newRow,
  push,
  type RoleState,
  type Row,
  request,
  settle,
  shown,
  undoFits,
} from './role-queue'
import { listedKeys } from './role-ticks'

/** What the opened role says about one step of its own. */
export interface StepWords {
  /** The toast's second line for a stored step. */
  readonly note: (details: Record<string, unknown>) => string
  /** What a level left out, said with it and not again by its "Undo". */
  readonly leftLine?: string | null
  readonly words?: (error: string) => string | undefined
  /** It is stored. */
  readonly stored?: (roleId: string) => void
  /** It never will be: `error` says why, or `cancelled` for the password. */
  readonly dropped?: (error: string) => void
}

interface Queue {
  row: Row
  busy: boolean
  /** The password, or whether phones may end, is being asked for. */
  asked: boolean
  /** Something of this role was stored while the page was open. */
  saved: boolean
  readonly venueId: string
  readonly words: Map<number, StepWords>
  /** The toasts that still offer "Undo". */
  readonly undos: Map<string | number, Change>
}

export function useRoleQueues(runner: ReturnType<typeof useSettingsRun>, venueId: string) {
  const t = useTranslations('ownerSettings')
  const nothing = useTranslations('fill')
  const queues = useRef(new Map<string, Queue>())
  /** The page is gone: nobody can be asked for the password any more. */
  const gone = useRef(false)
  const [, setDrawn] = useState(0)
  const redraw = () => setDrawn((drawn) => drawn + 1)

  /** Everything waiting goes back, and the page says so. */
  function takeBack(queue: Queue) {
    const result = cancel(queue.row)
    queue.row = result.row
    queue.busy = false
    queue.asked = false
    for (const one of result.dropped) queue.words.get(one.id)?.dropped?.('cancelled')
    toast.error(queue.saved ? t('sf_not_saved') : nothing('cancelled'), STAYS)
    redraw()
  }
  const leave = useRef(takeBack)
  leave.current = takeBack

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if ([...queues.current.values()].some(({ row }) => row.steps.length > 0)) {
        event.preventDefault()
      }
    }
    window.addEventListener('beforeunload', warn)
    gone.current = false
    return () => {
      gone.current = true
      // The dialog leaves with the page: nobody is left to answer it.
      for (const queue of queues.current.values()) if (queue.asked) leave.current(queue)
      window.removeEventListener('beforeunload', warn)
    }
  }, [])

  /** Takes back the offers that would now contradict a later step, or change nothing. */
  function prune(queue: Queue) {
    for (const [id, undo] of queue.undos) {
      if (undoFits(queue.row, undo)) continue
      queue.undos.delete(id)
      toast.dismiss(id)
    }
  }

  function add(queue: Queue, change: Change, words: StepWords) {
    queue.row = push(queue.row, change)
    queue.words.set(queue.row.made, words)
    prune(queue)
    redraw()
    pump(queue)
  }

  function offer(queue: Queue, undo: Change | null, words: StepWords, note: string) {
    const id: string | number = toast.success(t('st_saved'), {
      ...(note === '' ? {} : { description: note }),
      ...(undo === null
        ? {}
        : {
            action: {
              label: t('st_undo'),
              onClick: () => {
                queue.undos.delete(id)
                if (undoFits(queue.row, undo)) add(queue, undo, words)
              },
            },
          }),
    })
    if (undo !== null) queue.undos.set(id, undo)
  }

  function pump(queue: Queue) {
    const step = queue.row.steps[0]
    if (queue.busy || step === undefined) return
    queue.busy = true
    const words = queue.words.get(step.id) as StepWords
    runner.run(
      (endsPhones) => {
        queue.asked = false
        const next = request(queue.row)
        if (next === null) return Promise.resolve({ ok: true as const, details: {} })
        const { kind, ...input } = next
        return kind === 'reset'
          ? resetRoleAction({ venueId: queue.venueId, roleId: input.roleId, endsPhones })
          : saveRoleAction({
              venueId: queue.venueId,
              ...(input as Omit<SaveInput, 'venueId'>),
              endsPhones,
            })
      },
      {
        background: true,
        editsRole: true,
        words: (error) =>
          words.words?.(error) ?? (error === 'invalid_command' ? t('err.invalid') : undefined),
        onOk: (answer) => {
          const details = ('details' in answer ? answer.details : {}) as Record<string, unknown>
          const added = listedKeys(details, 'added')
          const removed = listedKeys(details, 'removed')
          queue.row = settle(queue.row, {
            ok: true,
            roleId: details.roleId === undefined ? undefined : String(details.roleId),
            version: details.version === undefined ? undefined : Number(details.version),
            added,
            removed,
          }).row
          queue.busy = false
          queue.saved = true
          prune(queue)
          const undoable =
            step.kind === 'ticks' &&
            details.undoable !== false &&
            details.ownPhonesEnded === undefined &&
            added.length + removed.length > 0
          const note = [words.note(details), step.kind === 'ticks' ? words.leftLine : null]
            .filter(Boolean)
            .join(' ')
          // An "Undo" offers none of its own, and says only what went along with it.
          if (step.kind !== 'undo' || note !== '') {
            offer(queue, undoable ? inverse(added, removed) : null, words, note)
          }
          words.stored?.(queue.row.stored.ref)
          redraw()
          pump(queue)
        },
        onFail: (error) => {
          // The password, or the phones it would end, is asked about; the row waits, still busy, and
          // goes on after it.
          if (error === 'sign_in_again' || error === 'phones_would_end') {
            if (gone.current) return takeBack(queue)
            queue.asked = true
            return redraw()
          }
          const result = settle(queue.row, { ok: false, error })
          queue.row = result.row
          queue.busy = false
          for (const one of result.dropped) queue.words.get(one.id)?.dropped?.(error)
          prune(queue)
          redraw()
          pump(queue)
        },
        onCancel: () => takeBack(queue),
      },
    )
  }

  /** One role's row, under a name that stays when a default role gets its id. */
  return function queueOf(key: string, page: RoleState) {
    const id = `${venueId}:${key}`
    let queue = queues.current.get(id)
    if (queue === undefined) {
      queue = {
        row: newRow(page),
        busy: false,
        asked: false,
        saved: false,
        venueId,
        words: new Map(),
        undos: new Map(),
      }
      queues.current.set(id, queue)
    }
    queue.row = adopt(queue.row, page)
    const own = queue
    return {
      state: shown(own.row),
      waiting: own.row.steps.length > 0,
      ticks: (
        added: readonly PermissionKey[],
        removed: readonly PermissionKey[],
        words: StepWords,
      ) => add(own, { kind: 'ticks', add: added, remove: removed }, words),
      rename: (name: string, words: StepWords) => add(own, { kind: 'name', name }, words),
      reset: (permissions: readonly PermissionKey[], words: StepWords) => {
        // An older "Undo" would answer to ticks the reset takes away.
        for (const id of own.undos.keys()) toast.dismiss(id)
        own.undos.clear()
        add(own, { kind: 'reset', permissions }, words)
      },
    }
  }
}

type SaveInput = Parameters<typeof saveRoleAction>[0]
export type RoleQueue = ReturnType<ReturnType<typeof useRoleQueues>>
