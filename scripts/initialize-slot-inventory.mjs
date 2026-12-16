import { initializeSlotInventory } from '../legacy/node/src/lib/vm/initialize-inventory.mjs'
import { resolvePgConfig } from '../legacy/node/src/lib/db/pg/config.mjs'
import { createPgPool } from '../legacy/node/src/lib/db/pg/pg-pool.mjs'

const root = process.argv[2] || process.env.KIN_PROJECT_ROOT || '/opt/vm2api'
try {
  const result = initializeSlotInventory(root)
  if (result.action === 'empty' && !process.argv.includes('--files-only')) {
    const config = resolvePgConfig()
    if (!config) throw new Error('PostgreSQL configuration is required to verify an empty slot inventory')
    const pool = createPgPool(config)
    try {
      const table = await pool.query("SELECT to_regclass('vms') IS NOT NULL AS present")
      if (table.rows[0].present && (await pool.query('SELECT 1 FROM vms LIMIT 1')).rowCount) {
        throw new Error('Existing database has slots; restore its inventory before starting. No default slot was created.')
      }
    } finally {
      await pool.end()
    }
  }
  if (result.action !== 'preserved') console.log(`Slot inventory: ${result.action} (${result.id})`)
} catch (error) {
  console.error(`Slot inventory: ${error.message}`)
  process.exitCode = 1
}
