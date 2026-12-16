import test from 'node:test'
import { solve } from '../lib/login-captcha-fixture.mjs'
import assert from 'node:assert/strict'
import { startGateway, api } from '../harness.mjs'

test('readiness belongs to the spawned gateway instead of another listener on the chosen port', async () => {
  const occupied = await startGateway()
  try {
    await assert.rejects(startGateway({ port: occupied.port, readyMs: 20000 }), /EADDRINUSE/)
    assert.equal((await api(occupied, 'GET', '/api/panel/me')).status, 200)
  } finally {
    await occupied.stop()
  }
})

test('enabled login protection is mandatory while health, existing master auth and model API remain independent', async () => {
  const gw = await startGateway({
    env: {
      PANEL_LOGIN_CAPTCHA_ENABLED: '1',
    },
  })
  try {
    const config = await fetch(gw.baseUrl + '/api/panel/login-config')
    assert.equal(config.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await config.json(), {
      enabled: true,
      provider: 'altcha',
    })
    const denied = await fetch(gw.baseUrl + '/api/panel/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '127.0.0.1', host: 'localhost' },
      body: JSON.stringify({ username: 'admin', password: 'testpass' }),
    })
    assert.equal(denied.status, 403)
    assert.equal(denied.headers.get('set-cookie'), null)
    assert.equal((await denied.json()).error.code, 'captcha_required')
    const post = (path, body) => fetch(gw.baseUrl + '/api/panel/login' + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    async function verifyWork() {
      const start = await post('/challenge', { username: 'admin', step: 'start' })
      assert.equal(start.status, 200)
      const puzzle = await start.json()
      const result = await post('/challenge', { username: 'admin', step: 'pow', id: puzzle.id, number: solve(puzzle) })
      assert.equal(result.status, 200)
      return result.json()
    }
    const login = { username: 'admin', password: 'testpass', captchaToken: (await verifyWork()).token }
    assert.equal((await post('', login)).status, 200)
    assert.equal((await post('', login)).status, 403)
    for (let i = 0; i < 3; i++) {
      const captchaToken = (await verifyWork()).token
      assert.equal((await post('', { ...login, password: 'wrong', captchaToken })).status, 401)
    }
    const picture = await verifyWork()
    assert.match(picture.master, /^data:image\/png;base64,/)
    assert.match(picture.thumb, /^data:image\/png;base64,/)
    assert.equal(picture.angle, undefined)
    assert.equal(picture.token, undefined)
    assert.equal((await api(gw, 'GET', '/api/panel/me')).status, 200)
    assert.equal((await api(gw, 'GET', '/v1/models')).status, 200)
    assert.equal((await fetch(gw.baseUrl + '/health')).status, 200)
  } finally {
    await gw.stop()
  }
})
