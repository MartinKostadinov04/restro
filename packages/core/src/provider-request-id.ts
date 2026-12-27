import { z } from 'zod'

/**
 * The payment provider's id of one request: a prefix, then letters and digits only. On its own, away
 * from the connector's files, because the service's records name a request too (#1290) and no service
 * file imports a connector.
 */
export const RefusalRequestIdSchema = z.string().regex(/^req_[A-Za-z0-9]{1,64}$/)
