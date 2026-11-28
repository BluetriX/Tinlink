-- Emoji reactions on messages. `content` is an end-to-end encrypted
-- envelope (docs/e2ee.md) holding the emoji, which only clients can open.
CREATE TABLE message_reactions (
    id         UUID PRIMARY KEY,
    message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    content    TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX message_reactions_message_id ON message_reactions(message_id, id);
