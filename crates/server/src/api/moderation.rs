//! Moderation: bans, timeouts and the audit log of a group.

use std::time::Duration;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgPool;
use time::OffsetDateTime;
use tinlink_protocol::Permissions;
use uuid::Uuid;

use crate::access::Member;
use crate::auth::{AuthUser, UserInfo};
use crate::error::{AppError, AppResult};
use crate::events::EventKind;
use crate::state::AppState;

/// Longest timeout, like Discord.
const MAX_TIMEOUT_MINUTES: i64 = 28 * 24 * 60;
const MAX_REASON: usize = 500;

/// Writes an audit log entry. Failures are logged, never returned: the
/// action itself already happened.
pub async fn record(
    db: &PgPool,
    group_id: Uuid,
    actor: Uuid,
    action: &str,
    target: Option<Uuid>,
    details: Value,
) {
    let result = sqlx::query(
        "INSERT INTO audit_log (id, group_id, actor_id, action, target_id, details)
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(Uuid::now_v7())
    .bind(group_id)
    .bind(actor)
    .bind(action)
    .bind(target)
    .bind(details)
    .execute(db)
    .await;
    if let Err(err) = result {
        tracing::warn!(%group_id, action, error = %err, "cannot write audit log");
    }
}

/// Whether `actor` may act on `target`: strictly higher role, owner above all.
pub fn outranks(actor: &Member, target: &Member) -> bool {
    !target.is_owner && target.highest_position() < actor.highest_position()
}

fn reason(reason: Option<String>) -> AppResult<Option<String>> {
    let reason = reason
        .map(|r| r.trim().to_owned())
        .filter(|r| !r.is_empty());
    if reason
        .as_ref()
        .is_some_and(|r| r.chars().count() > MAX_REASON)
    {
        return Err(AppError::bad_request(format!(
            "reason must have at most {MAX_REASON} characters"
        )));
    }
    Ok(reason)
}

// ------------------------------------------------------------------ bans

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct BanInfo {
    #[sqlx(flatten)]
    #[serde(flatten)]
    pub user: UserInfo,
    pub reason: Option<String>,
    pub banned_by: Option<Uuid>,
    #[serde(with = "time::serde::rfc3339")]
    pub created_at: OffsetDateTime,
}

pub async fn list_bans(
    State(state): State<AppState>,
    user: AuthUser,
    Path(group_id): Path<Uuid>,
) -> AppResult<Json<Vec<BanInfo>>> {
    Member::load(&state.db, group_id, user.id)
        .await?
        .require(Permissions::BAN_MEMBERS)?;
    let bans = sqlx::query_as(
        "SELECT u.id, u.name, u.display_name, u.avatar_id, b.reason, b.banned_by, b.created_at
         FROM group_bans b JOIN users u ON u.id = b.user_id
         WHERE b.group_id = $1 ORDER BY b.created_at DESC",
    )
    .bind(group_id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(bans))
}

#[derive(Debug, Default, Deserialize)]
pub struct BanRequest {
    pub reason: Option<String>,
}

/// Bans a user: removes them from the group (if still a member) and keeps
/// them from joining again with an invite.
pub async fn ban(
    State(state): State<AppState>,
    user: AuthUser,
    Path((group_id, target)): Path<(Uuid, Uuid)>,
    Json(req): Json<BanRequest>,
) -> AppResult<StatusCode> {
    let actor = Member::load(&state.db, group_id, user.id).await?;
    actor.require(Permissions::BAN_MEMBERS)?;
    if target == user.id {
        return Err(AppError::bad_request("cannot ban yourself"));
    }
    let reason = reason(req.reason)?;
    let was_member = match Member::load(&state.db, group_id, target).await {
        Ok(other) => {
            if !outranks(&actor, &other) {
                return Err(AppError::Forbidden);
            }
            true
        }
        Err(AppError::NotFound) => {
            // Someone who already left or was kicked can be banned too.
            let exists: bool =
                sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users WHERE id = $1)")
                    .bind(target)
                    .fetch_one(&state.db)
                    .await?;
            if !exists {
                return Err(AppError::NotFound);
            }
            false
        }
        Err(err) => return Err(err),
    };
    let mut tx = state.db.begin().await?;
    sqlx::query(
        "INSERT INTO group_bans (group_id, user_id, banned_by, reason) VALUES ($1, $2, $3, $4)
         ON CONFLICT (group_id, user_id) DO UPDATE SET banned_by = $3, reason = $4, created_at = now()",
    )
    .bind(group_id)
    .bind(target)
    .bind(user.id)
    .bind(&reason)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM members WHERE group_id = $1 AND user_id = $2")
        .bind(group_id)
        .bind(target)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    if was_member {
        state.events.member(EventKind::MemberLeft, group_id, target);
    }
    record(
        &state.db,
        group_id,
        user.id,
        "member_banned",
        Some(target),
        json!({ "reason": reason }),
    )
    .await;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn unban(
    State(state): State<AppState>,
    user: AuthUser,
    Path((group_id, target)): Path<(Uuid, Uuid)>,
) -> AppResult<StatusCode> {
    Member::load(&state.db, group_id, user.id)
        .await?
        .require(Permissions::BAN_MEMBERS)?;
    let removed = sqlx::query("DELETE FROM group_bans WHERE group_id = $1 AND user_id = $2")
        .bind(group_id)
        .bind(target)
        .execute(&state.db)
        .await?
        .rows_affected();
    if removed == 0 {
        return Err(AppError::NotFound);
    }
    record(
        &state.db,
        group_id,
        user.id,
        "member_unbanned",
        Some(target),
        json!({}),
    )
    .await;
    Ok(StatusCode::NO_CONTENT)
}

/// Whether the user is banned from the group.
pub async fn is_banned(db: &PgPool, group_id: Uuid, user_id: Uuid) -> AppResult<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM group_bans WHERE group_id = $1 AND user_id = $2)",
    )
    .bind(group_id)
    .bind(user_id)
    .fetch_one(db)
    .await?)
}

// -------------------------------------------------------------- timeouts

#[derive(Debug, Deserialize)]
pub struct TimeoutRequest {
    /// 0 lifts the timeout.
    pub minutes: i64,
    pub reason: Option<String>,
}

/// Puts a member in a timeout: for its duration they may read and listen,
/// but not write, react, speak or share (MUTE_MEMBERS).
pub async fn set_timeout(
    State(state): State<AppState>,
    user: AuthUser,
    Path((group_id, target)): Path<(Uuid, Uuid)>,
    Json(req): Json<TimeoutRequest>,
) -> AppResult<StatusCode> {
    let actor = Member::load(&state.db, group_id, user.id).await?;
    actor.require(Permissions::MUTE_MEMBERS)?;
    let other = Member::load(&state.db, group_id, target).await?;
    if target == user.id || !outranks(&actor, &other) {
        return Err(AppError::Forbidden);
    }
    if !(0..=MAX_TIMEOUT_MINUTES).contains(&req.minutes) {
        return Err(AppError::bad_request(format!(
            "minutes must be 0-{MAX_TIMEOUT_MINUTES}"
        )));
    }
    let reason = reason(req.reason)?;
    let until =
        (req.minutes > 0).then(|| OffsetDateTime::now_utc() + time::Duration::minutes(req.minutes));
    sqlx::query("UPDATE members SET timeout_until = $3 WHERE group_id = $1 AND user_id = $2")
        .bind(group_id)
        .bind(target)
        .bind(until)
        .execute(&state.db)
        .await?;
    // Clients refetch permissions; voice grants follow (tasks::spawn_voice_sync).
    state.events.group(
        EventKind::GroupUpdated,
        group_id,
        json!({ "user_id": target, "timeout_until": until.map(|u| u.unix_timestamp()) }),
    );
    if let Some(until) = until {
        schedule_timeout_end(state.clone(), group_id, target, until);
        record(
            &state.db,
            group_id,
            user.id,
            "member_timed_out",
            Some(target),
            json!({ "minutes": req.minutes, "reason": reason }),
        )
        .await;
    } else if other.timeout_until.is_some() {
        record(
            &state.db,
            group_id,
            user.id,
            "member_timeout_lifted",
            Some(target),
            json!({}),
        )
        .await;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Tells clients and voice when a timeout ran out, unless it was changed
/// meanwhile. A restart loses the wakeup; permissions are still correct,
/// only connected clients refresh later.
fn schedule_timeout_end(state: AppState, group_id: Uuid, user_id: Uuid, until: OffsetDateTime) {
    tokio::spawn(async move {
        let wait = (until - OffsetDateTime::now_utc()).max(time::Duration::ZERO);
        tokio::time::sleep(Duration::from_secs_f64(wait.as_seconds_f64()) + Duration::from_secs(1))
            .await;
        let current: Option<Option<OffsetDateTime>> = sqlx::query_scalar(
            "SELECT timeout_until FROM members WHERE group_id = $1 AND user_id = $2",
        )
        .bind(group_id)
        .bind(user_id)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten();
        if current == Some(Some(until)) {
            state.events.group(
                EventKind::GroupUpdated,
                group_id,
                json!({ "user_id": user_id, "timeout_until": null }),
            );
        }
    });
}

// ------------------------------------------------------------- audit log

#[derive(Debug, Deserialize)]
pub struct AuditQuery {
    pub before: Option<Uuid>,
    pub limit: Option<i64>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct AuditEntry {
    pub id: Uuid,
    pub actor_id: Option<Uuid>,
    pub actor_name: Option<String>,
    pub action: String,
    pub target_id: Option<Uuid>,
    pub target_name: Option<String>,
    pub details: Value,
    #[serde(with = "time::serde::rfc3339")]
    pub created_at: OffsetDateTime,
}

/// Newest entries first (VIEW_AUDIT_LOG).
pub async fn audit_log(
    State(state): State<AppState>,
    user: AuthUser,
    Path(group_id): Path<Uuid>,
    Query(q): Query<AuditQuery>,
) -> AppResult<Json<Vec<AuditEntry>>> {
    Member::load(&state.db, group_id, user.id)
        .await?
        .require(Permissions::VIEW_AUDIT_LOG)?;
    let entries = sqlx::query_as(
        "SELECT a.id, a.actor_id, ua.display_name AS actor_name, a.action, a.target_id,
                ut.display_name AS target_name, a.details, a.created_at
         FROM audit_log a
         LEFT JOIN users ua ON ua.id = a.actor_id
         LEFT JOIN users ut ON ut.id = a.target_id
         WHERE a.group_id = $1 AND ($2::uuid IS NULL OR a.id < $2)
         ORDER BY a.id DESC LIMIT $3",
    )
    .bind(group_id)
    .bind(q.before)
    .bind(q.limit.unwrap_or(100).clamp(1, 200))
    .fetch_all(&state.db)
    .await?;
    Ok(Json(entries))
}
