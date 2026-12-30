-- 033_kpi_toza.sql — KPI faqat toza nematritsa bo'yicha (2026-12-30, Sanjarbek qarori).
-- «Nematritsa $ (hammasi)» va «Boshqa joyda matritsada $» KPI'lari «Toza nematritsa $» ga o'tkaziladi,
-- maqsad raqami o'zgarmaydi. Shu kategoriya/oy/joyda toza KPI allaqachon bo'lsa — o'sha qoladi.
DELETE FROM kpi_items a USING kpi_items b
 WHERE a.metric IN ('ox_usd', 'ox_musd') AND b.metric = 'ox_tusd'
   AND a.month = b.month AND a.category_id = b.category_id AND a.scope = b.scope;
DELETE FROM kpi_items a USING kpi_items b
 WHERE a.metric = 'ox_musd' AND b.metric = 'ox_usd'
   AND a.month = b.month AND a.category_id = b.category_id AND a.scope = b.scope;
UPDATE kpi_items SET metric = 'ox_tusd' WHERE metric IN ('ox_usd', 'ox_musd');
ALTER TABLE kpi_items DROP CONSTRAINT IF EXISTS kpi_items_metric_check;
ALTER TABLE kpi_items ADD CONSTRAINT kpi_items_metric_check CHECK (metric IN ('ox_tusd', 'ox_sku'));
