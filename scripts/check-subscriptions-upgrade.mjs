import { DatabaseSync } from 'node:sqlite'
import { createDatabase } from '../src/lib/db/database.mjs'
import {
  subscriptionSnapshot,
  assertSubscriptionSnapshot,
  verifySubscriptionSchema,
} from '../src/lib/db/subscription-snapshot.mjs'

const file = process.argv[2]
if (!file) throw new Error('Usage: node scripts/check-subscriptions-upgrade.mjs <database-copy>')
const original = new DatabaseSync(file, { readOnly: true })
const before = subscriptionSnapshot(original)
original.close()
const db = createDatabase({ dbPath: file })
try {
  verifySubscriptionSchema(db)
  assertSubscriptionSnapshot(before, subscriptionSnapshot(db))
  console.log(
    JSON.stringify({
      ok: true,
      checks: [
        'integrity',
        'foreign keys',
        'plan limits',
        'ownership',
        'subscriptions',
        'ledger',
        'pending requests',
        'usage and keys',
        '037 historical input normalization only; costs and ownership unchanged',
        '040/041 Linux node default and nullable inbound device only; existing data unchanged',
        '043/044/046 nullable timing and audit fields only; historical values stay unknown',
        '047 upstream service tier is nullable; historical prices and sent tiers are preserved',
        '049 API channel binding is nullable; existing key scope is preserved',
        '059 audit fields retain legacy device subjects and historical unknown status',
        '063 defaults older API endpoint bodies to persona and preserves existing endpoint fields',
        '064 inherits the DNS override on each proxy and preserves existing proxy fields',
        '081 adds nullable scheduler session and selection notes without rewriting history',
        '082 preserves refusal evidence rows and 083 adds an index without rewriting usage',
        '084 preserves existing credential lifecycle rows while adding nullable metadata and an event table',
      ],
      tables: before,
    }),
  )
} finally {
  db.close()
}
