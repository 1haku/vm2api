import test from 'node:test'
import assert from 'node:assert/strict'
import { solve } from '../lib/login-captcha-fixture.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPanelLoginProtection } from '../../src/lib/admin/panel-login-protection.mjs'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'
import { PanelUserStore } from '../../src/lib/admin/panel-users.mjs'
import { beginTwoFactorSetup, confirmTwoFactorSetup } from '../../src/lib/core/panel-2fa.mjs'
import { attachPanelAuth, revokePanelSession } from '../../src/lib/core/security.mjs'
import { generateCode } from '../../src/lib/core/totp.mjs'
import { openTestDatabase } from '../lib/pg-test-db.mjs'

const env = { TURNSTILE_ENABLED: '1' }
const req = { socket: { remoteAddress: '192.168.1.1' }, headers: {} }
const username = 'tester'
async function proof(gate) {
  const { body } = await gate.challenge(req, { username, step: 'start' })
  return gate.challenge(req, { username, step: 'pow', id: body.id, number: solve(body) })
}

test('ALTCHA ticket is one-use, bound to account and peer, and expires', async () => {
  let time = 0
  const gate = createPanelLoginProtection({ env, now: () => time })
  assert.deepEqual(gate.publicConfig(), { enabled: true, provider: 'altcha' })
  const { token } = (await proof(gate)).body
  const login = { username, captchaToken: token }
  assert.equal(gate.check(req, { ...login, username: 'other' }).status, 403)
  assert.equal(gate.check({ socket: { remoteAddress: 'other' } }, login).status, 403)
  assert.equal(gate.check(req, login), null)
  assert.equal(gate.check(req, login).status, 403)
  const expired = (await proof(gate)).body.token
  time += 300001
  assert.equal(gate.check(req, { username, captchaToken: expired }).status, 403)
})

test('risk is rechecked at login; interactive challenge accepts only one answer; failures close access', async () => {
  let offline = false
  const fixture = 'data:image/png;base64,AAAA'
  const gate = createPanelLoginProtection({ env, makeImage: async () => {
    if (offline) throw Error('offline')
    return { angle: 92, master: fixture, thumb: fixture }
  } })
  const basic = (await proof(gate)).body.token
  for (let n = 0; n < 3; n++) gate.recordFailure(req, { username })
  assert.equal(gate.check(req, { username, captchaToken: basic }).status, 403)
  const picture = (await proof(gate)).body
  assert.equal(picture.angle, undefined)
  assert.equal(picture.token, undefined)
  const answer = (id, angle) => gate.challenge(req, { username, step: 'image', id, angle })
  assert.equal((await answer(picture.id, 40)).status, 403)
  assert.equal((await answer(picture.id, 92)).status, 403)
  const fresh = (await proof(gate)).body
  const ticket = (await answer(fresh.id, 93)).body.token
  assert.equal(gate.check(req, { username, captchaToken: ticket }), null)
  offline = true
  assert.equal((await proof(gate)).status, 503)
})

test('socket risk applies across accounts, expires, and a successful password clears only its account streak', async () => {
  let time = 1
  const gate = createPanelLoginProtection({ env, now: () => time, makeImage: () => { throw Error('step-up') } })
  for (let i = 0; i < 3; i++) gate.recordFailure(req, { username })
  gate.passwordAccepted(req, { username })
  assert.ok((await proof(gate)).body.token)
  for (let i = 0; i < 12; i++) gate.recordFailure(req, { username: 'account-' + i })
  assert.equal((await proof(gate)).status, 503)
  time += 600001
  assert.ok((await proof(gate)).body.token)
  const disabled = createPanelLoginProtection({ env: { ...env, PANEL_LOGIN_CAPTCHA_ENABLED: '0' } })
  assert.deepEqual((await disabled.challenge(req, {})).body, { enabled: false })
  assert.equal(disabled.check(req, { username }), null)
})

test('incorrect PoW consumes the attempt even if the client supplies its own parameters', async () => {
  const gate = createPanelLoginProtection({ env })
  const puzzle = (await gate.challenge(req, { username, step: 'start' })).body
  const bad = { ...puzzle, username, step: 'pow', number: -1, maxnumber: 1, salt: '' }
  assert.equal((await gate.challenge(req, bad)).status, 403)
  assert.equal((await gate.challenge(req, { ...bad, number: solve(puzzle) })).status, 403)
})

test('account and socket limits cannot be bypassed by forwarding headers or case; windows expire', async () => {
  let time = 0
  const gate = createPanelLoginProtection({ env: {}, now: () => time })
  for (let i = 0; i < 10; i++) assert.equal(await gate.check(req, { username: 'ADMIN' }), null)
  assert.equal(
    (await gate.check({ ...req, headers: { 'x-forwarded-for': '8.8.8.8' } }, { username: ' admin ' })).status,
    429,
  )
  assert.equal(await gate.check(req, { username: 'other' }), null)
  time = 600_001
  assert.equal(await gate.check(req, { username: 'admin' }), null)
  for (let i = 0; i < 59; i++) assert.equal(await gate.check(req, { username: 'name' + i }), null)
  assert.equal((await gate.check(req, { username: 'another' })).status, 429)
})

test('ALTCHA gates the password step before a second factor can grant a session', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-login-mfa-'))
  const prevEnv = new Map(
    Object.keys({ ...env, KIN_DATA_DIR: '', VM2API_DB_SECRET: '' }).map((key) => [key, process.env[key]]),
  )
  Object.assign(process.env, env, { KIN_DATA_DIR: dataDir })
  t.after(() => {
    attachPanelAuth()
    for (const [key, value] of prevEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(dataDir, { recursive: true, force: true })
  })
  const database = await openTestDatabase({ global: true })
  t.after(() => database.close())
  const { db } = database
  const panelUsers = new PanelUserStore({ db })
  const username = 'turnstile-mfa-test'
  const password = 'fixture password only'
  panelUsers.create({ username, password, role: 'user' })
  attachPanelAuth({
    authenticate: (name, pass) => panelUsers.authenticate(name, pass),
    lookupRole: (name) => panelUsers.getByUsername(name)?.role,
  })
  const { secret } = beginTwoFactorSetup(username)
  const { recovery_codes } = confirmTwoFactorSetup(username, generateCode(secret, new Date()))
  let response
  let input
  const headers = {}
  const res = { setHeader: (key, value) => (headers[key] = value) }
  const handler = createPanelHandler({
    cfg: { paths: { project: process.cwd() } },
    panelUsers,
    readBody: async () => input,
    json: (_res, status, payload) => {
      response = { status, ...payload }
    },
  })
  const post = async (route, payload) => {
    delete headers['Set-Cookie']
    input = payload
    await handler({ ...req, method: 'POST' }, res, new URL('http://localhost/api/panel/login' + route))
    return response
  }

  const denied = await post('', { username, password, code: recovery_codes[0] })
  assert.equal(denied.status, 403)
  assert.equal(denied.error.code, 'captcha_required')
  assert.equal(denied.challenge, undefined)
  assert.equal(headers['Set-Cookie'], undefined)

  const puzzle = await post('/challenge', { username, step: 'start' })
  const proof = await post('/challenge', { username, step: 'pow', id: puzzle.id, number: solve(puzzle) })
  const challenge = await post('', { username, password, captchaToken: proof.token })
  assert.equal(challenge.status, 401)
  assert.equal(challenge.totp_required, true)
  assert.equal(typeof challenge.challenge, 'string')
  assert.equal(headers['Set-Cookie'], undefined)

  const loggedIn = await post('/totp', { challenge: challenge.challenge, code: recovery_codes[0] })
  assert.equal(loggedIn.status, 200)
  assert.equal(loggedIn.user, username)
  assert.equal(loggedIn.role, 'user')
  assert.match(headers['Set-Cookie'], /^kin_panel_token=/)
  assert.equal(headers['Cache-Control'], 'no-store')
  revokePanelSession(loggedIn.token)

  const replay = await post('/totp', { challenge: challenge.challenge, code: recovery_codes[0] })
  assert.equal(replay.status, 400)
  assert.equal(replay.error.code, 'totp_invalid_code')
  assert.equal(headers['Set-Cookie'], undefined)
})
