// Every command of the organisation form, by name. A venue's command is never one of them.

import { z } from 'zod'

import { idSchema } from '../../ids'
import { AccountIdSchema } from '../context'
import { DisplayNameSchema } from '../staff'
import { organizationCommand } from './definition'
import { addOwner, makeFirstOwner, removeOwner } from './owner'
import { OWNERS_PERMISSION } from './sender'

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
} as const

export type OrganizationCommandType = keyof typeof ORGANIZATION_COMMANDS

/** A command of the organisation form: the only thing `applyOrganization` takes. */
export type OrganizationCommand = {
  [K in OrganizationCommandType]: z.input<(typeof ORGANIZATION_COMMANDS)[K]['schema']>
}[OrganizationCommandType]
