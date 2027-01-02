// A passkey added to, or removed from, an account of Restro's team (#1541): the team's chat is told,
// so that one nobody on the team made is noticed. The web app queues the job in the change's own
// transaction (`applyMyPasskey`), so neither is saved without the other; a chat that can't be reached
// is tried again, and a worker that is down or has no chat set finds the job waiting.
//
// The message carries the person's name, the kind of device as the passkey list names it and the
// time: never an address, a key or the passkey's id. Nothing of it is logged here.
import { JOB_NAMES, type TeamPasskeyJob, TeamPasskeyJobSchema } from '@restro/core'
import { authUser, withSystem } from '@restro/db'
import { eq } from 'drizzle-orm'

import { defineJob, defineQueue, type JobDefinition } from './types'

const DAY = 24 * 60 * 60

export const teamPasskeyQueue = defineQueue({
  name: JOB_NAMES.teamPasskey,
  options: {
    queue: {
      // Tried again after 1, 2, 4… minutes and then hourly, for weeks: a chat that is down for a
      // night or a weekend loses nothing. A job nobody could send ends in `team-passkey.dead`.
      retryLimit: 1000,
      retryDelay: 60,
      retryBackoff: true,
      retryDelayMax: 60 * 60,
      expireInSeconds: 2 * 60,
      retentionSeconds: 60 * DAY,
      deleteAfterSeconds: 7 * DAY,
    },
    work: { pollingIntervalSeconds: 5 },
  },
})

/** The message, in English as the team's other messages that belong to no venue are. */
export function teamPasskeyMessage(name: string, { step, device, at }: TeamPasskeyJob): string {
  // As the passkey list says a kind of device it has no name for.
  const what = `${device ?? 'Another device'}, ${at}`
  return step === 'added'
    ? `${name} added a passkey to a Restro team account: ${what}. If that wasn’t them, remove it and end their sign-ins.`
    : `${name} removed a passkey from a Restro team account: ${what}.`
}

export function createTeamPasskeyJob({
  notify,
}: {
  /** Sends one message to the team's chat, and throws when it did not go out. */
  readonly notify: (text: string) => Promise<void>
}): JobDefinition {
  return defineJob<TeamPasskeyJob>({
    ...teamPasskeyQueue,
    async handler(jobs, { pool }) {
      for (const job of jobs) {
        const news = TeamPasskeyJobSchema.parse(job.data)
        const [account] = await withSystem(pool, (db) =>
          db.select({ name: authUser.name }).from(authUser).where(eq(authUser.id, news.userId)),
        )
        // An account named by its e-mail address is told by its id: no address is sent.
        const name =
          account === undefined || account.name.includes('@')
            ? `Account ${news.userId}`
            : account.name
        await notify(teamPasskeyMessage(name, news))
      }
    },
  })
}
