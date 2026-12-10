//! Privacy settings of the caller: blocked users and whether others may
//! poke them. A block works both ways for direct messages and pokes; group
//! channels stay shared, clients hide the blocked user's messages there.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::auth::{AuthUser, UserInfo};
use crate::error::{AppError, AppResult};
use crate::events::{Event, EventKind};
use crate::state::AppState;

#[derive(Debug, Serialize)]
pub struct Privacy {
    pub accept_pokes: bool,
    /// Users the caller blocked.
    pub blocked: Vec<UserInfo>,
}

#[derive(Debug, Deserialize)]
pub struct UpdatePrivacy {
    pub accept_pokes: Option<bool>,
}

/// Whether either of the two users blocked the other.
pub async fn blocked_between(db: &PgPool, a: Uuid, b: Uuid) -> AppResult<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM user_blocks
                        WHERE (blocker_id = $1 AND blocked_id = $2)
                           OR (blocker_id = $2 AND blocked_id = $1))",
    )
    .bind(a)
    .bind(b)
    .fetch_one(db)
    .await?)
}

async fn load(db: &PgPool, user_id: Uuid) -> AppResult<Privacy> {
    let accept_pokes = sqlx::query_scalar("SELECT accept_pokes FROM users WHERE id = $1")
        .bind(user_id)
        .fetch_one(db)
        .await?;
    let blocked = sqlx::query_as(
        "SELECT u.id, u.name, u.display_name, u.avatar_id
         FROM user_blocks b JOIN users u ON u.id = b.blocked_id
         WHERE b.blocker_id = $1 ORDER BY b.created_at",
    )
    .bind(user_id)
    .fetch_all(db)
    .await?;
    Ok(Privacy {
        accept_pokes,
        blocked,
    })
}

/// Tells the caller's other sessions to refetch their privacy settings.
fn changed(state: &AppState, user_id: Uuid) {
    state.events.publish(Event {
        kind: EventKind::PrivacyUpdated,
        group_id: None,
        channel_id: None,
        user_id: Some(user_id),
        data: json!({}),
    });
}

pub async fn get(State(state): State<AppState>, user: AuthUser) -> AppResult<Json<Privacy>> {
    Ok(Json(load(&state.db, user.id).await?))
}

pub async fn update(
    State(state): State<AppState>,
    user: AuthUser,
    Json(req): Json<UpdatePrivacy>,
) -> AppResult<Json<Privacy>> {
    if let Some(accept) = req.accept_pokes {
        sqlx::query("UPDATE users SET accept_pokes = $2 WHERE id = $1")
            .bind(user.id)
            .bind(accept)
            .execute(&state.db)
            .await?;
        changed(&state, user.id);
    }
    Ok(Json(load(&state.db, user.id).await?))
}

pub async fn block(
    State(state): State<AppState>,
    user: AuthUser,
    Path(target): Path<Uuid>,
) -> AppResult<StatusCode> {
    if target == user.id {
        return Err(AppError::bad_request("cannot block yourself"));
    }
    let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users WHERE id = $1)")
        .bind(target)
        .fetch_one(&state.db)
        .await?;
    if !exists {
        return Err(AppError::NotFound);
    }
    sqlx::query(
        "INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
    )
    .bind(user.id)
    .bind(target)
    .execute(&state.db)
    .await?;
    changed(&state, user.id);
    Ok(StatusCode::NO_CONTENT)
}

pub async fn unblock(
    State(state): State<AppState>,
    user: AuthUser,
    Path(target): Path<Uuid>,
) -> AppResult<StatusCode> {
    sqlx::query("DELETE FROM user_blocks WHERE blocker_id = $1 AND blocked_id = $2")
        .bind(user.id)
        .bind(target)
        .execute(&state.db)
        .await?;
    changed(&state, user.id);
    Ok(StatusCode::NO_CONTENT)
}
