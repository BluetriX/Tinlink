//! A group's own GIF and sticker collection.

mod common;

use axum::http::StatusCode;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use common::TestApp;
use serde_json::json;
use sqlx::PgPool;

fn gif(extra: usize) -> String {
    let mut bytes = b"GIF89a".to_vec();
    bytes.resize(6 + extra, 0);
    format!("data:image/gif;base64,{}", STANDARD.encode(bytes))
}

#[sqlx::test(migrator = "tinlink_server::MIGRATOR")]
async fn members_collect_gifs(db: PgPool) {
    let app = TestApp::new(db);
    let (owner, _) = app.register("owner").await;
    let (alice, _) = app.register("alice").await;
    let (stranger, _) = app.register("stranger").await;
    let group = app.create_group(&owner, "G").await;
    app.invite_and_join(&owner, &group, &alice).await;
    let path = format!("/api/groups/{group}/stickers");

    // A larger GIF than an avatar may be, but not past 2 MB.
    let res = app
        .post(
            &path,
            &alice,
            json!({ "name": " Party ", "image": gif(1_000_000) }),
        )
        .await;
    assert_eq!(res.status, StatusCode::CREATED, "{:?}", res.body);
    assert_eq!(res.body["name"], "party");
    let id = res.body["id"].as_str().unwrap().to_owned();
    let image = res.body["image_id"].as_str().unwrap().to_owned();
    let res = app
        .post(
            &path,
            &alice,
            json!({ "name": "big", "image": gif(2_200_000) }),
        )
        .await;
    assert!(res.status.is_client_error());
    let res = app
        .post(&path, &owner, json!({ "name": "party", "image": gif(10) }))
        .await;
    assert_eq!(res.status, StatusCode::CONFLICT);
    let res = app
        .post(
            &path,
            &alice,
            json!({ "name": "text", "image": "data:image/gif;base64,aGVsbG8=" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST);

    let res = app.get(&path, &owner).await;
    assert_eq!(res.body.as_array().unwrap().len(), 1);
    assert_eq!(
        app.get(&path, &stranger).await.status,
        StatusCode::NOT_FOUND
    );
    let (status, _, bytes) = app
        .raw(
            axum::http::Request::get(format!("/api/images/{image}"))
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(bytes.starts_with(b"GIF89a"));

    // Only the uploader or MANAGE_GROUP removes it; the owner's removal is logged.
    let res = app
        .post(&path, &owner, json!({ "name": "mine", "image": gif(10) }))
        .await;
    let mine = res.body["id"].as_str().unwrap().to_owned();
    assert_eq!(
        app.delete(&format!("{path}/{mine}"), &alice).await.status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        app.delete(&format!("{path}/{id}"), &owner).await.status,
        StatusCode::NO_CONTENT
    );
    let res = app
        .get(&format!("/api/groups/{group}/audit-log"), &owner)
        .await;
    assert_eq!(res.body[0]["action"], "sticker_deleted");
    assert_eq!(res.body[0]["details"]["name"], "party");
}
