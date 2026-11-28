//! Emoji reactions on messages.

mod common;

use axum::http::StatusCode;
use common::TestApp;
use serde_json::json;
use sqlx::PgPool;

#[sqlx::test(migrator = "tinlink_server::MIGRATOR")]
async fn add_list_and_remove_reactions(db: PgPool) {
    let app = TestApp::new(db);
    let (owner, owner_id) = app.register("owner").await;
    let (alice, alice_id) = app.register("alice").await;
    let (outsider, _) = app.register("outsider").await;
    let group = app.create_group(&owner, "G").await;
    app.invite_and_join(&owner, &group, &alice).await;
    let general = app.channel_id(&owner, &group, "general").await.unwrap();
    let msgs = format!("/api/channels/{general}/messages");
    let res = app.post(&msgs, &owner, json!({ "content": "hello" })).await;
    let message = res.body["id"].as_str().unwrap().to_owned();
    let reactions = format!("{msgs}/{message}/reactions");

    // Only base64 envelopes are accepted.
    let res = app
        .post(&reactions, &alice, json!({ "content": "not base64!" }))
        .await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST);
    let res = app
        .post(&reactions, &outsider, json!({ "content": "AAAA" }))
        .await;
    assert_ne!(res.status, StatusCode::CREATED);
    let res = app
        .post(
            &format!("{msgs}/00000000-0000-7000-8000-000000000000/reactions"),
            &alice,
            json!({ "content": "AAAA" }),
        )
        .await;
    assert_eq!(res.status, StatusCode::NOT_FOUND);

    let res = app
        .post(&reactions, &alice, json!({ "content": "AAAA" }))
        .await;
    assert_eq!(res.status, StatusCode::CREATED, "{:?}", res.body);
    assert_eq!(res.body["user_id"], alice_id);
    assert_eq!(res.body["message_id"], message);
    let alice_reaction = res.body["id"].as_str().unwrap().to_owned();
    let res = app
        .post(&reactions, &owner, json!({ "content": "BBBB" }))
        .await;
    let owner_reaction = res.body["id"].as_str().unwrap().to_owned();

    // History carries the reactions, oldest first.
    let history = app.get(&msgs, &owner).await.body;
    let list = history[0]["reactions"].as_array().unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0]["id"], alice_reaction.as_str());
    assert_eq!(list[0]["content"], "AAAA");
    assert_eq!(list[1]["user_id"], owner_id);

    // Nobody removes someone else's reaction.
    let res = app
        .delete(&format!("{reactions}/{owner_reaction}"), &alice)
        .await;
    assert_eq!(res.status, StatusCode::NOT_FOUND);
    let res = app
        .delete(&format!("{reactions}/{alice_reaction}"), &alice)
        .await;
    assert_eq!(res.status, StatusCode::NO_CONTENT);
    let history = app.get(&msgs, &alice).await.body;
    assert_eq!(history[0]["reactions"].as_array().unwrap().len(), 1);

    // At most 20 per user and message.
    for _ in 0..20 {
        app.post(&reactions, &alice, json!({ "content": "AAAA" }))
            .await;
    }
    let res = app
        .post(&reactions, &alice, json!({ "content": "AAAA" }))
        .await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST);

    // Deleting the message takes its reactions along.
    let res = app.delete(&format!("{msgs}/{message}"), &owner).await;
    assert_eq!(res.status, StatusCode::NO_CONTENT);
}
