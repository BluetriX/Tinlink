-- GIFs and stickers each group collects for itself; served from `images`
-- like icons, so no outside GIF service is needed.
CREATE TABLE stickers (
    id         UUID PRIMARY KEY,
    group_id   UUID NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    image_id   UUID NOT NULL REFERENCES images(id),
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (group_id, name)
);
