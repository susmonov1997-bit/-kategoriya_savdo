-- 024_edits.sql — Mini App'da qo'lda o'zgartirish: tovar maydonlari (✏️ Tovarlar) va bog'lanishlar manbai.
-- Qo'lda o'zgartirilgan maydon keyingi spravochnik faylida saqlanib qoladi (fayldagi farq diff'da ko'rsatiladi).

CREATE TABLE IF NOT EXISTS product_edits (
    product_id  BIGINT PRIMARY KEY REFERENCES products(product_id) ON DELETE CASCADE,
    vals        JSONB NOT NULL DEFAULT '{}'::jsonb,   -- {"name": …, "category_id": …, "brand": …, "status": …, "a3": …}
    diff        JSONB NOT NULL DEFAULT '{}'::jsonb,   -- oxirgi spravochnik faylida boshqacha bo'lgan maydonlar: {maydon: fayldagi qiymat}
    diff_upload INT,
    updated_by  BIGINT,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- bog'lanish qanday qilingan: map — «Artel kodi ↔ Товар ид» jadvalidan, manual — Mini App'da qo'lda
ALTER TABLE product_aliases ADD COLUMN IF NOT EXISTS src TEXT;

DROP TRIGGER IF EXISTS trg_fact_bump ON product_edits;
CREATE TRIGGER trg_fact_bump AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON product_edits
    FOR EACH STATEMENT EXECUTE FUNCTION fact_bump_version();
