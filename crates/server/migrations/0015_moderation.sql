-- Moderation: bans, timeouts and an audit log per group.

-- A banned user is removed from the group and cannot join again until
-- unbanned.
CREATE TABLE group_bans (
    group_id   UUID NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    banned_by  UUID REFERENCES users(id) ON DELETE SET NULL,
    reason     TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (group_id, user_id)
);

-- Until then the member may read but not write, react, speak or share.
ALTER TABLE members ADD COLUMN timeout_until TIMESTAMPTZ;

-- Who did what to whom; `details` holds names and values at the time.
CREATE TABLE audit_log (
    id         UUID PRIMARY KEY,
    group_id   UUID NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    actor_id   UUID REFERENCES users(id) ON DELETE SET NULL,
    action     TEXT NOT NULL,
    target_id  UUID REFERENCES users(id) ON DELETE SET NULL,
    details    JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_group ON audit_log (group_id, id DESC);
