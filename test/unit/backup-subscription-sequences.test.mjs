import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openTestDatabase } from '../lib/pg-test-db.mjs'
import { dumpPgLogicalNdjsonGz, restorePgSnapshotJob } from '../../src/lib/admin/backup-core.mjs'

test('logical backup preserves unused ledger sequence values and prior quota reset boundaries', async (t) => {
  const fixture = await openTestDatabase()
  t.after(() => fixture.close())
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-ledger-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const pool = fixture.pgPool
  const dbFile = path.join(dir, 'kin.pg.ndjson.gz')
  await pool.query("INSERT INTO users(id,email,username,password_hash) VALUES ('test','test@example.test','test','unused')")
  const group = await pool.query("INSERT INTO groups(name,platform) VALUES('test','anthropic') RETURNING id")
  await pool.query(`INSERT INTO custom_user_subscriptions(id,user_id,group_id,starts_at,expires_at,reset_at,
    created_at,updated_at,reset_ledger_rowid,daily_reset_ledger_rowid)
    VALUES ('sub','test',$1,'2026-01-01','2027-01-01','2026-01-01','2026-01-01','2026-01-01',130,150)`, [group.rows[0].id])
  const sequence = "pg_get_serial_sequence('custom_subscription_ledger','sequence')"
  for (const [saved, expected] of [[180, 181], [10, 151]]) {
    await pool.query(`SELECT setval(${sequence},$1,true)`, [saved])
    await dumpPgLogicalNdjsonGz(pool, dbFile)
    await pool.query(`SELECT setval(${sequence},1,false)`)
    await restorePgSnapshotJob({ pool, connectionString: fixture.schemaUrl, dbFile })
    const { rows } = await pool.query(`SELECT nextval(${sequence}) AS value`)
    assert.equal(Number(rows[0].value), expected)
  }
})
