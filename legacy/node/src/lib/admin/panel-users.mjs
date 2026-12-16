/**
 * Panel operator accounts: scrypt passwords + admin/super/user roles.
 *
 * Env KIN_ADMIN_USER / KIN_ADMIN_PASSWORD seed the first admin when missing.
 * After that, the database hash is the source of truth (panel can change it).
 */

import crypto from 'node:crypto'
import { resolveStoreDb, withTransaction } from '../db/database.mjs'
import { RequestLimitsRepo, requestLimit, patchedUserLimits } from '../db/repos/request-limits-repo.mjs'
import { ImagePermissionsRepo } from '../db/repos/image-permissions-repo.mjs'
import { resolveRepoPgPool, withPgTransaction } from '../db/pg/repo-helper.mjs'
import { UsersRepo } from '../db/repos/users-repo.mjs'
import { getCacheRuntime } from '../cache/index.mjs'
import { notifyPrimaryTablesMutated } from '../db/pg/repo-helper.mjs'
import { clampVmCreateQuota } from './resource-owner.mjs'
import { reclaimAssignedVms } from '../vm/vm-registry.mjs'
import { disableTwoFactor, disableTwoFactorAsync } from '../core/panel-2fa.mjs'

export const PANEL_ROLES = ['admin', 'super', 'user']

const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const KEYLEN = 32
const USERNAME_RE = /^[a-zA-Z][a-zA-Z0-9._-]{1,31}$/
// users.concurrency caps the summed inflight requests of all of a user's keys (api-keys canAccept); 0 = no cap.
const USER_CONCURRENCY_MIN = 0
const USER_CONCURRENCY_MAX = 128

function nowIso() {
  return new Date().toISOString()
}

function isUniqueViolation(err) {
  if (!err) return false
  if (err.code === '23505') return true
  return /duplicate key value violates unique constraint|UNIQUE constraint failed/i.test(String(err.message || ''))
}

function usernameExistsError() {
  const err = new Error('用户名已存在')
  err.code = 'username_exists'
  return err
}

export function normalizeUsername(username) {
  return String(username || '').trim()
}

export function normalizeRole(role) {
  const r = String(role || '')
    .trim()
    .toLowerCase()
  if (r === 'viewer' || r === 'readonly' || r === '普通') return 'user'
  if (r === '管理员') return 'admin'
  return r
}

export function isPanelRole(role) {
  return PANEL_ROLES.includes(normalizeRole(role))
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16)
  const hash = crypto.scryptSync(String(password), salt, KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  })
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${hash.toString('hex')}`
}

export function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$')
  if (parts[0] !== 'scrypt' || parts.length !== 6) return false
  const N = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p)) return false
  try {
    const salt = Buffer.from(parts[4], 'hex')
    const expected = Buffer.from(parts[5], 'hex')
    if (!salt.length || !expected.length) return false
    const actual = crypto.scryptSync(String(password), salt, expected.length, { N, r, p })
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

function assertUsername(username) {
  const name = normalizeUsername(username)
  if (!USERNAME_RE.test(name)) {
    const err = new Error('用户名为 2–32 位，需字母开头，仅字母数字 . _ -')
    err.code = 'invalid_username'
    throw err
  }
  return name
}

function assertPassword(password) {
  const pass = String(password ?? '')
  if (pass.length < 8) {
    const err = new Error('密码至少 8 位')
    err.code = 'invalid_password'
    throw err
  }
  if (pass.length > 128) {
    const err = new Error('密码过长')
    err.code = 'invalid_password'
    throw err
  }
  return pass
}

function assertConcurrency(value) {
  if (!Number.isInteger(value) || value < USER_CONCURRENCY_MIN || value > USER_CONCURRENCY_MAX) {
    const err = new Error(`并发须为 ${USER_CONCURRENCY_MIN}–${USER_CONCURRENCY_MAX} 的整数（0 表示不限）`)
    err.code = 'invalid_concurrency'
    throw err
  }
  return value
}

function assertRole(role) {
  const r = normalizeRole(role)
  if (!isPanelRole(r)) {
    const err = new Error('角色必须是 admin / super / user')
    err.code = 'invalid_role'
    throw err
  }
  return r
}

export function publicUserView(rec) {
  if (!rec) return null
  return {
    id: rec.id,
    username: rec.username,
    role: rec.role,
    enabled: rec.enabled !== false,
    vm_create_quota: clampVmCreateQuota(rec.vm_create_quota, 0),
    concurrency: rec.concurrency ?? (rec.role === 'admin' ? 0 : 5),
    rpm_limit: rec.rpm_limit ?? 0,
    image_generation_enabled: rec.image_generation_enabled === true,
    created_at: rec.created_at,
    updated_at: rec.updated_at,
    last_login_at: rec.last_login_at || null,
  }
}

export class PanelUserStore {
  constructor({ dataDir, db, projectRoot = null, pgPool = null } = {}) {
    this.db = resolveStoreDb({ db, dataDir })
    this._pgPool = pgPool || null
    this.repo = new UsersRepo(this.db, this._pgPool ? { pgPool: this._pgPool } : undefined)
    this.projectRoot = projectRoot
  }

  rebind(db, { pgPool = this._pgPool } = {}) {
    this.db = db
    this._pgPool = pgPool || null
    this.repo = new UsersRepo(db, this._pgPool ? { pgPool: this._pgPool } : undefined)
    getCacheRuntime()
      .entity.invalidateUsers()
      .catch(() => {})
    notifyPrimaryTablesMutated(db, ['users'])
  }

  list() {
    return this.repo.list().map((rec) => publicUserView(this.withLimits(rec)))
  }

  withLimits(rec) {
    return rec
      ? {
          ...rec,
          ...new RequestLimitsRepo(this.db).userLimits(rec),
          image_generation_enabled: new ImagePermissionsRepo(this.db).enabled(rec.id),
        }
      : null
  }

  async withLimitsAsync(records, client = resolveRepoPgPool(this.db, this._pgPool)) {
    if (!client) return records.map((rec) => this.withLimits(rec))
    if (!records.length) return []
    const result = await client.query(
      `SELECT u.id, COALESCE(l.concurrency, CASE WHEN u.role='admin' THEN 0 ELSE u.concurrency END) AS concurrency,
              COALESCE(l.rpm_limit,0) AS rpm_limit, COALESCE(p.enabled,0)=1 AS image_generation_enabled
         FROM users u LEFT JOIN custom_user_request_limits l ON l.user_id=u.id
         LEFT JOIN custom_user_image_permissions p ON p.user_id=u.id WHERE u.id=ANY($1::text[])`,
      [records.map((rec) => rec.id)],
    )
    const options = new Map(result.rows.map((row) => [row.id, row]))
    return records.map((rec) => ({ ...rec, ...options.get(rec.id) }))
  }

  async listAsync() {
    return (await this.withLimitsAsync(await this.repo.listAsync())).map(publicUserView)
  }

  getById(id) {
    return this.withLimits(this.repo.getById(id))
  }

  async getByIdAsync(id) {
    const rec = await this.repo.getByIdAsync(id)
    return rec ? (await this.withLimitsAsync([rec]))[0] : null
  }

  getByUsername(username) {
    return this.withLimits(this.repo.getByUsername(username))
  }

  async getByUsernameAsync(username) {
    const rec = await this.repo.getByUsernameAsync(username)
    return rec ? (await this.withLimitsAsync([rec]))[0] : null
  }

  countEnabledAdmins() {
    return this.repo.countEnabledRole('admin')
  }

  countEnabledAdminsAsync() {
    return this.repo.countEnabledRoleAsync('admin')
  }

  bootstrapFromEnv({ username, password } = {}) {
    const name = normalizeUsername(username)
    if (!name || !password) return null
    const existing = this.repo.getByUsername(name)
    if (existing) return publicUserView(existing)
    // Import the already accepted env credential; new passwords still go through assertPassword.
    try {
      return publicUserView(
        this.repo.insert({
          id: crypto.randomUUID(),
          username: assertUsername(name),
          password_hash: hashPassword(password),
          role: 'admin',
          enabled: true,
          vm_create_quota: 0,
          created_at: nowIso(),
          updated_at: nowIso(),
          last_login_at: null,
        }),
      )
    } catch (err) {
      if (isUniqueViolation(err)) {
        const raced = this.repo.getByUsername(name)
        if (raced) return publicUserView(raced)
      }
      throw err
    }
  }

  async bootstrapFromEnvAsync({ username, password } = {}) {
    const name = normalizeUsername(username)
    if (!name || !password) return null
    const existing = await this.repo.getByUsernameAsync(name)
    if (existing) return publicUserView(existing)
    try {
      return publicUserView(
        await this.repo.insertAsync({
          id: crypto.randomUUID(),
          username: assertUsername(name),
          password_hash: hashPassword(password),
          role: 'admin',
          enabled: true,
          vm_create_quota: 0,
          created_at: nowIso(),
          updated_at: nowIso(),
          last_login_at: null,
        }),
      )
    } catch (err) {
      if (isUniqueViolation(err)) {
        const raced = await this.repo.getByUsernameAsync(name)
        if (raced) return publicUserView(raced)
      }
      throw err
    }
  }

  authenticate(username, password) {
    const rec = this.repo.getByUsername(username)
    if (!rec || rec.enabled === false) return null
    if (!verifyPassword(password, rec.password_hash)) return null
    const touched = this.repo.touchLastLogin(rec.id, nowIso())
    if (!touched || touched.enabled === false) return null
    return publicUserView(this.withLimits(touched))
  }

  async authenticateAsync(username, password) {
    const rec = await this.repo.getByUsernameAsync(username)
    if (!rec || rec.enabled === false) return null
    if (!verifyPassword(password, rec.password_hash)) return null
    const touched = await this.repo.touchLastLoginAsync(rec.id, nowIso())
    if (!touched || touched.enabled === false) return null
    return publicUserView((await this.withLimitsAsync([touched]))[0])
  }

  _newRecord({ username, password, role = 'user', enabled = true, vm_create_quota = 0, concurrency, rpm_limit } = {}) {
    if (rpm_limit !== undefined) requestLimit(rpm_limit, '用户总 RPM')
    const name = assertUsername(username)
    const limit = concurrency == null ? null : assertConcurrency(concurrency)
    return {
      id: crypto.randomUUID(),
      username: name,
      password_hash: hashPassword(assertPassword(password)),
      role: assertRole(role),
      enabled: enabled !== false,
      vm_create_quota: clampVmCreateQuota(vm_create_quota, 0),
      concurrency: limit,
      created_at: nowIso(),
      updated_at: nowIso(),
      last_login_at: null,
    }
  }

  create(input = {}) {
    const rec = this._newRecord(input)
    if (this.repo.getByUsername(rec.username)) throw usernameExistsError()
    try {
      return withTransaction(this.db, () => {
        const saved = this.repo.insert(rec)
        new RequestLimitsRepo(this.db).saveUser(saved, {
          concurrency: input.concurrency ?? (saved.role === 'admin' ? 0 : 5),
          rpm_limit: input.rpm_limit ?? 0,
        })
        return this.withLimits(saved)
      })
    } catch (err) {
      if (isUniqueViolation(err)) throw usernameExistsError()
      throw err
    }
  }

  async _saveOptions(client, user, patch) {
    const [current] = await this.withLimitsAsync([user], client)
    const options = patchedUserLimits(current, patch)
    await client.query(
      'INSERT INTO custom_user_request_limits(user_id,concurrency,rpm_limit) VALUES($1,$2,$3) ON CONFLICT(user_id) DO UPDATE SET concurrency=excluded.concurrency,rpm_limit=excluded.rpm_limit',
      [user.id, options.concurrency, options.rpm_limit],
    )
    let image = current.image_generation_enabled
    if (Object.hasOwn(patch, 'image_generation_enabled')) {
      image = patch.image_generation_enabled
      if (typeof image !== 'boolean') throw Object.assign(new Error('生图权限必须是布尔值'), { code: 'invalid_image_permission', status: 400 })
      await client.query('INSERT INTO custom_user_image_permissions(user_id,enabled) VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled', [user.id, image ? 1 : 0])
    }
    return { ...user, ...options, image_generation_enabled: image }
  }

  async createAsync(input = {}) {
    const pool = resolveRepoPgPool(this.db, this._pgPool)
    if (!pool) return this.create(input)
    const rec = this._newRecord(input)
    if (await this.repo.getByUsernameAsync(rec.username)) throw usernameExistsError()
    let saved
    try {
      saved = await withPgTransaction(pool, async (client) => {
        const user = await this.repo.insertOn(client, rec)
        return this._saveOptions(client, user, {
          concurrency: input.concurrency ?? (user.role === 'admin' ? 0 : 5), rpm_limit: input.rpm_limit ?? 0,
        })
      })
    } catch (error) {
      if (isUniqueViolation(error)) throw usernameExistsError()
      throw error
    }
    this.repo.invalidateUser(saved)
    return saved
  }

  _buildUpdatedUser(rec, patch, { actorId = null, enabledAdmins = 0 } = {}) {
    const next = { ...rec }
    if (patch.role != null) {
      const role = assertRole(patch.role)
      if (rec.role === 'admin' && role !== 'admin' && enabledAdmins <= 1) {
        const err = new Error('不能取消最后一个管理员')
        err.code = 'last_admin'
        throw err
      }
      next.role = role
    }
    if (patch.enabled != null) {
      const enabled = !!patch.enabled
      if (rec.role === 'admin' && rec.enabled && !enabled && enabledAdmins <= 1) {
        const err = new Error('不能停用最后一个管理员')
        err.code = 'last_admin'
        throw err
      }
      if (actorId && actorId === rec.id && !enabled) {
        const err = new Error('不能停用当前登录账号')
        err.code = 'self_disable'
        throw err
      }
      next.enabled = enabled
    }
    if (patch.password != null && String(patch.password) !== '') {
      next.password_hash = hashPassword(assertPassword(patch.password))
    }
    if (patch.vm_create_quota != null) {
      next.vm_create_quota = clampVmCreateQuota(patch.vm_create_quota, rec.vm_create_quota || 0)
    }
    if (patch.concurrency != null) {
      next.concurrency = assertConcurrency(patch.concurrency)
    }
    next.updated_at = nowIso()
    return next
  }

  update(id, patch = {}, { actorId = null } = {}) {
    const rec = this.repo.getById(id)
    if (!rec) return null
    const needsAdminCount =
      (patch.role != null && rec.role === 'admin') || (patch.enabled != null && rec.role === 'admin' && rec.enabled)
    const enabledAdmins = needsAdminCount ? this.countEnabledAdmins() : 2
    const next = this._buildUpdatedUser(rec, patch, { actorId, enabledAdmins })
    return withTransaction(this.db, () => {
      const limitPatch = { ...patch }
      if (limitPatch.concurrency == null) delete limitPatch.concurrency
      new RequestLimitsRepo(this.db).saveUser(next, limitPatch)
      if (Object.hasOwn(patch, 'image_generation_enabled'))
        new ImagePermissionsRepo(this.db).save(next.id, patch.image_generation_enabled)
      return this.withLimits(this.repo.update(next))
    })
  }

  async updateAsync(id, patch = {}, options = {}) {
    const pool = resolveRepoPgPool(this.db, this._pgPool)
    if (!pool) return this.update(id, patch, options)
    const saved = await withPgTransaction(pool, async (client) => {
      if (patch.role != null || patch.enabled != null) await client.query('LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE')
      const rec = await this.repo.currentForUpdate(client, id)
      if (!rec) return null
      const count = (patch.role != null || patch.enabled != null) && rec.role === 'admin'
        ? Number((await client.query("SELECT count(*) AS n FROM users WHERE role='admin' AND status='active' AND deleted_at IS NULL")).rows[0].n)
        : 2
      const next = this._buildUpdatedUser(rec, patch, { ...options, enabledAdmins: count })
      const user = await this.repo.updateOn(client, next)
      const limitPatch = { ...patch }
      if (limitPatch.concurrency == null) delete limitPatch.concurrency
      return this._saveOptions(client, user, limitPatch)
    })
    if (saved) this.repo.invalidateUser(saved)
    return saved
  }

  remove(id, { actorId = null } = {}) {
    const rec = this.repo.getById(id)
    if (!rec) return false
    if (actorId && actorId === rec.id) {
      const err = new Error('不能删除当前登录账号')
      err.code = 'self_delete'
      throw err
    }
    if (rec.role === 'admin' && rec.enabled && this.countEnabledAdmins() <= 1) {
      const err = new Error('不能删除最后一个管理员')
      err.code = 'last_admin'
      throw err
    }
    // Validate deletion first; a failed slot write must leave the user available for retry.
    if (this.projectRoot) reclaimAssignedVms(this.projectRoot, new Set([rec.id]))
    const removed = this.repo.remove(id)
    if (removed) disableTwoFactor(rec.username, { db: this.db })
    return removed
  }

  async removeAsync(id, { actorId = null } = {}) {
    const rec = await this.repo.getByIdAsync(id)
    if (!rec) return false
    if (actorId && actorId === rec.id) {
      const err = new Error('不能删除当前登录账号')
      err.code = 'self_delete'
      throw err
    }
    if (rec.role === 'admin' && rec.enabled && (await this.countEnabledAdminsAsync()) <= 1) {
      const err = new Error('不能删除最后一个管理员')
      err.code = 'last_admin'
      throw err
    }
    if (this.projectRoot) reclaimAssignedVms(this.projectRoot, new Set([rec.id]))
    const removed = await this.repo.removeAsync(id)
    if (removed) await disableTwoFactorAsync(rec.username, { db: this.db, pgPool: this._pgPool })
    return removed
  }
}
