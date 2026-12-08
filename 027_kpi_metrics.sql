-- 027_kpi_metrics.sql — KPI ko'rsatkichlari: + toza nematritsa $ (ox_tusd), + boshqa joyda matritsada $ (ox_musd)
ALTER TABLE kpi_items DROP CONSTRAINT IF EXISTS kpi_items_metric_check;
ALTER TABLE kpi_items ADD CONSTRAINT kpi_items_metric_check CHECK (metric IN ('ox_usd', 'ox_tusd', 'ox_musd', 'ox_sku'));
