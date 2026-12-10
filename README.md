# Tinlink

Self-hosted voice, chat, screen sharing and file sharing for small communities.
A Discord / TeamSpeak replacement with a focus on **low latency**.

> Status: early development, in daily use by a small group. Expect rough edges
> and breaking changes.

## Current state

- **Server:** accounts, groups with roles and per-channel permissions, invites,
  text chat with file uploads, live updates over WebSocket, voice presence,
  user-created temporary rooms and moderation (kick, server mute, disconnect,
  move). Self-hosted with Docker Compose, see [docs/self-hosting.md](docs/self-hosting.md).
- **Web client:** served by the server itself at `https://<your domain>/`; runs
  in any current browser on the desktop and on phones: chat with formatting,
  replies, reactions, pasted images and search, direct messages, pokes, voice
  with push-to-talk or voice activation, webcams and screen sharing.
- **End-to-end encryption:** messages, reactions, attachments and direct
  messages are always encrypted on the clients; voice and video can be
  (see [docs/e2ee.md](docs/e2ee.md)).
- **Not yet:** native apps (macOS, Windows, mobile), federation, push
  notifications while the browser is closed.

A native Windows client existed until December 2026 (GPU capture and hardware
encoding, about 50 ms glass to glass at 1440p60). It was removed to focus on
the web client; it is in the git history before its removal.

## Quick start

1. Run a server: follow [docs/self-hosting.md](docs/self-hosting.md) (a Linux host
   with Docker, a DNS name, a few forwarded ports).
2. Open `https://<your domain>/` and create an account. The first account
   creates a group and invites others with the "Invite" button.

## Goals

- Groups (like Discord servers) with channels, roles and per-channel permission overwrites
- Every channel has a text chat; voice and screen sharing can be enabled per channel
- Members may create their own channels within limits set by admins (optionally temporary, like TS3)
- File sharing in channel chats
- Low latency audio (Opus) and screen sharing
- Self-hosting with a single `docker compose` file
- End-to-end encryption; later federation between servers (user ids are `name@domain` from day one)

## Architecture

| Component | Technology |
| --- | --- |
| Server (REST, WebSocket gateway, permissions) | Rust, axum, PostgreSQL |
| Media (voice, screen sharing) | [LiveKit](https://livekit.io) SFU, WebRTC over UDP |
| Web client | static HTML/JS served by the server, vendored livekit-client |
| Native and mobile clients (later) | to be decided |
| Reverse proxy, TLS | Caddy |

The server decides who may do what and encodes it into a signed LiveKit token.
Media flows directly between clients and LiveKit, never through the API server.

No npm: dependencies are managed with Cargo and checked by `cargo deny`.
Any JavaScript that is unavoidable is vendored as a single pinned file with a checksum.

## Repository layout

```
apps/web          web client (static files, no build step)
crates/e2ee       end-to-end encryption formats in Rust (reference for docs/e2ee.md)
crates/protocol   shared types: federated user ids, permission model
crates/server     API server and LiveKit token issuer
deploy/           docker compose stack (Caddy, server, PostgreSQL, LiveKit)
tools/sounds      generator for the notification sounds
```

## Development

Requirements: Rust (stable), Docker.

```sh
cargo test        # integration tests need DATABASE_URL, see below
cargo clippy --all-targets
```

The server's integration tests run against a real PostgreSQL and create a fresh
database per test, so the user needs the `CREATEDB` privilege:

```sh
docker run -d --name tinlink-pg -p 5432:5432 -e POSTGRES_USER=tinlink \
  -e POSTGRES_PASSWORD=tinlink postgres:17
DATABASE_URL=postgres://tinlink:tinlink@localhost/tinlink cargo test
```

Run the full stack locally:

```sh
cd deploy
cp .env.example .env   # set secrets
docker compose up -d --build
curl -k https://localhost/health
```

To run a server that others can reach over the internet (domain, certificates,
port forwarding), follow [docs/self-hosting.md](docs/self-hosting.md).

When the stack runs in Docker inside WSL2 and the browser on Windows, LiveKit would
announce its container address, which Windows cannot reach. Set
`LIVEKIT_NODE_IP` in `deploy/.env` to the WSL address (`hostname -I | cut -d' ' -f1`
inside WSL; it changes when WSL restarts) and run `docker compose up -d` again.

## Server API

All endpoints live under `/api` and use JSON. Authenticated endpoints expect
`Authorization: Bearer <token>` from register or login. Permissions are
serialized as flag names, e.g. `"VIEW_CHANNEL | SEND_MESSAGES"`.

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/auth/register`, `/auth/login`, `/auth/logout` | Accounts and sessions |
| GET | `/users/me` | Current user |
| PUT | `/users/me/password` | Change password `{"current_password","new_password"}`, signs out other sessions |
| GET, POST | `/groups` | My groups (with `unread` and `mention_count`), create a group |
| GET, PATCH, DELETE | `/groups/{id}` | Group details (incl. my permissions and `my_position`), settings, delete (owner) |
| GET | `/groups/{id}/members` | Members with role ids and `online` |
| DELETE | `/groups/{id}/members/{user}` | Leave or kick |
| PUT | `/groups/{id}/members/{user}/timeout` | Timeout `{"minutes": 60, "reason": "..."}` (0 ends it, max 28 days; MUTE_MEMBERS): the member can read and listen, but not write, react, speak or share; members list `timeout_until` |
| GET | `/groups/{id}/bans` | Banned users with reason (BAN_MEMBERS) |
| PUT, DELETE | `/groups/{id}/bans/{user}` | Ban `{"reason"}` (removes the member, invites stop working for them) or lift a ban |
| GET | `/groups/{id}/audit-log?before=&limit=` | Moderation and settings changes, newest first (VIEW_AUDIT_LOG) |
| GET, POST | `/groups/{id}/stickers` | The group's GIF and sticker collection; add `{"name", "image": data URL}` (PNG, JPEG, GIF, WebP up to 2 MB; ATTACH_FILES) |
| DELETE | `/groups/{id}/stickers/{sticker}` | Remove one (uploader or MANAGE_GROUP) |
| PUT, DELETE | `/groups/{id}/members/{user}/roles/{role}` | Assign or remove a role |
| GET, POST | `/groups/{id}/invites` | Usable invites, create an invite (`max_uses`, `expires_in_hours`) |
| DELETE | `/groups/{id}/invites/{code}` | Revoke an invite |
| POST | `/invites/{code}/join` | Join with an invite |
| GET, POST | `/groups/{id}/roles` | Roles |
| PATCH, DELETE | `/groups/{id}/roles/{role}` | Edit or delete a role |
| POST | `/groups/{id}/categories` | Create a category |
| PATCH, DELETE | `/categories/{id}` | Edit a category, delete it (its channels stay, without category) |
| GET, POST | `/groups/{id}/channels` | Visible channels with my permissions, create a channel |
| PATCH, DELETE | `/channels/{id}` | Edit (`name`, `position`, `voice_enabled`, `category_id`, null for none) or delete a channel |
| GET | `/channels/{id}/overwrites` | Permission overwrites |
| PUT, DELETE | `/channels/{id}/overwrites/{role\|member}/{target}` | Set or remove an overwrite |
| GET, POST | `/channels/{id}/messages` | Chat history (`?before=&limit=`), send |
| PATCH, DELETE | `/channels/{id}/messages/{msg}` | Edit (author), delete |
| PUT | `/channels/{id}/read` | Mark read up to `{"message_id"}` (never moves back) |
| PUT | `/channels/{id}/notify` | Own notification level `{"level": "all" \| "mentions" \| "off" \| null}` (null = default: DMs all, channels mentions); returned as `notify` in channel and DM lists; `GET /users/me/notify` lists all set levels |
| POST | `/channels/{id}/attachments` | Upload a file (multipart field `file`), then send its id in `attachment_ids` |
| GET | `/files/{id}?exp=&sig=` | Download via the signed URL included in messages |
| GET, POST | `/dms` | My direct message channels (other user, read state, `unread_count`), open one with `{"user_id"}` |
| GET | `/search?q=&group_id=&channel_id=&before=&limit=` | Search messages the caller can see (every word as a prefix, newest first); hits add `group_id` and `channel_name` |
| GET, PATCH | `/users/me/privacy` | `accept_pokes` and the users I blocked; PATCH `{"accept_pokes": false}` turns pokes off |
| PUT, DELETE | `/users/me/blocks/{user}` | Block or unblock: no pokes, new or further direct messages between the two; clients hide the blocked user's messages |
| GET | `/link-preview?url=` | Title, description, site name and picture (as a data URL) of a public web page, or null; for clients whose user turned previews on. Only http(s) on ports 80/443 to public addresses, at most 3 redirects, 30 per user and minute, cached for an hour |
| GET | `/info` | Server version and source code URL |
| POST | `/channels/{id}/voice-token` | LiveKit token for the channel's voice room |
| PUT | `/groups/{id}/members/{user}/voice-mute` | Server-side mute `{"muted":true}` (MUTE_MEMBERS) |
| POST | `/channels/{id}/voice/{user}/disconnect` | Disconnect from voice (MOVE_MEMBERS, or yourself) |
| POST | `/channels/{id}/voice/{user}/move` | Move to another voice channel `{"to":"..."}` (MOVE_MEMBERS) |

Live updates come over a WebSocket at `/api/gateway`. The client first sends
`{"type":"auth","token":"..."}` and receives `{"type":"ready"}`, then events such as
`message_created`, `channel_updated`, `member_joined` or `group_updated` (refetch
channels and permissions). Events are filtered by the receiver's permissions. On
`{"type":"resync"}` the client fell behind and should reload its state.

A user with an open gateway connection is online; `presence_changed`
(`{"online":true|false}`, once per shared group) announces changes. While typing,
clients send `{"type":"typing","channel_id":"..."}` every few seconds; others who
can see the channel receive a `typing` event (`user_id`, `data.name`) and show it
for about five seconds or until that user's message arrives.

Direct messages are channels without a group between exactly two users. A new
conversation needs a shared group; existing ones stay open. Messages, uploads,
read markers and the messages endpoints work as in group channels, without
mentions or moderation. Their events carry no `group_id` and reach only the two
participants; a `message_created` for an unknown channel means a new
conversation, so clients refetch `/dms`.

LiveKit reports joins and leaves via webhooks (`/api/livekit/webhook`, signed with
the API secret). The channel list includes who is in which voice channel, and
gateway events `voice_joined` / `voice_left` keep clients current. Temporary
channels are deleted when their room finishes, or after 10 minutes if nobody joined.

Moderation uses the LiveKit server API at `LIVEKIT_INTERNAL_URL` (in compose
`http://livekit:7880`). Moderators can only act on members with a lower role. A
server mute removes the microphone from the member's grant immediately and from
future tokens. After role, overwrite or mute changes the server updates the grants
of connected participants and disconnects anyone who lost access. A move
disconnects the member and sends `voice_moved` (`{"from","to"}`), so the client
joins the target room.

Uploaded files are stored in `TINLINK_FILES_DIR` (default `/data/files`, limit
`TINLINK_MAX_UPLOAD_MB`, default 25). Messages carry signed download URLs valid for
about a day; images and a few media types are shown inline, everything else is
served as a download. Uploads never attached to a message are removed after an hour.
Each user may keep `TINLINK_USER_QUOTA_MB` (default 1024, 0 = no limit) of files in
total. `GET /api/users/me/files` lists one's own uploads with quota and usage (plus
their messages, whose encrypted bodies carry the file names); `DELETE
/api/users/me/files/{id}` deletes one and leaves its message without it.

Messages carry `mentions`: the ids of group members mentioned with `@name` who can
see the channel (recomputed on edit). The channel list includes the caller's read
state per channel: `last_message_id`, `last_read_id` and `mention_count` (unread
mentions). A channel is unread when `last_message_id` is greater than
`last_read_id`; your own messages count as read.

Rules worth knowing:

- The group owner has all permissions. Each group has an `@everyone` role whose id
  equals the group id.
- Roles have a position; members can only manage roles below their highest role and
  only grant permissions they hold.
- Members with `CREATE_OWN_CHANNELS` can create channels in categories with
  `allow_user_channels` (a new group has a "Rooms" category), up to
  `user_channel_limit` per member, and get moderation rights in their channels.
- Registration is open by default; set `TINLINK_OPEN_REGISTRATION=false` to allow
  only the first account.

## Web client

`apps/web` is a browser client without a build step: plain HTML, CSS and ES
modules plus one vendored, checksummed copy of
[livekit-client](apps/web/vendor/README.md). The server serves it from
`TINLINK_WEB_DIR` (default `/app/web`, which the Docker image contains) with a
strict Content Security Policy, so it is reachable at `https://<your domain>/`
and talks to the API on the same origin.

It covers chat with unread markers, @mentions with notifications, edit and
delete, formatting, replies, reactions, uploads and pasted images, direct
messages, pokes, client-side search of the decrypted history, online status and
typing indicators, voice with push-to-talk or voice activation and an
adjustable threshold, per-person volume, webcams, screen sharing with
selectable resolution and frame rate, moderation, password change, and group
settings for roles, members, categories, channel permissions and invites. Two
browser limits remain: push-to-talk only works while the tab has focus, and
screen sharing uses the browser's encoder. Below 720 px wide the layout
switches to phones (drawers for channels and members). `LIVEKIT_PUBLIC_URL` must be a `wss://` URL,
since an HTTPS page may not open plain WebSocket connections.

Voice settings also offer "Low-latency playback" (asks the browser for a 0 ms
receive buffer target instead of its adaptive default) and, for screen sharing,
what to optimise for (motion or sharpness) and what to give up first when the
link is busy (frame rate or resolution). The defaults keep the browser's own
behaviour.

Tests of the pure logic run with `node --test apps/web/tests/*.test.js`.

## Roadmap

1. Core server, permissions, files, web client (done)
2. End-to-end encryption of messages, files and media (done)
3. Moderation: bans, timeouts, audit log (done)
4. Push notifications and an installable web app for phones
5. Native clients, then federation

## License

Tinlink is licensed under the [GNU Affero General Public License v3.0](LICENSE)
(`AGPL-3.0-only`). If you run a modified version as a service, you must publish
your changes.

The protocol crate (`crates/protocol`) is dual-licensed under
[MIT](crates/protocol/LICENSE-MIT) or [Apache-2.0](crates/protocol/LICENSE-APACHE),
so third-party clients can use it freely.

All dependencies use permissive licenses; this is enforced in CI by `cargo deny`.
