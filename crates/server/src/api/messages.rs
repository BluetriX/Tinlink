//! Per-channel text chat.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;
use tinlink_protocol::Permissions;
use uuid::Uuid;

use super::attachments::{self, AttachmentInfo};
use crate::access::{Member, chat_access};
use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::events::EventKind;
use crate::state::AppState;

const MAX_MESSAGE_LEN: usize = 20_000;
/// Base64 of an envelope with 20000 characters of up to 4 UTF-8 bytes each,
/// JSON escaping, a reply quote and the envelope's own bytes.
const MAX_ENCRYPTED_LEN: usize = 120_000;
const MAX_MENTIONS: usize = 50;
const DEFAULT_PAGE: i64 = 50;
const MAX_PAGE: i64 = 100;
const MAX_ATTACHMENTS: usize = 10;
/// Envelope of a reaction: an emoji and the message id, sealed.
const MAX_REACTION_LEN: usize = 2_000;
/// Reactions one user can leave on one message.
const MAX_REACTIONS_PER_USER: i64 = 20;

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct MessageInfo {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub author_id: Option<Uuid>,
    pub author_name: Option<String>,
    pub content: String,
    /// `content` is an end-to-end encrypted envelope (docs/e2ee.md).
    pub encrypted: bool,
    #[serde(with = "time::serde::rfc3339")]
    pub created_at: OffsetDateTime,
    #[serde(with = "time::serde::rfc3339::option")]
    pub edited_at: Option<OffsetDateTime>,
    #[sqlx(skip)]
    pub attachments: Vec<AttachmentInfo>,
    /// Users mentioned with `@name`.
    #[sqlx(skip)]
    pub mentions: Vec<Uuid>,
    /// Emoji reactions, oldest first.
    #[sqlx(skip)]
    pub reactions: Vec<ReactionInfo>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct ReactionInfo {
    pub id: Uuid,
    pub message_id: Uuid,
    pub user_id: Uuid,
    /// End-to-end encrypted envelope with the emoji (docs/e2ee.md).
    pub content: String,
}

/// Fills in the attachments and mentions of the given messages.
async fn attach(state: &AppState, messages: &mut [MessageInfo]) -> AppResult<()> {
    let ids: Vec<Uuid> = messages.iter().map(|m| m.id).collect();
    for a in attachments::for_messages(state, &ids).await? {
        if let Some(m) = messages.iter_mut().find(|m| Some(m.id) == a.message_id) {
            m.attachments.push(a);
        }
    }
    let mentions: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT message_id, user_id FROM message_mentions WHERE message_id = ANY($1) ORDER BY user_id",
    )
    .bind(&ids)
    .fetch_all(&state.db)
    .await?;
    for (message_id, user_id) in mentions {
        if let Some(m) = messages.iter_mut().find(|m| m.id == message_id) {
            m.mentions.push(user_id);
        }
    }
    let reactions: Vec<ReactionInfo> = sqlx::query_as(
        "SELECT id, message_id, user_id, content FROM message_reactions
         WHERE message_id = ANY($1) ORDER BY id",
    )
    .bind(&ids)
    .fetch_all(&state.db)
    .await?;
    for r in reactions {
        if let Some(m) = messages.iter_mut().find(|m| m.id == r.message_id) {
            m.reactions.push(r);
        }
    }
    Ok(())
}

/// Lowercased user names mentioned with `@name`, without duplicates. A
/// mention starts at the beginning or after a character that cannot be part
/// of a name, so e-mail addresses do not count. Trailing dots and dashes are
/// treated as punctuation.
pub fn mentioned_names(content: &str) -> Vec<String> {
    let is_name_char = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-');
    let mut names: Vec<String> = Vec::new();
    let mut prev: Option<char> = None;
    for (i, c) in content.char_indices() {
        if c == '@' && !prev.is_some_and(is_name_char) {
            let rest = &content[i + 1..];
            let end = rest.find(|c: char| !is_name_char(c)).unwrap_or(rest.len());
            let name = rest[..end]
                .trim_end_matches(['.', '-'])
                .to_ascii_lowercase();
            if (1..=32).contains(&name.len()) && !names.contains(&name) {
                names.push(name);
            }
        }
        prev = Some(c);
    }
    names
}

/// Who a message mentions: `@name`s in plain text, or the user ids an
/// encrypted message names next to its envelope.
enum Mentions<'a> {
    Text(&'a str),
    Ids(&'a [Uuid]),
}

/// Stores the mentions of a message: group members other than the author
/// who can see the channel.
async fn store_mentions(
    state: &AppState,
    tx: &mut sqlx::PgConnection,
    member: &Member,
    channel_id: Uuid,
    message_id: Uuid,
    content: Mentions<'_>,
) -> AppResult<()> {
    sqlx::query("DELETE FROM message_mentions WHERE message_id = $1")
        .bind(message_id)
        .execute(&mut *tx)
        .await?;
    let candidates: Vec<Uuid> = match content {
        Mentions::Text(content) => {
            let names = mentioned_names(content);
            if names.is_empty() {
                return Ok(());
            }
            sqlx::query_scalar(
                "SELECT u.id FROM users u JOIN members m ON m.user_id = u.id AND m.group_id = $1
                 WHERE u.name = ANY($2) AND u.id <> $3",
            )
            .bind(member.group_id)
            .bind(&names)
            .bind(member.user_id)
            .fetch_all(&mut *tx)
            .await?
        }
        // The server cannot read encrypted text; the sender names the users.
        Mentions::Ids(ids) => sqlx::query_scalar(
            "SELECT user_id FROM members WHERE group_id = $1 AND user_id = ANY($2) AND user_id <> $3",
        )
        .bind(member.group_id)
        .bind(ids)
        .bind(member.user_id)
        .fetch_all(&mut *tx)
        .await?,
    };
    for user_id in candidates {
        let other = Member::load(&state.db, member.group_id, user_id).await?;
        let perms = other.channel_permissions(&state.db, channel_id).await?;
        if perms.contains(Permissions::VIEW_CHANNEL) {
            sqlx::query("INSERT INTO message_mentions (message_id, user_id) VALUES ($1, $2)")
                .bind(message_id)
                .bind(user_id)
                .execute(&mut *tx)
                .await?;
        }
    }
    Ok(())
}

/// Moves a user's read marker forward (never back).
async fn mark_read(
    db: impl sqlx::PgExecutor<'_>,
    user_id: Uuid,
    channel_id: Uuid,
    message_id: Uuid,
) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO read_states (user_id, channel_id, last_read_id) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, channel_id)
         DO UPDATE SET last_read_id = GREATEST(read_states.last_read_id, EXCLUDED.last_read_id)",
    )
    .bind(user_id)
    .bind(channel_id)
    .bind(message_id)
    .execute(db)
    .await?;
    Ok(())
}

#[derive(Debug, Deserialize)]
pub struct ReadRequest {
    pub message_id: Uuid,
}

/// Marks a channel as read up to a message.
pub async fn read(
    State(state): State<AppState>,
    user: AuthUser,
    Path(channel_id): Path<Uuid>,
    Json(req): Json<ReadRequest>,
) -> AppResult<StatusCode> {
    chat_access(&state.db, channel_id, user.id).await?;
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM messages WHERE id = $1 AND channel_id = $2)",
    )
    .bind(req.message_id)
    .bind(channel_id)
    .fetch_one(&state.db)
    .await?;
    if !exists {
        return Err(AppError::NotFound);
    }
    mark_read(&state.db, user.id, channel_id, req.message_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Deserialize)]
pub struct NotifyRequest {
    /// "all", "mentions", "off", or `None` to go back to the default.
    pub level: Option<String>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct NotifySetting {
    pub channel_id: Uuid,
    pub level: String,
}

/// The caller's notification levels in all channels that have one set, so
/// the client also knows them for groups that are not open.
pub async fn notify_settings(
    State(state): State<AppState>,
    user: AuthUser,
) -> AppResult<Json<Vec<NotifySetting>>> {
    let rows = sqlx::query_as("SELECT channel_id, level FROM channel_notify WHERE user_id = $1")
        .bind(user.id)
        .fetch_all(&state.db)
        .await?;
    Ok(Json(rows))
}

/// Sets when the caller is notified about new messages in a channel.
pub async fn set_notify(
    State(state): State<AppState>,
    user: AuthUser,
    Path(channel_id): Path<Uuid>,
    Json(req): Json<NotifyRequest>,
) -> AppResult<StatusCode> {
    chat_access(&state.db, channel_id, user.id).await?;
    match req.level.as_deref() {
        None => {
            sqlx::query("DELETE FROM channel_notify WHERE user_id = $1 AND channel_id = $2")
                .bind(user.id)
                .bind(channel_id)
                .execute(&state.db)
                .await?;
        }
        Some(level @ ("all" | "mentions" | "off")) => {
            sqlx::query(
                "INSERT INTO channel_notify (user_id, channel_id, level) VALUES ($1, $2, $3)
                 ON CONFLICT (user_id, channel_id) DO UPDATE SET level = EXCLUDED.level",
            )
            .bind(user.id)
            .bind(channel_id)
            .bind(level)
            .execute(&state.db)
            .await?;
        }
        Some(_) => return Err(AppError::bad_request("level must be all, mentions or off")),
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Deserialize)]
pub struct ListQuery {
    /// Return messages older than this message id.
    pub before: Option<Uuid>,
    pub limit: Option<i64>,
}

/// Returns messages newest first.
pub async fn list(
    State(state): State<AppState>,
    user: AuthUser,
    Path(channel_id): Path<Uuid>,
    Query(q): Query<ListQuery>,
) -> AppResult<Json<Vec<MessageInfo>>> {
    chat_access(&state.db, channel_id, user.id).await?;
    let limit = q.limit.unwrap_or(DEFAULT_PAGE).clamp(1, MAX_PAGE);
    let mut messages: Vec<MessageInfo> = sqlx::query_as(
        "SELECT m.id, m.channel_id, m.author_id, u.display_name AS author_name, m.content, m.encrypted, m.created_at, m.edited_at
         FROM messages m LEFT JOIN users u ON u.id = m.author_id
         WHERE m.channel_id = $1 AND ($2::uuid IS NULL OR m.id < $2)
         ORDER BY m.id DESC LIMIT $3",
    )
    .bind(channel_id)
    .bind(q.before)
    .bind(limit)
    .fetch_all(&state.db)
    .await?;
    attach(&state, &mut messages).await?;
    Ok(Json(messages))
}

#[derive(Debug, Deserialize)]
pub struct PostMessage {
    #[serde(default)]
    pub content: String,
    /// Uploaded attachments to link to this message.
    #[serde(default)]
    pub attachment_ids: Vec<Uuid>,
    /// `content` is an end-to-end encrypted envelope.
    #[serde(default)]
    pub encrypted: bool,
    /// Mentioned users of an encrypted message.
    #[serde(default)]
    pub mentions: Vec<Uuid>,
}

#[derive(Debug, Deserialize)]
pub struct EditMessage {
    pub content: String,
    #[serde(default)]
    pub encrypted: bool,
    #[serde(default)]
    pub mentions: Vec<Uuid>,
}

/// Checks an encrypted envelope's shape; its content is the clients' business.
fn validate_encrypted<'a>(content: &'a str, mentions: &'a [Uuid]) -> AppResult<Mentions<'a>> {
    use base64::Engine;
    let ok = !content.is_empty()
        && content.len() <= MAX_ENCRYPTED_LEN
        && base64::engine::general_purpose::STANDARD
            .decode(content)
            .is_ok();
    if !ok {
        return Err(AppError::bad_request("invalid encrypted message"));
    }
    if mentions.len() > MAX_MENTIONS {
        return Err(AppError::bad_request("too many mentions"));
    }
    Ok(Mentions::Ids(mentions))
}

/// The stored content and its mentions.
fn validate_message<'a>(
    content: &'a str,
    encrypted: bool,
    mentions: &'a [Uuid],
    allow_empty: bool,
) -> AppResult<(&'a str, Mentions<'a>)> {
    if encrypted {
        Ok((content, validate_encrypted(content, mentions)?))
    } else {
        let content = validate_content(content, allow_empty)?;
        Ok((content, Mentions::Text(content)))
    }
}

fn validate_content(content: &str, allow_empty: bool) -> AppResult<&str> {
    let content = content.trim();
    if (content.is_empty() && !allow_empty) || content.chars().count() > MAX_MESSAGE_LEN {
        return Err(AppError::bad_request(format!(
            "message must be 1-{MAX_MESSAGE_LEN} characters"
        )));
    }
    Ok(content)
}

pub async fn post(
    State(state): State<AppState>,
    user: AuthUser,
    Path(channel_id): Path<Uuid>,
    Json(req): Json<PostMessage>,
) -> AppResult<(StatusCode, Json<MessageInfo>)> {
    let access = chat_access(&state.db, channel_id, user.id).await?;
    if !access.perms.contains(Permissions::SEND_MESSAGES) {
        return Err(AppError::Forbidden);
    }
    if access.group_id.is_none() && direct_blocked(&state, channel_id, user.id).await? {
        return Err(AppError::Conflict("one of you blocked the other".into()));
    }
    if req.attachment_ids.len() > MAX_ATTACHMENTS {
        return Err(AppError::bad_request(format!(
            "at most {MAX_ATTACHMENTS} attachments"
        )));
    }
    let (content, mentions) = validate_message(
        &req.content,
        req.encrypted,
        &req.mentions,
        !req.attachment_ids.is_empty(),
    )?;
    let mut tx = state.db.begin().await?;
    let mut message: MessageInfo = sqlx::query_as(
        "WITH m AS (
            INSERT INTO messages (id, channel_id, author_id, content, encrypted)
            VALUES ($1, $2, $3, $4, $5) RETURNING *
         )
         SELECT m.id, m.channel_id, m.author_id, u.display_name AS author_name, m.content, m.encrypted, m.created_at, m.edited_at
         FROM m LEFT JOIN users u ON u.id = m.author_id",
    )
    .bind(Uuid::now_v7())
    .bind(channel_id)
    .bind(user.id)
    .bind(content)
    .bind(req.encrypted)
    .fetch_one(&mut *tx)
    .await?;
    if !req.attachment_ids.is_empty() {
        // Only the uploader's own, still unlinked uploads in this channel.
        let linked = sqlx::query(
            "UPDATE attachments SET message_id = $1
             WHERE id = ANY($2) AND channel_id = $3 AND uploader_id = $4 AND message_id IS NULL",
        )
        .bind(message.id)
        .bind(&req.attachment_ids)
        .bind(channel_id)
        .bind(user.id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if linked != req.attachment_ids.len() as u64 {
            return Err(AppError::bad_request("unknown or already used attachment"));
        }
    }
    if let Some(member) = &access.member {
        store_mentions(&state, &mut tx, member, channel_id, message.id, mentions).await?;
    }
    // Your own message is read by definition.
    mark_read(&mut *tx, user.id, channel_id, message.id).await?;
    tx.commit().await?;
    attach(&state, std::slice::from_mut(&mut message)).await?;
    state.events.chat(
        EventKind::MessageCreated,
        access.group_id,
        channel_id,
        &message,
    );
    Ok((StatusCode::CREATED, Json(message)))
}

/// Whether the other participant of a direct message channel and `user_id`
/// have blocked one another.
async fn direct_blocked(state: &AppState, channel_id: Uuid, user_id: Uuid) -> AppResult<bool> {
    let (a, b): (Uuid, Uuid) =
        sqlx::query_as("SELECT user_a, user_b FROM direct_channels WHERE channel_id = $1")
            .bind(channel_id)
            .fetch_one(&state.db)
            .await?;
    let other = if a == user_id { b } else { a };
    crate::api::privacy::blocked_between(&state.db, user_id, other).await
}

pub async fn edit(
    State(state): State<AppState>,
    user: AuthUser,
    Path((channel_id, message_id)): Path<(Uuid, Uuid)>,
    Json(req): Json<EditMessage>,
) -> AppResult<Json<MessageInfo>> {
    let access = chat_access(&state.db, channel_id, user.id).await?;
    let (content, mentions) = validate_message(&req.content, req.encrypted, &req.mentions, false)?;
    let mut tx = state.db.begin().await?;
    // Only the author can edit; anything else looks like a missing message.
    let mut message: MessageInfo = sqlx::query_as(
        "WITH m AS (
            UPDATE messages SET content = $4, encrypted = $5, edited_at = now()
            WHERE id = $1 AND channel_id = $2 AND author_id = $3 RETURNING *
         )
         SELECT m.id, m.channel_id, m.author_id, u.display_name AS author_name, m.content, m.encrypted, m.created_at, m.edited_at
         FROM m LEFT JOIN users u ON u.id = m.author_id",
    )
    .bind(message_id)
    .bind(channel_id)
    .bind(user.id)
    .bind(content)
    .bind(req.encrypted)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(AppError::NotFound)?;
    if let Some(member) = &access.member {
        store_mentions(&state, &mut tx, member, channel_id, message.id, mentions).await?;
    }
    tx.commit().await?;
    attach(&state, std::slice::from_mut(&mut message)).await?;
    state.events.chat(
        EventKind::MessageUpdated,
        access.group_id,
        channel_id,
        &message,
    );
    Ok(Json(message))
}

/// Authors can delete their own messages; MANAGE_MESSAGES deletes any.
pub async fn delete(
    State(state): State<AppState>,
    user: AuthUser,
    Path((channel_id, message_id)): Path<(Uuid, Uuid)>,
) -> AppResult<StatusCode> {
    let access = chat_access(&state.db, channel_id, user.id).await?;
    let author: Option<Option<Uuid>> =
        sqlx::query_scalar("SELECT author_id FROM messages WHERE id = $1 AND channel_id = $2")
            .bind(message_id)
            .bind(channel_id)
            .fetch_optional(&state.db)
            .await?;
    let author = author.ok_or(AppError::NotFound)?;
    if author != Some(user.id) && !access.perms.contains(Permissions::MANAGE_MESSAGES) {
        return Err(AppError::Forbidden);
    }
    sqlx::query("DELETE FROM messages WHERE id = $1")
        .bind(message_id)
        .execute(&state.db)
        .await?;
    if let (Some(group_id), true) = (access.group_id, author != Some(user.id)) {
        crate::api::moderation::record(
            &state.db,
            group_id,
            user.id,
            "message_deleted",
            author,
            serde_json::json!({ "channel_id": channel_id }),
        )
        .await;
    }
    state.events.chat(
        EventKind::MessageDeleted,
        access.group_id,
        channel_id,
        serde_json::json!({ "id": message_id }),
    );
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Deserialize)]
pub struct PostReaction {
    /// End-to-end encrypted envelope with the emoji.
    pub content: String,
}

/// Adds a reaction to a message. Anyone who may write in the channel may react.
pub async fn react(
    State(state): State<AppState>,
    user: AuthUser,
    Path((channel_id, message_id)): Path<(Uuid, Uuid)>,
    Json(req): Json<PostReaction>,
) -> AppResult<(StatusCode, Json<ReactionInfo>)> {
    use base64::Engine;
    let access = chat_access(&state.db, channel_id, user.id).await?;
    if !access.perms.contains(Permissions::SEND_MESSAGES) {
        return Err(AppError::Forbidden);
    }
    let valid = !req.content.is_empty()
        && req.content.len() <= MAX_REACTION_LEN
        && base64::engine::general_purpose::STANDARD
            .decode(&req.content)
            .is_ok();
    if !valid {
        return Err(AppError::bad_request("invalid encrypted reaction"));
    }
    let mut tx = state.db.begin().await?;
    // Locks the message, so concurrent reactions count correctly.
    let exists: Option<Uuid> =
        sqlx::query_scalar("SELECT id FROM messages WHERE id = $1 AND channel_id = $2 FOR UPDATE")
            .bind(message_id)
            .bind(channel_id)
            .fetch_optional(&mut *tx)
            .await?;
    exists.ok_or(AppError::NotFound)?;
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message_reactions WHERE message_id = $1 AND user_id = $2",
    )
    .bind(message_id)
    .bind(user.id)
    .fetch_one(&mut *tx)
    .await?;
    if count >= MAX_REACTIONS_PER_USER {
        return Err(AppError::bad_request(format!(
            "at most {MAX_REACTIONS_PER_USER} reactions per message"
        )));
    }
    let reaction: ReactionInfo = sqlx::query_as(
        "INSERT INTO message_reactions (id, message_id, user_id, content)
         VALUES ($1, $2, $3, $4) RETURNING id, message_id, user_id, content",
    )
    .bind(Uuid::now_v7())
    .bind(message_id)
    .bind(user.id)
    .bind(&req.content)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    state.events.chat(
        EventKind::ReactionAdded,
        access.group_id,
        channel_id,
        &reaction,
    );
    Ok((StatusCode::CREATED, Json(reaction)))
}

/// Removes one of the caller's own reactions.
pub async fn unreact(
    State(state): State<AppState>,
    user: AuthUser,
    Path((channel_id, message_id, reaction_id)): Path<(Uuid, Uuid, Uuid)>,
) -> AppResult<StatusCode> {
    let access = chat_access(&state.db, channel_id, user.id).await?;
    let deleted = sqlx::query(
        "DELETE FROM message_reactions r USING messages m
         WHERE r.id = $1 AND r.message_id = $2 AND r.user_id = $3
           AND m.id = r.message_id AND m.channel_id = $4",
    )
    .bind(reaction_id)
    .bind(message_id)
    .bind(user.id)
    .bind(channel_id)
    .execute(&state.db)
    .await?
    .rows_affected();
    if deleted == 0 {
        return Err(AppError::NotFound);
    }
    state.events.chat(
        EventKind::ReactionRemoved,
        access.group_id,
        channel_id,
        serde_json::json!({ "id": reaction_id, "message_id": message_id }),
    );
    Ok(StatusCode::NO_CONTENT)
}

/// Words per search query; more are ignored.
const MAX_SEARCH_WORDS: usize = 8;

/// Turns user input into a tsquery where every word must match as a prefix,
/// e.g. "Pizza fr" → "pizza:* & fr:*". Only letters and digits survive, so
/// the result cannot contain tsquery operators.
pub fn search_query(input: &str) -> Option<String> {
    let words: Vec<String> = input
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .take(MAX_SEARCH_WORDS)
        .map(|w| format!("{}:*", w.to_lowercase()))
        .collect();
    (!words.is_empty()).then(|| words.join(" & "))
}

#[derive(Debug, Deserialize)]
pub struct SearchQuery {
    pub q: String,
    /// Only this group's channels.
    pub group_id: Option<Uuid>,
    /// Only this channel (a group channel or a direct message channel).
    pub channel_id: Option<Uuid>,
    /// Hits older than this message id, for paging.
    pub before: Option<Uuid>,
    pub limit: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct SearchHit {
    #[serde(flatten)]
    pub message: MessageInfo,
    /// None for direct messages.
    pub group_id: Option<Uuid>,
    /// The channel's name, or the other participant's name for direct messages.
    pub channel_name: String,
}

/// Channels the user may search: visible channels of their groups (or of one
/// group) plus their direct message channels, or a single channel.
async fn searchable_channels(
    state: &AppState,
    user_id: Uuid,
    q: &SearchQuery,
) -> AppResult<Vec<Uuid>> {
    if let Some(channel_id) = q.channel_id {
        chat_access(&state.db, channel_id, user_id).await?;
        return Ok(vec![channel_id]);
    }
    let groups: Vec<Uuid> = match q.group_id {
        Some(id) => vec![id],
        None => {
            sqlx::query_scalar("SELECT group_id FROM members WHERE user_id = $1")
                .bind(user_id)
                .fetch_all(&state.db)
                .await?
        }
    };
    let mut channels = Vec::new();
    for group_id in groups {
        let member = Member::load(&state.db, group_id, user_id).await?;
        let ids: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM channels WHERE group_id = $1")
            .bind(group_id)
            .fetch_all(&state.db)
            .await?;
        for id in ids {
            if member
                .channel_permissions(&state.db, id)
                .await?
                .contains(Permissions::VIEW_CHANNEL)
            {
                channels.push(id);
            }
        }
    }
    if q.group_id.is_none() {
        let direct: Vec<Uuid> = sqlx::query_scalar(
            "SELECT channel_id FROM direct_channels WHERE user_a = $1 OR user_b = $1",
        )
        .bind(user_id)
        .fetch_all(&state.db)
        .await?;
        channels.extend(direct);
    }
    Ok(channels)
}

/// Full-text search over the messages the caller can see, newest first.
pub async fn search(
    State(state): State<AppState>,
    user: AuthUser,
    Query(q): Query<SearchQuery>,
) -> AppResult<Json<Vec<SearchHit>>> {
    let Some(tsquery) = search_query(&q.q) else {
        return Err(AppError::bad_request("enter a search term"));
    };
    let channels = searchable_channels(&state, user.id, &q).await?;
    let limit = q.limit.unwrap_or(DEFAULT_PAGE).clamp(1, MAX_PAGE);
    let mut messages: Vec<MessageInfo> = sqlx::query_as(
        "SELECT m.id, m.channel_id, m.author_id, u.display_name AS author_name, m.content, m.encrypted, m.created_at, m.edited_at
         FROM messages m LEFT JOIN users u ON u.id = m.author_id
         WHERE m.channel_id = ANY($1)
           AND NOT m.encrypted
           AND to_tsvector('simple', m.content) @@ to_tsquery('simple', $2)
           AND ($3::uuid IS NULL OR m.id < $3)
         ORDER BY m.id DESC LIMIT $4",
    )
    .bind(&channels)
    .bind(&tsquery)
    .bind(q.before)
    .bind(limit)
    .fetch_all(&state.db)
    .await?;
    attach(&state, &mut messages).await?;

    let ids: Vec<Uuid> = messages.iter().map(|m| m.channel_id).collect();
    let names: Vec<(Uuid, Option<Uuid>, String)> = sqlx::query_as(
        "SELECT c.id, c.group_id, COALESCE(other.display_name, c.name)
         FROM channels c
         LEFT JOIN direct_channels d ON d.channel_id = c.id
         LEFT JOIN users other
                ON other.id = CASE WHEN d.user_a = $2 THEN d.user_b ELSE d.user_a END
         WHERE c.id = ANY($1)",
    )
    .bind(&ids)
    .bind(user.id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(
        messages
            .into_iter()
            .map(|message| {
                let (group_id, channel_name) = names
                    .iter()
                    .find(|n| n.0 == message.channel_id)
                    .map(|n| (n.1, n.2.clone()))
                    .unwrap_or_default();
                SearchHit {
                    message,
                    group_id,
                    channel_name,
                }
            })
            .collect(),
    ))
}

#[cfg(test)]
mod tests {
    use super::{mentioned_names, search_query};

    #[test]
    fn builds_prefix_queries() {
        assert_eq!(search_query("Pizza fr").as_deref(), Some("pizza:* & fr:*"));
        assert_eq!(
            search_query("it's | !bad & (stuff):*").as_deref(),
            Some("it:* & s:* & bad:* & stuff:*")
        );
        assert_eq!(
            search_query("Grüße 2026").as_deref(),
            Some("grüße:* & 2026:*")
        );
        assert_eq!(search_query("  ?! "), None);
    }

    #[test]
    fn finds_mentions() {
        assert_eq!(
            mentioned_names("@Alice hi @bob.smith, and @alice again."),
            ["alice", "bob.smith"]
        );
        assert_eq!(
            mentioned_names("(@carl) @dave- @eve."),
            ["carl", "dave", "eve"]
        );
    }

    #[test]
    fn ignores_non_mentions() {
        assert!(mentioned_names("mail me at erik@example.org").is_empty());
        assert!(mentioned_names("@ @. @-- @@").is_empty());
        assert!(mentioned_names(&format!("@{}", "a".repeat(33))).is_empty());
    }
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct OwnFile {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub message_id: Option<Uuid>,
    pub size_bytes: i64,
    #[serde(with = "time::serde::rfc3339")]
    pub created_at: OffsetDateTime,
    /// Null for direct messages.
    pub group_name: Option<String>,
    pub channel_name: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct OwnFiles {
    /// 0 means no limit.
    pub quota_bytes: u64,
    pub used_bytes: u64,
    /// Newest first.
    pub files: Vec<OwnFile>,
    /// The messages the files belong to; encrypted ones carry the names.
    pub messages: Vec<MessageInfo>,
}

/// The files the user has uploaded, with their quota.
pub async fn own_files(State(state): State<AppState>, user: AuthUser) -> AppResult<Json<OwnFiles>> {
    let files: Vec<OwnFile> = sqlx::query_as(
        "SELECT a.id, a.channel_id, a.message_id, a.size_bytes, a.created_at,
                g.name AS group_name, c.name AS channel_name
         FROM attachments a
         JOIN channels c ON c.id = a.channel_id
         LEFT JOIN groups g ON g.id = c.group_id
         WHERE a.uploader_id = $1 ORDER BY a.created_at DESC",
    )
    .bind(user.id)
    .fetch_all(&state.db)
    .await?;
    let mut ids: Vec<Uuid> = files.iter().filter_map(|f| f.message_id).collect();
    ids.sort();
    ids.dedup();
    // Only the uploader can link a file, so these are the user's own messages.
    let mut messages: Vec<MessageInfo> = sqlx::query_as(
        "SELECT m.id, m.channel_id, m.author_id, u.display_name AS author_name, m.content, m.encrypted, m.created_at, m.edited_at
         FROM messages m LEFT JOIN users u ON u.id = m.author_id
         WHERE m.id = ANY($1) AND m.author_id = $2",
    )
    .bind(&ids)
    .bind(user.id)
    .fetch_all(&state.db)
    .await?;
    attach(&state, &mut messages).await?;
    Ok(Json(OwnFiles {
        quota_bytes: state.config.user_quota_bytes,
        used_bytes: files.iter().map(|f| f.size_bytes.max(0) as u64).sum(),
        files,
        messages,
    }))
}

/// Deletes one of the user's own files; its message stays without it.
pub async fn delete_own_file(
    State(state): State<AppState>,
    user: AuthUser,
    Path(file_id): Path<Uuid>,
) -> AppResult<StatusCode> {
    let row: Option<(Uuid, Option<Uuid>)> = sqlx::query_as(
        "DELETE FROM attachments WHERE id = $1 AND uploader_id = $2
         RETURNING channel_id, message_id",
    )
    .bind(file_id)
    .bind(user.id)
    .fetch_optional(&state.db)
    .await?;
    let (channel_id, message_id) = row.ok_or(AppError::NotFound)?;
    if let Err(err) = tokio::fs::remove_file(crate::files::path(&state, file_id)).await
        && err.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(%file_id, error = %err, "cannot remove deleted file");
    }
    // Tell everyone who sees the message that the file is gone.
    if let Some(message_id) = message_id
        && let Ok(access) = chat_access(&state.db, channel_id, user.id).await
    {
        let message: Option<MessageInfo> = sqlx::query_as(
            "SELECT m.id, m.channel_id, m.author_id, u.display_name AS author_name, m.content, m.encrypted, m.created_at, m.edited_at
             FROM messages m LEFT JOIN users u ON u.id = m.author_id WHERE m.id = $1",
        )
        .bind(message_id)
        .fetch_optional(&state.db)
        .await?;
        if let Some(mut message) = message {
            attach(&state, std::slice::from_mut(&mut message)).await?;
            state.events.chat(
                EventKind::MessageUpdated,
                access.group_id,
                channel_id,
                &message,
            );
        }
    }
    Ok(StatusCode::NO_CONTENT)
}
