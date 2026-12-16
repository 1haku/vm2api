// Use a dedicated PG/Redis pair. Test fixtures create and drop their own PG schemas.
import { spawnSync } from 'node:child_process'

if (!process.env.VM2API_TEST_PG_URL) throw new Error('Set VM2API_TEST_PG_URL to a disposable test database')
const groups = {
  unit: [
    'sqlite-to-pg-migration', 'subscriptions', 'subscription-catalog-transfer', 'subscription-weekly-window',
    'panel-login-protection', 'slot-inventory-startup', 'weekly-quota-notify', 'backup-subscription-sequences',
  ],
  e2e: [
    'subscriptions', 'subscription-weekly-window', 'subscription-reassignment', 'panel-login-captcha',
    'request-limits', 'statistics-ownership', 'image-permissions', 'key-self', 'shared-plan-slots',
    'responses-ws-subscriptions', 'panel-users',
  ],
}
for (const [kind, names] of Object.entries(groups)) {
  const suffix = kind === 'e2e' ? '.e2e.test.mjs' : '.test.mjs'
  const result = spawnSync(process.execPath, [
    '--test', '--test-concurrency=1', ...names.map((name) => `legacy/node/test/${kind}/${name}${suffix}`),
  ], { stdio: 'inherit', env: { ...process.env, KIN_DATA_DIR: '' } })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
