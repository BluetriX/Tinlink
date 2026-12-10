//! Pokes: nudge another user, who gets a popup and a sound. A poke may carry
//! a short message; clients encrypt it with the key of the direct message
//! channel between the two, so the server only relays an envelope. Pokes are
//! not stored: the recipient must be online.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use crate::api::privacy::blocked_between;
use crate::auth::{AuthUser, UserInfo};
use crate::error::{AppError, AppResult};
use crate::events::{Event, EventKind};
use crate::state::AppState;

/// Encrypted envelopes of a short message stay well below this.
const MAX_CONTENT: usize = 4096;

#[derive(Debug, Deserialize)]
pub struct PokeRequest {
    /// Message envelope, sealed with the direct message channel's key.
    pub content: Option<String>,
}

pub async fn poke(
    State(state): State<AppState>,
    user: AuthUser,
    Path(target): Path<Uuid>,
    Json(req): Json<PokeRequest>,
) -> AppResult<StatusCode> {
    if target == user.id {
        return Err(AppError::bad_request("cannot poke yourself"));
    }
    let content = req.content.filter(|c| !c.is_empty());
    if content.as_ref().is_some_and(|c| c.len() > MAX_CONTENT) {
        return Err(AppError::bad_request("message too long"));
    }
    let (a, b) = if user.id < target {
        (user.id, target)
    } else {
        (target, user.id)
    };
    let direct: Option<Uuid> = sqlx::query_scalar(
        "SELECT channel_id FROM direct_channels WHERE user_a = $1 AND user_b = $2",
    )
    .bind(a)
    .bind(b)
    .fetch_optional(&state.db)
    .await?;
    // Same rule as for direct messages: a shared group or an existing
    // conversation, so strangers cannot poke each other.
    if direct.is_none() {
        let shares_group: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM members x JOIN members y ON x.group_id = y.group_id
                            WHERE x.user_id = $1 AND y.user_id = $2)",
        )
        .bind(user.id)
        .bind(target)
        .fetch_one(&state.db)
        .await?;
        if !shares_group {
            return Err(AppError::NotFound);
        }
        if content.is_some() {
            return Err(AppError::bad_request(
                "open the direct message channel first, its key encrypts the message",
            ));
        }
    }
    let accepts: bool = sqlx::query_scalar("SELECT accept_pokes FROM users WHERE id = $1")
        .bind(target)
        .fetch_one(&state.db)
        .await?;
    if !accepts || blocked_between(&state.db, user.id, target).await? {
        return Err(AppError::Conflict("this user does not accept pokes".into()));
    }
    if !state.presence.is_online(target) {
        return Err(AppError::Conflict("user is offline".into()));
    }
    if let Err(wait) = state.poke_limiter.try_poke(user.id, target) {
        return Err(AppError::TooManyRequests(wait.as_secs().max(1)));
    }
    let from: UserInfo =
        sqlx::query_as("SELECT id, name, display_name, avatar_id FROM users WHERE id = $1")
            .bind(user.id)
            .fetch_one(&state.db)
            .await?;
    state.events.publish(Event {
        kind: EventKind::Poke,
        group_id: None,
        channel_id: direct,
        user_id: Some(target),
        data: json!({ "from": from, "content": content }),
    });
    Ok(StatusCode::NO_CONTENT)
}
