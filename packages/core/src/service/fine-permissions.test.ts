// Each command of Tonight, its tables and its money asks for its own permission (D212): somebody
// who holds exactly one is let through the commands of that one and refused every other, by
// `applyService` itself and not only by the screen or the action before it. A command that gets
// past the check may still be refused for what it names (no such payment): only the permission
// answer is read. Skipped without a database.
import { generateKeyPairSync, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { PermissionKey } from '../access'
import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { applyService } from './apply-service'
import { SERVICE_COMMANDS } from './commands'
import type { ServiceCommand } from './index'

const { publicKey } = generateKeyPairSync('x25519')
const OPTIONS = {
  sealPublicKey: publicKey,
  pinPepper: 'a-test-pepper-of-at-least-32-characters',
}

/** Stands for one of the venue's tables: a made-up one is refused before anybody's permission. */
const tableId = newId('tb')
const paymentId = newId('py')
const refundId = newId('rf')
const pauseId = newId('pa')
const waiterCallId = newId('wc')
const undo = { entry: 1 }

/** One command of every kind a person sends from here, and the permission that lets it through. */
const ASKED: readonly (readonly [Record<string, unknown>, PermissionKey])[] = [
  // The money, which nobody gives back or answers for without the permission of that very step.
  [{ type: 'payment.refund_line', paymentId, position: 1 }, 'payments.refund_line'],
  [{ type: 'payment.storno_done', refundId }, 'payments.storno'],
  [{ type: 'payment.storno_undo', refundId, undo }, 'payments.storno'],
  [{ type: 'payment.refund_failed_seen', refundId }, 'payments.storno'],
  [{ type: 'payment.refund_failed_seen_undo', refundId, undo }, 'payments.storno'],
  [
    { type: 'payment.answer', paymentId, answering: 'close', answer: 'receipt_printed' },
    'payments.answer',
  ],
  [{ type: 'payment.refund_answer', refundId, answer: 'refunded' }, 'payments.answer'],
  [{ type: 'payment.refund_answer_undo', refundId, undo }, 'payments.answer'],
  [{ type: 'payment.no_receipt', refundId }, 'payments.answer'],
  [{ type: 'payment.no_receipt_undo', refundId, undo }, 'payments.answer'],
  [{ type: 'share.cancel', tableId, paymentId }, 'tonight.share_cancel'],
  [{ type: 'receipt.brought', paymentId }, 'calls.receipt'],
  [{ type: 'receipt.unbrought', paymentId }, 'calls.receipt'],
  [{ type: 'sent_order.answer', sentOrderId: newId('so'), answer: 'found' }, 'calls.order_found'],
  [{ type: 'table.open', tableId }, 'tonight.table_open'],
  [{ type: 'table.close', tableId }, 'tonight.table_open'],
  [{ type: 'table.new_guests', tableId }, 'tonight.new_guests'],
  [{ type: 'tables.undo_open_all', undo }, 'tonight.table_all'],
  [{ type: 'tables.close_all' }, 'tonight.table_all'],
  [{ type: 'table.resume', tableId }, 'tonight.table_resume'],
  [{ type: 'ordering.undo_pause', pauseId, undo }, 'tonight.pause'],
  [{ type: 'ordering.lift', pauseId }, 'tonight.pause_lift'],
  [{ type: 'alert.done', alertId: newId('al') }, 'calls.alert_done'],
  [{ type: 'waiter_call.done', waiterCallId }, 'calls.answer'],
  [{ type: 'waiter_call.undone', waiterCallId, undo }, 'calls.answer'],
  [{ type: 'prepayment.receipt_number', paymentId, receiptNumber: '0001' }, 'calls.receipt_number'],
  [
    {
      type: 'push.subscribe',
      endpoint: 'https://fcm.googleapis.com/fcm/send/one',
      p256dh: 'B'.repeat(87),
      auth: 'a'.repeat(22),
    },
    'calls.push',
  ],
  [{ type: 'push.revoke', endpointHash: 'a'.repeat(64) }, 'calls.push'],
  // Last: they change what the ones before would meet.
  [{ type: 'tables.open_all' }, 'tonight.table_all'],
  [{ type: 'ordering.pause', barId: null }, 'tonight.pause'],
]

describe.skipIf(!hasDatabase)('one fine permission at a time, on Tonight', () => {
  let world: ServiceWorld
  const people = new Map<PermissionKey, string>()
  const keys = [...new Set(ASKED.map(([, allowed]) => allowed))]

  beforeAll(async () => {
    world = await openServiceWorld('fine-tonight')
    for (const key of keys) {
      const userId = await world.addUser('member')
      const staffMemberId = await world.addStaff([], userId)
      await world.owner.query(
        `update restro.roles set permissions = $3
          where tenant_id = $1 and id in (select role_id from restro.role_assignments
                                           where tenant_id = $1 and staff_member_id = $2)`,
        [world.tenantId, staffMemberId, [key]],
      )
      people.set(key, userId)
    }
  })

  afterAll(async () => {
    await world?.close()
  })

  it('lets each command through for its own permission and no other', {
    timeout: 60_000,
  }, async () => {
    const wrong: string[] = []
    for (const [command, allowed] of ASKED) {
      for (const key of keys) {
        const { result } = await applyService(
          world.app,
          ('tableId' in command
            ? { ...command, tableId: world.tables[0] }
            : command) as ServiceCommand,
          {
            tenantId: world.tenantId,
            venueId: world.venueId,
            origin: 'staff',
            actor: {
              kind: 'user',
              userId: people.get(key) ?? '',
              sessionId: `sess-${randomUUID()}`,
            },
            jobId: `req-${randomUUID()}`,
            signedInAt: new Date(),
          },
          OPTIONS,
        )
        const code = result.status === 'accepted' ? null : result.code
        if (code === 'invalid_command') wrong.push(`${command.type}: the test's command is not one`)
        else if ((code === 'permission_denied') === (allowed === key)) {
          wrong.push(`${command.type} with ${key}: ${code ?? 'accepted'}`)
        }
      }
    }
    expect(wrong).toEqual([])
  })

  it('has a row for every command that asks one of these', () => {
    const asked = new Set(ASKED.map(([command]) => command.type))
    const missing = Object.entries(SERVICE_COMMANDS)
      .filter(
        ([, command]) =>
          'asks' in command && /^(tonight|calls|payments)\./.test(String(command.asks)),
      )
      .map(([type]) => type)
      .filter((type) => !asked.has(type))
    expect(missing).toEqual([])
  })

  it('names what it asks on every command a person sends', () => {
    const silent = Object.entries(SERVICE_COMMANDS)
      .filter(([, command]) => command.permission !== null)
      .filter(([, command]) => !('asks' in command) && !('asksOf' in command))
      .map(([type]) => type)
    // Marking a tablet (#1281), and the answer to a guest's report of a song, ask none of these yet.
    expect(silent).toEqual(['device.mark_shared', 'songs.reply_report'])
  })
})
