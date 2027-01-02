// For tests only: the two write paths, as a person who has just signed in uses them, beside a world of
// `testing/team-world.ts`. The world is handed in: nothing of the app may reach what sets one up.
import { generateKeyPairSync, randomUUID } from 'node:crypto'

import type { ServiceActor } from './context'
import { applyService, type ServiceCommand, type ServiceResult } from './index'
import { applyOrganization, type OrganizationCommand } from './organization'

const { publicKey } = generateKeyPairSync('x25519')
const OPTIONS = {
  sealPublicKey: publicKey,
  pinPepper: 'a-test-pepper-of-at-least-32-characters',
}

type Account = Extract<ServiceActor, { kind: 'user' | 'operator' }>

export function withCommands<
  World extends {
    readonly app: Parameters<typeof applyService>[0]
    readonly tenantId: string
    readonly first: string
  },
>(world: World) {
  const { app, tenantId, first } = world

  const run = async (
    command: ServiceCommand,
    actor: Account,
    { venueId = first, signedInAt = new Date() }: { venueId?: string; signedInAt?: Date } = {},
  ): Promise<ServiceResult> =>
    (
      await applyService(
        app,
        command,
        { tenantId, venueId, origin: 'staff', actor, jobId: `req-${randomUUID()}`, signedInAt },
        OPTIONS,
      )
    ).result

  const runWide = (
    command: OrganizationCommand,
    actor: Account,
    { signedInAt = new Date() }: { signedInAt?: Date } = {},
  ): Promise<ServiceResult> =>
    applyOrganization(app, command, {
      tenantId,
      origin: 'staff',
      actor,
      jobId: `req-${randomUUID()}`,
      signedInAt,
    })

  const accepted = async (...args: Parameters<typeof run>) => {
    const result = await run(...args)
    if (result.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(result)}`)
    return result.details ?? {}
  }

  return { ...world, run, runWide, accepted }
}
