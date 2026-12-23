// POST /api/integrations/test-catalogue?integrationId=…&venueId=…: an operator's test catalogue
// (`menu.json`, #895, D190) for a simulated-POS venue, outside production. The tenant and the
// account are the signed-in person's, never taken from the request. The logic is in
// src/connectors/sim/test-catalogue.ts; the worker's `catalogue-upload` job does the loading.
import { JOB_NAMES } from '@restro/core'

import { simOffered } from '@/connectors/server'
import { handleCatalogueUpload, simUploadTarget } from '@/connectors/sim/test-catalogue'
import { getPool } from '@/server/db'
import { serverEnv } from '@/server/env'
import { enqueueJob } from '@/server/jobs'
import { getAccess } from '@/server/session'
import { isRestroTeam } from '@/server/staff/acting'
import { onSharedDevice } from '@/server/staff/shared-device'

export async function POST(request: Request): Promise<Response> {
  const access = await getAccess()
  return handleCatalogueUpload(request, {
    signedIn: async () =>
      access?.organization ? { tenantId: access.organization.id, userId: access.user.id } : null,
    operator: async (who) =>
      access !== null && (await isRestroTeam({ ...who, sessionId: access.sessionId })),
    offered: () => simOffered(),
    sharedDevice: async (tenantId) =>
      access !== null && (await onSharedDevice({ tenantId, sessionId: access.sessionId })),
    importDir: serverEnv().CATALOGUE_IMPORT_DIR,
    target: (tenantId, integrationId, venueId) =>
      simUploadTarget(getPool(), tenantId, integrationId, venueId),
    queue: (job) => enqueueJob(JOB_NAMES.catalogueUpload, job),
  })
}
