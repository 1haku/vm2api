use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use hmac::{Hmac, Mac};
use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tokio::io::AsyncReadExt;

type HmacSha256 = Hmac<Sha256>;

const LIFETIME: Duration = Duration::from_secs(120);
const RISK_WINDOW: Duration = Duration::from_secs(15 * 60);
const MIN_WINDOW: Duration = Duration::from_secs(60);
const MAX_NUMBER: u64 = 80_000;
const CAPTCHA_BIN: &str = "/usr/local/bin/vm2api-login-captcha";

struct Counter {
    until: Instant,
    count: u64,
}

enum Stage {
    Pow {
        salt: String,
        challenge: String,
        maxnumber: u64,
    },
    Image {
        angle: i64,
    },
    Login {
        stepped_up: bool,
    },
}

struct Pending {
    binding: String,
    until: Instant,
    stage: Stage,
}

struct State {
    counters: HashMap<String, Counter>,
    pending: HashMap<String, Pending>,
    sweep_at: Instant,
    generating: usize,
}

#[derive(Clone)]
pub struct LoginProtection {
    pub enabled: bool,
    secret: [u8; 32],
    state: Arc<Mutex<State>>,
}

fn sha256_hex(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    hex::encode(h.finalize())
}

fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    let _ = getrandom::getrandom(&mut buf);
    hex::encode(buf)
}

fn rand_u64(upper_inclusive: u64) -> u64 {
    let mut buf = [0u8; 8];
    let _ = getrandom::getrandom(&mut buf);
    u64::from_le_bytes(buf) % (upper_inclusive + 1)
}

fn ok_json(data: Value) -> Response {
    (StatusCode::OK, Json(json!({ "ok": true, "data": data }))).into_response()
}

fn fail_json(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(json!({ "ok": false, "error": { "code": code, "message": message } })),
    )
        .into_response()
}

fn invalid_resp() -> Response {
    fail_json(StatusCode::FORBIDDEN, "captcha_invalid", "验证失败或已过期，请重试")
}

fn limited_resp() -> Response {
    fail_json(
        StatusCode::TOO_MANY_REQUESTS,
        "login_rate_limited",
        "尝试过于频繁，请稍后重试",
    )
}

impl LoginProtection {
    pub fn from_env() -> Self {
        let raw = std::env::var("PANEL_LOGIN_CAPTCHA_ENABLED")
            .ok()
            .or_else(|| std::env::var("TURNSTILE_ENABLED").ok())
            .unwrap_or_default();
        let enabled = matches!(raw.trim(), "1" | "true");
        let mut secret = [0u8; 32];
        let _ = getrandom::getrandom(&mut secret);
        Self {
            enabled,
            secret,
            state: Arc::new(Mutex::new(State {
                counters: HashMap::new(),
                pending: HashMap::new(),
                sweep_at: Instant::now() + Duration::from_secs(30),
                generating: 0,
            })),
        }
    }

    pub fn public_config(&self) -> Value {
        json!({ "enabled": self.enabled, "provider": "altcha" })
    }

    fn sweep_locked(st: &mut State, now: Instant) {
        if now < st.sweep_at {
            return;
        }
        st.sweep_at = now + Duration::from_secs(30);
        st.counters.retain(|_, v| v.until > now);
        st.pending.retain(|_, v| v.until > now);
    }

    fn bump(st: &mut State, key: &str, window: Duration, now: Instant) -> u64 {
        if let Some(c) = st.counters.get_mut(key) {
            if c.until > now {
                c.count += 1;
                return c.count;
            }
        } else if st.counters.len() >= 10_000 {
            return u64::MAX;
        }
        st.counters.insert(
            key.to_string(),
            Counter {
                until: now + window,
                count: 1,
            },
        );
        1
    }

    fn is_risky(st: &State, account: &str, peer: &str, now: Instant) -> bool {
        let high = |key: &str, limit: u64| {
            st.counters
                .get(key)
                .map(|c| c.until > now && c.count >= limit)
                .unwrap_or(false)
        };
        high(&format!("fail-account:{account}"), 3) || high(&format!("fail-peer:{peer}"), 15)
    }

    fn identity(peer: Option<&str>, body: &Value) -> (String, String, String) {
        let user = body
            .get("username")
            .or_else(|| body.get("user"))
            .or_else(|| body.get("u"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_lowercase();
        let account = sha256_hex(&user);
        let peer_s = peer.unwrap_or("unknown").to_string();
        let binding = format!("{account}:{peer_s}");
        (account, peer_s, binding)
    }

    pub fn record_failure(&self, peer: Option<&str>, body: &Value) {
        if !self.enabled {
            return;
        }
        let now = Instant::now();
        let (account, peer_s, _) = Self::identity(peer, body);
        let mut st = self.state.lock();
        Self::bump(&mut st, &format!("fail-account:{account}"), RISK_WINDOW, now);
        Self::bump(&mut st, &format!("fail-peer:{peer_s}"), RISK_WINDOW, now);
    }

    pub fn password_accepted(&self, peer: Option<&str>, body: &Value) {
        if !self.enabled {
            return;
        }
        let (account, _, _) = Self::identity(peer, body);
        self.state
            .lock()
            .counters
            .remove(&format!("fail-account:{account}"));
    }

    pub fn check_login(&self, peer: Option<&str>, body: &Value) -> Option<Response> {
        let now = Instant::now();
        let (account, peer_s, binding) = Self::identity(peer, body);
        let mut st = self.state.lock();
        Self::sweep_locked(&mut st, now);
        if Self::bump(&mut st, "login-global", MIN_WINDOW, now) > 300
            || Self::bump(&mut st, &format!("login-peer:{peer_s}"), MIN_WINDOW, now) > 60
            || Self::bump(&mut st, &format!("login-account:{account}"), RISK_WINDOW, now) > 10
        {
            return Some(limited_resp());
        }
        if !self.enabled {
            return None;
        }
        let token = body
            .get("captchaToken")
            .and_then(Value::as_str)
            .unwrap_or("");
        let entry = st.pending.remove(token);
        let Some(p) = entry else {
            return Some(invalid_resp());
        };
        if p.until <= now || p.binding != binding {
            return Some(invalid_resp());
        }
        match p.stage {
            Stage::Login { stepped_up } => {
                if stepped_up || !Self::is_risky(&st, &account, &peer_s, now) {
                    None
                } else {
                    Some(invalid_resp())
                }
            }
            _ => Some(invalid_resp()),
        }
    }

    pub async fn challenge(&self, peer: Option<&str>, body: &Value) -> Response {
        if !self.enabled {
            return ok_json(json!({ "enabled": false }));
        }
        let username = body.get("username").and_then(Value::as_str).unwrap_or("");
        if username.trim().is_empty() || username.len() > 256 {
            return fail_json(StatusCode::BAD_REQUEST, "invalid_username", "请先输入用户名");
        }
        let now = Instant::now();
        let (account, peer_s, binding) = Self::identity(peer, body);
        let step = body.get("step").and_then(Value::as_str).unwrap_or("");

        {
            let mut st = self.state.lock();
            Self::sweep_locked(&mut st, now);
            if Self::bump(&mut st, "challenge-global", MIN_WINDOW, now) > 900
                || Self::bump(&mut st, &format!("challenge-peer:{peer_s}"), MIN_WINDOW, now) > 180
                || st.pending.len() >= 5000
            {
                return limited_resp();
            }
            if step == "start" {
                let salt = rand_hex(16);
                let answer = rand_u64(MAX_NUMBER);
                let challenge = sha256_hex(&format!("{salt}{answer}"));
                let mut mac = HmacSha256::new_from_slice(&self.secret).expect("hmac key");
                mac.update(challenge.as_bytes());
                let signature = hex::encode(mac.finalize().into_bytes());
                let id = rand_hex(16);
                st.pending.insert(
                    id.clone(),
                    Pending {
                        binding,
                        until: now + LIFETIME,
                        stage: Stage::Pow {
                            salt: salt.clone(),
                            challenge: challenge.clone(),
                            maxnumber: MAX_NUMBER,
                        },
                    },
                );
                return ok_json(json!({
                    "id": id,
                    "algorithm": "SHA-256",
                    "salt": salt,
                    "challenge": challenge,
                    "signature": signature,
                    "maxnumber": MAX_NUMBER,
                }));
            }
            if step == "image" {
                let id = body.get("id").and_then(Value::as_str).unwrap_or("");
                let angle = body.get("angle").and_then(Value::as_i64);
                let Some(p) = st.pending.remove(id) else {
                    return invalid_resp();
                };
                let Some(angle) = angle.filter(|a| (0..=360).contains(a)) else {
                    return invalid_resp();
                };
                if p.until <= now || p.binding != binding {
                    return invalid_resp();
                }
                let Stage::Image { angle: expected } = p.stage else {
                    return invalid_resp();
                };
                let diff = (angle - expected).abs();
                if diff.min(360 - diff) > 4 {
                    return invalid_resp();
                }
                let token = rand_hex(16);
                st.pending.insert(
                    token.clone(),
                    Pending {
                        binding,
                        until: now + LIFETIME,
                        stage: Stage::Login { stepped_up: true },
                    },
                );
                return ok_json(json!({ "token": token }));
            }
            if step == "pow" {
                let id = body.get("id").and_then(Value::as_str).unwrap_or("");
                let number = body.get("number").and_then(Value::as_u64);
                let Some(p) = st.pending.remove(id) else {
                    return invalid_resp();
                };
                if p.until <= now || p.binding != binding {
                    return invalid_resp();
                }
                let Stage::Pow {
                    salt,
                    challenge,
                    maxnumber,
                } = p.stage
                else {
                    return invalid_resp();
                };
                let Some(number) = number.filter(|n| *n <= maxnumber) else {
                    return invalid_resp();
                };
                let computed = sha256_hex(&format!("{salt}{number}"));
                if computed.as_bytes().ct_eq(challenge.as_bytes()).unwrap_u8() != 1 {
                    return invalid_resp();
                }
                if !Self::is_risky(&st, &account, &peer_s, now) {
                    let token = rand_hex(16);
                    st.pending.insert(
                        token.clone(),
                        Pending {
                            binding,
                            until: now + LIFETIME,
                            stage: Stage::Login { stepped_up: false },
                        },
                    );
                    return ok_json(json!({ "token": token }));
                }
                if st.generating >= 2
                    || Self::bump(&mut st, &format!("image:{account}"), RISK_WINDOW, now) > 8
                {
                    return limited_resp();
                }
                st.generating += 1;
            } else {
                return invalid_resp();
            }
        }

        let image = generate_rotate_image().await;
        let mut st = self.state.lock();
        st.generating = st.generating.saturating_sub(1);
        match image {
            Ok((angle, master, thumb)) => {
                let id = rand_hex(16);
                st.pending.insert(
                    id.clone(),
                    Pending {
                        binding,
                        until: Instant::now() + LIFETIME,
                        stage: Stage::Image { angle },
                    },
                );
                ok_json(json!({ "id": id, "master": master, "thumb": thumb }))
            }
            Err(_) => fail_json(
                StatusCode::SERVICE_UNAVAILABLE,
                "captcha_unavailable",
                "图形验证暂不可用，请稍后重试",
            ),
        }
    }
}

async fn generate_rotate_image() -> Result<(i64, String, String), ()> {
    let mut child = tokio::process::Command::new(CAPTCHA_BIN)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| ())?;
    let mut out = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        let read = tokio::time::timeout(Duration::from_secs(5), stdout.read_to_end(&mut out)).await;
        if read.is_err() || out.len() > 2 * 1024 * 1024 {
            let _ = child.kill().await;
            return Err(());
        }
    }
    let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .map_err(|_| ())?
        .map_err(|_| ())?;
    if !status.success() {
        return Err(());
    }
    let val: Value = serde_json::from_slice(&out).map_err(|_| ())?;
    let angle = val.get("angle").and_then(Value::as_i64).filter(|a| (0..=360).contains(a)).ok_or(())?;
    let master = val.get("master").and_then(Value::as_str).filter(|s| s.starts_with("data:image/png;base64,")).ok_or(())?;
    let thumb = val.get("thumb").and_then(Value::as_str).filter(|s| s.starts_with("data:image/png;base64,")).ok_or(())?;
    Ok((angle, master.to_string(), thumb.to_string()))
}
