// Who sends an organisation command. It has no venue on purpose: the venue form's context doesn't
// fit here and this one doesn't fit there, so neither form is a way around the other (D212).

import { z } from 'zod'

import { idSchema } from '../../ids'
import { AccountIdSchema, JobIdSchema, type ServiceActor } from '../context'

const signedIn = { userId: AccountIdSchema, sessionId: z.string().min(1) }

export const OrganizationContextSchema = z.discriminatedUnion('origin', [
  z.strictObject({
    origin: z.literal('staff'),
    tenantId: idSchema('tn'),
    /** Their own sign-in: nothing of the organisation opens with a PIN. */
    actor: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('user'), ...signedIn }),
      z.strictObject({ kind: z.literal('operator'), ...signedIn }),
    ]),
    jobId: JobIdSchema,
    /** When they last entered their password. */
    signedInAt: z.date().optional(),
    /** The moment of the command (tests); now by default. */
    now: z.date().optional(),
  }),
  z.strictObject({
    origin: z.literal('worker'),
    tenantId: idSchema('tn'),
    actor: z.strictObject({ kind: z.literal('system') }),
    jobId: JobIdSchema,
    now: z.date().optional(),
  }),
])

/** What every organisation command carries beside itself. */
export type OrganizationContext =
  | {
      readonly origin: 'staff'
      readonly tenantId: string
      readonly actor: Extract<ServiceActor, { kind: 'user' | 'operator' }>
      readonly jobId: string
      readonly signedInAt?: Date
      readonly now?: Date
    }
  | {
      readonly origin: 'worker'
      readonly tenantId: string
      readonly actor: Extract<ServiceActor, { kind: 'system' }>
      readonly jobId: string
      readonly now?: Date
    }
