-- Per user and channel: when the client shows a desktop notification and
-- plays the message sound. No row means the default (DMs: all, channels:
-- mentions).
CREATE TABLE channel_notify (
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    level      TEXT NOT NULL CHECK (level IN ('all', 'mentions', 'off')),
    PRIMARY KEY (user_id, channel_id)
);
