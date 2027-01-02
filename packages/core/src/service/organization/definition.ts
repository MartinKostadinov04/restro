import type { WriteTx } from '@restro/db/write'
import type { z } from 'zod'

import type { OrgKey } from '../../access'
import type { Provenance } from '../context'
import type { LogEntryInput } from '../log'
import type { ServiceResult } from '../results'
import type { OrganizationContext } from './context'

/** One live venue of the organisation, with what its Log needs. */
export interface OrganizationVenue {
  readonly id: string
  readonly timezone: string
  readonly serviceDayEndsAt: string
}

/** The transaction of one organisation command: every live venue and the organisation are locked. */
export interface OrganizationTx {
  readonly tx: WriteTx
  readonly tenantId: string
  readonly now: Date
  readonly provenance: Provenance
  /** Who sent it. */
  readonly actor: OrganizationContext['actor']
  /** Every venue that is not deleted, in id order. */
  readonly venues: readonly OrganizationVenue[]
  /** Appends an entry that belongs to the organisation and to no venue. */
  readonly log: (entry: LogEntryInput) => Promise<void>
  /** Appends an entry to one venue's Log, on that venue's own service day. */
  readonly logAt: (venue: OrganizationVenue, entry: LogEntryInput) => Promise<void>
}

/**
 * Who may send it: a person with this permission for the whole organisation, a person about
 * something of their own, or only the worker. `own` asks for no permission, so its handler takes
 * nothing but what is the sender's.
 */
export type OrganizationSender =
  | { readonly origin: 'staff'; readonly permission: OrgKey }
  | { readonly origin: 'staff'; readonly own: true }
  | { readonly origin: 'worker' }

export interface OrganizationCommandDefinition<Schema extends z.ZodType = z.ZodType> {
  readonly schema: Schema
  readonly sender: OrganizationSender
  /** Whether somebody may hold more or less after it: only then are phones ended that outgrew who gave them. */
  readonly holds: 'changed' | 'same'
  readonly handle: (otx: OrganizationTx, command: z.output<Schema>) => Promise<ServiceResult>
}

/** Ties a handler to the shape its schema gives, which a table of definitions would lose. */
export function organizationCommand<Schema extends z.ZodType>(
  definition: OrganizationCommandDefinition<Schema>,
): OrganizationCommandDefinition<Schema> {
  return definition
}
