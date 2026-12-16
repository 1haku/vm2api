// Preflight the immutable SQLite source before running the PG migrator.
import { DatabaseSync } from 'node:sqlite'
import { verifySubscriptionSchema } from '../legacy/node/src/lib/db/subscription-snapshot.mjs'
import { preflightSqliteToPostgres } from '../legacy/scripts/migrate-sqlite-to-pg.mjs'

const file = process.argv[2]
if (!file) throw new Error('Usage: node scripts/check-subscriptions-upgrade.mjs <sqlite-snapshot>')
const db = new DatabaseSync(file, { readOnly: true })
try {
  verifySubscriptionSchema(db)
} finally {
  db.close()
}
const report = await preflightSqliteToPostgres({ sqlitePath: file })
if (!report.ok) throw new Error('SQLite preflight failed: ' + report.blockingIssues.join(', '))
console.log(JSON.stringify({ ok: true, checks: ['sqlite integrity', 'foreign keys', 'subscriptions', 'source schema'] }))
