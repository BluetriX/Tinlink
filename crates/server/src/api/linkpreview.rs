//! `GET /api/link-preview?url=`: title, text and picture of a web page, for
//! clients whose user turned link previews on (see crate::linkpreview).

use axum::Json;
use axum::extract::{Query, State};
use reqwest::Url;
use serde::Deserialize;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::linkpreview::{Preview, allowed_url};
use crate::state::AppState;

#[derive(Debug, Deserialize)]
pub struct PreviewQuery {
    pub url: String,
}

/// Returns the preview, or null when the page has none or cannot be read.
pub async fn preview(
    State(state): State<AppState>,
    user: AuthUser,
    Query(q): Query<PreviewQuery>,
) -> AppResult<Json<Option<Preview>>> {
    if q.url.len() > 2048 {
        return Err(AppError::bad_request("URL too long"));
    }
    let url = Url::parse(&q.url).map_err(|_| AppError::bad_request("not a URL"))?;
    if !allowed_url(&url) {
        return Ok(Json(None));
    }
    if !state.previews.allow(user.id) {
        return Err(AppError::TooManyRequests(60));
    }
    Ok(Json(state.previews.get(&url).await))
}
