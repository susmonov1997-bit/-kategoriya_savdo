-- 032_pending_ignore.sql — kuzatilmaydigan kategoriyalar (kutayotganlar ro'yxatida so'ralmaydi), 2026-12-21.
-- Kalit — fayldagi kategoriya nomining name_key'i. Savdo/qoldiq pending jadvallarida saqlanib turadi.
CREATE TABLE IF NOT EXISTS pending_ignore (
    cat_key    TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    created_by BIGINT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
