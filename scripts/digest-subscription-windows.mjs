// Run once with each release's own subscription logic against a disposable copy at the same instant.
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { SubscriptionsRepo } from '../legacy/node/src/lib/db/repos/subscriptions-repo.mjs'

const { values } = parseArgs({ options: { sqlite: { type: 'string' }, at: { type: 'string' } } })
const now = Date.parse(values.at)
if (!Number.isFinite(now)) throw new Error('Supply a fixed --at time with a UTC offset')
let db
if (values.sqlite) {
  db = new DatabaseSync(values.sqlite)
} else {
  const { resolvePgConfig } = await import('../legacy/node/src/lib/db/pg/config.mjs')
  const { createPgSyncDb } = await import('../legacy/node/src/lib/db/pg/pg-sync-db.mjs')
  db = await createPgSyncDb(resolvePgConfig())
}
try {
  db.exec('BEGIN')
  const repo = new SubscriptionsRepo(db)
  const members = db.prepare('SELECT * FROM custom_user_subscriptions ORDER BY id').all()
  const digest = createHash('sha256')
  for (const member of members) {
    const row = repo.progress(member, now)
    const normalized = [member.id, Number(row.daily_used).toFixed(9), Number(row.weekly_used).toFixed(9),
      row.daily_reset_at, row.weekly_reset_at, row.weekly_reset_mode, row.weekly_sync_status]
    digest.update(JSON.stringify(normalized)).update('\n')
  }
  console.log(JSON.stringify({ memberships: members.length, sha256: digest.digest('hex') }))
} finally {
  try { db.exec('ROLLBACK') } finally { db.close() }
}
