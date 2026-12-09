import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const hash = (text) => createHash('sha256').update(text).digest('hex')
const id = () => randomBytes(24).toString('hex')
const ok = (body) => ({ status: 200, body })
const failure = (status, code, message) => ({ status, body: { ok: false, error: { type: 'auth', code, message } } })
const limited = () => failure(429, 'login_rate_limited', '验证尝试过于频繁，请稍后重试')
const invalid = () => failure(403, 'captcha_required', '验证不正确、已使用或已过期，请重新验证')
const lifetime = 5 * 60_000
const riskWindow = 10 * 60_000

async function generateImage() {
  const { stdout } = await execute('/usr/local/bin/vm2api-login-captcha', [], {
    timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 512 * 1024, env: {},
  })
  return JSON.parse(stdout)
}

export function createPanelLoginProtection({ env = process.env, now = Date.now, makeImage = generateImage } = {}) {
  const enabled = ['1', 'true'].includes(env.PANEL_LOGIN_CAPTCHA_ENABLED ?? env.TURNSTILE_ENABLED)
  const secret = randomBytes(32)
  const counters = new Map()
  const pending = new Map()
  let sweepAt = 0
  let generating = 0

  function sweep() {
    const time = now()
    if (time < sweepAt) return
    sweepAt = time + 30_000
    for (const map of [counters, pending]) {
      for (const [key, value] of map) if (value.until <= time) map.delete(key)
    }
  }
  function count(key, windowMs) {
    const old = counters.get(key)
    if (old && old.until > now()) return ++old.count
    if (!old && counters.size >= 10_000) return Infinity
    counters.set(key, { until: now() + windowMs, count: 1 })
    return 1
  }
  function keys(req, body) {
    const account = hash(String(body.username || body.user || body.u || '').trim().toLowerCase())
    // This listener is shared with the LAN. Forwarded headers are not trusted.
    const peer = req.socket?.remoteAddress || 'unknown'
    return { account, peer, binding: account + ':' + peer }
  }
  function risky({ account, peer }) {
    const high = (key, limit) => {
      const row = counters.get(key)
      return row && row.until > now() && row.count >= limit
    }
    return high('fail-account:' + account, 3) || high('fail-peer:' + peer, 15)
  }
  function save(stage, binding, data = {}) {
    const key = id()
    pending.set(key, { stage, binding, until: now() + lifetime, ...data })
    return key
  }
  function consume(key, stage, binding) {
    const row = pending.get(key)
    if (!row || row.stage !== stage || row.binding !== binding) return null
    pending.delete(key)
    return row.until > now() ? row : null
  }
  return {
    publicConfig: () => ({ enabled, provider: 'altcha' }),
    passwordAccepted(req, body) {
      if (enabled) counters.delete('fail-account:' + keys(req, body).account)
    },
    recordFailure(req, body) {
      if (!enabled) return
      const { account, peer } = keys(req, body)
      count('fail-account:' + account, riskWindow)
      count('fail-peer:' + peer, riskWindow)
    },
    async challenge(req, body) {
      sweep()
      if (!enabled) return ok({ enabled: false })
      if (!body || typeof body.username !== 'string' || !body.username.trim() || body.username.length > 256) {
        return failure(400, 'invalid_username', '请先输入用户名')
      }
      const identity = keys(req, body)
      const { binding, peer, account } = identity
      if (count('challenge-global', 60_000) > 900 || count('challenge-peer:' + peer, 60_000) > 180 || pending.size >= 5000) return limited()
      if (body.step === 'start') {
        const maxnumber = 80_000
        const salt = id()
        const challenge = hash(salt + randomInt(maxnumber + 1))
        const signature = createHmac('sha256', secret).update(challenge).digest('hex')
        return ok({ id: save('pow', binding, { salt, challenge, maxnumber }), algorithm: 'SHA-256', salt, challenge, signature, maxnumber })
      }
      if (body.step === 'pow') {
        const row = consume(body.id, 'pow', binding)
        if (!row || !Number.isInteger(body.number) || body.number < 0 || body.number > row.maxnumber ||
            hash(row.salt + body.number) !== row.challenge) return invalid()
        if (!risky(identity)) return ok({ token: save('login', binding) })
        if (generating >= 2 || count('image:' + account, riskWindow) > 8) return limited()
        generating++
        try {
          const { angle, master, thumb } = await makeImage()
          if (!Number.isInteger(angle) || angle < 0 || angle > 360 ||
              ![master, thumb].every(s => typeof s === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(s))) throw Error()
          return ok({ id: save('image', binding, { angle }), master, thumb })
        } catch {
          return failure(503, 'captcha_unavailable', '图形验证暂不可用，请稍后重试')
        } finally {
          generating--
        }
      }
      if (body.step === 'image') {
        const row = consume(body.id, 'image', binding)
        if (!row || !Number.isInteger(body.angle) || body.angle < 0 || body.angle > 360) return invalid()
        const difference = Math.abs(body.angle - row.angle)
        if (Math.min(difference, 360 - difference) > 4) return invalid()
        return ok({ token: save('login', binding, { steppedUp: true }) })
      }
      return invalid()
    },
    check(req, body) {
      sweep()
      const identity = keys(req, body)
      if (count('login-global', 60_000) > 300 || count('login-peer:' + identity.peer, 60_000) > 60 ||
          count('login-account:' + identity.account, riskWindow) > 10) return limited()
      if (!enabled) return null
      const ticket = consume(body.captchaToken, 'login', identity.binding)
      return ticket && (ticket.steppedUp || !risky(identity)) ? null : invalid()
    },
  }
}
