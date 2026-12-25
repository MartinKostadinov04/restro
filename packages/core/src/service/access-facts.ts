// What the three reads answered when the provider refused Restro's access to a venue's account
// (#1290, D214), as the commands, the alerts and the Log carry it: the provider's own code (or the
// answer's status) and its request id, never its words, which can quote a key.
import { z } from 'zod'

import { RefusalRequestIdSchema } from '../provider-request-id'

/** The provider's code, or an HTTP status; null when it gave no answer. */
const AnswerSchema = z
  .string()
  .regex(/^[A-Za-z0-9_]{1,64}$/)
  .nullable()
const RequestIdSchema = RefusalRequestIdSchema.nullable()

export const AccessFactsSchema = z.strictObject({
  /** The read of Restro's own account. */
  controlAnswer: AnswerSchema,
  controlRequestId: RequestIdSchema,
  /** The read made as the venue's account; left out when it was not made. */
  actingAnswer: AnswerSchema.optional(),
  actingRequestId: RequestIdSchema.optional(),
  /** The read of the venue's account itself; left out when it was not made. */
  accountAnswer: AnswerSchema.optional(),
  accountRequestId: RequestIdSchema.optional(),
})
export type AccessFacts = z.infer<typeof AccessFactsSchema>
