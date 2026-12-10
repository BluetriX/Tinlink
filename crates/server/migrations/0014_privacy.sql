-- Users can block others: a blocked user cannot poke the blocker, open or
-- write in a direct message with them, and clients hide their messages.
CREATE TABLE user_blocks (
    blocker_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    blocked_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (blocker_id, blocked_id),
    CHECK (blocker_id <> blocked_id)
);
CREATE INDEX user_blocks_blocked ON user_blocks (blocked_id);

-- Whether others may poke this user at all.
ALTER TABLE users ADD COLUMN accept_pokes BOOLEAN NOT NULL DEFAULT TRUE;
