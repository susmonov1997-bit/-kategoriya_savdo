-- 031_ship_month.sql — Artel jo'natmalari: hisob oyi (fayl davri). Sanjarbek qarori (2026-12-16): botga yuklangan
-- fayldagi hamma qator fayl oyiga yoziladi (fayldagi eng so'nggi ДатаДокум oyi) — noyabrda ochilgan, lekin dekabr
-- faylida kelgan zakaz dekabrga tushadi. Ta'minot → Oqim davr bo'yicha shu ustundan ajratadi.
ALTER TABLE sup_ship ADD COLUMN IF NOT EXISTS acc_month DATE;
UPDATE sup_ship s SET acc_month = u.m
FROM (SELECT upload_id, date_trunc('month', max(doc_date))::date m FROM sup_ship GROUP BY 1) u
WHERE s.upload_id = u.upload_id AND s.acc_month IS NULL;
CREATE INDEX IF NOT EXISTS ix_sup_ship_acc ON sup_ship (acc_month);
