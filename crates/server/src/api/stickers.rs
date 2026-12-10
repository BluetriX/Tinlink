//! A group's own collection of GIFs and stickers. Members with ATTACH_FILES
//! add them; the uploader or MANAGE_GROUP removes them. Messages refer to a
//! sticker inside their encrypted body; the images themselves are shared
//! with the group like its icon and are not end-to-end encrypted.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::json;
use time::OffsetDateTime;
use tinlink_protocol::Permissions;
use uuid::Uuid;

use super::images::decode_image_max;
use super::moderation::record;
use crate::access::Member;
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::events::EventKind;
use crate::state::AppState;

/// Animated GIFs get large quickly; this keeps a collection reasonable.
pub const MAX_STICKER_BYTES: usize = 2 * 1024 * 1024;
const MAX_STICKERS: i64 = 300;
const MAX_NAME_CHARS: usize = 32;

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct StickerInfo {
    pub id: Uuid,
    pub name: String,
    /// Served at `/api/images/{image_id}`.
    pub image_id: Uuid,
    pub created_by: Option<Uuid>,
    #[serde(with = "time::serde::rfc3339")]
    pub created_at: OffsetDateTime,
}

#[derive(Debug, Deserialize)]
pub struct NewSticker {
    pub name: String,
    /// `data:image/...;base64,...` (PNG, JPEG, GIF or WebP).
    pub image: String,
}

fn validate_name(name: &str) -> AppResult<String> {
    let name = name.trim().to_lowercase();
    if name.is_empty()
        || name.chars().count() > MAX_NAME_CHARS
        || name.chars().any(|c| c.is_control())
    {
        return Err(AppError::bad_request(format!(
            "name must be 1-{MAX_NAME_CHARS} characters"
        )));
    }
    Ok(name)
}

pub async fn list(
    State(state): State<AppState>,
    user: AuthUser,
    Path(group_id): Path<Uuid>,
) -> AppResult<Json<Vec<StickerInfo>>> {
    Member::load(&state.db, group_id, user.id).await?;
    let stickers = sqlx::query_as(
        "SELECT id, name, image_id, created_by, created_at FROM stickers
         WHERE group_id = $1 ORDER BY name",
    )
    .bind(group_id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(stickers))
}

pub async fn create(
    State(state): State<AppState>,
    user: AuthUser,
    Path(group_id): Path<Uuid>,
    Json(req): Json<NewSticker>,
) -> AppResult<(StatusCode, Json<StickerInfo>)> {
    Member::load(&state.db, group_id, user.id)
        .await?
        .require(Permissions::ATTACH_FILES)?;
    let name = validate_name(&req.name)?;
    let (content_type, data) = decode_image_max(&req.image, MAX_STICKER_BYTES)?;
    let mut tx = state.db.begin().await?;
    // Serialize additions per group so the limit holds.
    sqlx::query("SELECT id FROM groups WHERE id = $1 FOR UPDATE")
        .bind(group_id)
        .execute(&mut *tx)
        .await?;
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM stickers WHERE group_id = $1")
        .bind(group_id)
        .fetch_one(&mut *tx)
        .await?;
    if count >= MAX_STICKERS {
        return Err(AppError::bad_request(format!(
            "a group can keep at most {MAX_STICKERS} GIFs and stickers"
        )));
    }
    let image_id = Uuid::new_v4();
    sqlx::query("INSERT INTO images (id, content_type, data) VALUES ($1, $2, $3)")
        .bind(image_id)
        .bind(content_type)
        .bind(data)
        .execute(&mut *tx)
        .await?;
    let sticker: StickerInfo = sqlx::query_as(
        "INSERT INTO stickers (id, group_id, name, image_id, created_by) VALUES ($1, $2, $3, $4, $5)
         RETURNING id, name, image_id, created_by, created_at",
    )
    .bind(Uuid::now_v7())
    .bind(group_id)
    .bind(&name)
    .bind(image_id)
    .bind(user.id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| match AppError::from(e) {
        AppError::Conflict(_) => AppError::Conflict("a GIF with this name already exists".into()),
        other => other,
    })?;
    tx.commit().await?;
    state
        .events
        .group(EventKind::StickersChanged, group_id, json!({}));
    Ok((StatusCode::CREATED, Json(sticker)))
}

pub async fn delete(
    State(state): State<AppState>,
    user: AuthUser,
    Path((group_id, sticker_id)): Path<(Uuid, Uuid)>,
) -> AppResult<StatusCode> {
    let member = Member::load(&state.db, group_id, user.id).await?;
    let row: Option<(String, Uuid, Option<Uuid>)> = sqlx::query_as(
        "SELECT name, image_id, created_by FROM stickers WHERE id = $1 AND group_id = $2",
    )
    .bind(sticker_id)
    .bind(group_id)
    .fetch_optional(&state.db)
    .await?;
    let (name, image_id, created_by) = row.ok_or(AppError::NotFound)?;
    let own = created_by == Some(user.id);
    if !own {
        member.require(Permissions::MANAGE_GROUP)?;
    }
    let mut tx = state.db.begin().await?;
    sqlx::query("DELETE FROM stickers WHERE id = $1")
        .bind(sticker_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM images WHERE id = $1")
        .bind(image_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    state
        .events
        .group(EventKind::StickersChanged, group_id, json!({}));
    if !own {
        record(
            &state.db,
            group_id,
            user.id,
            "sticker_deleted",
            created_by,
            json!({ "name": name }),
        )
        .await;
    }
    Ok(StatusCode::NO_CONTENT)
}
