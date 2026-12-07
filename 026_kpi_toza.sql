-- 026_kpi_toza.sql — KPI «nematritsa variant soni» = faqat «toza» nematritsa: hech bir filial matritsasida yo'q tovarlar.
--   mx_osku.inmx — shu kungi matritsa versiyasida tovar birorta filial matritsasida bormi (true — bor, «toza» emas).
ALTER TABLE mx_osku ADD COLUMN IF NOT EXISTS inmx BOOLEAN;
DELETE FROM mx_osku;
DELETE FROM mx_dsum_meta WHERE kind IN ('p', 'q');      -- kerak bo'lganda qayta hisoblanadi
