use crate::error::{SubError, SubResult};
use crate::window::{DAY_MS, compute_window_progress, iso_from_ms, now_ms};
use deadpool_postgres::Pool;
use serde_json::{Map, Value, json};
use tokio_postgres::Row;
use uuid::Uuid;

#[derive(Clone)]
pub struct SubscriptionsRepo {
    pool: Pool,
}

fn opt_str(row: &Row, col: &str) -> Value {
    match row.try_get::<_, Option<String>>(col) {
        Ok(Some(s)) => Value::String(s),
        _ => Value::Null,
    }
}

fn opt_i64(row: &Row, col: &str) -> Value {
    match row.try_get::<_, Option<i64>>(col) {
        Ok(Some(n)) => json!(n),
        _ => match row.try_get::<_, Option<i32>>(col) {
            Ok(Some(n)) => json!(n),
            _ => Value::Null,
        },
    }
}

fn opt_f64(row: &Row, col: &str) -> Value {
    match row.try_get::<_, Option<f64>>(col) {
        Ok(Some(n)) => json!(n),
        _ => Value::Null,
    }
}

fn parse_num(v: Option<&Value>, fallback: f64, min: f64, max: f64) -> SubResult<f64> {
    let n = match v {
        None | Some(Value::Null) => fallback,
        Some(Value::Number(x)) => x.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(f64::NAN),
        _ => f64::NAN,
    };
    if !n.is_finite() || n < min || n > max {
        return Err(SubError::bad("数值超出允许范围"));
    }
    Ok(n)
}

fn parse_int(v: Option<&Value>, fallback: i32, min: i32, max: i32) -> SubResult<i32> {
    let n = parse_num(v, fallback as f64, min as f64, max as f64)?;
    if n.fract() != 0.0 {
        return Err(SubError::bad("参数须为整数"));
    }
    Ok(n as i32)
}

pub fn subscription_availability(
    sub: &Value,
    slots: &[Value],
    pending: f64,
    api_ready: bool,
) -> Value {
    let plan_status = sub.get("plan_status").and_then(Value::as_str).unwrap_or("");
    if plan_status == "deleted" {
        return json!({ "code": "plan_deleted", "message": "订阅方案已删除" });
    }
    if plan_status != "active" {
        return json!({ "code": "plan_disabled", "message": "方案已停用，请联系管理员" });
    }
    let status = sub.get("status").and_then(Value::as_str).unwrap_or("");
    if status != "active" {
        let message = match status {
            "expired" => "订阅已到期，请联系管理员续期",
            "suspended" => "订阅已暂停，请联系管理员",
            "revoked" => "订阅已撤销，请联系管理员",
            _ => "订阅尚未生效",
        };
        return json!({ "code": status, "message": message });
    }
    let weekly_mode = sub.get("weekly_reset_mode").and_then(Value::as_str).unwrap_or("");
    let weekly_sync = sub.get("weekly_sync_status").and_then(Value::as_str).unwrap_or("");
    let weekly_limit = sub.get("weekly_limit_usd").and_then(Value::as_f64).unwrap_or(0.0);
    if weekly_mode == "slot" && weekly_sync == "waiting" && weekly_limit > 0.0 {
        return json!({ "code": "window_pending", "message": "等待官方周窗口同步，请管理员查询槽位限额" });
    }
    let daily_limit = sub.get("daily_limit_usd").and_then(Value::as_f64).unwrap_or(0.0);
    let daily_used = sub.get("daily_used").and_then(Value::as_f64).unwrap_or(0.0);
    let weekly_used = sub.get("weekly_used").and_then(Value::as_f64).unwrap_or(0.0);
    if (daily_limit > 0.0 && daily_used + pending >= daily_limit)
        || (weekly_limit > 0.0 && weekly_used + pending >= weekly_limit)
    {
        return json!({ "code": "quota_exhausted", "message": "个人额度已用尽或被进行中请求预留，请等待重置" });
    }
    if api_ready {
        return json!({ "code": "configured", "message": "已绑定 API 资源；实际可用性以上游响应为准" });
    }
    if slots.is_empty() {
        return json!({ "code": "no_slots", "message": "尚未配置可用账号，请联系管理员" });
    }
    if !slots.iter().any(|v| v.get("has_token").and_then(Value::as_bool) == Some(true)) {
        return json!({ "code": "login_required", "message": "上游账号尚未登录，请联系管理员完成登录" });
    }
    if !slots.iter().any(|v| {
        v.get("has_token").and_then(Value::as_bool) == Some(true)
            && v.get("schedulable").and_then(Value::as_bool) != Some(false)
            && v.get("status").and_then(Value::as_str) == Some("running")
    }) {
        return json!({ "code": "unavailable", "message": "上游账号暂未开放调用，请联系管理员检查状态" });
    }
    json!({ "code": "configured", "message": "已配置调用条件；实际可用性以上游响应为准" })
}

impl SubscriptionsRepo {
    pub fn new(pool: Pool) -> Self {
        Self { pool }
    }

    pub fn pool(&self) -> &Pool {
        &self.pool
    }

    async fn record_event(
        client: &deadpool_postgres::Transaction<'_>,
        action: &str,
        sub_id: Option<&str>,
        group_id: Option<i64>,
        actor: Option<&str>,
        detail: Value,
    ) -> SubResult<()> {
        let now = iso_from_ms(now_ms());
        client
            .execute(
                "INSERT INTO custom_subscription_events(subscription_id,group_id,actor_id,action,detail,created_at) VALUES($1,$2,$3,$4,$5,$6)",
                &[&sub_id, &group_id, &actor, &action, &detail.to_string(), &now],
            )
            .await?;
        Ok(())
    }

    pub async fn recover_reservations(&self) -> SubResult<u64> {
        let client = self.pool.get().await?;
        let deleted = client
            .execute("DELETE FROM custom_subscription_reservations", &[])
            .await?;
        if deleted > 0 {
            tracing::info!(deleted, "cleared stale subscription reservations at startup");
        }
        Ok(deleted)
    }

    pub async fn api_resources_catalog(&self) -> SubResult<Value> {
        let client = self.pool.get().await?;
        let rows = client
            .query("SELECT id,name,protocol,disabled FROM api_endpoints ORDER BY name,id", &[])
            .await?;
        let items: Vec<Value> = rows
            .into_iter()
            .map(|r| {
                json!({
                    "id": opt_str(&r, "id"),
                    "name": opt_str(&r, "name"),
                    "protocol": opt_str(&r, "protocol"),
                    "disabled": r.try_get::<_, i32>("disabled").unwrap_or(0),
                })
            })
            .collect();
        Ok(json!({ "items": items }))
    }

    pub async fn plans(&self) -> SubResult<Vec<Value>> {
        let client = self.pool.get().await?;
        let now = iso_from_ms(now_ms());
        let rows = client
            .query(
                "SELECT g.id,g.name,g.description,g.platform,g.rate_multiplier,g.status,g.deleted_at,g.created_at,g.updated_at, \
                 p.daily_limit_usd,p.weekly_limit_usd,p.default_validity_days,p.subscription_concurrency, \
                 p.group_rpm_limit,p.user_rpm_limit,p.weekly_reset_mode,p.weekly_reset_vm_id, \
                 p.weekly_window_start,p.weekly_window_end,p.weekly_source_account, \
                 p.resource_preference,p.api_fallback,p.resource_models \
                 FROM groups g JOIN custom_subscription_plans p ON p.group_id=g.id \
                 WHERE g.deleted_at IS NULL ORDER BY g.id DESC",
                &[],
            )
            .await?;
        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            let gid: i64 = r.get("id");
            let vm_rows = client
                .query(
                    "SELECT vm_id FROM custom_subscription_slots WHERE group_id=$1 ORDER BY vm_id",
                    &[&gid],
                )
                .await?;
            let vm_ids: Vec<String> = vm_rows.into_iter().map(|vr| vr.get("vm_id")).collect();
            let ep_rows = client
                .query(
                    "SELECT b.endpoint_id,b.priority,COALESCE(e.name,b.endpoint_id) AS name \
                     FROM custom_subscription_api_endpoints b \
                     LEFT JOIN api_endpoints e ON e.id=b.endpoint_id \
                     WHERE b.group_id=$1 ORDER BY b.priority DESC,b.endpoint_id",
                    &[&gid],
                )
                .await?;
            let api_endpoints: Vec<Value> = ep_rows
                .into_iter()
                .map(|er| {
                    json!({
                        "endpoint_id": er.get::<_, String>("endpoint_id"),
                        "priority": er.get::<_, i32>("priority"),
                        "name": er.get::<_, String>("name"),
                    })
                })
                .collect();
            let members: i64 = client
                .query_one(
                    "SELECT COUNT(*)::bigint AS n FROM custom_user_subscriptions WHERE group_id=$1 AND status='active' AND expires_at>$2",
                    &[&gid, &now],
                )
                .await?
                .get("n");
            let res_models_raw: String = r.try_get("resource_models").unwrap_or_else(|_| "[]".into());
            let resource_models: Value = serde_json::from_str(&res_models_raw).unwrap_or_else(|_| json!([]));
            out.push(json!({
                "id": gid,
                "name": opt_str(&r, "name"),
                "description": opt_str(&r, "description"),
                "platform": opt_str(&r, "platform"),
                "rate_multiplier": opt_f64(&r, "rate_multiplier"),
                "status": opt_str(&r, "status"),
                "created_at": opt_str(&r, "created_at"),
                "updated_at": opt_str(&r, "updated_at"),
                "subscription_enabled": 1,
                "daily_limit_usd": opt_f64(&r, "daily_limit_usd"),
                "weekly_limit_usd": opt_f64(&r, "weekly_limit_usd"),
                "default_validity_days": opt_i64(&r, "default_validity_days"),
                "subscription_concurrency": opt_i64(&r, "subscription_concurrency"),
                "group_rpm_limit": opt_i64(&r, "group_rpm_limit"),
                "user_rpm_limit": opt_i64(&r, "user_rpm_limit"),
                "weekly_reset_mode": opt_str(&r, "weekly_reset_mode"),
                "weekly_reset_vm_id": opt_str(&r, "weekly_reset_vm_id"),
                "weekly_window_start": opt_str(&r, "weekly_window_start"),
                "weekly_window_end": opt_str(&r, "weekly_window_end"),
                "weekly_source_account": opt_str(&r, "weekly_source_account"),
                "resource_preference": opt_str(&r, "resource_preference"),
                "api_fallback": opt_i64(&r, "api_fallback"),
                "resource_models": resource_models,
                "api_endpoints": api_endpoints,
                "vm_ids": vm_ids,
                "members": members,
            }));
        }
        Ok(out)
    }

    pub async fn list_subscriptions(&self, user_id: Option<&str>, live_slots: &[Value]) -> SubResult<Vec<Value>> {
        let client = self.pool.get().await?;
        let now_ms_val = now_ms();
        let now_iso = iso_from_ms(now_ms_val);
        let rows = if let Some(uid) = user_id {
            client
                .query(
                    "SELECT s.*,g.name AS plan_name,g.platform,CASE WHEN g.deleted_at IS NULL THEN g.status ELSE 'deleted' END AS plan_status, \
                     p.daily_limit_usd,p.weekly_limit_usd,p.subscription_concurrency,p.group_rpm_limit,p.user_rpm_limit, \
                     p.weekly_reset_mode,p.weekly_reset_vm_id,p.weekly_window_start,p.weekly_window_end,p.weekly_source_account, \
                     g.rate_multiplier,u.username \
                     FROM custom_user_subscriptions s \
                     JOIN groups g ON g.id=s.group_id \
                     JOIN custom_subscription_plans p ON p.group_id=g.id \
                     JOIN users u ON u.id=s.user_id \
                     WHERE s.user_id=$1 ORDER BY s.created_at DESC",
                    &[&uid],
                )
                .await?
        } else {
            client
                .query(
                    "SELECT s.*,g.name AS plan_name,g.platform,CASE WHEN g.deleted_at IS NULL THEN g.status ELSE 'deleted' END AS plan_status, \
                     p.daily_limit_usd,p.weekly_limit_usd,p.subscription_concurrency,p.group_rpm_limit,p.user_rpm_limit, \
                     p.weekly_reset_mode,p.weekly_reset_vm_id,p.weekly_window_start,p.weekly_window_end,p.weekly_source_account, \
                     g.rate_multiplier,u.username \
                     FROM custom_user_subscriptions s \
                     JOIN groups g ON g.id=s.group_id \
                     JOIN custom_subscription_plans p ON p.group_id=g.id \
                     JOIN users u ON u.id=s.user_id \
                     ORDER BY s.created_at DESC",
                    &[],
                )
                .await?
        };
        let plans = self.plans().await?;
        let mut plan_slots: std::collections::HashMap<i64, Vec<String>> = std::collections::HashMap::new();
        for p in &plans {
            if let Some(pid) = p.get("id").and_then(Value::as_i64) {
                let vms = p
                    .get("vm_ids")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(String::from)
                            .collect()
                    })
                    .unwrap_or_default();
                plan_slots.insert(pid, vms);
            }
        }
        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            let sid: String = r.get("id");
            let gid: i64 = r.get("group_id");
            let reset_at: String = r.get("reset_at");
            let daily_reset_at_opt: Option<String> = r.try_get("daily_quota_reset_at").ok().flatten();
            let reset_rowid: i64 = r.try_get("reset_ledger_rowid").unwrap_or(0);
            let daily_rowid: i64 = r.try_get("daily_reset_ledger_rowid").unwrap_or(0);
            let weekly_mode: String = r.try_get("weekly_reset_mode").unwrap_or_else(|_| "independent".into());
            let w_start: Option<String> = r.try_get("weekly_window_start").ok().flatten();
            let w_end: Option<String> = r.try_get("weekly_window_end").ok().flatten();
            let prog = compute_window_progress(
                &reset_at,
                daily_reset_at_opt.as_deref(),
                &weekly_mode,
                w_start.as_deref(),
                w_end.as_deref(),
                now_ms_val,
            );
            let daily_floor = reset_rowid.max(daily_rowid);
            let daily_used: f64 = client
                .query_one(
                    "SELECT COALESCE(SUM(amount),0)::double precision AS n FROM custom_subscription_ledger WHERE subscription_id=$1 AND created_at>=$2 AND sequence>$3",
                    &[&sid, &prog.day_start_iso, &daily_floor],
                )
                .await?
                .get("n");
            let weekly_used: f64 = client
                .query_one(
                    "SELECT COALESCE(SUM(amount),0)::double precision AS n FROM custom_subscription_ledger WHERE subscription_id=$1 AND created_at>=$2 AND sequence>$3",
                    &[&sid, &prog.week_start_iso, &reset_rowid],
                )
                .await?
                .get("n");
            let pending: f64 = client
                .query_one(
                    "SELECT COALESCE(SUM(amount),0)::double precision AS n FROM custom_subscription_reservations WHERE subscription_id=$1",
                    &[&sid],
                )
                .await?
                .get("n");
            let api_ready = client
                .query_opt(
                    "SELECT 1 FROM custom_subscription_api_endpoints b JOIN api_endpoints e ON e.id=b.endpoint_id JOIN api_endpoint_keys k ON k.endpoint_id=e.id WHERE b.group_id=$1 AND e.disabled=0 AND k.disabled=0 LIMIT 1",
                    &[&gid],
                )
                .await?
                .is_some();
            let raw_status: String = r.get("status");
            let expires_at: String = r.get("expires_at");
            let effective_status = if raw_status == "active" && expires_at <= now_iso {
                "expired".to_string()
            } else {
                raw_status
            };
            let mut obj = Map::new();
            obj.insert("id".into(), json!(sid));
            obj.insert("user_id".into(), opt_str(&r, "user_id"));
            obj.insert("group_id".into(), json!(gid));
            obj.insert("status".into(), json!(effective_status));
            obj.insert("starts_at".into(), opt_str(&r, "starts_at"));
            obj.insert("expires_at".into(), json!(expires_at));
            obj.insert("reset_at".into(), json!(reset_at));
            obj.insert("created_at".into(), opt_str(&r, "created_at"));
            obj.insert("updated_at".into(), opt_str(&r, "updated_at"));
            obj.insert("plan_name".into(), opt_str(&r, "plan_name"));
            obj.insert("platform".into(), opt_str(&r, "platform"));
            obj.insert("plan_status".into(), opt_str(&r, "plan_status"));
            obj.insert("daily_limit_usd".into(), opt_f64(&r, "daily_limit_usd"));
            obj.insert("weekly_limit_usd".into(), opt_f64(&r, "weekly_limit_usd"));
            obj.insert("subscription_concurrency".into(), opt_i64(&r, "subscription_concurrency"));
            obj.insert("group_rpm_limit".into(), opt_i64(&r, "group_rpm_limit"));
            obj.insert("user_rpm_limit".into(), opt_i64(&r, "user_rpm_limit"));
            obj.insert("rate_multiplier".into(), opt_f64(&r, "rate_multiplier"));
            obj.insert("daily_used".into(), json!(daily_used));
            obj.insert("weekly_used".into(), json!(weekly_used));
            obj.insert("pending_cost".into(), json!(pending));
            obj.insert("daily_reset_at".into(), json!(prog.daily_reset_at));
            obj.insert("weekly_reset_at".into(), json!(prog.weekly_reset_at));
            obj.insert("weekly_reset_mode".into(), json!(prog.weekly_reset_mode));
            obj.insert("weekly_sync_status".into(), json!(prog.weekly_sync_status));
            if user_id.is_none() {
                obj.insert("assigned_by".into(), opt_str(&r, "assigned_by"));
                obj.insert("username".into(), opt_str(&r, "username"));
                obj.insert("weekly_reset_vm_id".into(), opt_str(&r, "weekly_reset_vm_id"));
                obj.insert("weekly_source_account".into(), opt_str(&r, "weekly_source_account"));
                obj.insert("weekly_window_start".into(), opt_str(&r, "weekly_window_start"));
                obj.insert("weekly_window_end".into(), opt_str(&r, "weekly_window_end"));
            }
            let val = Value::Object(obj);
            let matched_slots: Vec<Value> = match plan_slots.get(&gid) {
                Some(ids) => live_slots
                    .iter()
                    .filter(|s| s.get("id").and_then(Value::as_str).map(|id| ids.iter().any(|x| x == id)).unwrap_or(false))
                    .cloned()
                    .collect(),
                None => Vec::new(),
            };
            let availability = subscription_availability(&val, &matched_slots, pending, api_ready);
            let mut full = match val {
                Value::Object(m) => m,
                _ => unreachable!(),
            };
            full.insert("availability".into(), availability);
            out.push(Value::Object(full));
        }
        Ok(out)
    }

    pub async fn save_plan(&self, input: &Value, actor: &str, id: Option<i64>) -> SubResult<Value> {
        let mut client = self.pool.get().await?;
        let tx = client.transaction().await?;
        let now = iso_from_ms(now_ms());
        let name = input
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let platform = input.get("platform").and_then(Value::as_str).unwrap_or("claude");
        let description = input.get("description").and_then(Value::as_str).unwrap_or("");
        let rate_multiplier = parse_num(input.get("rate_multiplier"), 1.0, 0.01, 100.0)?;
        let status = match input.get("status").and_then(Value::as_str) {
            Some("disabled") => "disabled",
            _ => "active",
        };
        let daily_limit = parse_num(input.get("daily_limit_usd"), 0.0, 0.0, 1_000_000.0)?;
        let weekly_limit = parse_num(input.get("weekly_limit_usd"), 0.0, 0.0, 1_000_000.0)?;
        let validity_days = parse_int(input.get("default_validity_days"), 30, 1, 3650)?;
        let concurrency = parse_int(input.get("subscription_concurrency"), 2, 1, 128)?;
        let group_rpm = parse_int(input.get("group_rpm_limit"), 0, 0, 1_000_000)?;
        let user_rpm = parse_int(input.get("user_rpm_limit"), 0, 0, 1_000_000)?;
        let weekly_mode = match input.get("weekly_reset_mode").and_then(Value::as_str) {
            Some("slot") => "slot",
            _ => "independent",
        };
        let weekly_vm_id = input.get("weekly_reset_vm_id").and_then(Value::as_str).filter(|s| !s.is_empty());
        let resource_pref = input.get("resource_preference").and_then(Value::as_str).unwrap_or("slots_first");
        let api_fallback = if input.get("api_fallback").and_then(Value::as_bool).unwrap_or(false)
            || input.get("api_fallback").and_then(Value::as_i64) == Some(1)
        {
            1i32
        } else {
            0i32
        };
        let resource_models = input
            .get("resource_models")
            .filter(|v| v.is_array())
            .map(|v| v.to_string())
            .unwrap_or_else(|| "[]".into());

        let gid: i64 = if let Some(existing_id) = id {
            let exists = tx
                .query_opt(
                    "SELECT g.id FROM groups g JOIN custom_subscription_plans p ON p.group_id=g.id WHERE g.id=$1 AND g.deleted_at IS NULL FOR UPDATE OF g",
                    &[&existing_id],
                )
                .await?;
            if exists.is_none() {
                return Err(SubError::not_found("subscription_plan_not_found", "订阅方案不存在或已删除"));
            }
            if let Some(n) = name {
                tx.execute(
                    "UPDATE groups SET name=$1,description=$2,platform=$3,rate_multiplier=$4,status=$5,updated_at=$6 WHERE id=$7",
                    &[&n, &description, &platform, &rate_multiplier, &status, &now, &existing_id],
                )
                .await?;
            } else {
                tx.execute(
                    "UPDATE groups SET description=$1,platform=$2,rate_multiplier=$3,status=$4,updated_at=$5 WHERE id=$6",
                    &[&description, &platform, &rate_multiplier, &status, &now, &existing_id],
                )
                .await?;
            }
            tx.execute(
                "UPDATE custom_subscription_plans SET daily_limit_usd=$1,weekly_limit_usd=$2,default_validity_days=$3,subscription_concurrency=$4,group_rpm_limit=$5,user_rpm_limit=$6,weekly_reset_mode=$7,weekly_reset_vm_id=$8,resource_preference=$9,api_fallback=$10,resource_models=$11 WHERE group_id=$12",
                &[&daily_limit, &weekly_limit, &validity_days, &concurrency, &group_rpm, &user_rpm, &weekly_mode, &weekly_vm_id, &resource_pref, &api_fallback, &resource_models, &existing_id],
            )
            .await?;
            existing_id
        } else {
            let n = name.ok_or_else(|| SubError::bad("请填写方案名称"))?;
            let row = tx
                .query_one(
                    "INSERT INTO groups(name,description,platform,rate_multiplier,status,created_at,updated_at,subscription_enabled,daily_limit_usd,weekly_limit_usd,default_validity_days,subscription_concurrency) \
                     VALUES($1,$2,$3,$4,$5,$6,$6,1,$7,$8,$9,$10) RETURNING id",
                    &[&n, &description, &platform, &rate_multiplier, &status, &now, &daily_limit, &weekly_limit, &validity_days, &concurrency],
                )
                .await?;
            let new_id: i64 = row.get("id");
            tx.execute(
                "INSERT INTO custom_subscription_plans(group_id,daily_limit_usd,weekly_limit_usd,default_validity_days,subscription_concurrency,group_rpm_limit,user_rpm_limit,weekly_reset_mode,weekly_reset_vm_id,resource_preference,api_fallback,resource_models) \
                 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
                &[&new_id, &daily_limit, &weekly_limit, &validity_days, &concurrency, &group_rpm, &user_rpm, &weekly_mode, &weekly_vm_id, &resource_pref, &api_fallback, &resource_models],
            )
            .await?;
            new_id
        };

        if let Some(arr) = input.get("vm_ids").and_then(Value::as_array) {
            tx.execute("DELETE FROM custom_subscription_slots WHERE group_id=$1", &[&gid]).await?;
            for vm_id in arr.iter().filter_map(Value::as_str).filter(|s| !s.is_empty()) {
                tx.execute(
                    "INSERT INTO custom_subscription_slots(group_id,vm_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
                    &[&gid, &vm_id],
                )
                .await?;
            }
        }
        if let Some(arr) = input.get("api_endpoints").and_then(Value::as_array) {
            tx.execute("DELETE FROM custom_subscription_api_endpoints WHERE group_id=$1", &[&gid]).await?;
            for ep in arr {
                let eid = ep.get("endpoint_id").or_else(|| ep.get("id")).and_then(Value::as_str).unwrap_or("");
                if eid.is_empty() {
                    continue;
                }
                let prio = ep.get("priority").and_then(Value::as_i64).unwrap_or(0) as i32;
                tx.execute(
                    "INSERT INTO custom_subscription_api_endpoints(group_id,endpoint_id,priority) VALUES($1,$2,$3) ON CONFLICT (group_id,endpoint_id) DO UPDATE SET priority=EXCLUDED.priority",
                    &[&gid, &eid, &prio],
                )
                .await?;
            }
        }
        Self::record_event(
            &tx,
            if id.is_some() { "plan_updated" } else { "plan_created" },
            None,
            Some(gid),
            Some(actor),
            json!({ "name": name, "platform": platform }),
        )
        .await?;
        tx.commit().await?;
        self.plans()
            .await?
            .into_iter()
            .find(|p| p.get("id").and_then(Value::as_i64) == Some(gid))
            .ok_or_else(|| SubError::internal("保存方案后读取失败"))
    }

    pub async fn delete_plan(&self, id: i64, actor: &str) -> SubResult<Value> {
        let mut client = self.pool.get().await?;
        let tx = client.transaction().await?;
        let plan = tx
            .query_opt(
                "SELECT g.id,g.name FROM groups g JOIN custom_subscription_plans p ON p.group_id=g.id WHERE g.id=$1 AND g.deleted_at IS NULL FOR UPDATE OF g",
                &[&id],
            )
            .await?
            .ok_or_else(|| SubError::not_found("subscription_plan_not_found", "订阅方案不存在或已删除"))?;
        let now = iso_from_ms(now_ms());
        let live = tx
            .query_opt(
                "SELECT 1 FROM custom_user_subscriptions WHERE group_id=$1 AND status IN ('active','suspended') AND expires_at>$2 LIMIT 1",
                &[&id, &now],
            )
            .await?;
        if live.is_some() {
            return Err(SubError::conflict(
                "subscription_plan_in_use",
                "此方案还有未到期的订阅，请先撤销这些订阅或等到期后再删除",
            ));
        }
        let pname: String = plan.get("name");
        tx.execute("UPDATE groups SET status='disabled',deleted_at=$1,updated_at=$1 WHERE id=$2", &[&now, &id]).await?;
        tx.execute("DELETE FROM custom_subscription_slots WHERE group_id=$1", &[&id]).await?;
        tx.execute("DELETE FROM custom_subscription_api_endpoints WHERE group_id=$1", &[&id]).await?;
        Self::record_event(&tx, "plan_deleted", None, Some(id), Some(actor), json!({ "name": pname })).await?;
        tx.commit().await?;
        Ok(json!({ "id": id }))
    }

    pub async fn assign(&self, input: &Value, actor: &str) -> SubResult<Vec<String>> {
        let gid = input
            .get("group_id")
            .and_then(Value::as_i64)
            .ok_or_else(|| SubError::bad("请选择订阅方案"))?;
        let user_ids: Vec<String> = input
            .get("user_ids")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
            .unwrap_or_default();
        if user_ids.is_empty() {
            return Err(SubError::bad("请选择至少一个用户"));
        }
        let mut client = self.pool.get().await?;
        let tx = client.transaction().await?;
        let plan_row = tx
            .query_opt(
                "SELECT p.default_validity_days FROM groups g JOIN custom_subscription_plans p ON p.group_id=g.id WHERE g.id=$1 AND g.deleted_at IS NULL",
                &[&gid],
            )
            .await?
            .ok_or_else(|| SubError::not_found("subscription_plan_not_found", "订阅方案不存在"))?;
        let default_days: i32 = plan_row.get("default_validity_days");
        let days = parse_int(input.get("validity_days"), default_days, 1, 3650)?;
        let now_v = now_ms();
        let now_iso = iso_from_ms(now_v);
        let exp_iso = iso_from_ms(now_v + (days as i64) * DAY_MS);
        let mut ids = Vec::with_capacity(user_ids.len());
        for uid in &user_ids {
            let sid = Uuid::new_v4().to_string();
            let row = tx
                .query_one(
                    "INSERT INTO custom_user_subscriptions(id,user_id,group_id,status,starts_at,expires_at,reset_at,assigned_by,created_at,updated_at) \
                     VALUES($1,$2,$3,'active',$4,$5,$4,$6,$4,$4) \
                     ON CONFLICT (user_id,group_id) DO UPDATE SET status='active',expires_at=EXCLUDED.expires_at,updated_at=EXCLUDED.updated_at,assigned_by=EXCLUDED.assigned_by \
                     RETURNING id",
                    &[&sid, uid, &gid, &now_iso, &exp_iso, &actor],
                )
                .await?;
            let actual_id: String = row.get("id");
            Self::record_event(&tx, "assigned", Some(&actual_id), Some(gid), Some(actor), json!({ "user_id": uid, "validity_days": days })).await?;
            ids.push(actual_id);
        }
        tx.commit().await?;
        Ok(ids)
    }

    pub async fn update_subscription(&self, id: &str, body: &Value, actor: &str) -> SubResult<Value> {
        let mut client = self.pool.get().await?;
        let tx = client.transaction().await?;
        let row = tx
            .query_opt("SELECT * FROM custom_user_subscriptions WHERE id=$1 FOR UPDATE", &[&id])
            .await?
            .ok_or_else(|| SubError::not_found("subscription_not_found", "订阅不存在"))?;
        let gid: i64 = row.get("group_id");
        let now_v = now_ms();
        let now_iso = iso_from_ms(now_v);
        let action = body.get("action").and_then(Value::as_str).unwrap_or("");
        match action {
            "suspend" => {
                tx.execute("UPDATE custom_user_subscriptions SET status='suspended',updated_at=$1 WHERE id=$2", &[&now_iso, &id]).await?;
            }
            "resume" | "reopen" => {
                let days = parse_int(body.get("validity_days"), 30, 1, 3650)?;
                let exp_iso = iso_from_ms(now_v + (days as i64) * DAY_MS);
                let current_exp: String = row.get("expires_at");
                let new_exp = if current_exp > now_iso && action == "resume" { current_exp } else { exp_iso };
                tx.execute("UPDATE custom_user_subscriptions SET status='active',expires_at=$1,updated_at=$2 WHERE id=$3", &[&new_exp, &now_iso, &id]).await?;
            }
            "revoke" => {
                tx.execute("UPDATE custom_user_subscriptions SET status='revoked',updated_at=$1 WHERE id=$2", &[&now_iso, &id]).await?;
            }
            "extend" => {
                let days = parse_int(body.get("days").or_else(|| body.get("validity_days")), 30, 1, 3650)?;
                let cur: String = row.get("expires_at");
                let base = crate::window::parse_iso_ms(&cur).unwrap_or(now_v).max(now_v);
                let new_exp = iso_from_ms(base + (days as i64) * DAY_MS);
                tx.execute("UPDATE custom_user_subscriptions SET expires_at=$1,status=CASE WHEN status='expired' THEN 'active' ELSE status END,updated_at=$2 WHERE id=$3", &[&new_exp, &now_iso, &id]).await?;
            }
            "reset_daily" => {
                let max_seq: i64 = tx.query_one("SELECT COALESCE(MAX(sequence),0)::bigint AS s FROM custom_subscription_ledger", &[]).await?.get("s");
                tx.execute("UPDATE custom_user_subscriptions SET daily_quota_reset_at=$1,daily_reset_ledger_rowid=$2,updated_at=$1 WHERE id=$3", &[&now_iso, &max_seq, &id]).await?;
            }
            "reset_weekly" | "reset" => {
                let max_seq: i64 = tx.query_one("SELECT COALESCE(MAX(sequence),0)::bigint AS s FROM custom_subscription_ledger", &[]).await?.get("s");
                tx.execute("UPDATE custom_user_subscriptions SET reset_at=$1,reset_ledger_rowid=$2,daily_quota_reset_at=$1,daily_reset_ledger_rowid=$2,updated_at=$1 WHERE id=$3", &[&now_iso, &max_seq, &id]).await?;
            }
            _ => return Err(SubError::bad("不支持的订阅操作")),
        }
        Self::record_event(&tx, action, Some(id), Some(gid), Some(actor), body.clone()).await?;
        tx.commit().await?;
        Ok(json!({ "id": id, "action": action }))
    }

    pub async fn batch(&self, body: &Value, actor: &str) -> SubResult<Value> {
        let ids: Vec<String> = body
            .get("ids")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
            .unwrap_or_default();
        if ids.is_empty() {
            return Err(SubError::bad("请选择至少一条订阅"));
        }
        let mut updated = Vec::new();
        for id in ids {
            self.update_subscription(&id, body, actor).await?;
            updated.push(id);
        }
        Ok(json!({ "ids": updated, "count": updated.len() }))
    }

    pub async fn events(&self) -> SubResult<Value> {
        let client = self.pool.get().await?;
        let rows = client
            .query(
                "SELECT e.id,e.subscription_id,e.group_id,e.actor_id,e.action,e.detail,e.created_at,u.username AS actor_name,g.name AS plan_name \
                 FROM custom_subscription_events e \
                 LEFT JOIN users u ON u.id=e.actor_id \
                 LEFT JOIN groups g ON g.id=e.group_id \
                 ORDER BY e.id DESC LIMIT 100",
                &[],
            )
            .await?;
        let items: Vec<Value> = rows
            .into_iter()
            .map(|r| {
                json!({
                    "id": opt_i64(&r, "id"),
                    "subscription_id": opt_str(&r, "subscription_id"),
                    "group_id": opt_i64(&r, "group_id"),
                    "actor_id": opt_str(&r, "actor_id"),
                    "actor_name": opt_str(&r, "actor_name"),
                    "plan_name": opt_str(&r, "plan_name"),
                    "action": opt_str(&r, "action"),
                    "detail": opt_str(&r, "detail"),
                    "created_at": opt_str(&r, "created_at"),
                })
            })
            .collect();
        Ok(json!({ "items": items }))
    }

    pub async fn usage_records(
        &self,
        params: &std::collections::HashMap<String, String>,
        user_id: Option<&str>,
        admin: bool,
    ) -> SubResult<Value> {
        let client = self.pool.get().await?;
        let now_v = now_ms();
        let from_raw = params
            .get("from")
            .cloned()
            .unwrap_or_else(|| iso_from_ms(now_v - 7 * DAY_MS));
        let until_raw = params
            .get("until")
            .cloned()
            .unwrap_or_else(|| iso_from_ms(now_v));
        let from_ms = crate::window::parse_iso_ms(&from_raw).ok_or_else(|| SubError::bad("时间范围无效"))?;
        let until_ms = crate::window::parse_iso_ms(&until_raw).ok_or_else(|| SubError::bad("时间范围无效"))?;
        if from_ms > until_ms {
            return Err(SubError::bad("时间范围无效"));
        }
        let from_iso = iso_from_ms(from_ms);
        let until_iso = iso_from_ms(until_ms);

        let mut clauses = vec!["l.created_at>=$1".to_string(), "l.created_at<=$2".to_string()];
        let mut owned_vals: Vec<String> = vec![from_iso, until_iso];
        let mut idx = 3usize;
        if !admin {
            clauses.push(format!("l.user_id=${idx}"));
            owned_vals.push(user_id.unwrap_or("__no_user__").to_string());
            idx += 1;
        } else if let Some(u) = params.get("user_id").filter(|s| !s.is_empty()) {
            clauses.push(format!("l.user_id=${idx}"));
            owned_vals.push(u.clone());
            idx += 1;
        }
        if let Some(k) = params.get("api_key_id").filter(|s| !s.is_empty()) {
            clauses.push(format!("l.api_key_id=${idx}"));
            owned_vals.push(k.clone());
            idx += 1;
        }
        if let Some(m) = params.get("model").filter(|s| !s.is_empty()) {
            clauses.push(format!("l.model=${idx}"));
            owned_vals.push(m.clone());
            idx += 1;
        }
        if admin && let Some(vm) = params.get("vm_id").filter(|s| !s.is_empty()) {
            clauses.push(format!("l.vm_id=${idx}"));
            owned_vals.push(vm.clone());
            idx += 1;
        }
        let mut group_id_val: Option<i64> = None;
        if let Some(g) = params.get("group_id").filter(|s| !s.is_empty())
            && let Ok(parsed) = g.parse::<i64>()
        {
            clauses.push(format!("l.group_id=${idx}"));
            group_id_val = Some(parsed);
            idx += 1;
        }
        match params.get("status").map(String::as_str) {
            Some("success") => clauses.push("l.status BETWEEN 200 AND 299".into()),
            Some("error") => clauses.push("(l.status NOT BETWEEN 200 AND 299 OR l.status IS NULL)".into()),
            _ => {}
        }
        let cond = format!("WHERE {}", clauses.join(" AND "));
        let mut sql_params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = Vec::new();
        for s in &owned_vals {
            sql_params.push(s);
        }
        if let Some(ref g) = group_id_val {
            sql_params.push(g);
        }
        let page = params.get("page").and_then(|s| s.parse::<i64>().ok()).unwrap_or(1).clamp(1, 100_000);
        let size = params.get("page_size").and_then(|s| s.parse::<i64>().ok()).unwrap_or(25).clamp(1, 100);
        let offset = (page - 1) * size;

        let agg = "COUNT(*)::bigint AS requests,COALESCE(SUM(l.input_tokens),0)::bigint AS input_tokens,COALESCE(SUM(l.output_tokens),0)::bigint AS output_tokens,COALESCE(SUM(l.cache_read_tokens),0)::bigint AS cache_read_tokens,COALESCE(SUM(l.cache_creation_tokens),0)::bigint AS cache_creation_tokens,COALESCE(SUM(l.actual_cost),0)::double precision AS actual_cost,COALESCE(SUM(l.total_cost),0)::double precision AS reference_cost,COALESCE(AVG(l.duration_ms),0)::double precision AS duration_ms,COALESCE(SUM(CASE WHEN l.status BETWEEN 200 AND 299 THEN 1 ELSE 0 END),0)::bigint AS success";
        let totals_row = client.query_one(&format!("SELECT {agg} FROM usage_logs l {cond}"), &sql_params).await?;
        let totals = json!({
            "requests": totals_row.get::<_, i64>("requests"),
            "input_tokens": totals_row.get::<_, i64>("input_tokens"),
            "output_tokens": totals_row.get::<_, i64>("output_tokens"),
            "cache_read_tokens": totals_row.get::<_, i64>("cache_read_tokens"),
            "cache_creation_tokens": totals_row.get::<_, i64>("cache_creation_tokens"),
            "actual_cost": totals_row.get::<_, f64>("actual_cost"),
            "reference_cost": totals_row.get::<_, f64>("reference_cost"),
            "duration_ms": totals_row.get::<_, f64>("duration_ms"),
            "success": totals_row.get::<_, i64>("success"),
        });
        let total_req = totals_row.get::<_, i64>("requests");

        let mut list_params = sql_params.clone();
        list_params.push(&size);
        list_params.push(&offset);
        let admin_cols = if admin { "l.user_id,l.vm_id,u.username," } else { "" };
        let key_join = if admin { "" } else { "AND k.user_id=l.user_id" };
        let item_rows = client
            .query(
                &format!(
                    "SELECT l.request_id,l.created_at,l.model,l.status,l.custom_resource_kind,l.custom_resource_name,l.input_tokens,l.output_tokens,l.cache_read_tokens,l.cache_creation_tokens,l.actual_cost,l.total_cost,l.duration_ms,l.first_token_ms,l.group_id,l.subscription_id,l.api_key_id,{admin_cols}g.name AS plan_name,k.name AS key_name \
                     FROM usage_logs l LEFT JOIN groups g ON g.id=l.group_id LEFT JOIN api_keys k ON k.id=l.api_key_id {key_join} LEFT JOIN users u ON u.id=l.user_id \
                     {cond} ORDER BY l.created_at DESC,l.id DESC LIMIT ${idx} OFFSET ${}", idx + 1
                ),
                &list_params,
            )
            .await?;
        let items: Vec<Value> = item_rows
            .into_iter()
            .map(|r| {
                let mut m = Map::new();
                m.insert("request_id".into(), opt_str(&r, "request_id"));
                m.insert("created_at".into(), opt_str(&r, "created_at"));
                m.insert("model".into(), opt_str(&r, "model"));
                m.insert("status".into(), opt_i64(&r, "status"));
                m.insert("custom_resource_kind".into(), opt_str(&r, "custom_resource_kind"));
                m.insert("custom_resource_name".into(), opt_str(&r, "custom_resource_name"));
                m.insert("input_tokens".into(), opt_i64(&r, "input_tokens"));
                m.insert("output_tokens".into(), opt_i64(&r, "output_tokens"));
                m.insert("cache_read_tokens".into(), opt_i64(&r, "cache_read_tokens"));
                m.insert("cache_creation_tokens".into(), opt_i64(&r, "cache_creation_tokens"));
                m.insert("actual_cost".into(), opt_f64(&r, "actual_cost"));
                m.insert("total_cost".into(), opt_f64(&r, "total_cost"));
                m.insert("duration_ms".into(), opt_i64(&r, "duration_ms"));
                m.insert("first_token_ms".into(), opt_i64(&r, "first_token_ms"));
                m.insert("group_id".into(), opt_i64(&r, "group_id"));
                m.insert("subscription_id".into(), opt_str(&r, "subscription_id"));
                m.insert("api_key_id".into(), opt_str(&r, "api_key_id"));
                m.insert("plan_name".into(), opt_str(&r, "plan_name"));
                m.insert("key_name".into(), opt_str(&r, "key_name"));
                if admin {
                    m.insert("user_id".into(), opt_str(&r, "user_id"));
                    m.insert("vm_id".into(), opt_str(&r, "vm_id"));
                    m.insert("username".into(), opt_str(&r, "username"));
                }
                Value::Object(m)
            })
            .collect();

        let trend_rows = client
            .query(
                &format!("SELECT to_char(l.created_at::timestamptz AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS day,{agg} FROM usage_logs l {cond} GROUP BY day ORDER BY day"),
                &sql_params,
            )
            .await?;
        let trend: Vec<Value> = trend_rows
            .into_iter()
            .map(|r| {
                json!({
                    "day": opt_str(&r, "day"),
                    "requests": r.get::<_, i64>("requests"),
                    "input_tokens": r.get::<_, i64>("input_tokens"),
                    "output_tokens": r.get::<_, i64>("output_tokens"),
                    "cache_read_tokens": r.get::<_, i64>("cache_read_tokens"),
                    "cache_creation_tokens": r.get::<_, i64>("cache_creation_tokens"),
                    "actual_cost": r.get::<_, f64>("actual_cost"),
                    "reference_cost": r.get::<_, f64>("reference_cost"),
                    "duration_ms": r.get::<_, f64>("duration_ms"),
                    "success": r.get::<_, i64>("success"),
                })
            })
            .collect();

        let model_rows = client
            .query(
                &format!("SELECT l.model,{agg} FROM usage_logs l {cond} GROUP BY l.model ORDER BY requests DESC LIMIT 20"),
                &sql_params,
            )
            .await?;
        let models: Vec<Value> = model_rows
            .into_iter()
            .map(|r| {
                json!({
                    "model": opt_str(&r, "model"),
                    "requests": r.get::<_, i64>("requests"),
                    "actual_cost": r.get::<_, f64>("actual_cost"),
                    "reference_cost": r.get::<_, f64>("reference_cost"),
                    "success": r.get::<_, i64>("success"),
                })
            })
            .collect();

        let key_rows = client
            .query(
                &format!("SELECT l.api_key_id,MAX(k.name) AS key_name,MAX(l.created_at) AS last_used_at,{agg} FROM usage_logs l LEFT JOIN api_keys k ON k.id=l.api_key_id {key_join} {cond} GROUP BY l.api_key_id ORDER BY actual_cost DESC,requests DESC,l.api_key_id"),
                &sql_params,
            )
            .await?;
        let keys: Vec<Value> = key_rows
            .into_iter()
            .map(|r| {
                json!({
                    "api_key_id": opt_str(&r, "api_key_id"),
                    "key_name": opt_str(&r, "key_name"),
                    "last_used_at": opt_str(&r, "last_used_at"),
                    "requests": r.get::<_, i64>("requests"),
                    "actual_cost": r.get::<_, f64>("actual_cost"),
                    "reference_cost": r.get::<_, f64>("reference_cost"),
                    "success": r.get::<_, i64>("success"),
                })
            })
            .collect();

        Ok(json!({
            "items": items,
            "totals": totals,
            "trend": trend,
            "models": models,
            "keys": keys,
            "page": page,
            "page_size": size,
            "total": total_req,
            "timezone": "Asia/Shanghai",
        }))
    }

    pub async fn admin_overview(&self, days: i64, live_slots: &[Value]) -> SubResult<Value> {
        let client = self.pool.get().await?;
        let window_days = days.clamp(1, 365);
        let since = iso_from_ms(now_ms() - window_days * DAY_MS);
        let plans = self.plans().await?;
        let subs = self.list_subscriptions(None, live_slots).await?;
        let active_subs = subs.iter().filter(|s| s.get("status").and_then(Value::as_str) == Some("active")).count();
        let summary_row = client
            .query_one(
                "SELECT COUNT(*)::bigint AS requests,COALESCE(SUM(actual_cost),0)::double precision AS actual_cost,COALESCE(SUM(total_cost),0)::double precision AS reference_cost FROM usage_logs WHERE created_at>=$1",
                &[&since],
            )
            .await?;
        Ok(json!({
            "days": window_days,
            "plans": plans.len(),
            "subscriptions": subs.len(),
            "active_subscriptions": active_subs,
            "slots": live_slots.len(),
            "requests": summary_row.get::<_, i64>("requests"),
            "actual_cost": summary_row.get::<_, f64>("actual_cost"),
            "reference_cost": summary_row.get::<_, f64>("reference_cost"),
        }))
    }

    /// Return slot VM IDs authorized for a given API key via its group subscription.
    /// Returns `Ok(None)` when the key does not belong to a subscription plan.
    pub async fn active_subscription_slots_for_key(&self, key_id: &str) -> SubResult<Option<Vec<String>>> {
        let client = self.pool.get().await?;
        let row = client
            .query_opt(
                "SELECT k.user_id,k.group_id FROM api_keys k JOIN custom_subscription_plans p ON p.group_id=k.group_id WHERE k.id=$1 AND k.deleted_at IS NULL",
                &[&key_id],
            )
            .await?;
        let Some(r) = row else {
            return Ok(None);
        };
        let user_id: Option<String> = r.try_get("user_id").ok().flatten();
        let group_id: i64 = r.get("group_id");
        let Some(uid) = user_id else {
            return Ok(Some(Vec::new()));
        };
        self.active_subscription_slots(&uid, group_id).await
    }

    /// Return slot VM IDs authorized for a given user + group subscription.
    pub async fn active_subscription_slots(&self, user_id: &str, group_id: i64) -> SubResult<Option<Vec<String>>> {
        let client = self.pool.get().await?;
        let plan = client
            .query_opt("SELECT 1 FROM custom_subscription_plans WHERE group_id=$1", &[&group_id])
            .await?;
        if plan.is_none() {
            return Ok(None);
        }
        let now = iso_from_ms(now_ms());
        let sub = client
            .query_opt(
                "SELECT 1 FROM custom_user_subscriptions WHERE user_id=$1 AND group_id=$2 AND status='active' AND starts_at<=$3 AND expires_at>$3",
                &[&user_id, &group_id, &now],
            )
            .await?;
        if sub.is_none() {
            return Ok(Some(Vec::new()));
        }
        let rows = client
            .query("SELECT vm_id FROM custom_subscription_slots WHERE group_id=$1", &[&group_id])
            .await?;
        Ok(Some(rows.into_iter().map(|r| r.get("vm_id")).collect()))
    }

    /// Release only reservations older than `max_age_ms` so active in-flight requests are untouched.
    pub async fn recover_stale_reservations(&self, max_age_ms: i64) -> SubResult<u64> {
        let client = self.pool.get().await?;
        let cutoff = iso_from_ms(now_ms() - max_age_ms);
        let rows = client
            .query(
                "DELETE FROM custom_subscription_reservations WHERE created_at<$1 RETURNING request_id,subscription_id,amount",
                &[&cutoff],
            )
            .await?;
        let count = rows.len() as u64;
        if count > 0 {
            let now = iso_from_ms(now_ms());
            for r in rows {
                let req_id: String = r.get("request_id");
                let sub_id: String = r.get("subscription_id");
                let amount: f64 = r.get("amount");
                let detail = json!({
                    "request_id": req_id,
                    "reserved": amount,
                    "reason": "stale_reservation_released",
                });
                let _ = client
                    .execute(
                        "INSERT INTO custom_subscription_events(subscription_id,group_id,actor_id,action,detail,created_at) VALUES($1,NULL,NULL,'interrupted_reservation_released',$2,$3)",
                        &[&sub_id, &detail.to_string(), &now],
                    )
                    .await;
            }
            tracing::info!(count, "cleared stale subscription reservations");
        }
        Ok(count)
    }

    /// Fetch API key ownership and group metadata for dataplane admission.
    pub async fn lookup_key_meta(&self, key_id: &str) -> SubResult<Option<KeyMeta>> {
        let client = self.pool.get().await?;
        let row = client
            .query_opt(
                "SELECT k.user_id,k.group_id,COALESCE(u.role,'user') AS role,COALESCE(u.concurrency,5)::bigint AS user_concurrency, \
                 (p.group_id IS NOT NULL) AS is_subscription \
                 FROM api_keys k \
                 LEFT JOIN users u ON u.id=k.user_id \
                 LEFT JOIN custom_subscription_plans p ON p.group_id=k.group_id \
                 WHERE k.id=$1 AND k.deleted_at IS NULL",
                &[&key_id],
            )
            .await?;
        Ok(row.map(|r| KeyMeta {
            user_id: r.try_get("user_id").ok().flatten(),
            group_id: r.try_get("group_id").ok().flatten().unwrap_or(1),
            role: r.try_get("role").unwrap_or_else(|_| "user".into()),
            user_concurrency: r.try_get("user_concurrency").unwrap_or(5),
            is_subscription: r.try_get("is_subscription").unwrap_or(false),
        }))
    }

    pub async fn image_permission_enabled(&self, user_id: &str) -> SubResult<bool> {
        let client = self.pool.get().await?;
        let row = client
            .query_opt(
                "SELECT enabled FROM custom_user_image_permissions WHERE user_id=$1",
                &[&user_id],
            )
            .await?;
        Ok(row.and_then(|r| r.try_get::<_, i32>("enabled").ok()).unwrap_or(0) == 1)
    }

    pub async fn save_image_permission(&self, user_id: &str, enabled: bool) -> SubResult<()> {
        let client = self.pool.get().await?;
        let v: i32 = if enabled { 1 } else { 0 };
        client
            .execute(
                "INSERT INTO custom_user_image_permissions(user_id,enabled) VALUES($1,$2) \
                 ON CONFLICT(user_id) DO UPDATE SET enabled=EXCLUDED.enabled",
                &[&user_id, &v],
            )
            .await?;
        Ok(())
    }

    pub async fn user_request_limits(&self, user_id: &str, role: &str, fallback_conc: i64) -> SubResult<(i64, i64)> {
        let client = self.pool.get().await?;
        let row = client
            .query_opt(
                "SELECT concurrency::bigint AS conc,rpm_limit::bigint AS rpm FROM custom_user_request_limits WHERE user_id=$1",
                &[&user_id],
            )
            .await?;
        Ok(match row {
            Some(r) => (r.get("conc"), r.get("rpm")),
            None => (if role == "admin" { 0 } else { fallback_conc }, 0),
        })
    }

    pub async fn save_user_request_limits(&self, user_id: &str, concurrency: i32, rpm_limit: i32) -> SubResult<()> {
        if !(0..=128).contains(&concurrency) {
            return Err(SubError::bad("用户总并发须为 0–128 的整数"));
        }
        if !(0..=1_000_000).contains(&rpm_limit) {
            return Err(SubError::bad("用户总 RPM 须为 0–1000000 的整数"));
        }
        let client = self.pool.get().await?;
        client
            .execute(
                "INSERT INTO custom_user_request_limits(user_id,concurrency,rpm_limit) VALUES($1,$2,$3) \
                 ON CONFLICT(user_id) DO UPDATE SET concurrency=EXCLUDED.concurrency,rpm_limit=EXCLUDED.rpm_limit",
                &[&user_id, &concurrency, &rpm_limit],
            )
            .await?;
        Ok(())
    }

    /// Enforce user RPM, group RPM, and per-user-in-group RPM via `custom_request_rpm_events`.
    pub async fn consume_rpm(
        &self,
        meta: &KeyMeta,
        request_id: &str,
        now_ms_val: i64,
    ) -> SubResult<()> {
        let mut client = self.pool.get().await?;
        let tx = client.transaction().await?;
        let user_rpm = if let Some(uid) = meta.user_id.as_deref() {
            let row = tx
                .query_opt(
                    "SELECT rpm_limit::bigint AS rpm FROM custom_user_request_limits WHERE user_id=$1",
                    &[&uid],
                )
                .await?;
            row.map(|r| r.get::<_, i64>("rpm")).unwrap_or(0)
        } else {
            0
        };
        let (group_rpm, sub_user_rpm) = if meta.is_subscription {
            let row = tx
                .query_opt(
                    "SELECT group_rpm_limit::bigint AS grpm,user_rpm_limit::bigint AS urpm FROM custom_subscription_plans WHERE group_id=$1",
                    &[&meta.group_id],
                )
                .await?;
            row.map(|r| (r.get::<_, i64>("grpm"), r.get::<_, i64>("urpm"))).unwrap_or((0, 0))
        } else {
            (0, 0)
        };
        if user_rpm <= 0 && group_rpm <= 0 && sub_user_rpm <= 0 {
            tx.commit().await?;
            return Ok(());
        }
        let cutoff = now_ms_val - 60_000;
        let _ = tx
            .execute("DELETE FROM custom_request_rpm_events WHERE started_at<=$1", &[&cutoff])
            .await?;
        if user_rpm > 0
            && let Some(uid) = meta.user_id.as_deref()
        {
            let cnt: i64 = tx
                .query_one(
                    "SELECT COUNT(*)::bigint AS n FROM custom_request_rpm_events WHERE user_id=$1",
                    &[&uid],
                )
                .await?
                .get("n");
            if cnt >= user_rpm {
                return Err(SubError::too_many(
                    "user_rpm_limit",
                    format!("用户总 RPM 已达上限（{user_rpm}/分钟）"),
                ));
            }
        }
        if group_rpm > 0 {
            let cnt: i64 = tx
                .query_one(
                    "SELECT COUNT(*)::bigint AS n FROM custom_request_rpm_events WHERE group_id=$1",
                    &[&meta.group_id],
                )
                .await?
                .get("n");
            if cnt >= group_rpm {
                return Err(SubError::too_many(
                    "group_rpm_limit",
                    format!("订阅分组总 RPM 已达上限（{group_rpm}/分钟）"),
                ));
            }
        }
        if sub_user_rpm > 0
            && let Some(uid) = meta.user_id.as_deref()
        {
            let cnt: i64 = tx
                .query_one(
                    "SELECT COUNT(*)::bigint AS n FROM custom_request_rpm_events WHERE user_id=$1 AND group_id=$2",
                    &[&uid, &meta.group_id],
                )
                .await?
                .get("n");
            if cnt >= sub_user_rpm {
                return Err(SubError::too_many(
                    "subscription_user_rpm_limit",
                    format!("订阅内每人 RPM 已达上限（{sub_user_rpm}/分钟）"),
                ));
            }
        }
        tx.execute(
            "INSERT INTO custom_request_rpm_events(request_id,user_id,group_id,started_at) VALUES($1,$2,$3,$4) ON CONFLICT(request_id) DO NOTHING",
            &[&request_id, &meta.user_id, &meta.group_id, &now_ms_val],
        )
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Atomically validate subscription entitlement/quota and insert a reservation row.
    pub async fn reserve_subscription(
        &self,
        meta: &KeyMeta,
        request_id: &str,
        requested_model: &str,
        estimated_base_cost_usd: f64,
    ) -> SubResult<SubscriptionReservation> {
        let uid = meta
            .user_id
            .as_deref()
            .ok_or_else(|| SubError::forbidden("subscription_inactive", "订阅密钥缺少所属用户"))?;
        let mut client = self.pool.get().await?;
        let tx = client.transaction().await?;
        let now_ms_val = now_ms();
        let now_iso = iso_from_ms(now_ms_val);

        let sub_row = tx
            .query_opt(
                "SELECT s.id,s.status,s.starts_at,s.expires_at,s.reset_at,s.daily_quota_reset_at, \
                 s.reset_ledger_rowid,s.daily_reset_ledger_rowid, \
                 g.status AS plan_status,g.deleted_at,g.rate_multiplier, \
                 p.daily_limit_usd,p.weekly_limit_usd,p.subscription_concurrency, \
                 p.weekly_reset_mode,p.weekly_window_start,p.weekly_window_end,p.resource_models \
                 FROM custom_user_subscriptions s \
                 JOIN groups g ON g.id=s.group_id \
                 JOIN custom_subscription_plans p ON p.group_id=g.id \
                 WHERE s.user_id=$1 AND s.group_id=$2 FOR UPDATE OF s",
                &[&uid, &meta.group_id],
            )
            .await?;
        let Some(r) = sub_row else {
            return Err(SubError::forbidden("subscription_inactive", "订阅不存在、已暂停或已到期"));
        };
        let sub_id: String = r.get("id");
        let status: String = r.get("status");
        let starts_at: String = r.get("starts_at");
        let expires_at: String = r.get("expires_at");
        let plan_status: String = r.get("plan_status");
        let deleted_at: Option<String> = r.try_get("deleted_at").ok().flatten();
        if deleted_at.is_some() || plan_status != "active" {
            return Err(SubError::forbidden("plan_disabled", "订阅方案已停用或已删除"));
        }
        if status != "active" || starts_at > now_iso || expires_at <= now_iso {
            return Err(SubError::forbidden("subscription_inactive", "订阅不存在、已暂停或已到期"));
        }

        let slot_rows = tx
            .query("SELECT vm_id FROM custom_subscription_slots WHERE group_id=$1", &[&meta.group_id])
            .await?;
        let vm_ids: Vec<String> = slot_rows.into_iter().map(|sr| sr.get("vm_id")).collect();
        let api_ready = tx
            .query_opt(
                "SELECT 1 FROM custom_subscription_api_endpoints b \
                 JOIN api_endpoints e ON e.id=b.endpoint_id \
                 JOIN api_endpoint_keys k ON k.endpoint_id=e.id \
                 WHERE b.group_id=$1 AND e.disabled=0 AND k.disabled=0 LIMIT 1",
                &[&meta.group_id],
            )
            .await?
            .is_some();
        if vm_ids.is_empty() && !api_ready {
            return Err(SubError::msg(
                axum::http::StatusCode::SERVICE_UNAVAILABLE,
                "subscription_no_slots",
                "订阅未绑定可用资源",
            ));
        }

        let models_raw: String = r.try_get("resource_models").unwrap_or_else(|_| "[]".into());
        let allowed_models: Vec<String> = serde_json::from_str(&models_raw).unwrap_or_default();
        if !allowed_models.is_empty()
            && !requested_model.is_empty()
            && !allowed_models.iter().any(|m| m == requested_model)
        {
            return Err(SubError::forbidden("subscription_model_forbidden", "此模型不在套餐授权范围内"));
        }

        let conc_limit: i32 = r.try_get("subscription_concurrency").unwrap_or(2);
        let pending_row = tx
            .query_one(
                "SELECT COUNT(*)::bigint AS n,COALESCE(SUM(amount),0)::double precision AS cost \
                 FROM custom_subscription_reservations WHERE subscription_id=$1 AND request_id!=$2",
                &[&sub_id, &request_id],
            )
            .await?;
        let pending_count: i64 = pending_row.get("n");
        let pending_cost: f64 = pending_row.get("cost");
        if conc_limit > 0 && pending_count >= conc_limit as i64 {
            return Err(SubError::too_many("subscription_concurrency", "订阅并发已满，请稍后重试"));
        }

        let reset_at: String = r.get("reset_at");
        let daily_reset_opt: Option<String> = r.try_get("daily_quota_reset_at").ok().flatten();
        let reset_rowid: i64 = r.try_get("reset_ledger_rowid").unwrap_or(0);
        let daily_rowid: i64 = r.try_get("daily_reset_ledger_rowid").unwrap_or(0);
        let weekly_mode: String = r.try_get("weekly_reset_mode").unwrap_or_else(|_| "independent".into());
        let w_start: Option<String> = r.try_get("weekly_window_start").ok().flatten();
        let w_end: Option<String> = r.try_get("weekly_window_end").ok().flatten();
        let daily_limit: f64 = r.try_get("daily_limit_usd").unwrap_or(0.0);
        let weekly_limit: f64 = r.try_get("weekly_limit_usd").unwrap_or(0.0);
        let rate_multiplier: f64 = r.try_get("rate_multiplier").unwrap_or(1.0);

        let prog = compute_window_progress(
            &reset_at,
            daily_reset_opt.as_deref(),
            &weekly_mode,
            w_start.as_deref(),
            w_end.as_deref(),
            now_ms_val,
        );
        if weekly_limit > 0.0 && prog.weekly_sync_status == "waiting" {
            return Err(SubError::msg(
                axum::http::StatusCode::SERVICE_UNAVAILABLE,
                "subscription_window_pending",
                "订阅正在等待官方周窗口同步，请管理员在槽位页查询限额",
            ));
        }

        let daily_floor = reset_rowid.max(daily_rowid);
        let daily_used: f64 = tx
            .query_one(
                "SELECT COALESCE(SUM(amount),0)::double precision AS n FROM custom_subscription_ledger WHERE subscription_id=$1 AND created_at>=$2 AND sequence>$3",
                &[&sub_id, &prog.day_start_iso, &daily_floor],
            )
            .await?
            .get("n");
        let weekly_used: f64 = tx
            .query_one(
                "SELECT COALESCE(SUM(amount),0)::double precision AS n FROM custom_subscription_ledger WHERE subscription_id=$1 AND created_at>=$2 AND sequence>$3",
                &[&sub_id, &prog.week_start_iso, &reset_rowid],
            )
            .await?
            .get("n");

        let est_amount = (estimated_base_cost_usd.max(0.0)) * rate_multiplier;
        if daily_limit > 0.0 && daily_used + pending_cost + est_amount > daily_limit {
            let remaining = (daily_limit - daily_used).max(0.0);
            return Err(SubError::too_many(
                "subscription_quota",
                format!(
                    "订阅日剩余额度不足：剩余 ${remaining:.4}，进行中预留 ${pending_cost:.4}，本次预估 ${est_amount:.4}"
                ),
            ));
        }
        if weekly_limit > 0.0 && weekly_used + pending_cost + est_amount > weekly_limit {
            let remaining = (weekly_limit - weekly_used).max(0.0);
            return Err(SubError::too_many(
                "subscription_quota",
                format!(
                    "订阅周剩余额度不足：剩余 ${remaining:.4}，进行中预留 ${pending_cost:.4}，本次预估 ${est_amount:.4}"
                ),
            ));
        }

        tx.execute(
            "INSERT INTO custom_subscription_reservations(request_id,subscription_id,amount,created_at) VALUES($1,$2,$3,$4) \
             ON CONFLICT(request_id) DO UPDATE SET amount=EXCLUDED.amount",
            &[&request_id, &sub_id, &est_amount, &now_iso],
        )
        .await?;
        tx.commit().await?;

        Ok(SubscriptionReservation {
            subscription_id: sub_id,
            rate_multiplier,
            vm_ids,
        })
    }

    /// Settle a completed subscription request into `custom_subscription_ledger` and clear its reservation.
    pub async fn settle_subscription(
        &self,
        request_id: &str,
        subscription_id: &str,
        amount: f64,
    ) -> SubResult<()> {
        let mut client = self.pool.get().await?;
        let tx = client.transaction().await?;
        let _ = tx
            .query_opt(
                "SELECT id FROM custom_user_subscriptions WHERE id=$1 FOR UPDATE",
                &[&subscription_id],
            )
            .await?;
        let now = iso_from_ms(now_ms());
        let final_amount = if amount.is_finite() && amount > 0.0 {
            amount
        } else {
            0.0
        };
        tx.execute(
            "INSERT INTO custom_subscription_ledger(request_id,subscription_id,amount,created_at) VALUES($1,$2,$3,$4) \
             ON CONFLICT(request_id) DO NOTHING",
            &[&request_id, &subscription_id, &final_amount, &now],
        )
        .await?;
        tx.execute(
            "DELETE FROM custom_subscription_reservations WHERE request_id=$1 AND subscription_id=$2",
            &[&request_id, &subscription_id],
        )
        .await?;
        let _ = tx
            .execute(
                "UPDATE usage_logs SET subscription_id=$2 WHERE request_id=$1 AND subscription_id IS NULL",
                &[&request_id, &subscription_id],
            )
            .await;
        tx.commit().await?;
        Ok(())
    }

    /// Release an unsettled reservation when a request fails or disconnects without logging usage.
    pub async fn release_subscription(&self, request_id: &str, subscription_id: &str) -> SubResult<()> {
        let client = self.pool.get().await?;
        client
            .execute(
                "DELETE FROM custom_subscription_reservations WHERE request_id=$1 AND subscription_id=$2",
                &[&request_id, &subscription_id],
            )
            .await?;
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct KeyMeta {
    pub user_id: Option<String>,
    pub group_id: i64,
    pub role: String,
    pub user_concurrency: i64,
    pub is_subscription: bool,
}

#[derive(Debug, Clone)]
pub struct SubscriptionReservation {
    pub subscription_id: String,
    pub rate_multiplier: f64,
    pub vm_ids: Vec<String>,
}
