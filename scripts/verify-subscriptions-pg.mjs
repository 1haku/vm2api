// Cross-engine verification, run on the migration host against the final SQLite snapshot.
// Only aggregate digests, row counts and mismatching column names leave the verifier.
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import pg from 'pg'
import { DB_CREATED_AT_SETTING_KEY, MIGRATION_TABLES, sanitizeValue } from '../legacy/scripts/migrate-sqlite-to-pg.mjs'

const { values } = parseArgs({ options: { sqlite: { type: 'string' }, at: { type: 'string' } } })
if (!values.sqlite || !values.at || !/(Z|[+-]\d{2}:?\d{2})$/i.test(values.at) || !Number.isFinite(Date.parse(values.at)) || !process.env.DATABASE_URL) {
  throw new Error('Supply --sqlite <snapshot> --at <ISO timestamp> and DATABASE_URL')
}
const sqlite = new DatabaseSync(values.sqlite, { readOnly: true })
const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
const quote = (s) => '"' + s.replaceAll('"', '""') + '"'
const digest = () => crypto.createHash('sha256')

function comparable(value, type) {
  if (value == null) return null
  if (['smallint', 'integer', 'bigint', 'numeric'].includes(type)) return String(value)
  if (['double precision', 'real'].includes(type)) return Number(value)
  if (type === 'boolean') return value === true || value === 1 || value === 1n
  if (type.startsWith('timestamp')) return new Date(value).toISOString()
  return value
}

async function compareTable(table) {
  const name = quote(table)
  const cols = sqlite.prepare('PRAGMA table_info(' + name + ')').all()
  const pk = cols.filter((c) => c.pk).sort((a, b) => a.pk - b.pk)
  if (!pk.length) throw new Error('No stable source key for ' + table)
  const target = await client.query('SELECT column_name,data_type FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1', [table])
  const types = new Map(target.rows.map((r) => [r.column_name, r.data_type]))
  for (const c of cols) if (!types.has(c.name)) throw new Error('Missing destination column ' + table + '.' + c.name)
  const texts = new Set(['text', 'character varying', 'character'])
  const order = (collation) => pk.map((c) => quote(c.name) + (texts.has(types.get(c.name)) ? ' COLLATE ' + collation : '')).join(',')
  const fields = cols.map((c) => quote(c.name)).join(',')
  const query = 'SELECT ' + fields + ' FROM ' + name
  const stmt = sqlite.prepare(query + ' ORDER BY ' + order('BINARY'))
  stmt.setReadBigInts(true)
  const sourceRows = stmt.iterate()
  let pgFilter = ''
  if (table === 'settings' && !sqlite.prepare('SELECT 1 FROM settings WHERE key=?').get(DB_CREATED_AT_SETTING_KEY)) {
    pgFilter = " WHERE key <> '" + DB_CREATED_AT_SETTING_KEY + "'"
  }
  await client.query('DECLARE audit_rows NO SCROLL CURSOR FOR ' + query + pgFilter + ' ORDER BY ' + order('"C"'))
  const expected = digest()
  const actual = digest()
  let count = 0
  try {
    for (;;) {
      const { rows } = await client.query('FETCH FORWARD ' + (table === 'request_log_debug' ? 5 : 250) + ' FROM audit_rows')
      if (!rows.length) break
      for (const pgRow of rows) {
        const src = sourceRows.next()
        if (src.done) throw new Error('Excess destination rows in ' + table)
        const a = cols.map((c) => comparable(sanitizeValue(table, c.name, src.value[c.name]), types.get(c.name)))
        const b = cols.map((c) => comparable(pgRow[c.name], types.get(c.name)))
        const left = JSON.stringify(a)
        const right = JSON.stringify(b)
        if (left !== right) {
          const differences = cols.filter((c, i) => JSON.stringify(a[i]) !== JSON.stringify(b[i])).map((c) => c.name)
          throw new Error('Data mismatch in ' + table + ' at row ' + (count + 1) + ', columns ' + differences.join(','))
        }
        expected.update(left).update('\n')
        actual.update(right).update('\n')
        count++
      }
    }
    if (!sourceRows.next().done) throw new Error('Missing destination rows in ' + table)
  } finally {
    await client.query('CLOSE audit_rows')
  }
  const sha256 = expected.digest('hex')
  if (actual.digest('hex') !== sha256) throw new Error('Digest mismatch in ' + table)
  return { table, count, sha256 }
}

// Freeze the day and week at one instant so a rehearsal crossing midnight has stable results.
async function compareWindows(at) {
  const day = 86_400_000
  const rows = sqlite.prepare('SELECT s.*,p.weekly_reset_mode,p.weekly_window_start,p.weekly_window_end FROM custom_user_subscriptions s JOIN custom_subscription_plans p ON p.group_id=s.group_id').all()
  const sinceMidnight = Math.floor((at + 8 * 3600000) / day) * day - 8 * 3600000
  for (const row of rows) {
    const anchor = Math.max(Date.parse(row.starts_at), Date.parse(row.reset_at) || 0)
    const independent = anchor + Math.max(0, Math.floor((at - anchor) / (7 * day))) * 7 * day
    const week = row.weekly_reset_mode === 'slot' && row.weekly_window_start ? Date.parse(row.weekly_window_start) : independent
    const reset = Date.parse(row.reset_at) || 0
    const windows = [
      [Math.max(week, reset), row.reset_ledger_rowid],
      [Math.max(week, sinceMidnight, reset, Date.parse(row.daily_quota_reset_at) || 0), Math.max(row.daily_reset_ledger_rowid, row.reset_ledger_rowid)],
    ]
    for (const [start, seq] of windows) {
      const args = [row.id, new Date(start).toISOString(), seq]
      const sql = 'SELECT count(*) AS n, COALESCE(SUM(amount),0) AS amount FROM custom_subscription_ledger WHERE subscription_id='
      const a = sqlite.prepare(sql + '? AND created_at>=? AND sequence>?').get(...args)
      const { rows: [b] } = await client.query(sql + '$1 AND created_at>=$2 AND sequence>$3', args)
      // Each stored binary64 amount was already checked exactly above. SUM evaluation order can differ.
      if (a.n !== Number(b.n) || Math.abs(a.amount - Number(b.amount)) > 1e-9) throw new Error('Subscription window totals differ')
    }
  }
  return rows.length
}

await client.connect()
try {
  sqlite.exec('BEGIN')
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  const tables = new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name))
  const results = []
  for (const table of MIGRATION_TABLES.filter((t) => tables.has(t))) results.push(await compareTable(table))
  const memberships = await compareWindows(Date.parse(values.at))
  console.log(JSON.stringify({ tables: results.length, rows: results.reduce((n, r) => n + r.count, 0), memberships, at: values.at, sha256: digest().update(JSON.stringify(results)).digest('hex') }))
} finally {
  await client.query('ROLLBACK').catch(() => {})
  await client.end()
  sqlite.close()
}
