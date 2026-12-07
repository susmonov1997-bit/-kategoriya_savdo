-- =====================================================================
-- 025_kpi.sql — oylik KPI'lar (kategoriya kesimida) va ular uchun kunlik nematritsa SKU yig'indisi
-- =====================================================================

-- Nematritsa qoldig'i — tovar darajasida (kunlik, bir marta hisoblanadi; mx_dsum_meta: p — filiallar, q — omborlar).
--   b — filiallardagi (filial matritsasida yo'q), w — omborlardagi (ombor filiallarining birortasi matritsasida ham yo'q).
--   KPI «nematritsa variant soni» = shu kun shu kategoriyada nechta turli tovar; «$» — usd yig'indisi.
CREATE TABLE IF NOT EXISTS mx_osku (
    kind         CHAR(1) NOT NULL,      -- b | w
    snap_date    DATE NOT NULL,
    category_id  INT  NOT NULL,
    product_id   BIGINT NOT NULL,
    qty          FLOAT8 NOT NULL,
    usd          FLOAT8 NOT NULL,
    PRIMARY KEY (kind, snap_date, product_id)
);
CREATE INDEX IF NOT EXISTS ix_mx_osku_cat ON mx_osku (snap_date, category_id);

-- qoldiq yuklansa/almashsa — tovar darajasidagi yig'indi ham qayta hisoblanadi
CREATE OR REPLACE FUNCTION mx_dsum_inval_b() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM mx_dsum_meta WHERE kind IN ('m', 'b', 'p') AND snap_date IN (SELECT DISTINCT snap_date FROM tt);
    RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION mx_dsum_inval_w() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM mx_dsum_meta WHERE kind IN ('w', 'q') AND snap_date IN (SELECT DISTINCT snap_date FROM tt);
    RETURN NULL;
END $$;

-- ---------------------------------------------------------------------
-- KPI: oy × kategoriya × ko'rsatkich × joy
--   metric:    ox_usd — nematritsa qoldiq, $ | ox_sku — nematritsa variant (SKU) soni
--   scope:     b — filiallar (asosiy) | w — omborlar | a — filial + ombor
--   goal_type: value — oy oxiridagi qiymat (≤ goal) | pct — oy boshiga nisbatan % kamayish (goal = 20 → −20%)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS kpi_items (
    id           SERIAL PRIMARY KEY,
    month        DATE NOT NULL,                 -- oyning 1-sanasi
    category_id  INT  NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
    metric       TEXT NOT NULL CHECK (metric IN ('ox_usd', 'ox_sku')),
    scope        CHAR(1) NOT NULL DEFAULT 'b' CHECK (scope IN ('b', 'w', 'a')),
    goal_type    TEXT NOT NULL CHECK (goal_type IN ('value', 'pct')),
    goal         NUMERIC(20, 4) NOT NULL,
    note         TEXT,
    created_by   BIGINT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_by   BIGINT,
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    upload_id    INT,
    UNIQUE (month, category_id, metric, scope)
);
CREATE INDEX IF NOT EXISTS ix_kpi_month ON kpi_items (month);

DROP TRIGGER IF EXISTS trg_fact_bump ON kpi_items;
CREATE TRIGGER trg_fact_bump AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON kpi_items
    FOR EACH STATEMENT EXECUTE FUNCTION fact_bump_version();

ALTER TABLE uploads DROP CONSTRAINT IF EXISTS uploads_kind_check;
ALTER TABLE uploads ADD CONSTRAINT uploads_kind_check
    CHECK (kind IN ('products','branches','sales','bonus','owners','plan','stock_branch','stock_wh','receipts','sup_rules',
                    'ship','ship_map','kpi'));
