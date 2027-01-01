// POST /api/integrations/test-catalogue?integrationId=…&venueId=…: an operator's test catalogue
// (`menu.json`, #895, D190) for a simulated-POS venue, outside production. The tenant and the
// account are the signed-in person's, never taken from the request. The logic is in
// src/connectors/sim/test-catalogue.ts; the worker's `catalogue-upload` job does the loading.
import { JOB_NAMES } from '@restro/core'
import { requestCatalogueUpload } from '@restro/core/apply'
import { z } from 'zod'

import { simOffered } from '@/connectors/server'
import {
  handleCatalogueUpload,
  simUploadTarget,
  uploadFailure,
} from '@/connectors/sim/test-catalogue'
import { type Refusal, route } from '@/server/action'
import { isSameOrigin } from '@/server/assets/upload-handler'
import { getPool } from '@/server/db'
import { serverEnv } from '@/server/env'
import { enqueueJobIn } from '@/server/jobs'
import { placeAuthorityOf } from '@/server/menu-authority'
import { isRestroTeam } from '@/server/staff/acting'
import { onSharedDevice } from '@/server/staff/shared-device'

/** Any text: an id that isn't one is `not_found`, but only to somebody who may upload. */
const Address = z.object({ venueId: z.string() })

const importDir = () => serverEnv().CATALOGUE_IMPORT_DIR

function refused(why: readonly Refusal[]): Response {
  if (why.includes('failed')) return uploadFailure('server_error')
  if (why.includes('not_signed_in')) return uploadFailure('unauthorized')
  if (why.includes('own_sign_in_required')) return uploadFailure('own_sign_in')
  if (why.includes('not_allowed')) return uploadFailure('not_allowed')
  // The venue isn't there: said only where this deployment takes an upload at all.
  const offered = simOffered() && importDir() !== undefined
  return uploadFailure(offered ? 'not_found' : 'not_offered')
}

export const POST = route(
  {
    permission: 'restro.test_catalogue',
    // A route has no origin check of its own, as a server action has.
    read: (request) =>
      isSameOrigin(request)
        ? { venueId: new URL(request.url).searchParams.get('venueId') ?? '' }
        : uploadFailure('bad_origin'),
    input: Address,
    venue: (input) => input.venueId,
    refused,
    event: 'catalogue_upload_failed',
  },
  async ({ request, person }) => {
    const { organization, user, sessionId, signedInAt } = person
    return handleCatalogueUpload(request, {
      signedIn: async () => ({ tenantId: organization.id, userId: user.id }),
      operator: (who) => isRestroTeam({ ...who, sessionId }),
      offered: () => simOffered(),
      sharedDevice: (tenantId) => onSharedDevice({ tenantId, sessionId }),
      importDir: importDir(),
      target: (tenantId, integrationId, venueId) =>
        simUploadTarget(getPool(), tenantId, integrationId, venueId),
      queue: async (job) => {
        const { tenantId, venueId } = job
        const authority = await placeAuthorityOf({
          tenantId,
          userId: user.id,
          sessionId,
          venueId,
          signedInAt,
        })
        return requestCatalogueUpload(getPool(), authority, venueId, (queue) =>
          enqueueJobIn(queue, JOB_NAMES.catalogueUpload, job),
        )
      },
    })
  },
)
