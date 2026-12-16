import fs from 'node:fs'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import path from 'node:path'
import { resolvePgConfig } from '../legacy/node/src/lib/db/pg/config.mjs'
import { createPgPool } from '../legacy/node/src/lib/db/pg/pg-pool.mjs'
import { PG_MIGRATIONS_DIR, SUBSCRIPTIONS_PG_MIGRATIONS_DIR } from '../legacy/node/src/lib/db/pg/migrations-runner.mjs'
const manifest = JSON.parse(fs.readFileSync('release-manifest.json', 'utf8'))
assert.equal(manifest.revision, process.argv[2])
const imageOnly = process.argv.includes('--image')
for (const [file, expected] of Object.entries(manifest.files)) {
  let actual = file
  const configPrefix = file.startsWith('src/config/') ? 'src/config/' : 'config/'
  if (!imageOnly && file.startsWith(configPrefix) && !file.endsWith('/claude-code-spec.json')) {
    // Runtime settings may be edited on the host. Verify the corresponding shipped default.
    actual = 'image-config/' + file.slice(configPrefix.length)
  } else if (!imageOnly) actual = file.startsWith('image-bin/')
    ? file.replace('image-bin/', 'bin/')
    : file.startsWith('image-wrap-cli/')
      ? file.replace('image-wrap-cli/', 'share/wrap-cli/')
      : file.startsWith('image-crag/')
        ? file.replace('image-crag/', 'share/crag/')
        : file
  assert.equal(
    crypto.createHash('sha256').update(fs.readFileSync(actual)).digest('hex'),
    expected,
    `release file mismatch: ${actual}`,
  )
}
const checks = ['release files']
if (!imageOnly) {
  const config = resolvePgConfig()
  if (!config) throw new Error('PostgreSQL configuration is required')
  const pool = createPgPool(config)
  try {
    const { rows } = await pool.query('SHOW server_version_num')
    assert.equal(Math.floor(Number(rows[0].server_version_num) / 10000), 18)
    for (const [table, dir] of [
      ['schema_migrations', PG_MIGRATIONS_DIR],
      ['custom_pg_schema_migrations', SUBSCRIPTIONS_PG_MIGRATIONS_DIR],
    ]) {
      const { rows } = await pool.query(`SELECT version, checksum FROM ${table}`)
      const applied = new Map(rows.map((row) => [row.version, row.checksum]))
      for (const file of fs.readdirSync(dir).filter((name) => /^\d+.*\.sql$/.test(name))) {
        const sql = fs.readFileSync(path.join(dir, file), 'utf8').replaceAll('\r\n', '\n')
        const expected = crypto.createHash('sha256').update(sql).digest('hex')
        assert.equal(applied.get(file.split('_')[0]), expected, `unverified PG migration: ${file}`)
      }
    }
    checks.push('PostgreSQL 18', 'core and subscription migration checksums')
  } finally {
    await pool.end()
  }
}
console.log(JSON.stringify({ ok: true, revision: manifest.revision, version: manifest.upstreamVersion,
  files: Object.keys(manifest.files).length, checks }))
