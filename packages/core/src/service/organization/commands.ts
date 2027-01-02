// Every command of the organisation form, by name. A venue's command is never one of them.

import { z } from 'zod'

import { idSchema } from '../../ids'
import { AccountIdSchema } from '../context'
import { removeMyPhone } from '../own-phones'
import { OWNERS_PERMISSION } from '../power'
import { DisplayNameSchema } from '../staff'
import { organizationCommand } from './definition'
import { addOwner, makeFirstOwner, removeOwner } from './owner'

const account = { userId: AccountIdSchema, displayName: DisplayNameSchema }

export const ORGANIZATION_COMMANDS = {
  /** The first owner of an organisation just made: the step after making it sends this. */
  'owner.first': organizationCommand({
    schema: z.strictObject({ type: z.literal('owner.first'), ...account }),
    sender: { origin: 'worker' },
    handle: makeFirstOwner,
  }),
  /** Another owner, by an owner or by Restro's team. */
  'owner.add': organizationCommand({
    schema: z.strictObject({ type: z.literal('owner.add'), ...account }),
    sender: { origin: 'staff', permission: OWNERS_PERMISSION },
    handle: addOwner,
  }),
  /** The person is no owner any more; whatever else they hold stays. */
  'owner.remove': organizationCommand({
    schema: z.strictObject({ type: z.literal('owner.remove'), staffMemberId: idSchema('sm') }),
    sender: { origin: 'staff', permission: OWNERS_PERMISSION },
    handle: removeOwner,
  }),
  /** Somebody ends one of their own phones (#1280); another person's is `phone.end`, at a venue. */
  'phone.end_mine': organizationCommand({
    schema: z.strictObject({
      type: z.literal('phone.end_mine'),
      passkeyId: z.string().min(1).max(64),
    }),
    sender: { origin: 'staff', own: true },
    handle: removeMyPhone,
  }),
} as const

export type OrganizationCommandType = keyof typeof ORGANIZATION_COMMANDS

/** A command of the organisation form: the only thing `applyOrganization` takes. */
export type OrganizationCommand = {
  [K in OrganizationCommandType]: z.input<(typeof ORGANIZATION_COMMANDS)[K]['schema']>
}[OrganizationCommandType]
