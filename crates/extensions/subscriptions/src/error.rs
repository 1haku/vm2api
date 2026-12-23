use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;

#[derive(Debug, Clone)]
pub struct SubError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
}

impl SubError {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into(&'static str)) -> Self {
        Self::msg(status, code, message.into())
    }

    pub fn msg(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }

    pub fn bad(message: impl Into<String>) -> Self {
        Self::msg(StatusCode::BAD_REQUEST, "subscription_invalid", message)
    }

    pub fn not_found(code: &'static str, message: impl Into<String>) -> Self {
        Self::msg(StatusCode::NOT_FOUND, code, message)
    }

    pub fn forbidden(code: &'static str, message: impl Into<String>) -> Self {
        Self::msg(StatusCode::FORBIDDEN, code, message)
    }

    pub fn conflict(code: &'static str, message: impl Into<String>) -> Self {
        Self::msg(StatusCode::CONFLICT, code, message)
    }

    pub fn too_many(code: &'static str, message: impl Into<String>) -> Self {
        Self::msg(StatusCode::TOO_MANY_REQUESTS, code, message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::msg(StatusCode::INTERNAL_SERVER_ERROR, "subscription_error", message)
    }
}

impl From<tokio_postgres::Error> for SubError {
    fn from(err: tokio_postgres::Error) -> Self {
        tracing::warn!(error = %err, "subscriptions postgres error");
        Self::internal(format!("数据库操作失败: {err}"))
    }
}

impl From<deadpool_postgres::PoolError> for SubError {
    fn from(err: deadpool_postgres::PoolError) -> Self {
        tracing::warn!(error = %err, "subscriptions pool error");
        Self::msg(
            StatusCode::SERVICE_UNAVAILABLE,
            "database_unavailable",
            format!("数据库暂不可用: {err}"),
        )
    }
}

impl IntoResponse for SubError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({
                "ok": false,
                "error": {
                    "code": self.code,
                    "message": self.message,
                }
            })),
        )
            .into_response()
    }
}

pub type SubResult<T> = Result<T, SubError>;
