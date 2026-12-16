import { createPgSyncDb } from '../../legacy/node/src/lib/db/pg/pg-sync-db.mjs'
import { resolvePgConfig } from '../../legacy/node/src/lib/db/pg/config.mjs'
import { SubscriptionsRepo } from '../../legacy/node/src/lib/db/repos/subscriptions-repo.mjs'
import { RequestLimitsRepo } from '../../legacy/node/src/lib/db/repos/request-limits-repo.mjs'

const db = await createPgSyncDb(resolvePgConfig({ connectionString: process.env.VM2API_TEST_PG_URL }))
const repo = new SubscriptionsRepo(db)
process.on('message', async ({ op, args }) => {
  if (op === 'close') {
    await db.close()
    process.disconnect()
    return
  }
  try {
    const result = op === 'rpm' ? new RequestLimitsRepo(db).consume(...args) : repo[op](...args)
    process.send({ ok: true, code: result?.code })
  } catch (err) {
    process.send({ ok: false, code: err.code || err.name })
  }
})
process.send({ ready: true })
