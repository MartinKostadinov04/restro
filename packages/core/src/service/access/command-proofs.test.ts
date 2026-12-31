// A command that hands its proof to a writer of `core/apply` has checked the permission the proof
// names (the permissions plan, §4): the real definitions, checks and engine, on Postgres as
// restro_app. Only what a command does is replaced, by handing its proof out, so a new command with
// a proof is asked here without a line of its own.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { SHIPPED_ROLES } from '../../access'
import { hasDatabase } from '../../apply/test-database'
import { roleRows } from '../../testing/role-rows'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { COMMAND_MODULES } from '../command-modules'
import { SERVICE_COMMANDS } from '../commands'
import type { ServiceActor } from '../context'
import type { CommandDefinition, CommandRegistry } from '../definition'
import { executeCommand } from '../engine'
import { accepted } from '../results'
import { readStanding } from './index'

/** The commands a person can send that hand a proof on. */
const PROVING = Object.entries(SERVICE_COMMANDS as CommandRegistry).flatMap(([type, definition]) =>
  definition.proves !== undefined && definition.origins.includes('staff')
    ? [{ type, key: definition.proves.key, definition }]
    : [],
)

/** The same commands and their checks, doing nothing but hand their proof out. */
const handingOut: CommandRegistry = Object.fromEntries(
  PROVING.map(({ type, key, definition }) => [
    type,
    {
      ...definition,
      schema: z.strictObject({ type: z.literal(type) }),
      handle: async (stx) => {
        const { tenantId, venueId } = stx.proof(key)
        return accepted(null, { details: { proved: `${key} ${tenantId} ${venueId}` } })
      },
    } satisfies CommandDefinition,
  ]),
)

describe.skipIf(!hasDatabase)('a command that hands a proof on', () => {
  let world: ServiceWorld
  const actors: { readonly name: string; readonly actor: ServiceActor }[] = []

  beforeAll(async () => {
    world = await openServiceWorld('command-proofs')
    const { tenantId, venueId } = world
    const rows = roleRows(world.owner, tenantId)
    for (const kind of SHIPPED_ROLES) {
      const userId = await world.addUser('member')
      const sessionId = `ses-${userId}`
      if (kind === 'shared_tablet') {
        await rows.tablet(venueId, sessionId)
      } else if (kind === 'owner' || kind === 'admin') {
        await rows.holdEverywhere(userId, kind)
      } else {
        const roleId = await rows.venueRole({ venueId, name: kind, kind })
        const staffMemberId = await rows.personOf(userId)
        await rows.holdAtVenue(staffMemberId, venueId, roleId)
      }
      actors.push({ name: kind, actor: { kind: 'user', userId, sessionId } })
    }
    const userId = await world.addUser()
    await world.addOperator(userId)
    actors.push({ name: 'restro', actor: { kind: 'operator', userId, sessionId: 'ses-restro' } })
  }, 60_000)

  afterAll(async () => {
    await world?.close()
  })

  it.each(PROVING)('$type checked $key for everybody it lets through', async ({ type, key }) => {
    const { app, tenantId, venueId } = world
    const passed: string[] = []
    const holding: string[] = []
    const tries = actors.flatMap(({ name, actor }) => [
      { name, actor, signedInAt: new Date() },
      { name: `${name}, signed in long ago`, actor, signedInAt: new Date(0) },
    ])
    for (const { name, actor, signedInAt } of tries) {
      const { access } = await readStanding(app, { tenantId, actor, signedInAt })
      if (access.holds(key, { venueId })) holding.push(name)
      const result = await executeCommand(
        app,
        handingOut,
        { type },
        { tenantId, venueId, origin: 'staff', actor, jobId: 'req-proofs', signedInAt },
        {},
        COMMAND_MODULES,
      )
      if (result.status !== 'accepted') continue
      expect(result.details).toEqual({ proved: `${key} ${tenantId} ${venueId}` })
      passed.push(name)
    }
    // Whoever a command lets through holds the permission its proof names.
    expect(passed.filter((name) => !holding.includes(name))).toEqual([])
    expect(passed).toEqual(expect.arrayContaining(['owner', 'admin', 'restro']))
  })
})
