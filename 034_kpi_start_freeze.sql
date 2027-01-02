-- =====================================================================
-- 034_kpi_start_freeze.sql — KPI oy boshidagi «toza» nematritsa tarkibini qotirish.
--   Matritsa oy davomida o'zgarsa ham, oy boshidagi (boshlang'ich qoldiq sanasidagi) qaysi tovar toza
--   nematritsa ekanligi birinchi hisoblangan holatida qoladi. Summalar/dona har safar qoldiqdan o'qiladi.
--   Boshlang'ich sana o'zgarsa (oldingi sanadagi qoldiq keyin yuklansa) — yangi sana uchun qayta qotiriladi.
-- =====================================================================
CREATE TABLE IF NOT EXISTS kpi_start_z (
    month        DATE    NOT NULL,      -- oyning 1-sanasi
    kind         CHAR(1) NOT NULL,      -- b — filiallar | w — omborlar
    category_id  INT     NOT NULL,
    snap_date    DATE    NOT NULL,      -- qotirilgan boshlang'ich qoldiq sanasi
    pids_all     BIGINT[] NOT NULL,     -- o'sha sanada qoldig'i bo'lgan tovarlar
    pids_z       BIGINT[] NOT NULL,     -- ulardan «toza» nematritsa deb topilganlari
    frozen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (month, kind, category_id)
);
