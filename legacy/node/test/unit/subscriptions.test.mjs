import { estimateSubscriptionInput } from '../../src/lib/admin/subscription-estimate.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import { openTestDatabase } from '../lib/pg-test-db.mjs'
import { SubscriptionsRepo } from '../../src/lib/db/repos/subscriptions-repo.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { RequestLogStore } from '../../src/lib/admin/request-log.mjs'
import { armWriteBehind, flushWrites } from '../../src/lib/db/write-behind.mjs'
import { usageRecords } from '../../src/lib/admin/panel-subscriptions.mjs'
import { ownerScopeFromRequest, vmMatchesOwnerScope } from '../../src/lib/admin/resource-owner.mjs'
import { StickyRouter } from '../../src/lib/pool/sticky-router.mjs'
import { resolveOutboundSessionId } from '../../src/lib/identity/identity-rewrite.mjs'
import { subscriptionOverview } from '../../src/lib/admin/subscription-overview.mjs'
import { RequestLimitsRepo } from '../../src/lib/db/repos/request-limits-repo.mjs'
import { SettingsRepo } from '../../src/lib/db/repos/settings-repo.mjs'
import { setPriceCatalogTestHooks } from '../../src/lib/admin/price-catalog.mjs'
import { calculateCost } from '../../src/lib/admin/pricing.mjs'

async function setup(t, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subscription-test-'))
  const fixture = await openTestDatabase()
  const { db } = fixture
  t.after(async () => {
    await fixture.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  for (const id of ['a', 'b', 'c'])
    db.prepare('INSERT INTO users(id,email,username,password_hash,role,status) VALUES(?,?,?,?,?,?)').run(
      id,
      `${id}@example.test`,
      id,
      'unused',
      'user',
      'active',
    )
  for (const id of ['vm-1', 'vm-2']) db.prepare('INSERT INTO vms(id,name,vm_json) VALUES(?,?,?)').run(id, id, '{}')
  const repo = new SubscriptionsRepo(db)
  const plan = repo.savePlan(
    { name: 'Shared', vm_ids: ['vm-1'], daily_limit_usd: 30, weekly_limit_usd: 100, ...config },
    'admin',
  )
  repo.assign({ group_id: plan.id, user_ids: ['a', 'b'] }, 'admin')
  const a = { id: 'key-a', user_id: 'a', group_id: plan.id }
  const b = { id: 'key-b', user_id: 'b', group_id: plan.id }
  return { dir, db, repo, plan, a, b, schemaUrl: fixture.schemaUrl }
}
const body = { model: 'claude-sonnet-4-6', max_tokens: 100, messages: [{ role: 'user', content: 'hello' }] }

test('image admission reserves image output rates and settles actual cost once with normal quota enforcement', async (t) => {
  const { repo, db, a } = await setup(t, { daily_limit_usd: 2, weekly_limit_usd: 3, subscription_concurrency: 3 })
  const input = { model: 'gpt-image-2.5-flare', prompt: 'a square', n: 2 }
  const admitted = repo.reserve(a, 'images', input, { imageOnly: true })
  assert.ok(admitted.reserved >= 0.98304, 'two images must reserve image-output cost, not zero text-output cost')
  assert.throws(() => repo.reserve(a, 'too-many', { ...input, n: 10 }, { imageOnly: true }), /额度/)
  assert.throws(() => repo.reserve(a, 'unknown', { ...input, model: 'unknown-image' }, { imageOnly: true }), /计价/)
  repo.settle('images', admitted.id, 0.0321)
  repo.settle('images', admitted.id, 0.0321)
  assert.equal(repo.list('a')[0].daily_used, 0.0321)
  assert.equal(repo.list('a')[0].weekly_used, 0.0321)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM custom_subscription_reservations').get().n, 0)
})

test('long history reservation is bounded by catalog context while pending, balance and settlement stay enforced', async (t) => {
  const { repo, db, a } = await setup(t, { daily_limit_usd: 150, weekly_limit_usd: 375, subscription_concurrency: 10 })
  const settings = new SettingsRepo(db)
  settings.set('price_catalog_modelsdev', { openai: { 'gpt-6-astra': { context: 1_050_000 } } })
  setPriceCatalogTestHooks({ settings, backgroundRefresh: false })
  t.after(() => setPriceCatalogTestHooks(null))
  const sub = repo.entitlement(a)
  repo.settle('already-used', sub.id, 10.98080328)
  const request = { model: 'gpt-6-astra', input: 'x'.repeat(18_340_108) }
  const raw = estimateSubscriptionInput(request)
  assert.ok(raw.tokens > 1_050_000 && raw.tokens < 7_649_904)
  assert.ok(calculateCost({ input_tokens: raw.tokens, output_tokens: 16384 }, request.model).total_cost > 100)
  const expected = calculateCost({ input_tokens: 1_050_000, output_tokens: 16384 }, request.model).total_cost
  assert.equal(expected, 22.2288)
  const admitted = repo.reserve(a, 'long-history', request)
  assert.equal(admitted.reserved, expected)
  assert.equal(repo.progress(admitted).daily_used, 10.98080328, 'reserving never charges')
  repo.settle('long-history', sub.id, 0.254314)
  assert.equal(
    db.prepare("SELECT amount FROM custom_subscription_ledger WHERE request_id='long-history'").get().amount,
    0.254314,
  )
  assert.equal(db.prepare('SELECT COUNT(*) n FROM custom_subscription_reservations').get().n, 0)
  for (let i = 0; i < 6; i++) repo.reserve(a, `parallel-${i}`, request)
  assert.throws(
    () => repo.reserve(a, 'over-pending', request),
    (e) => {
      assert.equal(e.code, 'subscription_quota')
      assert.equal(e.quota.input_estimate_capped, true)
      assert.equal(e.quota.estimated_input_tokens, 1_050_000)
      assert.ok(e.quota.raw_estimated_input_tokens > 1_050_000)
      assert.ok(e.quota.pending > 130)
      return true
    },
  )
  for (let i = 0; i < 6; i++) repo.settle(`parallel-${i}`, sub.id, 0)
  repo.settle('real-spend', sub.id, 130)
  assert.throws(
    () => repo.reserve(a, 'low-balance', request),
    (e) => e.code === 'subscription_quota',
  )
  assert.throws(
    () => repo.reserve(a, 'unpriced', { ...request, model: 'unknown-model' }),
    (e) => e.code === 'subscription_unpriced_model',
  )
  assert.equal(db.prepare('SELECT COUNT(*) n FROM custom_subscription_reservations').get().n, 0)
})

test('eight long-replay requests fit the remaining quota without inflating short reasoning into the long-context tier', async (t) => {
  const { repo, db, a } = await setup(t, { daily_limit_usd: 150, weekly_limit_usd: 375, subscription_concurrency: 8 })
  const sub = repo.entitlement(a)
  repo.settle('spent', sub.id, 76.7532)
  const input = Array.from({ length: 120 }, () => ({
    type: 'reasoning',
    encrypted_content: 'gAAAAA' + 'A'.repeat(678),
  }))
  input.push({ role: 'user', content: 'const result = await fetch(url);\n'.repeat(16000) })
  const request = { model: 'gpt-6-astra', input }
  const original = JSON.stringify(request)
  let reserved
  for (let i = 0; i < 8; i++) {
    reserved = repo.reserve(a, `replay-${i}`, request).reserved
    assert.ok(reserved > 0.8192 && reserved < 4, 'cold input plus full default output remains reserved')
  }
  assert.equal(repo.progress(sub).daily_used, 76.7532)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM custom_subscription_reservations').get().n, 8)
  assert.throws(
    () => repo.reserve(a, 'ninth', request),
    (e) => e.code === 'subscription_concurrency',
  )
  for (let i = 0; i < 8; i++) repo.settle(`replay-${i}`, sub.id, 0.21)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM custom_subscription_reservations').get().n, 0)
  assert.ok(Math.abs(repo.progress(sub).daily_used - 78.4332) < 1e-8)
  repo.settle('use-rest', sub.id, 150 - repo.progress(sub).daily_used - reserved + 0.001)
  assert.throws(
    () => repo.reserve(a, 'real-insufficient', request),
    (e) => {
      assert.equal(e.code, 'subscription_quota')
      assert.equal(e.quota.input_estimate_method, 'o200k_estimate')
      return e.quota.estimated > e.quota.remaining
    },
  )
  assert.equal(JSON.stringify(request), original)
})

test('2.6MB long history can use a $21.9264 remaining balance while real costs and parallel reservations stay enforced', async (t) => {
  const { repo, db, a } = await setup(t, { daily_limit_usd: 150, weekly_limit_usd: 375, subscription_concurrency: 8 })
  const sub = repo.entitlement(a)
  repo.settle('prior-spend', sub.id, 128.0736371)
  const input = Array.from({ length: 108 }, () => ({
    type: 'reasoning',
    encrypted_content: 'gAAAAA' + 'A'.repeat(5802),
    summary: [],
  }))
  input.push({ role: 'user', content: 'const result = await fetch(url);\n'.repeat(62000) })
  const request = { model: 'gpt-6-astra', reasoning: { context: 'all_turns' }, input }
  const admitted = repo.reserve(a, 'large-history', request)
  assert.ok(admitted.reserved > 10 && admitted.reserved < 21.9263629)
  assert.equal(repo.progress(sub).daily_used, 128.0736371)
  assert.throws(
    () => repo.reserve(a, 'parallel-too-expensive', request),
    (e) => {
      assert.equal(e.code, 'subscription_quota')
      assert.equal(e.quota.estimated_text_fallback_bytes, 0)
      assert.equal(e.quota.estimated_reasoning_items, 108)
      return e.quota.pending === admitted.reserved
    },
  )
  repo.settle('large-history', sub.id, 1.102846)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM custom_subscription_reservations').get().n, 0)
  assert.equal(
    db.prepare("SELECT amount FROM custom_subscription_ledger WHERE request_id='large-history'").get().amount,
    1.102846,
  )
  repo.settle('consume-balance', sub.id, 150 - repo.progress(sub).daily_used)
  assert.throws(
    () => repo.reserve(a, 'exhausted', request),
    (e) => e.code === 'subscription_quota',
  )
})

test('large encoded requests no longer exhaust healthy balances; real output and pending costs remain gated', async (t) => {
  const { repo, db, a } = await setup(t, { daily_limit_usd: 150, weekly_limit_usd: 375, subscription_concurrency: 3 })
  const initial = repo.entitlement(a)
  repo.settle('prior-spend', initial.id, 44.07762688)
  const request = {
    model: 'gpt-6-astra',
    max_output_tokens: 16384,
    input: [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'Review the image' },
          { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(6_420_000) },
        ],
      },
    ],
  }
  const admitted = repo.reserve(a, 'large-image', request)
  assert.ok(admitted.reserved > 0 && admitted.reserved < 2)
  assert.equal(repo.progress(admitted).daily_used, 44.07762688)
  repo.settle('large-image', admitted.id, 0.153194)
  assert.equal(
    db.prepare('SELECT amount FROM custom_subscription_ledger WHERE request_id=?').get('large-image').amount,
    0.153194,
  )
  assert.throws(
    () => repo.reserve(a, 'large-output', { ...request, input: 'hi', max_output_tokens: 3_000_000 }),
    (e) => {
      assert.equal(e.code, 'subscription_quota')
      assert.equal(e.quota.period, 'daily')
      assert.ok(e.quota.estimated > e.quota.remaining)
      assert.match(e.message, /本次预估预留/)
      return true
    },
  )
  const one = repo.reserve(a, 'pending-1', { ...request, input: 'hi', max_output_tokens: 1_200_000 })
  assert.throws(
    () => repo.reserve(a, 'pending-2', { ...request, input: 'hi', max_output_tokens: 1_200_000 }),
    (e) => {
      assert.equal(e.quota.pending, one.reserved)
      return e.code === 'subscription_quota'
    },
  )
})

test('mapped approval reserves target-model cost and enforces concurrency and revocation', async (t) => {
  const { repo, db, a } = await setup(t, { subscription_concurrency: 1 })
  const request = { model: 'gpt-6-luna', input: 'review', max_output_tokens: 100 }
  const sub = repo.reserve(a, 'free-review', request)
  assert.ok(sub.reserved > 0)
  assert.throws(() => repo.reserve(a, 'free-concurrent', request), /并发/)
  repo.settle('free-review', sub.id, 0.01)
  assert.equal(repo.progress(repo.entitlement(a)).daily_used, 0.01)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM custom_subscription_reservations').get().n, 0)
  assert.equal(
    db.prepare('SELECT amount FROM custom_subscription_ledger WHERE request_id=?').get('free-review').amount,
    0.01,
  )
  assert.throws(() => repo.reserve(a, 'unknown', { ...request, model: 'codex-auto-review-unknown' }), /尚未配置计价/)
  repo.update(sub.id, { status: 'revoked' }, 'admin')
  assert.throws(() => repo.reserve(a, 'revoked', request), /订阅/)
})

test('reassigning revoked subscriptions replaces remaining time without resetting usage or other users', async (t) => {
  const now = Date.now(),
    day = 86400000
  t.mock.timers.enable({ apis: ['Date'], now })
  const { db, repo, plan, a, b } = await setup(t)
  const initial = repo.entitlement(a),
    other = repo.entitlement(b)
  repo.settle('prior-cost', initial.id, 3.5)
  repo.update(initial.id, { status: 'revoked' }, 'admin')
  for (const input of [{ action: 'renew', days: 1 }, { status: 'active' }, { status: 'suspended' }])
    assert.throws(() => repo.update(initial.id, input, 'admin'), /重新分配/)
  t.mock.timers.setTime(now + day)
  assert.deepEqual(repo.assign({ group_id: plan.id, user_ids: ['a'], validity_days: 3 }, 'admin'), [initial.id])
  let sub = repo.entitlement(a)
  assert.equal(sub.expires_at, new Date(now + 4 * day).toISOString())
  assert.ok(sub.expires_at < initial.expires_at)
  assert.equal(sub.starts_at, initial.starts_at)
  assert.equal(sub.reset_at, initial.reset_at)
  assert.equal(repo.progress(sub).weekly_used, 3.5)
  assert.equal(repo.entitlement(b).expires_at, other.expires_at)
  repo.update(sub.id, { status: 'revoked' }, 'admin')
  repo.assign({ group_id: plan.id, user_ids: ['a'], validity_days: 1 }, 'admin')
  sub = repo.entitlement(a)
  assert.equal(sub.expires_at, new Date(now + 2 * day).toISOString())
  const event = db
    .prepare("SELECT detail FROM custom_subscription_events WHERE action='reassigned' ORDER BY id DESC LIMIT 1")
    .get()
  assert.equal(JSON.parse(event.detail).expires_at, sub.expires_at)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM custom_subscription_ledger').get().n, 1)
})

test('assignment renews active and paused subscriptions, and starts expired terms from now', async (t) => {
  const now = Date.now(),
    day = 86400000
  t.mock.timers.enable({ apis: ['Date'], now })
  const { db, repo, plan, a } = await setup(t)
  const initial = repo.entitlement(a)
  repo.assign({ group_id: plan.id, user_ids: ['a'], validity_days: 7 }, 'admin')
  assert.equal(Date.parse(repo.entitlement(a).expires_at), Date.parse(initial.expires_at) + 7 * day)
  repo.update(initial.id, { status: 'suspended' }, 'admin')
  repo.assign({ group_id: plan.id, user_ids: ['a'], validity_days: 2 }, 'admin')
  assert.equal(Date.parse(repo.entitlement(a).expires_at), Date.parse(initial.expires_at) + 9 * day)
  db.prepare('UPDATE custom_user_subscriptions SET expires_at=? WHERE id=?').run(
    new Date(now - day).toISOString(),
    initial.id,
  )
  assert.throws(() => repo.update(initial.id, { status: 'active' }, 'admin'), /先续期/)
  repo.assign({ group_id: plan.id, user_ids: ['a'], validity_days: 2 }, 'admin')
  assert.equal(Date.parse(repo.entitlement(a).expires_at), now + 2 * day)
})

test('plans sharing one slot keep quota, reservations, RPM and revocation independent', async (t) => {
  const { db, repo, plan, a } = await setup(t, { subscription_concurrency: 1, group_rpm_limit: 1 })
  const second = repo.savePlan(
    { name: 'Premium', vm_ids: ['vm-1', 'vm-1'], daily_limit_usd: 80, group_rpm_limit: 2 },
    'admin',
  )
  assert.deepEqual(second.vm_ids, ['vm-1'])
  repo.assign({ group_id: second.id, user_ids: ['a', 'c'] }, 'admin')
  const premiumKey = { ...a, id: 'premium-key', group_id: second.id }
  const first = repo.reserve(a, 'basic', body)
  const premium = repo.reserve(premiumKey, 'premium', body)
  assert.throws(() => repo.reserve(a, 'basic-concurrent', body), /并发/)
  repo.settle('basic', first.id, 30)
  assert.throws(() => repo.reserve(a, 'basic-empty', body), /额度/)
  assert.equal(repo.progress(premium).daily_used, 0)
  repo.settle('premium', premium.id, 2)
  assert.equal(repo.progress(first).daily_used, 30)
  assert.equal(repo.progress(premium).daily_used, 2)
  const limits = new RequestLimitsRepo(db),
    now = Date.now()
  assert.equal(limits.consume(a, now, 'rpm-basic').ok, true)
  assert.equal(limits.consume(a, now, 'rpm-basic-blocked').code, 'group_rpm_limit')
  assert.equal(limits.consume(premiumKey, now, 'rpm-premium').ok, true)
  const overview = subscriptionOverview(db, [{ id: 'vm-1' }])
  assert.equal(overview.slots.length, 1)
  assert.equal(overview.slots[0].plans.length, 2)
  assert.equal(overview.slots[0].subscribed_users, 3, 'same user in two plans counts once')
  repo.update(first.id, { status: 'revoked' }, 'admin')
  assert.throws(() => repo.entitlement(a), /订阅/)
  assert.equal(repo.entitlement(premiumKey).id, premium.id)
  repo.savePlan({ status: 'disabled', vm_ids: [] }, 'admin', plan.id)
  assert.deepEqual(repo.entitlement(premiumKey).vmIds, ['vm-1'])
  assert.equal(subscriptionOverview(db, [{ id: 'vm-1' }]).slots[0].subscribed_users, 2)
  assert.throws(() => db.prepare('INSERT INTO custom_subscription_slots VALUES(?,?)').run(second.id, 'vm-1'), (err) => err.code === '23505')
  db.prepare("UPDATE vms SET owner_user_id='a' WHERE id='vm-2'").run()
  assert.throws(() => repo.savePlan({ name: 'Private', vm_ids: ['vm-2'] }, 'admin'), /个人/)
})

test('key aggregates cover the whole selected range, retain deleted key history, and never cross user ownership', async (t) => {
  const { db, plan } = await setup(t)
  db.prepare('INSERT INTO api_keys(id,key,user_id,name) VALUES(?,?,?,?)').run(
    'first-key',
    'never-used-test-key',
    'b',
    'Other user private name',
  )
  const logs = new UsageLogsRepo(db)
  for (const [id, user, key, day, status, cost] of [
    ['a1', 'a', 'first-key', '01', 200, 1],
    ['a2', 'a', 'first-key', '02', 200, 3],
    ['a3', 'a', 'deleted-key', '02', 503, 2],
    ['a-old', 'a', 'first-key', '15', 200, 20],
    ['b1', 'b', 'first-key', '02', 200, 900],
    ['b2', 'b', 'foreign-key', '02', 200, 500],
  ])
    logs.insertSummary({
      id,
      request_id: id,
      user_id: user,
      api_key_id: key,
      group_id: plan.id,
      created_at: `2026-09-${day}T12:00:00.000Z`,
      status,
      actual_cost: cost,
      total_cost: cost,
      input_tokens: 100,
      output_tokens: 20,
      cache_read_tokens: 30,
      cache_creation_tokens: 10,
    })
  const params = new URLSearchParams({
    from: '2026-09-01T00:00:00Z',
    until: '2026-09-03T00:00:00Z',
    page_size: '1',
    user_id: 'b',
  })
  const own = usageRecords(db, params, 'a', false)
  assert.equal(own.items.length, 1)
  assert.equal(own.keys.length, 2)
  assert.equal(
    own.keys.reduce((sum, k) => sum + k.requests, 0),
    own.total,
  )
  assert.equal(
    own.keys.reduce((sum, k) => sum + k.actual_cost, 0),
    6,
  )
  const first = own.keys.find((k) => k.api_key_id === 'first-key')
  assert.equal(first.requests, 2)
  assert.equal(first.input_tokens, 200)
  assert.equal(first.cache_read_tokens, 60)
  assert.equal(first.last_used_at, '2026-09-02T12:00:00.000Z')
  assert.equal(own.keys.find((k) => k.api_key_id === 'deleted-key').success, 0)
  assert.equal(first.user_id, undefined)
  assert.equal(first.key_name, null)
  params.set('api_key_id', 'foreign-key')
  assert.deepEqual(usageRecords(db, params, 'a', false).keys, [])
  params.set('api_key_id', 'first-key')
  assert.equal(usageRecords(db, params, 'a', false).totals.actual_cost, 4)
  assert.equal(usageRecords(db, params, 'a', false).items[0].key_name, null)
  params.delete('api_key_id')
  params.delete('user_id')
  assert.equal(usageRecords(db, params, null, true).totals.actual_cost, 1406)
  params.set('status', 'error')
  assert.equal(usageRecords(db, params, 'a', false).keys[0].api_key_id, 'deleted-key')
})

test('shared slot grants separate entitlements and rejects unassigned, paused, expired users', async (t) => {
  const { db, repo, plan, a, b } = await setup(t)
  assert.deepEqual(repo.entitlement(a).vmIds, ['vm-1'])
  assert.deepEqual(repo.entitlement(b).vmIds, ['vm-1'])
  assert.throws(() => repo.entitlement({ ...a, user_id: 'c' }), /订阅/)
  const scope = ownerScopeFromRequest({ apiKeyRecord: a }, { db })
  assert.equal(vmMatchesOwnerScope({ id: 'vm-1' }, scope), true)
  assert.equal(vmMatchesOwnerScope({ id: 'vm-2' }, scope), false)
  assert.deepEqual(repo.savePlan({ name: 'Another plan', vm_ids: ['vm-1'] }, 'admin').vm_ids, ['vm-1'])
  repo.update(repo.entitlement(a).id, { status: 'revoked' }, 'admin')
  assert.throws(() => repo.entitlement(a), /订阅/)
  assert.ok(repo.entitlement(b))
  db.prepare('UPDATE custom_user_subscriptions SET expires_at=? WHERE user_id=?').run('2020-01-01T00:00:00.000Z', 'b')
  assert.throws(() => repo.entitlement(b), /到期/)
  assert.equal(repo.plans().find((p) => p.id === plan.id).members, 0)
})

test('multiple keys share quota and concurrency; settlement is idempotent; reset retains history', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { repo, db, a, b } = await setup(t, { subscription_concurrency: 1 })
  const admitted = repo.reserve(a, 'request-a', body)
  assert.throws(() => repo.reserve({ ...a, id: 'second-key' }, 'request-a2', body), /并发/)
  assert.ok(repo.reserve(b, 'request-b', body))
  repo.settle('request-a', admitted.id, 29.99)
  repo.settle('request-a', admitted.id, 29.99)
  assert.equal(repo.progress(admitted).daily_used, 29.99)
  assert.throws(() => repo.reserve({ ...a, id: 'second-key' }, 'request-a3', body), /额度/)
  repo.update(admitted.id, { action: 'reset' }, 'admin')
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM custom_subscription_ledger WHERE subscription_id=?').get(admitted.id).n,
    1,
  )
  assert.ok(repo.reserve(a, 'request-a4', body))
  repo.settle('request-a4', admitted.id, 1.25)
  assert.equal(repo.list('a')[0].daily_used, 1.25)
})

test('daily-only reset preserves weekly spending, deadlines, other users, pending requests and history', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-01T04:00:00Z') })
  const { repo, db, a, b } = await setup(t)
  const sub = repo.entitlement(a)
  repo.settle('daily-before', sub.id, 25)
  repo.settle('other-user', repo.entitlement(b).id, 3)
  repo.reserve(a, 'in-flight', body)
  const before = repo.list('a')[0]
  const ledger = db.prepare('SELECT * FROM custom_subscription_ledger ORDER BY sequence').all()
  const pending = db.prepare('SELECT * FROM custom_subscription_reservations').all()
  const other = repo.list('b')[0]
  const after = repo.update(sub.id, { action: 'reset_daily' }, 'admin')
  assert.equal(after.daily_used, 0)
  for (const field of [
    'weekly_used',
    'weekly_reset_at',
    'daily_reset_at',
    'reset_at',
    'reset_ledger_rowid',
    'starts_at',
    'expires_at',
  ])
    assert.equal(after[field], before[field], field)
  assert.deepEqual(db.prepare('SELECT * FROM custom_subscription_ledger ORDER BY sequence').all(), ledger)
  assert.deepEqual(db.prepare('SELECT * FROM custom_subscription_reservations').all(), pending)
  assert.deepEqual(repo.list('b')[0], other)
  assert.equal(
    db.prepare("SELECT actor_id FROM custom_subscription_events WHERE action='reset_daily'").get().actor_id,
    'admin',
  )
  // A request started before the reset but settled afterward still counts, even in the same millisecond.
  repo.settle('in-flight', sub.id, 5)
  assert.equal(repo.list('a')[0].daily_used, 5)
  assert.equal(repo.list('a')[0].weekly_used, 30)
  repo.update(sub.id, { action: 'reset_daily' }, 'admin')
  assert.equal(repo.list('a')[0].daily_used, 0)
  assert.equal(repo.list('a')[0].weekly_used, 30)
  t.mock.timers.setTime(Date.parse('2026-10-01T16:00:00Z'))
  repo.settle('next-day', sub.id, 2)
  assert.equal(repo.list('a')[0].daily_used, 2)
  assert.equal(repo.list('a')[0].weekly_used, 32)
  repo.update(sub.id, { action: 'reset' }, 'admin')
  repo.settle('after-both-reset', sub.id, 1)
  assert.equal(repo.list('a')[0].daily_used, 1)
  assert.equal(repo.list('a')[0].weekly_used, 1)
})

test('daily-only reset cannot bypass the weekly limit', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { repo, a } = await setup(t, { weekly_limit_usd: 10 })
  const sub = repo.entitlement(a)
  repo.settle('weekly-exhausted', sub.id, 10)
  repo.update(sub.id, { action: 'reset_daily' }, 'admin')
  assert.equal(repo.list('a')[0].daily_used, 0)
  assert.throws(() => repo.reserve(a, 'still-blocked', body), /额度/)
})

test('manual quota reset restarts the weekly window, enforces it past the old boundary and keeps history', async (t) => {
  const start = Date.parse('2026-10-01T04:00:00.000Z'),
    day = 86400000
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const { db, repo, a, b } = await setup(t, { daily_limit_usd: 0, weekly_limit_usd: 10 })
  const original = repo.entitlement(a),
    other = repo.entitlement(b)
  repo.settle('before-reset', original.id, 7)
  const resetTime = start + 3 * day + 3600000
  t.mock.timers.setTime(resetTime)
  const reset = repo.update(original.id, { action: 'reset' }, 'admin')
  const boundary = resetTime + 7 * day
  assert.equal(reset.weekly_reset_at, new Date(boundary).toISOString())
  assert.equal(reset.daily_reset_at, '2026-10-04T16:00:00.000Z')
  assert.equal(reset.weekly_used, 0)
  assert.equal(reset.daily_used, 0)
  assert.equal(reset.starts_at, original.starts_at)
  assert.equal(reset.expires_at, original.expires_at)
  assert.equal(repo.progress(other).weekly_reset_at, new Date(start + 7 * day).toISOString())
  // Settlement in the same millisecond as reset is counted by ledger sequence.
  repo.settle('after-reset', original.id, 10)
  assert.equal(repo.progress(repo.entitlement(a)).weekly_used, 10)
  assert.equal(repo.progress(repo.entitlement(a)).daily_used, 10)
  t.mock.timers.setTime(start + 7 * day + 1)
  assert.equal(
    repo.progress(repo.entitlement(a)).weekly_used,
    10,
    'original weekly boundary must not grant fresh quota',
  )
  assert.throws(() => repo.reserve(a, 'over-week-limit', body), /额度/)
  t.mock.timers.setTime(boundary - 1)
  assert.equal(repo.progress(repo.entitlement(a)).weekly_used, 10)
  t.mock.timers.setTime(boundary)
  const fresh = repo.progress(repo.entitlement(a))
  assert.equal(fresh.weekly_used, 0)
  assert.equal(fresh.weekly_reset_at, new Date(boundary + 7 * day).toISOString())
  assert.ok(repo.reserve(a, 'new-week', body))
  repo.settle('new-week', original.id, 1)
  t.mock.timers.setTime(boundary + day)
  const again = repo.update(original.id, { action: 'reset' }, 'admin')
  assert.equal(again.weekly_reset_at, new Date(boundary + 8 * day).toISOString())
  assert.equal(again.weekly_used, 0)
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM custom_subscription_ledger WHERE subscription_id=?').get(original.id).n,
    3,
  )
  const raw = repo.entitlement(a)
  assert.equal(repo.progress({ ...raw, reset_at: undefined }).weekly_reset_at, new Date(start + 14 * day).toISOString())
})

test('independent weekly rollover restores daily and weekly quota before calendar midnight', async (t) => {
  const start = Date.parse('2026-10-01T04:00:00Z'),
    day = 86400000
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const { db, repo, a } = await setup(t, { daily_limit_usd: 100, weekly_limit_usd: 100 })
  const id = repo.entitlement(a).id,
    boundary = start + 7 * day
  t.mock.timers.setTime(boundary - 60000)
  repo.settle('old-week-same-day', id, 50)
  assert.equal(repo.list('a')[0].daily_used, 50)
  assert.equal(repo.list('a')[0].daily_reset_at, new Date(boundary).toISOString())
  t.mock.timers.setTime(boundary)
  assert.equal(repo.list('a')[0].daily_used, 0)
  assert.equal(repo.list('a')[0].weekly_used, 0)
  repo.settle('new-week', id, 2)
  assert.equal(repo.list('a')[0].daily_used, 2)
  assert.equal(repo.list('a')[0].weekly_used, 2)
  t.mock.timers.setTime(Date.parse('2026-10-08T16:00:00Z'))
  assert.equal(repo.list('a')[0].daily_used, 0)
  assert.equal(repo.list('a')[0].weekly_used, 2)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM custom_subscription_ledger WHERE subscription_id=?').get(id).n, 2)
})

test('batch updates validate all members before modifying and retain quota history', async (t) => {
  const { repo, db, a, plan } = await setup(t)
  const subs = repo.list(),
    ids = subs.map((s) => s.id)
  repo.settle('settled', subs[0].id, 3)
  assert.throws(() => repo.batch({ ids: [ids[0], 'missing'], action: 'suspend' }, 'admin'), /不存在/)
  assert.equal(repo.list().filter((s) => s.status === 'active').length, 2)
  repo.batch({ ids, action: 'suspend' }, 'admin')
  assert.throws(() => repo.entitlement(a), /暂停/)
  repo.batch({ ids, action: 'resume' }, 'admin')
  assert.ok(repo.entitlement(a))
  repo.batch({ ids, action: 'renew', days: 7 }, 'admin')
  for (const sub of repo.list())
    assert.equal(Date.parse(sub.expires_at) - Date.parse(subs.find((s) => s.id === sub.id).expires_at), 7 * 86400000)
  assert.equal(repo.list().find((s) => s.id === subs[0].id).daily_used, 3)
  assert.throws(() => repo.batch({ ids, action: 'renew', days: 1.5 }, 'admin'), /整数/)
  repo.savePlan({ status: 'disabled' }, 'admin', plan.id)
  assert.throws(() => repo.batch({ ids, action: 'renew', days: 7 }, 'admin'), /停用/)
  assert.equal(
    db
      .prepare("SELECT COUNT(*) AS n FROM custom_subscription_events WHERE action LIKE 'batch_%' AND actor_id='admin'")
      .get().n,
    3,
  )
})

test('admin overview attributes usage to original caller and aggregates slots without credentials', async (t) => {
  const { db, repo, plan } = await setup(t)
  const logs = new UsageLogsRepo(db)
  for (const [id, user, status, cost] of [
    ['one', 'a', 200, 1],
    ['two', 'b', 503, 2],
  ])
    logs.insertSummary({
      id,
      request_id: id,
      user_id: user,
      vm_id: 'vm-1',
      api_key_id: 'old-key',
      group_id: plan.id,
      created_at: new Date().toISOString(),
      status,
      actual_cost: cost,
      input_tokens: 10,
      output_tokens: 20,
      cache_read_tokens: 30,
      cache_creation_tokens: 40,
    })
  const data = subscriptionOverview(
    db,
    [{ id: 'vm-1', name: 'Slot', status: 'running', has_token: true, max_concurrency: 4, secret: 'never expose' }],
    1,
    { 'vm-1': 2 },
  )
  assert.equal(data.users.find((u) => u.user_id === 'a').cost, 1)
  assert.equal(data.slots[0].requests, 2)
  assert.equal(data.slots[0].tokens, 200)
  assert.equal(data.slots[0].errors, 1)
  assert.equal(data.slots[0].subscribed_users, 2)
  assert.equal(data.slots[0].active_users, 2)
  assert.equal(data.slots[0].inflight, 2)
  assert.equal(data.slots[0].secret, undefined)
  repo.batch({ ids: [repo.list('a')[0].id], action: 'suspend' }, 'admin')
  assert.equal(subscriptionOverview(db, [{ id: 'vm-1' }]).slots[0].subscribed_users, 1)
})

test('usage stays attached to caller after VM/key transfer, including totals and export source', async (t) => {
  const { db } = await setup(t)
  const logs = new UsageLogsRepo(db)
  for (const [id, user, cost] of [
    ['ra', 'a', 1],
    ['rb', 'b', 9],
    ['legacy', null, 3],
  ])
    logs.insertSummary({
      id,
      request_id: id,
      user_id: user,
      api_key_id: 'transferred-key',
      vm_id: 'vm-1',
      created_at: new Date().toISOString(),
      status: 200,
      actual_cost: cost,
      total_cost: cost,
    })
  db.prepare('UPDATE vms SET owner_user_id=? WHERE id=?').run('a', 'vm-1')
  assert.equal(logs.ownerBilling({ ownerUserId: 'a' }).totals.requests, 1)
  assert.equal(logs.belongsToOwner('rb', 'a'), false)
  assert.equal(logs.belongsToOwner('legacy', 'a'), false)
  const keyStats = logs.keyUsageStats({ apiKeyId: 'transferred-key', owner_user_id: 'a' })
  assert.equal(
    keyStats.history.reduce((sum, row) => sum + row.requests, 0),
    1,
  )
  assert.equal(
    keyStats.history.reduce((sum, row) => sum + row.total_cost, 0),
    1,
  )
  assert.equal(logs.keyUsageStats({ apiKeyId: 'transferred-key' }).history[0].requests, 3)
  const own = usageRecords(db, new URLSearchParams({ user_id: 'b' }), 'a', false)
  assert.equal(own.total, 1)
  assert.equal(own.totals.actual_cost, 1)
  assert.equal(own.items[0].vm_id, undefined)
  assert.equal(own.items[0].username, undefined)
  assert.equal(usageRecords(db, new URLSearchParams(), null, true).total, 3)
})

test('log off still records subscription usage and settles reservation exactly once', async (t) => {
  const { db, dir, repo, a } = await setup(t)
  const log = new RequestLogStore({ db, dataDir: dir, mode: 'off' })
  const ctx = log.start({ headers: {}, method: 'POST', url: '/v1/messages' })
  const sub = repo.reserve(a, ctx.request_id, body)
  const extra = {
    user_id: 'a',
    subscription_id: sub.id,
    group_id: a.group_id,
    status: 200,
    model: body.model,
    usage: { input_tokens: 1000, output_tokens: 100 },
    rate_multiplier: 1,
  }
  log.finish(ctx, extra)
  log.finish(ctx, extra)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_logs').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM custom_subscription_ledger').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM custom_subscription_reservations').get().n, 0)
  assert.ok(repo.progress(sub).daily_used > 0)
})

test('upstream deferred logging cannot delay subscription billing or release an unsettled reservation', async (t) => {
  const { db, dir, repo, a } = await setup(t)
  const log = new RequestLogStore({ db, dataDir: dir, mode: 'debug' })
  armWriteBehind(db)
  try {
    const ctx = log.start({ headers: {}, method: 'POST', url: '/v1/messages' })
    const sub = repo.reserve(a, ctx.request_id, body)
    log.finish(ctx, {
      user_id: 'a',
      subscription_id: sub.id,
      group_id: a.group_id,
      status: 200,
      model: body.model,
      usage: { input_tokens: 1000, output_tokens: 100 },
      rate_multiplier: 1,
    })
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM custom_subscription_reservations').get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM custom_subscription_ledger').get().n, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_logs').get().n, 1)
    const before = repo.progress(sub).daily_used
    assert.ok(before > 0)
    flushWrites()
    assert.equal(repo.progress(sub).daily_used, before)
  } finally {
    flushWrites()
    armWriteBehind(null)
  }
})

test('shared client session identifiers remain isolated by user', async (t) => {
  const { db, a, b } = await setup(t)
  const router = new StickyRouter({ db })
  const ra = { apiKeyRecord: a },
    rb = { apiKeyRecord: b }
  assert.notEqual(router.canonicalSessionKey('same', ra), router.canonicalSessionKey('same', rb))
  assert.notEqual(router.canonicalDeviceKey('same', ra), router.canonicalDeviceKey('same', rb))
  assert.notEqual(
    resolveOutboundSessionId('same', { tenantId: 'a' }),
    resolveOutboundSessionId('same', { tenantId: 'b' }),
  )
})

test('stored Codex responses belong to one user and one subscription', async (t) => {
  const { repo, a, b } = await setup(t)
  repo.rememberResponse('resp_a', a, 'vm-1')
  assert.equal(repo.responseOwner('resp_a', a).vm_id, 'vm-1')
  assert.equal(repo.responseOwner('resp_a', b), undefined)
  assert.equal(repo.responseOwner('resp_a', { ...a, group_id: 1 }), undefined)
  repo.rememberResponse('resp_a', b, 'vm-2')
  assert.equal(repo.responseOwner('resp_a', b), undefined)
})

test('restart releases unknown reservations without inventing actual costs', async (t) => {
  const { repo, db, a } = await setup(t)
  const sub = repo.reserve(a, 'interrupted', body)
  assert.equal(repo.recoverReservations(), 1)
  assert.equal(repo.recoverReservations(), 0)
  assert.equal(repo.progress(sub).daily_used, 0)
  assert.equal(
    db.prepare('SELECT action FROM custom_subscription_events ORDER BY id DESC LIMIT 1').get().action,
    'interrupted_reservation_released',
  )
})

test('independent PostgreSQL connections serialize the final seat, final quota, RPM, replay and reset', { timeout: 45000 }, async (t) => {
  const { schemaUrl, db, repo, a, plan } = await setup(t, { subscription_concurrency: 1, group_rpm_limit: 1 })
  const sub = repo.entitlement(a)
  const workers = []
  try {
    for (let i = 0; i < 2; i++) {
      const worker = fork(new URL('../../../../test/fixtures/subscription-pg-worker.mjs', import.meta.url), {
        env: { ...process.env, VM2API_TEST_PG_URL: schemaUrl }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      })
      workers.push(worker)
      assert.equal((await once(worker, 'message'))[0].ready, true)
    }
    function run(i, op, ...args) {
      const result = once(workers[i], 'message')
      workers[i].send({ op, args })
      return result.then(([msg]) => msg)
    }
    const expiry = Date.parse(repo.list('a')[0].expires_at)
    const assignments = await Promise.all(workers.map((_, i) => run(i, 'assign', {
      group_id: plan.id, user_ids: i === 0 ? ['a', 'c'] : ['c', 'a'], validity_days: 1,
    }, 'admin')))
    assert.ok(assignments.every((result) => result.ok))
    assert.equal(Date.parse(repo.list('a')[0].expires_at), expiry + 2 * 86400000)
    assert.equal(repo.list('c').length, 1)
    const race = (tag) => Promise.all(workers.map((_, i) => run(i, 'reserve', a, tag + i, body)))
    const seat = await race('seat')
    assert.equal(seat.filter(r => r.ok).length, 1)
    assert.equal(seat.find(r => !r.ok).code, 'subscription_concurrency')
    const id = 'seat' + seat.findIndex(r => r.ok)
    await Promise.all(workers.map((_, i) => run(i, 'settle', id, sub.id, 0.01)))
    assert.equal(repo.progress(sub).daily_used, 0.01)
    const reserved = repo.reserve(a, 'estimate', body).reserved
    repo.settle('estimate', sub.id, 0)
    db.prepare('UPDATE custom_subscription_plans SET subscription_concurrency=8,daily_limit_usd=? WHERE group_id=?').run(0.01 + reserved * 1.5, plan.id)
    const quota = await race('quota')
    assert.equal(quota.filter(r => r.ok).length, 1)
    assert.equal(quota.find(r => !r.ok).code, 'subscription_quota')
    const admitted = 'quota' + quota.findIndex(r => r.ok)
    const interleaved = await Promise.all([run(0, 'settle', admitted, sub.id, 0.02), run(1, 'update', sub.id, { action: 'reset_daily' }, 'test')])
    assert.ok(interleaved.every(r => r.ok))
    const fresh = repo.list('a')[0]
    const row = db.prepare('SELECT sequence FROM custom_subscription_ledger WHERE request_id=?').get(admitted)
    assert.equal(fresh.daily_used, row.sequence > fresh.daily_reset_ledger_rowid ? 0.02 : 0)
    assert.equal(fresh.weekly_used, 0.03)
    const now = Date.now()
    const rpm = await Promise.all(workers.map((_, i) => run(i, 'rpm', a, now, 'rpm' + i)))
    assert.equal(rpm.filter(r => r.code === 'group_rpm_limit').length, 1)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM custom_subscription_reservations').get().n, 0)
  } finally {
    await Promise.all(workers.filter(w => w.connected).map(async (w) => {
      const done = once(w, 'exit')
      w.send({ op: 'close', args: [] })
      await done
    }))
  }
})
