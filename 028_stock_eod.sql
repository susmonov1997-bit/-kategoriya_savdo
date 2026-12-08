-- 028_stock_eod.sql — avval yuklangan filial qoldig'i fayllari: «…qoldiqlar_YYYY-MM-DD_<13 xonali vaqt>.xlsx»
-- kun yakuni hisoboti (ertasi kuni ertalab olingan) — qoldiq sanasi nomdagi sana + 1 (loaders_stock._snap bilan bir xil).
CREATE TEMP TABLE _eod ON COMMIT DROP AS
SELECT u.id upload_id
FROM uploads u
WHERE u.kind = 'stock_branch' AND u.file_name ~ '(20\d\d)[-_.](\d\d)[-_.](\d\d)' AND u.file_name ~ '(^|\D)1[6-9]\d{11}(\D|$)'
  AND (to_timestamp(substring(u.file_name from '(?:^|\D)(1[6-9]\d{11})(?:\D|$)')::bigint / 1000.0) AT TIME ZONE 'Asia/Tashkent')::date
      > to_date(regexp_replace(substring(u.file_name from '(20\d\d[-_.]\d\d[-_.]\d\d)'), '[_.]', '-', 'g'), 'YYYY-MM-DD');

CREATE TEMP TABLE _eod_d ON COMMIT DROP AS
SELECT DISTINCT snap_date d FROM stock_branch WHERE upload_id IN (SELECT upload_id FROM _eod);
-- matritsa bajarilishi tarixi (▲▼) — shu sanalar ham bir kun suriladi
DELETE FROM matrix_daily WHERE snap_date IN (SELECT d + 1 FROM _eod_d) AND snap_date NOT IN (SELECT d FROM _eod_d);
UPDATE matrix_daily SET snap_date = snap_date + 100000 WHERE snap_date IN (SELECT d FROM _eod_d);
UPDATE matrix_daily SET snap_date = snap_date - 99999 WHERE snap_date > DATE '2200-01-01';
-- yuklash tarixidagi sana
UPDATE uploads SET report = jsonb_set(jsonb_set(report, '{snap_date}', to_jsonb(((report->>'snap_date')::date + 1)::text)),
                                      '{dates}', jsonb_build_array(((report->>'snap_date')::date + 1)::text))
WHERE id IN (SELECT upload_id FROM _eod) AND report ? 'snap_date';

-- nishon sanada boshqa (eski) fayldan qolgan bir xil qatorlar bo'lsa — siljitilgani ustun
-- (yuklashdagi kabi: shu sana × filial to'liq almashtiriladi)
DELETE FROM stock_branch t
WHERE t.upload_id NOT IN (SELECT upload_id FROM _eod)
  AND (t.snap_date, t.branch_id) IN (SELECT DISTINCT s.snap_date + 1, s.branch_id FROM stock_branch s
                                     WHERE s.upload_id IN (SELECT upload_id FROM _eod));
-- ikki bosqichda (bir-biriga ketma-ket kunlar to'qnashmasin)
UPDATE stock_branch SET snap_date = snap_date + 100000 WHERE upload_id IN (SELECT upload_id FROM _eod);
UPDATE stock_branch SET snap_date = snap_date - 99999 WHERE upload_id IN (SELECT upload_id FROM _eod);
UPDATE stock_pending SET snap_date = snap_date + 100000 WHERE kind = 'b' AND upload_id IN (SELECT upload_id FROM _eod);
DELETE FROM stock_pending t USING stock_pending s
WHERE s.kind = 'b' AND t.kind = 'b' AND s.snap_date > DATE '2200-01-01' AND t.snap_date = s.snap_date - 99999
  AND t.loc_key = s.loc_key AND t.product_id = s.product_id;
UPDATE stock_pending SET snap_date = snap_date - 99999 WHERE kind = 'b' AND snap_date > DATE '2200-01-01';
-- kunlik matritsa yig'indilari — hammasi qayta hisoblanadi
DELETE FROM mx_dsum_meta;
