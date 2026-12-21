"""Kutayotgan SKU'lar uchun taklif: spravochnikdagi eng o'xshash tovar (shu kategoriya ichidan) va undan
ko'chiriladigan brend, status, xususiyatlar. Nomdagi raqamlar (diagonal, kg, litr…) son turidagi xususiyatga
mos kelsa — tekshiriladi: o'xshash tovar nomidagi raqam bu tovar nomida boshqacha bo'lsa, nomdagisi olinadi va
taklif «ishonchli» hisoblanmaydi (avtomatik ✓ qo'yilmaydi).

Tezlik: rapidfuzz (C); bo'lmasa — difflib.
"""
from __future__ import annotations

import json
import re

from loaders_common import name_key

AUTO = 90                       # o'xshashlik rangi: shu % va undan yuqori — yashil (faqat ko'rsatish uchun)
_HARD = re.compile(r"mos emas|brend nomda")   # hal qilinmagan ogohlantirishlar — belgi avtomatik qo'yilmaydi
MIN = 60                        # bundan past — taklif yo'q
_NUM = re.compile(r"\d+(?:[.,]\d+)?")

try:
    from rapidfuzz import fuzz, process

    def _top(q: str, keys: list[str], k: int = 8):
        return [(r[2], r[1]) for r in process.extract(q, keys, scorer=fuzz.ratio, limit=k, score_cutoff=MIN)]
except ImportError:                                   # pragma: no cover
    import difflib

    def _top(q: str, keys: list[str], k: int = 8):
        res = []
        for i, key in enumerate(keys):
            sm = difflib.SequenceMatcher(None, q, key)
            if sm.real_quick_ratio() * 100 < MIN or sm.quick_ratio() * 100 < MIN:
                continue
            sc = sm.ratio() * 100
            if sc >= MIN:
                res.append((i, sc))
        return sorted(res, key=lambda x: -x[1])[:k]


def _lk(v) -> str:
    from matrix_sync import loose_key
    return loose_key(v) or ""


def _nums(s: str | None) -> list[float]:
    out = []
    for x in _NUM.findall(s or ""):
        try:
            out.append(float(x.replace(",", ".")))
        except ValueError:
            pass
    return out


# --- nomdagi aniq qiymatlar: «20 л», «18000 BTU», «43"», «2000 Вт» … -----------------------------------------
_UNIT_TOK = re.compile(r"(\d+(?:[.,]\d+)?)\s*(\"|″|''|[a-zа-яё]{1,6}\.?)", re.I)
_UNIT_SYN = {"l": "л", "lt": "л", "ltr": "л", "litr": "л", "литр": "л", "литра": "л", "литров": "л", "л.": "л",
             "w": "вт", "вт.": "вт", "kw": "квт", "kg": "кг", "кг.": "кг", "″": '"', "''": '"', "дюйм": '"',
             "дюймов": '"', "inch": '"', "btu": "btu", "бту": "btu", "sm": "см", "cm": "см", "см.": "см",
             "mm": "мм", "mah": "mah", "мач": "mah", "m2": "м2", "м²": "м2"}


def _unit(u: str) -> str:
    u = u.lower()
    return _UNIT_SYN.get(u, _UNIT_SYN.get(u.rstrip("."), u.rstrip(".")))


def _utoks(name) -> list[tuple[float, str]]:
    out = []
    for n, u in _UNIT_TOK.findall(str(name or "")):
        try:
            out.append((float(n.replace(",", ".")), _unit(u)))
        except ValueError:
            pass
    return out


def _numval(v):
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return float(v)
    try:
        return float(str(v).strip().replace(",", "."))
    except (TypeError, ValueError):
        return None


def _learn(rows, slots, units) -> dict[int, list[tuple[str, int]]]:
    """Kategoriya tovarlaridan: qaysi xususiyat nomda qaysi birlik bilan yoziladi (masalan Хажми ← «20 л»,
    Размер ← «18000 BTU» ÷ 1000). Qoida: kamida 3 ta tovarda tasdiqlangan va 85%+ to'g'ri. Xususiyat birligi
    (category_attributes.unit) — tayyor qoida (masalan «л»)."""
    hit: dict = {}
    tot: dict = {}
    toks = [(_utoks(r["name"]), _js(r["attrs"])) for r in rows]
    for t, a in toks:
        for slot in slots:
            v = _numval(a.get(f"a{slot}"))
            if v is None:
                continue
            for n, u in t:
                for sc in (1, 1000):
                    tot[(slot, u, sc)] = tot.get((slot, u, sc), 0) + 1
                    if abs(n / sc - v) < 1e-9:
                        hit[(slot, u, sc)] = hit.get((slot, u, sc), 0) + 1
    rules: dict[int, list] = {}
    for (slot, u, sc), h in hit.items():
        if h >= 3 and h / tot[(slot, u, sc)] >= 0.85:
            rules.setdefault(slot, []).append((u, sc, h))
    ucount: dict = {}
    for slot in slots:
        u = _unit(units.get(slot) or "")
        ucount[u] = ucount.get(u, 0) + 1
    for slot in slots:
        u = _unit(units.get(slot) or "")
        if u and ucount[u] == 1 and u in set(_UNIT_SYN.values()) | {"btu", "квт", "мм"} and not any(r[0] == u and r[1] == 1 for r in rules.get(slot, [])):
            rules.setdefault(slot, []).append((u, 1, 0))
    return {k: [(u, sc) for u, sc, _ in sorted(v, key=lambda r: -r[2])] for k, v in rules.items()}


def _exact(name, rules: dict) -> dict[int, float]:
    """Tovar nomidan qoidalar bo'yicha aniq qiymatlar: {slot: qiymat}."""
    t = _utoks(name)
    out = {}
    for slot, rs in rules.items():
        for u, sc in rs:
            ns = {n / sc for n, uu in t if uu == u}
            if len(ns) == 1:
                out[slot] = ns.pop()
                break
    return out


def _fmt(nv, like):
    """Qiymatni nomzoddagi ko'rinishda: son → son, matn → matn."""
    nv = int(nv) if nv == int(nv) else nv
    return nv if not isinstance(like, str) else f"{nv:g}".replace(".", ",") if isinstance(nv, float) else str(nv)


SPAN = 12                       # eng o'xshashidan shuncha % pastgacha raqami mos nomzod afzal


def _check(c, pn: list[float], cid, types, anames, exact: dict | None = None):
    """Nomzod xususiyatlari va nomdagi raqamlar: (attrs, ogohlantirishlar, nomdan olingan slotlar).

    Son turidagi qiymat nomzod nomida bor, tovar nomida yo'q bo'lsa — tovar nomidagi mos raqam olinadi:
    raqamlar soni teng bo'lsa — o'sha o'rindagisi (A65LU8500 → A85LU9500: 65 → 85), aks holda yagona farqli raqam."""
    attrs = {int(k[1:]): v for k, v in _js(c["attrs"]).items() if k[:1] == "a" and k[1:].isdigit()}
    cn = _nums(c["name"])
    p_only = [x for x in pn if x not in cn]
    warn, fixed = [], set()
    exact = exact or {}
    for slot, v in list(attrs.items()):
        if slot in exact or types.get((cid, slot)) != "number" or isinstance(v, bool) or not isinstance(v, (int, float)):
            continue
        fv = float(v)
        if fv not in cn or fv in pn:
            continue
        an = (anames.get((cid, slot)) or "").lower()
        nv = None
        if len(cn) == len(pn):
            nv = pn[cn.index(fv)]
        elif len(p_only) == 1:
            nv = p_only[0]
        if nv is None:
            warn.append(f"{an}: {v:g} nomga mos emas")
            continue
        attrs[slot] = int(nv) if nv == int(nv) else nv
        fixed.add(slot)
        warn.append(f"{an} farq: {nv:g} ≠ {v:g}")
    # nomdagi aniq qiymat (birligi bilan) — to'g'ridan-to'g'ri qo'yiladi, ogohlantirishsiz
    match = True
    for slot, nv in exact.items():
        old = attrs.get(slot)
        if _numval(old) != nv:
            match = False
            attrs[slot] = _fmt(nv, old if old is not None else (0 if types.get((cid, slot)) == "number" else ""))
            fixed.add(slot)
    return attrs, warn, fixed, match


_WORD = re.compile(r"[^0-9a-zа-яёўқғҳ]+")
_NOBRAND = re.compile(r"^(no ?brands?|noname|no name|без бренда|бренд йўқ|прочие|прочи)$")


def _bk(v) -> str:
    return " ".join(_WORD.sub(" ", str(v or "").lower()).split())


def _brand_index(brands) -> tuple[dict, int]:
    """Spravochnikdagi brendlar: normallashgan yozuv → asl yozuv (eng ko'p uchragani). «No brands» kabilar kirmaydi."""
    idx: dict[str, tuple[str, int]] = {}
    for b, n in brands:
        k = _bk(b)
        if len(k) < 2 or _NOBRAND.match(k):
            continue
        if k not in idx or n > idx[k][1]:
            idx[k] = (b, n)
    return {k: v[0] for k, v in idx.items()}, max((len(k.split()) for k in idx), default=1)


def _brand_in_name(name, idx: dict, span: int) -> str | None:
    """Tovar nomidagi birinchi ma'lum brend (so'z chegarasi bo'yicha; uzunroq yozuv afzal)."""
    w = _bk(name).split()
    for i in range(len(w)):
        for n in range(min(span, len(w) - i), 0, -1):
            b = idx.get(" ".join(w[i:i + n]))
            if b:
                return b
    return None


def _js(v) -> dict:
    return v if isinstance(v, dict) else json.loads(v or "{}")


async def suggest(con, skus: list[dict]) -> dict[int, dict]:
    """skus: [{product_id, name, category, brand}] → {product_id: {sug, attrs, score, auto, warn, category_id}}."""
    if not skus:
        return {}
    cats = {name_key(r["name"]): r["id"] for r in await con.fetch("SELECT id, name FROM categories")}
    cids = sorted({cats[k] for k in (name_key(s.get("category")) for s in skus) if k in cats})
    pool: dict[int, list] = {}
    if cids:
        for r in await con.fetch("""SELECT product_id, name, category_id, brand, status, attrs FROM products
                                    WHERE category_id = ANY($1::int[])""", cids):
            pool.setdefault(r["category_id"], []).append(r)
    keys = {c: [_lk(r["name"]) for r in rows] for c, rows in pool.items()}
    types, anames, order, units = {}, {}, {}, {}
    for r in await con.fetch("""SELECT category_id, slot, data_type, name, unit FROM category_attributes
                                WHERE category_id = ANY($1::int[]) ORDER BY category_id, sort_order, slot""", cids):
        types[(r["category_id"], r["slot"])] = r["data_type"]
        anames[(r["category_id"], r["slot"])] = r["name"]
        order.setdefault(r["category_id"], []).append(r["slot"])
        units[(r["category_id"], r["slot"])] = r["unit"]
    rules = {c: _learn(rows, order.get(c, []), {sl: units.get((c, sl)) for sl in order.get(c, [])}) for c, rows in pool.items()}
    bidx, bspan = _brand_index(await con.fetch(
        "SELECT brand, count(*) n FROM products WHERE brand IS NOT NULL GROUP BY 1"))
    out: dict[int, dict] = {}
    for s in skus:
        cid = cats.get(name_key(s.get("category")))
        rows = pool.get(cid) or []
        if not rows:
            continue
        q = _lk(s.get("name"))
        if not q:
            continue
        top = _top(q, keys[cid])
        if not top:
            continue
        pn = _nums(s.get("name"))
        # bir nechta yaqin nomzoddan: nomdagi raqamlari (diagonal, BTU, kg…) mos kelgani afzal — xususiyatlari
        # (HD/UHD, quvvat…) ham shu o'lchamdagi modelnikidan olinadi. Mos kelgani bo'lmasa — eng o'xshashi, raqam nomdan.
        # brend: fayldagisi → tovar nomidagi ma'lum brend → (bo'lmasa) o'xshash tovarniki
        nb = _brand_in_name(s.get("name"), bidx, bspan)
        brand = s.get("brand") or nb
        best_sc = top[0][1]
        ex = _exact(s.get("name"), rules.get(cid) or {})
        tried = [(i, sc, _check(rows[i], pn, cid, types, anames, ex)) for i, sc in top]
        near = [t for t in tried if t[1] >= best_sc - SPAN]
        same_b = lambda t: bool(brand) and _bk(rows[t[0]]["brand"]) == _bk(brand)  # noqa: E731
        # afzallik: nomdagi aniq qiymatlari (litr, BTU, diagonal…) va raqamlari mos, brendi bir xil → … → eng o'xshashi
        ok = lambda t: not t[2][1]  # noqa: E731
        pick = next((t for f in (lambda t: ok(t) and t[2][3] and same_b(t), lambda t: ok(t) and t[2][3],
                                 lambda t: ok(t) and same_b(t), ok) for t in near if f(t)), None) or tried[0]
        i, score, (attrs, warn, fixed, _m) = pick
        warn = list(warn)
        c = rows[i]
        b_name = False
        if not brand:
            brand = c["brand"]
            # o'xshash tovarning brendi nomda yo'q (va «No brands» emas) — tekshirish kerak
            if brand and not _NOBRAND.match(_bk(brand)):
                warn.append(f"brend nomda yo'q ({brand})")
        elif not s.get("brand"):
            b_name = _bk(brand) != _bk(c["brand"])
        out[s["product_id"]] = {
            "category_id": cid, "score": round(score),
            "sug": {"id": c["product_id"], "name": c["name"], "brand": c["brand"], "status": c["status"]},
            "brand": brand, "bn": b_name, "status": c["status"],
            "attrs": {str(k): v for k, v in attrs.items()},
            # ko'rsatish uchun: xususiyatlar tartibida [qiymat, nomdan olinganmi]
            "vals": [[attrs[k], k in fixed] for k in order.get(cid, []) if attrs.get(k) not in (None, "")],
            "warn": "; ".join(warn) or None,
            # o'xshashi bor va nomdagi qiymatlar/brend hal qilingan bo'lsa — belgilanadi (foizdan qat'i nazar)
            "auto": not any(_HARD.search(w) for w in warn),
        }
    return out


async def name_values(con, name: str, cid: int, src: int | None = None) -> dict:
    """Qo'lda to'ldirish formasi uchun: tovar nomidan olinadigan qiymatlar shu kategoriyada.

    {"attrs": {slot: qiymat}, "brand": nomdagi brend | None}. src — formada tanlangan o'xshash tovar: uning nomidagi
    raqamlar bilan solishtirib (A65LU8500 → A85LU9500) almashtiriladigan qiymatlar ham qo'shiladi."""
    rows = await con.fetch("SELECT product_id, name, category_id, brand, status, attrs FROM products WHERE category_id = $1",
                           cid)
    meta = await con.fetch("""SELECT slot, data_type, name, unit FROM category_attributes WHERE category_id = $1
                              ORDER BY sort_order, slot""", cid)
    slots = [r["slot"] for r in meta]
    types = {(cid, r["slot"]): r["data_type"] for r in meta}
    anames = {(cid, r["slot"]): r["name"] for r in meta}
    ex = _exact(name, _learn(rows, slots, {r["slot"]: r["unit"] for r in meta}))
    attrs = {sl: (int(v) if v == int(v) else v) for sl, v in ex.items()}
    if src:
        c = next((r for r in rows if r["product_id"] == src), None) or await con.fetchrow(
            "SELECT product_id, name, category_id, brand, status, attrs FROM products WHERE product_id = $1", src)
        if c and c["category_id"] == cid:
            a, _w, fixed, _m = _check(c, _nums(name), cid, types, anames, ex)
            attrs.update({sl: a[sl] for sl in fixed})
    bidx, bspan = _brand_index(await con.fetch(
        "SELECT brand, count(*) n FROM products WHERE brand IS NOT NULL GROUP BY 1"))
    return {"attrs": {str(k): v for k, v in attrs.items()}, "brand": _brand_in_name(name, bidx, bspan)}
