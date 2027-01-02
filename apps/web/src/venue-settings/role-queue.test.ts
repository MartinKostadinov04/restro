// What is kept of one person's changes to a role (#1279): whatever is pressed and whatever the
// server answers, the screen ends as what is stored, and every step that isn't stored is handed
// back to be said.
import { changedKeys, type PermissionKey, withNeeds } from '@restro/core'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  adopt,
  type Change,
  cancel,
  inverse,
  newRow,
  push,
  type RoleState,
  request,
  settle,
  shown,
  undoFits,
} from './role-queue'

const KEYS: readonly PermissionKey[] = [
  'menu.see',
  'bookings.see',
  'bookings.edit',
  'bookings.cancel',
  'design.see',
]
const SHIPPED: readonly PermissionKey[] = withNeeds(['bookings.cancel'])
const start: RoleState = { ref: 'rl_1', version: 1, name: 'Bar', permissions: [] }
const sorted = (keys: readonly string[]) => [...keys].sort()

const key = fc.constantFrom(...KEYS)
const change: fc.Arbitrary<Change | { kind: 'undo-of'; at: number }> = fc.oneof(
  key.map((one) => ({ kind: 'ticks' as const, add: [one], remove: [] })),
  key.map((one) => ({ kind: 'ticks' as const, add: [], remove: [one] })),
  fc.subarray([...KEYS]).map((some) => ({ kind: 'ticks' as const, add: some, remove: [] })),
  fc.string({ minLength: 1, maxLength: 3 }).map((name) => ({ kind: 'name' as const, name })),
  fc.constant({ kind: 'reset' as const, permissions: SHIPPED }),
  fc.nat(9).map((at) => ({ kind: 'undo-of' as const, at })),
)
const answer = fc.constantFrom('stored', 'refused', 'changed', 'old sign-in', 'cancelled', 'failed')
const moves = fc.array(
  fc.oneof(
    change.map((made) => ({ press: made })),
    answer.map((said) => ({ said })),
    // Somebody else changes the role, and the page reads it.
    fc.constant({ other: true }),
  ),
  { maxLength: 40 },
)

describe('one role’s row of changes', () => {
  it('ends as what is stored, with every step not stored handed back', () => {
    fc.assert(
      fc.property(moves, (all) => {
        let row = newRow(start)
        let server = start
        const made: number[] = []
        const stored: number[] = []
        const told: number[] = []
        const undos: Change[] = []
        /** Made over the role as it was before somebody else changed it. */
        const stale = new Set<number>()
        const answerWith = (said: string) => {
          const step = row.steps[0]
          const asked = request(row)
          if (step === undefined || asked === null) return
          if (said === 'old sign-in') {
            row = settle(row, { ok: false, error: 'sign_in_again' }).row
          } else if (said === 'cancelled') {
            const result = cancel(row)
            told.push(...result.dropped.map(({ id }) => id))
            row = result.row
          } else if (said === 'refused' || said === 'failed' || said === 'changed') {
            if (said === 'changed') {
              server = {
                ...server,
                version: server.version + 1,
                permissions: withNeeds(['design.see']),
              }
            }
            const error = said === 'changed' ? 'role_changed' : said
            const result = settle(row, { ok: false, error })
            told.push(...result.dropped.map(({ id }) => id))
            row = adopt(result.row, server)
          } else if (asked.kind === 'reset') {
            server = { ...server, version: server.version + 1, permissions: SHIPPED }
            stored.push(step.id)
            row = adopt(settle(row, { ok: true, roleId: asked.roleId }).row, server)
          } else if (asked.version !== server.version) {
            answerWith('changed')
          } else {
            const done = changedKeys(server.permissions, asked)
            expect(done).not.toBeNull()
            if (done === null) return
            const changed = done.added.length + done.removed.length > 0 || 'name' in asked
            server = {
              ...server,
              version: server.version + (changed ? 1 : 0),
              name: asked.name ?? server.name,
              permissions: done.keys,
            }
            stored.push(step.id)
            expect(stale.has(step.id)).toBe(false)
            const result = settle(row, {
              ok: true,
              roleId: server.ref,
              version: server.version,
              added: done.added,
              removed: done.removed,
            })
            row = adopt(result.row, server)
            if (step.kind === 'ticks') undos.push(inverse(done.added, done.removed))
          }
        }
        for (const move of all) {
          if ('said' in move) answerWith(move.said)
          else if ('other' in move) {
            for (const { id } of row.steps) stale.add(id)
            server = {
              ...server,
              version: server.version + 1,
              permissions: withNeeds(['design.see']),
            }
            row = adopt(row, server)
          } else if (move.press.kind === 'undo-of') {
            const undo = undos[move.press.at % Math.max(1, undos.length)]
            if (undo === undefined || !undoFits(row, undo)) continue
            row = push(row, undo)
            made.push(row.made)
          } else {
            row = push(row, move.press)
            made.push(row.made)
          }
          // Never a permission without the one it needs.
          expect(sorted(withNeeds(shown(row).permissions as PermissionKey[]))).toEqual(
            sorted(shown(row).permissions),
          )
        }
        while (row.steps.length > 0) answerWith('stored')
        row = adopt(row, server)
        expect(sorted(shown(row).permissions)).toEqual(sorted(server.permissions))
        expect(shown(row).name).toBe(server.name)
        expect([...stored, ...told].sort((a, b) => a - b)).toEqual(made)
      }),
      { numRuns: 500 },
    )
  })
})
