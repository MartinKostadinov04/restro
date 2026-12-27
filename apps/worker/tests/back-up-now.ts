// For scripts/staging-rehearsal.sh, piped into the worker's container: asks the running worker for a
// database backup now, instead of at the next full hour, and waits until its job is done.
import { PgBoss } from 'pg-boss'

const boss = new PgBoss({
  connectionString: process.env.DATABASE_URL,
  schema: 'pgboss',
  migrate: false,
  createSchema: false,
  supervise: false,
  schedule: false,
})
boss.on('error', (error) => console.error(error.message))
await boss.start()
try {
  const id = await boss.send('db-backup', {})
  if (id === null) throw new Error('the backup job was not taken')
  for (let waited = 0; ; waited += 2) {
    const [job] = await boss.findJobs('db-backup', { id })
    if (job?.state === 'completed') break
    if (job?.state === 'failed' || waited > 180) throw new Error(`the backup job is ${job?.state}`)
    await new Promise((resolve) => setTimeout(resolve, 2_000))
  }
  console.log('the backup job is done')
} finally {
  await boss.stop({ graceful: false })
}
