-- Preserve legacy SQLite columns as well as the current plan and usage fields.

ALTER TABLE groups
  ADD COLUMN subscription_enabled integer NOT NULL DEFAULT 0,
  ADD COLUMN daily_limit_usd double precision NOT NULL DEFAULT 0,
  ADD COLUMN weekly_limit_usd double precision NOT NULL DEFAULT 0,
  ADD COLUMN default_validity_days integer NOT NULL DEFAULT 30,
  ADD COLUMN subscription_concurrency integer NOT NULL DEFAULT 2;

ALTER TABLE usage_logs
  ADD COLUMN subscription_id text,
  ADD COLUMN custom_request_body_metrics text,
  ADD COLUMN custom_resource_kind text,
  ADD COLUMN custom_resource_name text;

CREATE TABLE custom_schema_migrations (
  version text PRIMARY KEY,
  name text NOT NULL,
  checksum text NOT NULL,
  applied_at text NOT NULL
);

CREATE TABLE custom_subscription_plans (
  group_id BIGINT PRIMARY KEY REFERENCES groups(id),
  daily_limit_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  weekly_limit_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  default_validity_days INTEGER NOT NULL DEFAULT 30,
  subscription_concurrency INTEGER NOT NULL DEFAULT 2
,
  group_rpm_limit INTEGER NOT NULL DEFAULT 0 CHECK (group_rpm_limit BETWEEN 0 AND 1000000),
  user_rpm_limit INTEGER NOT NULL DEFAULT 0 CHECK (user_rpm_limit BETWEEN 0 AND 1000000),
  weekly_reset_mode TEXT NOT NULL DEFAULT 'independent' CHECK (weekly_reset_mode IN ('independent','slot')),
  weekly_reset_vm_id TEXT,
  weekly_window_start TEXT,
  weekly_window_end TEXT,
  weekly_source_account TEXT,
  resource_preference TEXT NOT NULL DEFAULT 'slots_first',
  api_fallback INTEGER NOT NULL DEFAULT 0,
  resource_models TEXT NOT NULL DEFAULT '[]');

CREATE TABLE custom_subscription_slots (
  group_id BIGINT NOT NULL REFERENCES groups(id),
  vm_id TEXT NOT NULL,
  PRIMARY KEY (group_id, vm_id)
);

CREATE TABLE custom_user_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  group_id BIGINT NOT NULL REFERENCES groups(id),
  status TEXT NOT NULL DEFAULT 'active',
  starts_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  reset_at TEXT NOT NULL,
  assigned_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  reset_ledger_rowid BIGINT NOT NULL DEFAULT 0,
  daily_quota_reset_at TEXT,
  daily_reset_ledger_rowid BIGINT NOT NULL DEFAULT 0,
  UNIQUE(user_id, group_id)
);

CREATE TABLE custom_subscription_events (
  id BIGSERIAL PRIMARY KEY,
  subscription_id TEXT,
  group_id BIGINT,
  actor_id TEXT,
  action TEXT NOT NULL,
  detail TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE custom_subscription_reservations (
  request_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES custom_user_subscriptions(id),
  amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE custom_subscription_ledger (
  sequence BIGSERIAL PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  subscription_id TEXT NOT NULL,
  amount DOUBLE PRECISION NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE custom_response_owners (
  response_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  group_id BIGINT NOT NULL,
  vm_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE custom_user_request_limits (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  concurrency INTEGER NOT NULL DEFAULT 5 CHECK (concurrency BETWEEN 0 AND 128),
  rpm_limit INTEGER NOT NULL DEFAULT 0 CHECK (rpm_limit BETWEEN 0 AND 1000000)
);

CREATE TABLE custom_request_rpm_events (
  request_id TEXT PRIMARY KEY,
  user_id TEXT,
  group_id BIGINT,
  started_at BIGINT NOT NULL
);

CREATE TABLE custom_user_image_permissions (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1))
);

CREATE TABLE custom_weekly_quota_notify (
  key TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE TABLE custom_subscription_api_endpoints (
  group_id BIGINT NOT NULL REFERENCES custom_subscription_plans(group_id) ON DELETE CASCADE,
  endpoint_id TEXT NOT NULL REFERENCES api_endpoints(id) ON DELETE CASCADE,
  priority INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, endpoint_id)
);

CREATE INDEX custom_weekly_quota_notify_expiry ON custom_weekly_quota_notify(expires_at);

CREATE INDEX idx_custom_ledger_sub ON custom_subscription_ledger(subscription_id,created_at);

CREATE INDEX idx_custom_reservations_sub ON custom_subscription_reservations(subscription_id);

CREATE INDEX idx_custom_rpm_group_time ON custom_request_rpm_events(group_id,started_at);

CREATE INDEX idx_custom_rpm_time ON custom_request_rpm_events(started_at);

CREATE INDEX idx_custom_rpm_user_group_time ON custom_request_rpm_events(user_id,group_id,started_at);

CREATE INDEX idx_custom_rpm_user_time ON custom_request_rpm_events(user_id,started_at);

CREATE INDEX idx_custom_subscription_slots_vm ON custom_subscription_slots(vm_id);

CREATE INDEX idx_custom_subscriptions_user ON custom_user_subscriptions(user_id,status,expires_at);

CREATE INDEX idx_custom_usage_subscription_created ON usage_logs(subscription_id,created_at);
