import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { initializeSlotInventory } from '../../src/lib/vm/initialize-inventory.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-inventory-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, 'vms')
  fs.mkdirSync(dir)
  return {
    root,
    write: (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value)),
    read: (name) => fs.readFileSync(path.join(dir, name), 'utf8'),
    hasDefault: () => fs.existsSync(path.join(dir, 'vm-01.json')),
  }
}

test('fresh installation and intentionally empty database never seed a placeholder', (t) => {
  const f = fixture(t)
  assert.deepEqual(initializeSlotInventory(f.root), { action: 'empty', id: null })
  assert.equal(f.hasDefault(), false)
})

test('deleted default stays absent across repeated starts; credentials and active pointer stay intact', (t) => {
  const f = fixture(t)
  f.write('Codex.json', { id: 'Codex', codex: { fixtureCredential: 'preserve-me' } })
  f.write('Claude.json', { id: 'Claude' })
  f.write('active.json', { active_vm: 'Codex', updated_at: 'existing-timestamp' })
  const originalActive = f.read('active.json')
  const originalCodex = f.read('Codex.json')
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(initializeSlotInventory(f.root), { action: 'preserved', id: 'Codex' })
    assert.equal(f.hasDefault(), false)
    assert.equal(f.read('active.json'), originalActive)
    assert.equal(f.read('Codex.json'), originalCodex)
  }
})

for (const pointer of [null, { active_vm: 'vm-01' }, { active_vm: '../outside' }]) {
  test(`repairs ${JSON.stringify(pointer)} using existing slots without creating a default`, (t) => {
    const f = fixture(t)
    if (pointer) f.write('active.json', pointer)
    f.write('Codex.json', { id: 'Codex' })
    f.write('Codex-chat.json', { id: 'ignored' })
    assert.deepEqual(initializeSlotInventory(f.root), { action: 'restored-pointer', id: 'Codex' })
    assert.equal(JSON.parse(f.read('active.json')).active_vm, 'Codex')
    assert.equal(f.hasDefault(), false)
  })
}

test('never replaces corrupt or empty existing inventory with a fresh default', (t) => {
  const f = fixture(t)
  f.write('active.json', { active_vm: 'vm-01' })
  assert.throws(() => initializeSlotInventory(f.root), /restore its inventory/)
  f.write('broken.json', { id: 'different-id' })
  assert.throws(() => initializeSlotInventory(f.root), /restore its inventory/)
  assert.equal(f.hasDefault(), false)
})

test('malformed active pointer fails without overwriting its contents', (t) => {
  const f = fixture(t)
  f.write('Codex.json', { id: 'Codex' })
  fs.writeFileSync(path.join(f.root, 'vms', 'active.json'), '{')
  assert.throws(() => initializeSlotInventory(f.root), SyntaxError)
  assert.equal(f.read('active.json'), '{')
  assert.equal(f.hasDefault(), false)
})

test('container entrypoint delegates inventory initialization instead of recreating vm-01', () => {
  const script = fs.readFileSync(new URL('../../../../scripts/docker-entrypoint.sh', import.meta.url), 'utf8')
  assert.match(script, /node \/opt\/vm2api\/scripts\/initialize-slot-inventory\.mjs "\$ROOT"/)
  assert.doesNotMatch(script, /cat > "\$ROOT\/vms\/vm-01\.json"/)
})

test('startup CLI distinguishes a fresh PG inventory from missing slot files', async (t) => {
  const f = fixture(t)
  const pg = await openTestDatabase()
  t.after(() => pg.close())
  const run = () => spawnSync(process.execPath,
    [fileURLToPath(new URL('../../../../scripts/initialize-slot-inventory.mjs', import.meta.url)), f.root],
    { encoding: 'utf8', env: { ...process.env, VM2API_DATABASE_URL: pg.schemaUrl } },
  )
  assert.equal(run().status, 0)
  pg.db.prepare("INSERT INTO vms(id,name,vm_json) VALUES('lost','lost','{}')").run()
  const result = run()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /No default slot was created/)
  assert.equal(f.hasDefault(), false)
})
