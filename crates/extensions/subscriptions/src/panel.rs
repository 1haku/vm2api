use crate::{
    captcha::LoginProtection,
    error::SubError,
    repo::SubscriptionsRepo,
    scope::SubscriptionsScope,
};
use axum::{
    Extension, Json,
    body::Body,
    extract::{Path, Query, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{MethodRouter, delete, get, patch, post},
};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc, time::Duration};
use vm2_jobs::{JobOutcome, JobRunner, JobSpec, job};
use vm2_panel::{
    acl::{AclDecision, PanelRole},
    auth::AuthContext,
    ext::{PanelExtension, RoleSpec, SlotHost},
    handlers::RequestMeta,
    routes::spec::Method,
    state::PanelState,
};

#[derive(Clone)]
pub struct SubscriptionsExtension {
    repo: SubscriptionsRepo,
    scope: SubscriptionsScope,
    captcha: LoginProtection,
    host: Arc<dyn SlotHost>,
}

const SUB_VIEWS: &[&str] = &["subscriptions", "usage-records"];

impl SubscriptionsExtension {
    pub fn new(host: Arc<dyn SlotHost>) -> Self {
        let pool = host.store().db().pool(vm2_store::PoolRole::Write).clone();
        let repo = SubscriptionsRepo::new(pool);
        let scope = SubscriptionsScope::new(repo.clone());
        let captcha = LoginProtection::from_env();
        Self {
            repo,
            scope,
            captcha,
            host,
        }
    }

    pub fn scope(&self) -> SubscriptionsScope {
        self.scope.clone()
    }

    pub fn repo(&self) -> SubscriptionsRepo {
        self.repo.clone()
    }

    pub fn captcha(&self) -> LoginProtection {
        self.captcha.clone()
    }

    fn ext_from_state(state: &PanelState) -> Result<Self, SubError> {
        let _ = state;
        // Resolved via axum Extension injected in routes()!
        Err(SubError::internal("subscription extension context missing"))
    }
}

fn is_admin(auth: &AuthContext) -> bool {
    auth.identity().role == PanelRole::Admin
}

fn require_admin(auth: &AuthContext) -> Result<(), SubError> {
    if is_admin(auth) {
        Ok(())
    } else {
        Err(SubError::forbidden("forbidden", "仅管理员可执行此操作"))
    }
}

fn ok(data: Value) -> Response {
    (StatusCode::OK, Json(json!({ "ok": true, "data": data }))).into_response()
}

fn resp(r: Result<Value, SubError>) -> Response {
    match r {
        Ok(v) => ok(v),
        Err(e) => e.into_response(),
    }
}

async fn login_config_handler(Extension(ext): Extension<SubscriptionsExtension>) -> Response {
    ok(ext.captcha.public_config())
}

async fn login_challenge_handler(
    Extension(ext): Extension<SubscriptionsExtension>,
    Extension(meta): Extension<RequestMeta>,
    Json(body): Json<Value>,
) -> Response {
    ext.captcha.challenge(meta.remote_addr.as_deref(), &body).await
}

async fn json_keepalive_diag() -> Response {
    ok(json!({ "supported": true, "runtime": "rust" }))
}

async fn list_plans_handler(
    Extension(ext): Extension<SubscriptionsExtension>,
    Extension(auth): Extension<AuthContext>,
) -> Response {
    let admin = is_admin(&auth);
    let result = async {
        let plans = ext.repo.plans().await?;
        if admin {
            return Ok(json!({ "items": plans }));
        }
        let own = ext.repo.list_subscriptions(auth.user_id.as_deref().or(Some("__no_user__")), &[]).await?;
        let active_ids: std::collections::HashSet<i64> = own
            .into_iter()
            .filter(|s| {
                s.get("status").and_then(Value::as_str) == Some("active")
                    && s.get("plan_status").and_then(Value::as_str) == Some("active")
            })
            .filter_map(|s| s.get("group_id").and_then(Value::as_i64))
            .collect();
        let filtered: Vec<Value> = plans
            .into_iter()
            .filter(|p| p.get("id").and_then(Value::as_i64).map(|id| active_ids.contains(&id)).unwrap_or(false))
            .map(|p| {
                json!({
                    "id": p.get("id"),
                    "name": p.get("name"),
                    "platform": p.get("platform"),
                    "description": p.get("description"),
                })
            })
            .collect();
        Ok(json!({ "items": filtered }))
    }
    .await;
    resp(result)
}

async fn list_plan_resources_handler(
    Extension(ext): Extension<SubscriptionsExtension>,
    Extension(auth): Extension<AuthContext>,
) -> Response {
    resp(async {
        require_admin(&auth)?;
        ext.repo.api_resources_catalog().await
    }.await)
}

async fn create_plan_handler(
    Extension(ext): Extension<SubscriptionsExtension>,
    Extension(auth): Extension<AuthContext>,
    Json(body): Json<Value>,
) -> Response {
    resp(async {
        require_admin(&auth)?;
        let actor = auth.user_id.as_deref().unwrap_or("master");
        let saved = ext.repo.save_plan(&body, actor, None).await?;
        ext.scope.invalidate_all();
        Ok(saved)
    }.await)
}

async fn update_plan_handler(
    Extension(ext): Extension<SubscriptionsExtension>,
    Extension(auth): Extension<AuthContext>,
    Path(id): Path<i64>,
    Json(body): Json<Value>,
) -> Response {
    resp(async {
        require_admin(&auth)?;
        let actor = auth.user_id.as_deref().unwrap_or("master");
        let saved = ext.repo.save_plan(&body, actor, Some(id)).await?;
        ext.scope.invalidate_all();
        Ok(saved)
    }.await)
}

async fn delete_plan_handler(
    Extension(ext): Extension<SubscriptionsExtension>,
    Extension(auth): Extension<AuthContext>,
    Path(id): Path<i64>,
) -> Response {
    resp(async {
        require_admin(&auth)?;
        let actor = auth.user_id.as_deref().unwrap_or("master");
        let out = ext.repo.delete_plan(id, actor).await?;
        ext.scope.invalidate_all();
        Ok(out)
    }.await)
}

async fn list_subs_handler(
    Extension(ext): Extension<SubscriptionsExtension>,
    Extension(auth): Extension<AuthContext>,
) -> Response {
    resp(async {
        let uid = if is_admin(&auth) {
            None
        } else {
            Some(auth.user_id.as_deref().unwrap_or("__no_user__"))
        };
        let nodes = ext.host.live_nodes();
        let items = ext.repo.list_subscriptions(uid, &nodes).await?;
        Ok(json!({ "items": items }))
    }.await)
}

async fn assign_subs_handler(
    Extension(ext): Extension<SubscriptionsExtension>,
    Extension(auth): Extension<AuthContext>,
    Json(body): Json<Value>,
) -> Response {
    resp(async {
        require_admin(&auth)?;
        let actor = auth.user_id.as_deref().unwrap_or("master");
        let ids = ext.repo.assign(&body, actor).await?;
        ext.scope.invalidate_all();
        Ok(json!({ "ids": ids }))
    }.await)
}

async fn update_sub_handler(
    Extension(ext): Extension<SubscriptionsExtension>,
    Extension(auth): Extension<AuthContext>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    resp(async {
        require_admin(&auth)?;
        let actor = auth.user_id.as_deref().unwrap_or("master");
        let out = ext.repo.update_subscription(&id, &body, actor).await?;
        ext.scope.invalidate_all();
        Ok(out)
    }.await)
}

async fn batch_subs_handler(
    Extension(ext): Extension<SubscriptionsExtension>,
    Extension(auth): Extension<AuthContext>,
    Json(body): Json<Value>,
) -> Response {
    resp(async {
        require_admin(&auth)?;
        let actor = auth.user_id.as_deref().unwrap_or("master");
        let out = ext.repo.batch(&body, actor).await?;
        ext.scope.invalidate_all();
        Ok(out)
    }.await)
}

async fn provision_handler(
    Extension(ext): Extension<SubscriptionsExtension>,
    Extension(auth): Extension<AuthContext>,
    Json(body): Json<Value>,
) -> Response {
    resp(async {
        require_admin(&auth)?;
        let actor = auth.user_id.as_deref().unwrap_or("master");
        let plan_input = body.get("plan").ok_or_else(|| SubError::bad("缺少方案配置"))?;
        let created = ext.repo.save_plan(plan_input, actor, None).await?;
        let gid = created.get("id").and_then(Value::as_i64).ok_or_else(|| SubError::internal("方案 ID 缺失"))?;
        let assign_body = json!({
            "group_id": gid,
            "user_ids": body.get("user_ids").cloned().unwrap_or_else(|| json!([])),
            "validity_days": body.get("validity_days"),
        });
        let ids = ext.repo.assign(&assign_body, actor).await?;
        ext.scope.invalidate_all();
        Ok(json!({ "plan": created, "ids": ids }))
    }.await)
}

async fn events_handler(
    Extension(ext): Extension<SubscriptionsExtension>,
    Extension(auth): Extension<AuthContext>,
) -> Response {
    resp(async {
        require_admin(&auth)?;
        ext.repo.events().await
    }.await)
}

async fn admin_overview_handler(
    Extension(ext): Extension<SubscriptionsExtension>,
    Extension(auth): Extension<AuthContext>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    resp(async {
        require_admin(&auth)?;
        let days = params.get("days").and_then(|s| s.parse::<i64>().ok()).unwrap_or(1);
        let nodes = ext.host.live_nodes();
        ext.repo.admin_overview(days, &nodes).await
    }.await)
}

async fn usage_records_handler(
    Extension(ext): Extension<SubscriptionsExtension>,
    Extension(auth): Extension<AuthContext>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    resp(ext.repo.usage_records(&params, auth.user_id.as_deref(), is_admin(&auth)).await)
}

#[async_trait::async_trait]
impl PanelExtension for SubscriptionsExtension {
    fn register_jobs(&self, jobs: &Arc<JobRunner>) {
        let repo = self.repo.clone();
        jobs.register(
            JobSpec::leader("subscriptions-recover-reservations", Duration::from_secs(300)),
            job(move |_| {
                let repo = repo.clone();
                async move {
                    let _ = repo.recover_reservations().await;
                    Ok(JobOutcome::Done)
                }
            }),
        );
    }

    fn roles(&self) -> &'static [RoleSpec] {
        &[]
    }

    fn owns_path(&self, path: &str) -> bool {
        path == "/api/panel/login"
            || path == "/api/panel/login-config"
            || path == "/api/panel/login/challenge"
            || path == "/api/panel/diagnostics/json-keepalive"
            || path == "/api/panel/usage-records"
            || path.starts_with("/api/panel/subscriptions")
            || path.starts_with("/api/panel/subscription-plans")
    }

    fn authorize(&self, method: &str, path: &str, role: PanelRole) -> Option<AclDecision> {
        if matches!(
            path,
            "/api/panel/login" | "/api/panel/login-config" | "/api/panel/login/challenge"
        ) {
            return Some(AclDecision::allow(role));
        }
        if role == PanelRole::Admin {
            return None;
        }
        if method == "GET"
            && matches!(
                path,
                "/api/panel/subscriptions"
                    | "/api/panel/subscription-plans"
                    | "/api/panel/usage-records"
            )
        {
            return Some(AclDecision::allow(role));
        }
        if path.starts_with("/api/panel/subscriptions")
            || path.starts_with("/api/panel/subscription-plans")
            || path == "/api/panel/diagnostics/json-keepalive"
        {
            return Some(AclDecision::deny(role, "仅管理员可执行此操作"));
        }
        let _ = SUB_VIEWS;
        None
    }

    async fn pre_admit(
        &self,
        _state: &PanelState,
        meta: &RequestMeta,
        request: &mut Request,
    ) -> Option<Response> {
        if meta.method == "POST" && meta.path == "/api/panel/login" {
            let body_bytes = match axum::body::to_bytes(std::mem::replace(request.body_mut(), Body::empty()), 64 * 1024).await {
                Ok(b) => b,
                Err(_) => return Some(SubError::bad("请求体无效或过大").into_response()),
            };
            let parsed: Value = serde_json::from_slice(&body_bytes).unwrap_or(Value::Null);
            if let Some(resp) = self.captcha.check_login(meta.remote_addr.as_deref(), &parsed) {
                return Some(resp);
            }
            *request.body_mut() = Body::from(body_bytes);
            return None;
        }
        None
    }

    fn routes(&self) -> Vec<(Method, &'static str, MethodRouter<PanelState>)> {
        let ext = self.clone();
        let wrap = |r: MethodRouter<PanelState>| r.layer(Extension(ext.clone()));
        let _ = std::mem::size_of::<State<PanelState>>();
        vec![
            (Method::Get, "/api/panel/login-config", wrap(get(login_config_handler))),
            (Method::Post, "/api/panel/login/challenge", wrap(post(login_challenge_handler))),
            (Method::Post, "/api/panel/diagnostics/json-keepalive", wrap(post(json_keepalive_diag))),
            (Method::Get, "/api/panel/subscription-plans/resources", wrap(get(list_plan_resources_handler))),
            (Method::Get, "/api/panel/subscription-plans", wrap(get(list_plans_handler))),
            (Method::Post, "/api/panel/subscription-plans", wrap(post(create_plan_handler))),
            (Method::Patch, "/api/panel/subscription-plans/:id", wrap(patch(update_plan_handler))),
            (Method::Delete, "/api/panel/subscription-plans/:id", wrap(delete(delete_plan_handler))),
            (Method::Get, "/api/panel/subscriptions/admin-overview", wrap(get(admin_overview_handler))),
            (Method::Get, "/api/panel/subscriptions/events", wrap(get(events_handler))),
            (Method::Post, "/api/panel/subscriptions/batch", wrap(post(batch_subs_handler))),
            (Method::Post, "/api/panel/subscriptions/provision", wrap(post(provision_handler))),
            (Method::Get, "/api/panel/subscriptions", wrap(get(list_subs_handler))),
            (Method::Post, "/api/panel/subscriptions", wrap(post(assign_subs_handler))),
            (Method::Patch, "/api/panel/subscriptions/:id", wrap(patch(update_sub_handler))),
            (Method::Get, "/api/panel/usage-records", wrap(get(usage_records_handler))),
        ]
    }
}
