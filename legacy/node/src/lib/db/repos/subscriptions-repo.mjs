import { readOfficialWeeklyReset, resolveWeeklyWindow, WEEK_MS } from '../../admin/subscription-weekly-window.mjs'
import { VmsRepo } from './vms-repo.mjs'
import { isCodexVm } from '../../vm/vm-kind.mjs'
import { requestLimit } from './request-limits-repo.mjs'
import crypto from 'node:crypto'
import { getDb, withTransaction } from '../database.mjs'
import { calculateCost, imageCostFromUsage, shanghaiDayStartIso } from '../../admin/pricing.mjs'
import { estimateSubscriptionReservationInput } from '../../admin/subscription-estimate.mjs'

const DAY = 86400000
const iso = (n = Date.now()) => new Date(n).toISOString()
export function subscriptionError(message, status = 400, code = 'subscription_invalid') {
  return Object.assign(new Error(message), { status, code })
}
function number(value, fallback, min = 0, max = 1000000) {
  const n = value === undefined ? fallback : Number(value)
  if (!Number.isFinite(n) || n < min || n > max) throw subscriptionError('数值超出允许范围')
  return n
}

export class SubscriptionsRepo {
  constructor(db = getDb()) {
    this.db = db
  }

  event(action, { id = null, group_id = null, actor = null, detail = {} } = {}) {
    this.db
      .prepare(
        'INSERT INTO custom_subscription_events(subscription_id,group_id,actor_id,action,detail,created_at) VALUES(?,?,?,?,?,?)',
      )
      .run(id, group_id, actor, action, JSON.stringify(detail), iso())
  }

  group(id) {
    return this.db
      .prepare(
        'SELECT g.*,p.group_id IS NOT NULL AS subscription_enabled,p.daily_limit_usd,p.weekly_limit_usd,p.default_validity_days,p.subscription_concurrency,p.group_rpm_limit,p.user_rpm_limit,p.weekly_reset_mode,p.weekly_reset_vm_id,p.weekly_window_start,p.weekly_window_end,p.weekly_source_account,p.resource_preference,p.api_fallback,p.resource_models FROM groups g LEFT JOIN custom_subscription_plans p ON p.group_id=g.id WHERE g.id=?',
      )
      .get(id)
  }

  lockPlan(id) {
    const plan = this.db.prepare(
      'SELECT g.id,g.name,g.status FROM groups g JOIN custom_subscription_plans p ON p.group_id=g.id WHERE g.id=? AND g.deleted_at IS NULL FOR UPDATE OF g',
    ).get(id)
    if (!plan) throw subscriptionError('订阅方案不存在或已删除', 404, 'subscription_plan_not_found')
    return plan
  }

  deletePlan(id, actor) {
    return withTransaction(this.db, () => {
      const plan = this.lockPlan(id)
      const now = iso()
      const live = this.db.prepare(
        "SELECT 1 FROM custom_user_subscriptions WHERE group_id=? AND status IN ('active','suspended') AND expires_at>? LIMIT 1",
      ).get(id, now)
      if (live) {
        throw subscriptionError('此方案还有未到期的订阅，请先撤销这些订阅或等到期后再删除', 409, 'subscription_plan_in_use')
      }

      this.db.prepare("UPDATE groups SET status='disabled',deleted_at=?,updated_at=? WHERE id=?").run(now, now, id)
      this.db.prepare('DELETE FROM custom_subscription_slots WHERE group_id=?').run(id)
      this.db.prepare('DELETE FROM custom_subscription_api_endpoints WHERE group_id=?').run(id)
      this.event('plan_deleted', { group_id: id, actor, detail: { name: plan.name } })
      return { id }
    })
  }

  apiResources(groupId) {
    return this.db
      .prepare(
        'SELECT endpoint_id,priority FROM custom_subscription_api_endpoints WHERE group_id=? ORDER BY priority DESC,endpoint_id',
      )
      .all(groupId)
  }

  plans() {
    return this.db
      .prepare(
        'SELECT g.*,1 AS subscription_enabled,p.daily_limit_usd,p.weekly_limit_usd,p.default_validity_days,p.subscription_concurrency,p.group_rpm_limit,p.user_rpm_limit,p.weekly_reset_mode,p.weekly_reset_vm_id,p.weekly_window_start,p.weekly_window_end,p.weekly_source_account,p.resource_preference,p.api_fallback,p.resource_models FROM groups g JOIN custom_subscription_plans p ON p.group_id=g.id WHERE g.deleted_at IS NULL ORDER BY g.id DESC',
      )
      .all()
      .map((g) => ({
        ...g,
        api_endpoints: this.apiResources(g.id).map((e) => ({
          ...e,
          name: this.db.prepare('SELECT name FROM api_endpoints WHERE id=?').get(e.endpoint_id)?.name || e.endpoint_id,
        })),
        resource_models: JSON.parse(g.resource_models || '[]'),
        vm_ids: this.db
          .prepare('SELECT vm_id FROM custom_subscription_slots WHERE group_id=? ORDER BY vm_id')
          .all(g.id)
          .map((r) => r.vm_id),
        members: this.db
          .prepare(
            "SELECT COUNT(*) AS n FROM custom_user_subscriptions WHERE group_id=? AND status='active' AND expires_at>?",
          )
          .get(g.id, iso()).n,
      }))
  }

  savePlan(input, actor, id = null) {
    const old = id ? this.group(id) : null
    if (id && (!old?.subscription_enabled || old.deleted_at)) throw subscriptionError('订阅方案不存在', 404)
    const name = String(input.name ?? old?.name ?? '').trim()
    if (!name || name.length > 80) throw subscriptionError('方案名称须为 1–80 个字符')
    const platform = input.platform ?? old?.platform ?? 'claude'
    if (!['claude', 'openai'].includes(platform)) throw subscriptionError('不支持的平台')
    const status = input.status ?? old?.status ?? 'active'
    if (!['active', 'disabled'].includes(status)) throw subscriptionError('无效的方案状态')
    const values = [
      name,
      String(input.description ?? old?.description ?? '').slice(0, 1000),
      platform,
      status,
      number(input.daily_limit_usd, old?.daily_limit_usd ?? 0),
      number(input.weekly_limit_usd, old?.weekly_limit_usd ?? 0),
      number(input.default_validity_days, old?.default_validity_days ?? 30, 1, 3650),
      number(input.subscription_concurrency, old?.subscription_concurrency ?? 2, 1, 100),
      number(input.rate_multiplier, old?.rate_multiplier ?? 1, 0, 100),
    ]
    const groupRpm = requestLimit(
      input.group_rpm_limit === undefined ? (old?.group_rpm_limit ?? 0) : input.group_rpm_limit,
      '分组总 RPM',
    )
    const userRpm = requestLimit(
      input.user_rpm_limit === undefined ? (old?.user_rpm_limit ?? 0) : input.user_rpm_limit,
      '分组内每人 RPM',
    )
    const endpoints = input.api_endpoints ?? (id ? this.apiResources(id) : [])
    if (
      !Array.isArray(endpoints) ||
      endpoints.length > 100 ||
      endpoints.some(
        (e) => !e || typeof e.endpoint_id !== 'string' || !Number.isInteger(e.priority) || Math.abs(e.priority) > 10000,
      ) ||
      new Set(endpoints.map((e) => e.endpoint_id)).size !== endpoints.length
    )
      throw subscriptionError('API 端点或优先级无效')
    for (const resource of endpoints) {
      const ep = this.db.prepare('SELECT id,protocol FROM api_endpoints WHERE id=?').get(resource.endpoint_id)
      if (!ep || ep.protocol !== (platform === 'claude' ? 'anthropic' : 'openai'))
        throw subscriptionError('API 端点不存在或与套餐平台不一致')
    }
    const preference = input.resource_preference ?? old?.resource_preference ?? 'slots_first'
    if (!['slots_first', 'api_first'].includes(preference)) throw subscriptionError('无效的资源优先顺序')
    const fallback = input.api_fallback ?? old?.api_fallback ?? 0
    if (![true, false, 0, 1].includes(fallback)) throw subscriptionError('无效的 API 故障切换设置')
    const models = input.resource_models ?? JSON.parse(old?.resource_models || '[]')
    if (
      !Array.isArray(models) ||
      models.length > 500 ||
      models.some((m) => typeof m !== 'string' || !m.trim() || m.length > 200)
    )
      throw subscriptionError('模型名单无效')
    const slots = input.vm_ids ?? (id ? this.plans().find((g) => g.id === id)?.vm_ids : [])
    if (
      !Array.isArray(slots) ||
      (status === 'active' && slots.length + endpoints.length < 1) ||
      slots.length > 100 ||
      slots.some((s) => typeof s !== 'string')
    )
      throw subscriptionError('启用的方案至少需要一个槽位或 API 端点')
    if (!Number.isInteger(values[6]) || !Number.isInteger(values[7]))
      throw subscriptionError('有效天数和并发数须为整数')
    for (const vmId of slots) {
      const vm = this.db.prepare('SELECT * FROM vms WHERE id=?').get(vmId)
      if (!vm) throw subscriptionError(`槽位不存在：${vmId}`)
      if (vm.owner_user_id) throw subscriptionError(`槽位 ${vmId} 已分配给个人，请先收回`)
    }
    const weeklyMode = input.weekly_reset_mode ?? old?.weekly_reset_mode ?? 'independent'
    if (!['independent', 'slot'].includes(weeklyMode)) throw subscriptionError('无效的周额度周期')
    const weeklyVm = weeklyMode === 'slot' ? (input.weekly_reset_vm_id ?? old?.weekly_reset_vm_id) : null
    if (
      weeklyMode === 'slot' &&
      (!slots.includes(weeklyVm) ||
        (isCodexVm(new VmsRepo(this.db).get(weeklyVm)?.vm) ? 'openai' : 'claude') !== platform)
    )
      throw subscriptionError('请选择本套餐已绑定且平台一致的槽位作为官方周窗口来源')
    const source = weeklyMode === 'slot' ? readOfficialWeeklyReset(this.db, weeklyVm) : null
    const changed = weeklyMode !== old?.weekly_reset_mode || weeklyVm !== old?.weekly_reset_vm_id
    if (
      weeklyMode === 'slot' &&
      (changed || (source && source.accountId !== old?.weekly_source_account)) &&
      !source?.end
    )
      throw subscriptionError('尚未获取此槽位有效的官方周重置时间，请先在槽位页查询限额')
    const reseed = weeklyMode === 'slot' && (changed || (source && source.accountId !== old?.weekly_source_account))
    return withTransaction(this.db, () => {
      let groupId = id
      if (groupId) {
        this.lockPlan(groupId)
        this.db
          .prepare(
            'UPDATE groups SET name=?,description=?,platform=?,status=?,rate_multiplier=?,updated_at=? WHERE id=?',
          )
          .run(...values.slice(0, 4), values[8], iso(), groupId)
      } else {
        groupId = Number(
          this.db
            .prepare(
              'INSERT INTO groups(name,description,platform,status,rate_multiplier,created_at,updated_at) VALUES(?,?,?,?,?,?,?) RETURNING id',
            )
            .get(...values.slice(0, 4), values[8], iso(), iso()).id,
        )
      }
      this.db
        .prepare(
          'INSERT INTO custom_subscription_plans(group_id,daily_limit_usd,weekly_limit_usd,default_validity_days,subscription_concurrency) VALUES(?,?,?,?,?) ON CONFLICT(group_id) DO UPDATE SET daily_limit_usd=excluded.daily_limit_usd,weekly_limit_usd=excluded.weekly_limit_usd,default_validity_days=excluded.default_validity_days,subscription_concurrency=excluded.subscription_concurrency',
        )
        .run(groupId, ...values.slice(4, 8))
      this.db
        .prepare('UPDATE custom_subscription_plans SET group_rpm_limit=?,user_rpm_limit=? WHERE group_id=?')
        .run(groupRpm, userRpm, groupId)
      this.db
        .prepare(
          'UPDATE custom_subscription_plans SET weekly_reset_mode=?,weekly_reset_vm_id=?,weekly_window_start=?,weekly_window_end=?,weekly_source_account=? WHERE group_id=?',
        )
        .run(
          weeklyMode,
          weeklyVm,
          weeklyMode === 'independent'
            ? null
            : reseed
              ? iso(Math.max(source.end - WEEK_MS, source.resetAt || 0))
              : old.weekly_window_start,
          weeklyMode === 'independent' ? null : reseed ? iso(source.end) : old.weekly_window_end,
          weeklyMode === 'independent' ? null : source?.accountId || old.weekly_source_account,
          groupId,
        )
      this.db
        .prepare(
          'UPDATE custom_subscription_plans SET resource_preference=?,api_fallback=?,resource_models=? WHERE group_id=?',
        )
        .run(preference, fallback ? 1 : 0, JSON.stringify([...new Set(models.map((m) => m.trim()))]), groupId)
      this.db.prepare('DELETE FROM custom_subscription_api_endpoints WHERE group_id=?').run(groupId)
      for (const ep of endpoints)
        this.db
          .prepare('INSERT INTO custom_subscription_api_endpoints(group_id,endpoint_id,priority) VALUES(?,?,?)')
          .run(groupId, ep.endpoint_id, ep.priority)
      this.db.prepare('DELETE FROM custom_subscription_slots WHERE group_id=?').run(groupId)
      for (const vmId of new Set(slots))
        this.db.prepare('INSERT INTO custom_subscription_slots(group_id,vm_id) VALUES(?,?)').run(groupId, vmId)
      this.event(id ? 'plan_updated' : 'plan_created', {
        group_id: groupId,
        actor,
        detail: {
          name,
          vm_ids: slots,
          api_endpoints: endpoints,
          resource_preference: preference,
          api_fallback: !!fallback,
          resource_models: models,
          weekly_reset_mode: weeklyMode,
          weekly_reset_vm_id: weeklyVm,
        },
      })
      return this.plans().find((g) => g.id === groupId)
    })
  }

  assign(input, actor) {
    const group = this.plans().find((g) => g.id === Number(input.group_id))
    if (!group || group.status !== 'active') throw subscriptionError('请选择启用的订阅方案')
    if (!Array.isArray(input.user_ids)) throw subscriptionError('请选择 1–100 名用户')
    const users = [...new Set(input.user_ids)]
    if (!users.length || users.length > 100 || users.some((u) => typeof u !== 'string'))
      throw subscriptionError('请选择 1–100 名用户')
    const days = number(input.validity_days, group.default_validity_days, 1, 3650)
    if (!Number.isInteger(days)) throw subscriptionError('有效天数须为整数')
    return withTransaction(this.db, () => {
      if (this.lockPlan(group.id).status !== 'active') throw subscriptionError('请选择启用的订阅方案')
      // Lock users in stable order, including first assignments with no membership row yet.
      for (const user of [...users].sort()) {
        if (!this.db.prepare("SELECT id FROM users WHERE id=? AND deleted_at IS NULL AND status='active' FOR UPDATE").get(user))
          throw subscriptionError('所选用户不存在或已停用')
      }
      return users.map((user) => {
        const old = this.db
          .prepare('SELECT * FROM custom_user_subscriptions WHERE user_id=? AND group_id=? FOR UPDATE')
          .get(user, group.id)
        const nowMs = Date.now()
        const now = iso(nowMs)
        const id = old?.id || `sub_${crypto.randomUUID()}`
        const reassigned = old?.status === 'revoked'
        const expiresAt = iso((old && !reassigned ? Math.max(nowMs, Date.parse(old.expires_at)) : nowMs) + days * DAY)
        if (old) {
          this.db
            .prepare("UPDATE custom_user_subscriptions SET status='active',expires_at=?,updated_at=? WHERE id=?")
            .run(expiresAt, now, id)
        } else {
          this.db
            .prepare(
              'INSERT INTO custom_user_subscriptions(id,user_id,group_id,starts_at,expires_at,reset_at,assigned_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
            )
            .run(id, user, group.id, now, expiresAt, now, actor, now, now)
        }
        this.event(reassigned ? 'reassigned' : old ? 'renewed' : 'assigned', {
          id,
          group_id: group.id,
          actor,
          detail: { user_id: user, days, previous_expires_at: old?.expires_at ?? null, expires_at: expiresAt },
        })
        return id
      })
    })
  }

  batch(input, actor) {
    const { ids, action } = input
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 100 ||
      ids.some((id) => typeof id !== 'string') ||
      new Set(ids).size !== ids.length
    )
      throw subscriptionError('请选择 1–100 个不同的订阅')
    if (!['renew', 'suspend', 'resume'].includes(action)) throw subscriptionError('无效的批量操作')
    const days = action === 'renew' ? number(input.days, 30, 1, 3650) : null
    if (days !== null && !Number.isInteger(days)) throw subscriptionError('续期天数须为整数')
    return withTransaction(this.db, () => {
      const memberships = ids.map((id) => {
        const sub = this.db.prepare('SELECT * FROM custom_user_subscriptions WHERE id=?').get(id)
        if (!sub) throw subscriptionError('所选订阅不存在，请刷新后重试', 404)
        return sub
      })
      const groups = [...new Set(memberships.map((sub) => sub.group_id))].sort((a, b) => a - b)
      for (const groupId of groups) this.lockPlan(groupId)
      for (const id of ids) {
        const sub = this.db.prepare('SELECT * FROM custom_user_subscriptions WHERE id=?').get(id)
        if (!sub) throw subscriptionError('所选订阅不存在，请刷新后重试', 404)
        if (action !== 'suspend') {
          const plan = this.group(sub.group_id)
          const user = this.db
            .prepare("SELECT id FROM users WHERE id=? AND status='active' AND deleted_at IS NULL")
            .get(sub.user_id)
          if (!plan || plan.deleted_at || plan.status !== 'active' || !user)
            throw subscriptionError('所选订阅包含停用的方案或用户')
          if (sub.status === 'revoked') throw subscriptionError('已撤销的订阅需重新分配')
          if (action === 'resume' && sub.expires_at <= iso()) throw subscriptionError('已到期的订阅请先续期')
        }
      }
      for (const id of ids)
        this.update(
          id,
          action === 'renew' ? { action, days } : { status: action === 'suspend' ? 'suspended' : 'active' },
          actor,
        )
      this.event(`batch_${action}`, { actor, detail: { ids, days } })
      return { ids, action, count: ids.length }
    })
  }

  update(id, input, actor) {
    return withTransaction(this.db, () => {
      const membership = this.db.prepare('SELECT group_id FROM custom_user_subscriptions WHERE id=?').get(id)
      if (!membership) throw subscriptionError('订阅不存在', 404)
      this.lockPlan(membership.group_id)
      const sub = this.db.prepare('SELECT * FROM custom_user_subscriptions WHERE id=? FOR UPDATE').get(id)
      if (!sub) throw subscriptionError('订阅不存在', 404)
      if (sub.status === 'revoked' && (input.action === 'renew' || ['active', 'suspended'].includes(input.status)))
        throw subscriptionError('已撤销的订阅需重新分配')
      if (input.status === 'active' && input.action !== 'renew' && sub.expires_at <= iso())
        throw subscriptionError('已到期的订阅请先续期')
      if (input.action === 'reset') {
        const resetAt = iso()
        this.db
          .prepare(
            'UPDATE custom_user_subscriptions SET reset_at=?,reset_ledger_rowid=(SELECT COALESCE(MAX(sequence),0) FROM custom_subscription_ledger),updated_at=? WHERE id=?',
          )
          .run(resetAt, resetAt, id)
      } else if (input.action === 'reset_daily') {
        const resetAt = iso()
        this.db
          .prepare(
            'UPDATE custom_user_subscriptions SET daily_quota_reset_at=?,daily_reset_ledger_rowid=(SELECT COALESCE(MAX(sequence),0) FROM custom_subscription_ledger),updated_at=? WHERE id=?',
          )
          .run(resetAt, resetAt, id)
      } else if (input.action === 'renew') {
        const days = number(input.days, 30, 1, 3650)
        if (!Number.isInteger(days)) throw subscriptionError('续期天数须为整数')
        this.db
          .prepare("UPDATE custom_user_subscriptions SET expires_at=?,status='active',updated_at=? WHERE id=?")
          .run(iso(Math.max(Date.now(), Date.parse(sub.expires_at)) + days * DAY), iso(), id)
      } else if (['active', 'suspended', 'revoked'].includes(input.status)) {
        this.db
          .prepare('UPDATE custom_user_subscriptions SET status=?,updated_at=? WHERE id=?')
          .run(input.status, iso(), id)
      } else throw subscriptionError('无效操作')
      this.event(input.action || input.status, { id, group_id: sub.group_id, actor })
      return this.list(null).find((s) => s.id === id)
    })
  }

  progress(sub, now = Date.now()) {
    const day = shanghaiDayStartIso(new Date(now))
    // A manual reset starts a fresh seven-day window. reset_at already exists
    // on older records, so both historical resets and new resets use this anchor.
    const anchor = Math.max(Date.parse(sub.starts_at), Date.parse(sub.reset_at) || 0)
    const plan = this.group(sub.group_id)
    const official = plan ? resolveWeeklyWindow(this.db, plan, now) : null
    const week =
      official && Number.isFinite(official.start)
        ? official.start
        : anchor + Math.max(0, Math.floor((now - anchor) / (7 * DAY))) * 7 * DAY
    // A confirmed weekly rollover (including an official early reset) starts
    // fresh daily quota too. Deadline-only changes keep the existing start.
    // This is a reporting/admission boundary, never a rewrite of the ledger.
    const dailyWindowStart = iso(Math.max(Date.parse(day), Number.isFinite(week) ? week : 0))
    const dayStart = [dailyWindowStart, sub.reset_at, sub.daily_quota_reset_at].filter(Boolean).sort().at(-1)
    const weekStart = sub.reset_at > iso(week) ? sub.reset_at : iso(week)
    const weekEnd = official ? official.end : week + 7 * DAY
    const midnight = Date.parse(day) + DAY
    const dailyReset = Number.isFinite(weekEnd) && weekEnd > now ? Math.min(midnight, weekEnd) : midnight
    const spent = (since, rowid = sub.reset_ledger_rowid || 0) =>
      this.db
        .prepare(
          'SELECT COALESCE(SUM(amount),0) AS n FROM custom_subscription_ledger WHERE subscription_id=? AND created_at>=? AND sequence>?',
        )
        .get(sub.id, since, rowid).n
    return {
      daily_used: spent(dayStart, Math.max(sub.reset_ledger_rowid || 0, sub.daily_reset_ledger_rowid || 0)),
      weekly_used: spent(weekStart),
      daily_reset_at: iso(dailyReset),
      weekly_reset_at: Number.isFinite(weekEnd) ? iso(weekEnd) : null,
      weekly_reset_mode: plan?.weekly_reset_mode || 'independent',
      weekly_sync_status: official?.status || 'independent',
    }
  }

  list(userId) {
    const rows = this.db
      .prepare(
        `SELECT s.*,g.name AS plan_name,g.platform,CASE WHEN g.deleted_at IS NULL THEN g.status ELSE 'deleted' END AS plan_status,p.daily_limit_usd,p.weekly_limit_usd,p.subscription_concurrency,p.group_rpm_limit,p.user_rpm_limit,p.weekly_reset_mode,p.weekly_reset_vm_id,p.weekly_window_start,p.weekly_window_end,p.weekly_source_account,g.rate_multiplier,u.username FROM custom_user_subscriptions s JOIN groups g ON g.id=s.group_id JOIN custom_subscription_plans p ON p.group_id=g.id JOIN users u ON u.id=s.user_id ${userId ? 'WHERE s.user_id=?' : ''} ORDER BY s.created_at DESC`,
      )
      .all(...(userId ? [userId] : []))
    return rows.map((s) => ({
      ...s,
      ...this.progress(s),
      status: s.status === 'active' && s.expires_at <= iso() ? 'expired' : s.status,
    }))
  }

  entitlement(key) {
    const group = this.group(key?.group_id ?? 1)
    if (!group?.subscription_enabled) return null
    if (group.status !== 'active' || group.deleted_at)
      throw subscriptionError('订阅方案已停用', 403, 'subscription_disabled')
    const sub = this.db
      .prepare('SELECT * FROM custom_user_subscriptions WHERE user_id=? AND group_id=?')
      .get(key.user_id || '', group.id)
    if (!sub || sub.status !== 'active' || sub.expires_at <= iso() || sub.starts_at > iso())
      throw subscriptionError('订阅不存在、已暂停或已到期', 403, 'subscription_inactive')
    const vmIds = this.db
      .prepare('SELECT vm_id FROM custom_subscription_slots WHERE group_id=?')
      .all(group.id)
      .map((r) => r.vm_id)
    const apiEndpoints = this.apiResources(group.id)
    if (!vmIds.length && !apiEndpoints.length)
      throw subscriptionError('订阅未绑定可用资源', 503, 'subscription_no_slots')
    return { ...sub, group, vmIds, apiEndpoints }
  }

  assertKey(userId, groupId, category, role) {
    const group = this.group(Number(groupId || 1))
    if (!group || group.deleted_at) throw subscriptionError('分组不存在')
    if (group.subscription_enabled) {
      if (category === 'api') throw subscriptionError('订阅密钥自动使用套餐资源，请选择默认密钥分类')
      this.entitlement({ user_id: userId, group_id: group.id })
    } else if (role === 'user') {
      const owned = this.db.prepare('SELECT id FROM vms WHERE owner_user_id=? LIMIT 1').get(userId)
      if (!owned) throw subscriptionError('请先由管理员分配订阅，并选择订阅方案', 403)
      if (category === 'api') throw subscriptionError('普通用户不能访问公共 API 池', 403)
    }
  }

  reserve(key, requestId, body, { imageOnly = false, replace = false, requestedModel = body.model } = {}) {
    return withTransaction(this.db, () => {
      // Serialize quota decisions and settlements for this user's membership.
      this.db.prepare('SELECT id FROM custom_user_subscriptions WHERE user_id=? AND group_id=? FOR UPDATE').get(key.user_id, key.group_id ?? 1)
      const sub = this.entitlement(key)
      if (!sub) return null
      const models = JSON.parse(sub.group.resource_models || '[]')
      if (models.length && !models.includes(requestedModel))
        throw subscriptionError('此模型不在套餐授权范围内', 403, 'subscription_model_forbidden')
      if (
        replace &&
        !this.db
          .prepare('SELECT 1 FROM custom_subscription_reservations WHERE request_id=? AND subscription_id=?')
          .get(requestId, sub.id)
      )
        throw subscriptionError('请求预留已失效', 409)
      const pending = this.db
        .prepare(
          'SELECT COUNT(*) AS n,COALESCE(SUM(amount),0) AS cost FROM custom_subscription_reservations WHERE subscription_id=? AND request_id!=?',
        )
        .get(sub.id, replace ? requestId : '')
      if (pending.n >= sub.group.subscription_concurrency)
        throw subscriptionError('订阅并发已满，请稍后重试', 429, 'subscription_concurrency')
      const progress = this.progress(sub)
      if (sub.group.weekly_limit_usd > 0 && progress.weekly_sync_status === 'waiting')
        throw subscriptionError(
          '订阅正在等待官方周窗口同步，请管理员在槽位页查询限额；不会提前重置周额度',
          503,
          'subscription_window_pending',
        )
      const input = estimateSubscriptionReservationInput(
        imageOnly ? { model: body.model, input: body.prompt || '' } : body,
      )
      const requestedOutput = Number(body.max_tokens ?? body.max_output_tokens ?? body.max_completion_tokens ?? 16384)
      if (!Number.isFinite(requestedOutput) || requestedOutput < 1) throw subscriptionError('输出 Token 上限无效')
      let estimate = calculateCost(
        {
          input_tokens: input.tokens,
          output_tokens: requestedOutput,
          requested_speed: body.speed,
          service_tier: body.service_tier,
        },
        body.model,
      )
      if (imageOnly) {
        // Use the upstream image rate, not GPT Image's zero text-output rate.
        // Reserve an output budget per image; actual settlement uses reported usage.
        const count = number(body.n, 1, 1, 100)
        if (!Number.isInteger(count)) throw subscriptionError('图像数量须为整数')
        const inputs = (Array.isArray(body.images) ? body.images.length : body.image ? 1 : 0) + (body.mask ? 1 : 0)
        const image = imageCostFromUsage(
          {
            input_tokens: input.tokens + inputs * 8192,
            input_tokens_details: { text_tokens: input.tokens, image_tokens: inputs * 8192 },
            output_tokens: 16384 * count,
          },
          body.model,
        )
        estimate = { ...image, total_cost: image.image_cost }
      }
      const limited = sub.group.daily_limit_usd > 0 || sub.group.weekly_limit_usd > 0
      if (limited && !estimate?.known)
        throw subscriptionError('此模型尚未配置计价，无法使用限额订阅', 403, 'subscription_unpriced_model')
      const amount = (estimate?.total_cost || 0) * sub.group.rate_multiplier
      for (const [period, limit, used] of [
        ['daily', sub.group.daily_limit_usd, progress.daily_used],
        ['weekly', sub.group.weekly_limit_usd, progress.weekly_used],
      ]) {
        if (limit > 0 && used + pending.cost + amount > limit) {
          const remaining = Math.max(0, limit - used)
          throw Object.assign(
            subscriptionError(
              `订阅${period === 'daily' ? '日' : '周'}剩余额度不足：剩余 $${remaining.toFixed(4)}，进行中预留 $${pending.cost.toFixed(4)}，本次预估预留 $${amount.toFixed(4)}。请缩减上下文或输出上限，或等待额度重置`,
              429,
              'subscription_quota',
            ),
            {
              quota: {
                period,
                limit,
                used,
                remaining,
                pending: pending.cost,
                estimated: amount,
                estimated_input_tokens: input.tokens,
                raw_estimated_input_tokens: input.raw_tokens,
                model_context_tokens: input.context_limit,
                input_estimate_capped: input.capped,
                input_estimate_method: input.method,
                estimated_text_tokens: input.text_tokens,
                estimated_opaque_tokens: input.opaque_tokens,
                estimated_text_fallback_bytes: input.fallback_bytes,
                estimated_reasoning_items: input.reasoning_items,
                estimated_reasoning_encoded_chars: input.reasoning_encoded_chars,
                max_output_tokens: requestedOutput,
              },
            },
          )
        }
      }
      if (replace) {
        this.db
          .prepare('UPDATE custom_subscription_reservations SET amount=? WHERE request_id=? AND subscription_id=?')
          .run(amount, requestId, sub.id)
      } else {
        this.db
          .prepare(
            'INSERT INTO custom_subscription_reservations(request_id,subscription_id,amount,created_at) VALUES(?,?,?,?)',
          )
          .run(requestId, sub.id, amount, iso())
      }
      return { ...sub, reserved: amount }
    })
  }

  settle(requestId, subscriptionId, amount) {
    if (!subscriptionId) return
    return withTransaction(this.db, () => {
      this.db.prepare('SELECT id FROM custom_user_subscriptions WHERE id=? FOR UPDATE').get(subscriptionId)
      this.db.prepare(
        'INSERT INTO custom_subscription_ledger(request_id,subscription_id,amount,created_at) VALUES(?,?,?,?) ON CONFLICT(request_id) DO NOTHING',
      ).run(requestId, subscriptionId, Math.max(0, Number(amount) || 0), iso())
      this.db.prepare('DELETE FROM custom_subscription_reservations WHERE request_id=? AND subscription_id=?').run(requestId, subscriptionId)
    })
  }

  recoverReservations() {
    return withTransaction(this.db, () => {
      const pending = this.db.prepare('SELECT * FROM custom_subscription_reservations').all()
      for (const row of pending) {
        this.db.prepare('DELETE FROM custom_subscription_reservations WHERE request_id=?').run(row.request_id)
        this.event('interrupted_reservation_released', {
          id: row.subscription_id,
          detail: {
            request_id: row.request_id,
            reserved: row.amount,
            reason: '进程中断，实际用量未知，释放预留并记录待核查事件',
          },
        })
      }
      return pending.length
    })
  }

  responseOwner(responseId, key) {
    return this.db
      .prepare('SELECT vm_id FROM custom_response_owners WHERE response_id=? AND user_id=? AND group_id=?')
      .get(responseId, key.user_id, key.group_id ?? 1)
  }

  rememberResponse(responseId, key, vmId) {
    if (!responseId || !key?.user_id) return
    this.db
      .prepare(
        'INSERT INTO custom_response_owners(response_id,user_id,group_id,vm_id,created_at) VALUES(?,?,?,?,?) ON CONFLICT(response_id) DO NOTHING',
      )
      .run(responseId, key.user_id, key.group_id ?? 1, vmId, iso())
  }
}
