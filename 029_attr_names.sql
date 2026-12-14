-- 029_attr_names.sql — bir xil ma'noli xususiyatlar bitta nomga (2026-12-14, Sanjarbek tasdiqladi).
-- Xususiyat (slot), diapazonlar va qo'lda kiritilgan qiymatlar o'zgarmaydi — faqat nom/birlik.
-- Keyingi fayllarda eski nomlar ham shu xususiyatga ulanadi (loaders_products.ATTR_ALIASES).
WITH m(cat, old, nname, nunit) AS (VALUES
    (NULL, 'turi', 'Тури', NULL),
    (NULL, 'ранг', 'Ранги', NULL),
    (NULL, 'хажми (л)', 'Хажми', 'литр'),
    (NULL, 'хажм (л)', 'Хажми', 'литр'),
    (NULL, 'хажм (литр)', 'Хажми', 'литр'),
    (NULL, 'хажми', 'Хажми', 'литр'),
    (NULL, 'куввати', 'Куввати', 'Вт'),
    (NULL, 'кувват', 'Куввати', 'Вт'),
    (NULL, 'корпус', 'Корпуси', NULL),
    (NULL, 'урнатилиши', 'Ўрнатилиш тури', NULL),
    (NULL, 'урнатилиш тури', 'Ўрнатилиш тури', NULL),
    (NULL, 'майдон (кв*2)', 'Майдон', 'м²'),
    (NULL, '1-суб: бренд', 'Bluetooth', NULL),
    (NULL, '2-суб: bluetooth', 'Аккумулятор', NULL),
    ('ҳаво намлагичлари', 'кв*2', 'Майдон', 'м²'),
    ('иситгичлар', 'кв*2', 'Куввати', 'Вт'),
    ('иситгичлар', 'размери', 'Тузилиши', NULL),
    ('печка шкафлар', 'размери', 'Хажми', 'литр')
), a AS (
    SELECT ca.category_id, ca.slot, lower(c.name) cat,
           lower(CASE WHEN ca.unit IS NOT NULL AND ca.unit <> '' THEN ca.name || ' (' || ca.unit || ')' ELSE ca.name END) disp,
           lower(ca.name) nm
    FROM category_attributes ca JOIN categories c ON c.id = ca.category_id
    WHERE ca.is_filter                                           -- faqat ko'rinadiganlari (yashirin eski nusxalar tegilmaydi)
), t AS (
    SELECT DISTINCT ON (a.category_id, a.slot) a.category_id, a.slot, m.nname, m.nunit
    FROM a JOIN m ON (m.old = a.disp OR (m.old = a.nm AND position('(' IN m.old) = 0 AND m.nunit IS NULL))
                 AND (m.cat IS NULL OR m.cat = a.cat)
    ORDER BY a.category_id, a.slot, (m.cat IS NULL)          -- kategoriyaga xosi ustun
)
UPDATE category_attributes ca
SET name = t.nname, unit = t.nunit,
    source_col = CASE WHEN t.nunit IS NOT NULL THEN t.nname || ' (' || t.nunit || ')' ELSE t.nname END
FROM t
WHERE ca.category_id = t.category_id AND ca.slot = t.slot
  AND NOT EXISTS (SELECT 1 FROM category_attributes x WHERE x.category_id = ca.category_id AND x.slot <> ca.slot
                  AND x.is_filter AND lower(x.name) = lower(t.nname));
