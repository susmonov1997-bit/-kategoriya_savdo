"""Kutayotgan tovarlar (Mini App «📥 → ⏳ Kutayotgan»): spravochnikda yo'q Товар ИД'larni qo'lda to'ldirish.

Manba — export_missing.pending_report (savdo, qoldiq va matritsadagi ID). Saqlanganda tovar products'ga
qo'shiladi va shu zahoti kutayotgan savdo/qoldiq (pending.resolve_pending) va matritsa (rebind_products) ulanadi.
Excel orqali to'ldirish ham saqlanib qoladi (spravochnik formatida yuklash).

GET  /api/pending/list            ro'yxat (summa bo'yicha)
GET  /api/pending/item/{pid}      forma uchun: tovar, kategoriyalar, taklif kategoriya, o'xshash tovarlar, statuslar
GET  /api/pending/cat/{cid}       kategoriya xususiyatlari (+ bazadagi qiymatlar) va brendlar
POST /api/pending/save            saqlash va ulash
GET  /api/pending/suggest?cat=    kategoriya ichida takliflar (eng o'xshash tovardan)
POST /api/pending/save_bulk       tanlangan takliflarni birdaniga saqlash
POST /api/pending/ignore          fayldagi kategoriyani kuzatilmaydigan qilish / qaytarish
"""
from __future__ import annotations

import difflib
import json
import logging

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from api_auth import User
from api_upload import uploader
from loaders_common import clean_text, name_key, to_number
from pending_suggest import suggest

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api/pending")


async def _report(con) -> dict:
    from export_missing import pending_report
    return await pending_report(con)


def _item(s: dict) -> dict:
    return {"id": s["product_id"], "name": s.get("name"), "category": s.get("category"), "brand": s.get("brand"),
            "sales_days": s.get("days") or 0, "sales_amount": s.get("amount") or 0, "sales_rows": s.get("rows") or 0,
            "stock_qty": s.get("stock_qty") or 0,
            "stock_amount": s.get("stock_amount") or 0, "mx_branches": s.get("mx_branches") or 0}


@router.get("/list")
async def pending_list(request: Request, user: User = Depends(uploader)):
    async with request.app.state.pool.acquire() as con:
        rep = await _report(con)
    skus = rep.get("unknown_skus") or []
    items = [_item(s) for s in skus]
    try:
        async with request.app.state.pool.acquire() as con:
            sug = await suggest(con, skus)
    except Exception:  # noqa: BLE001
        log.exception("Takliflar hisoblanmadi")
        sug = {}
    for x in items:
        g = sug.get(x["id"])
        x["sug"] = (2 if g["auto"] else 1) if g else 0
    # savdo summasi bo'yicha; savdosi yo'qlar — qoldiq summasi bo'yicha (kamayish tartibida)
    items.sort(key=lambda x: (0 if x["sales_amount"] > 0 else 1, -x["sales_amount"], -x["stock_amount"], -x["stock_qty"],
                              -x["mx_branches"]))
    return {"items": items, "branches": len(rep.get("unknown_branches") or []), "ignored": rep.get("ignored") or [],
            "sum": {"amount": sum(x["sales_amount"] for x in items), "stock": sum(x["stock_qty"] for x in items),
                    "mx": sum(1 for x in items if x["mx_branches"])}}


def _lk(v) -> str:
    from matrix_sync import loose_key
    return loose_key(v) or ""


@router.get("/item/{pid}")
async def pending_item(pid: int, request: Request, kirim: str | None = None, user: User = Depends(uploader)):
    async with request.app.state.pool.acquire() as con:
        if await con.fetchval("SELECT 1 FROM products WHERE product_id = $1", pid):
            raise HTTPException(409, "Bu tovar allaqachon spravochnikda bor")
        rep = await _report(con)
        s = next((x for x in rep.get("unknown_skus") or [] if x["product_id"] == pid), None)
        if s is None and kirim:                 # kirim faylidagi nomi topilmagan tovar → yangi tovar sifatida
            k = await con.fetchrow("""SELECT max(product_name) name, max(category) cat, max(brand) brand
                                      FROM receipt_pending WHERE prod_key = $1 AND product_id IS NULL""", kirim)
            if k and k["name"]:
                s = {"product_id": pid, "name": k["name"], "category": k["cat"], "brand": k["brand"]}
        if s is None:
            raise HTTPException(404, "Kutayotganlar ro'yxatida bunday tovar yo'q")
        cats = [dict(r) for r in await con.fetch("SELECT id, name, grp FROM categories ORDER BY grp, name")]
        ck = name_key(s.get("category"))
        cat_id = next((c["id"] for c in cats if name_key(c["name"]) == ck), None)
        # o'xshash tovarlar: shu brend (yo'q bo'lsa — taklif kategoriya) ichidan nom bo'yicha
        brand = clean_text(s.get("brand"))
        if brand:
            cand = await con.fetch("SELECT product_id, name, category_id, brand, status, attrs FROM products "
                                   "WHERE lower(brand) = lower($1) LIMIT 5000", brand)
        else:
            cand = []
        if not cand and cat_id:
            cand = await con.fetch("SELECT product_id, name, category_id, brand, status, attrs FROM products "
                                   "WHERE category_id = $1 LIMIT 5000", cat_id)
        k = _lk(s.get("name"))
        sim = []
        if k:
            for r in cand:
                sc = difflib.SequenceMatcher(None, k, _lk(r["name"])).ratio()
                if sc >= 0.6:
                    sim.append((sc, r))
        sim.sort(key=lambda x: -x[0])
        statuses = [r[0] for r in await con.fetch(
            "SELECT status FROM products WHERE status IS NOT NULL GROUP BY 1 ORDER BY count(*) DESC LIMIT 8")]
    return {"item": _item(s), "categories": cats, "cat_id": cat_id or (sim[0][1]["category_id"] if sim else None),
            "statuses": statuses,
            "similar": [{"id": r["product_id"], "name": r["name"], "category_id": r["category_id"], "brand": r["brand"],
                         "status": r["status"], "score": round(sc * 100),
                         "attrs": r["attrs"] if isinstance(r["attrs"], dict) else json.loads(r["attrs"] or "{}")}
                        for sc, r in sim[:3]]}


@router.get("/nameval")
async def pending_nameval(name: str, cat: int, request: Request, src: int | None = None, user: User = Depends(uploader)):
    """Formada: tovar nomidan olinadigan xususiyatlar (diagonal, litr, BTU…) va brend — tavsiya sifatida."""
    from pending_suggest import name_values
    async with request.app.state.pool.acquire() as con:
        return await name_values(con, name, cat, src)


@router.get("/find")
async def pending_find(q: str, request: Request, cat: int | None = None, user: User = Depends(uploader)):
    """O'xshash tovarni qo'lda qidirish (to'ldirish uchun): nom bo'lagi yoki Товар ИД. Ko'pi 12 ta.
    cat — faqat shu kategoriya ichidan (formada tanlangan kategoriya)."""
    import re as _re
    qs = _re.sub(r"[^0-9a-zа-яёўқғҳ]", "", (q or "").lower())
    if len(qs) < 2:
        return {"items": []}
    async with request.app.state.pool.acquire() as con:
        rows = await con.fetch(
            """SELECT p.product_id, p.name, p.category_id, p.brand, p.status, p.attrs, c.name cname FROM products p
               JOIN categories c ON c.id = p.category_id
               WHERE (regexp_replace(lower(p.name), '[^0-9a-zа-яёўқғҳ]', '', 'g') LIKE '%' || $1 || '%'
                      OR p.product_id::text = $1)
                 AND ($2::int IS NULL OR p.category_id = $2)
               ORDER BY (p.product_id::text = $1) DESC, length(p.name), p.name LIMIT 12""", qs, cat)
    return {"items": [{"id": r["product_id"], "name": r["name"], "category_id": r["category_id"], "brand": r["brand"],
                       "status": r["status"], "cat": r["cname"],
                       "attrs": r["attrs"] if isinstance(r["attrs"], dict) else json.loads(r["attrs"] or "{}")}
                      for r in rows]}


@router.get("/cat/{cid}")
async def pending_cat(cid: int, request: Request, user: User = Depends(uploader)):
    async with request.app.state.pool.acquire() as con:
        attrs = []
        for a in await con.fetch("SELECT slot, name, data_type, unit FROM category_attributes "
                                 "WHERE category_id = $1 ORDER BY sort_order, slot", cid):
            vals = [r[0] for r in await con.fetch(
                "SELECT attrs->>$2 v FROM products WHERE category_id = $1 AND attrs ? $2 "
                "GROUP BY 1 ORDER BY count(*) DESC LIMIT 40", cid, f"a{a['slot']}") if r[0] not in (None, "")]
            attrs.append({"slot": a["slot"], "name": a["name"], "type": a["data_type"], "unit": a["unit"], "values": vals})
        brands = [r[0] for r in await con.fetch(
            "SELECT brand FROM products WHERE category_id = $1 GROUP BY 1 ORDER BY count(*) DESC LIMIT 80", cid)]
    return {"attrs": attrs, "brands": brands}


class SaveReq(BaseModel):
    product_id: int
    name: str
    category_id: int
    brand: str
    status: str | None = None
    attrs: dict[int, str | float | None] = {}
    kirim_key: str | None = None        # kirim faylidagi nom (prod_key) — shu tovarga bog'lanadi


async def _insert(con, req: SaveReq, uid: int) -> None:
    """Bitta tovarni products'ga yozadi (tranzaksiya ichida chaqiriladi). Xato — HTTPException."""
    name, brand = clean_text(req.name), clean_text(req.brand)
    if not name or not brand:
        raise HTTPException(400, "Tovar nomi va brend majburiy")
    types = {r["slot"]: r["data_type"] for r in await con.fetch(
        "SELECT slot, data_type FROM category_attributes WHERE category_id = $1", req.category_id)}
    if not await con.fetchval("SELECT 1 FROM categories WHERE id = $1", req.category_id):
        raise HTTPException(400, "Kategoriya topilmadi")
    attrs = {}
    for slot, v in req.attrs.items():
        if slot not in types or v is None or (isinstance(v, str) and not v.strip()):
            continue
        if types[slot] == "number":
            n = to_number(v)
            attrs[f"a{slot}"] = n if n is not None else str(v).strip()
        else:
            attrs[f"a{slot}"] = clean_text(v)
    ok = await con.fetchval(
        """INSERT INTO products (product_id, name, category_id, brand, status, attrs)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb) ON CONFLICT (product_id) DO NOTHING RETURNING 1""",
        req.product_id, name, req.category_id, brand, clean_text(req.status),
        json.dumps(attrs, ensure_ascii=False))
    if not ok:
        raise HTTPException(409, "Bu tovar allaqachon spravochnikda bor")
    if req.kirim_key:
        await _alias(con, req.kirim_key, req.product_id, uid)


async def _after_save(con, pool) -> tuple[dict, int]:
    """Kutayotgan savdo/qoldiq/matritsani ulash va sales_fact'ni yangilash — bir marta."""
    from matrix_sync import rebind_products
    from pending import resolve_pending

    async with con.transaction():
        res = await resolve_pending(con)
    mx = 0
    try:
        mx = await rebind_products(con)
    except Exception:  # noqa: BLE001
        log.exception("Matritsa ID bo'yicha qayta bog'lanmadi")
    return res, mx


async def _fact(pool) -> None:
    from fact import ensure_fact
    try:
        await ensure_fact(pool)
    except Exception:  # noqa: BLE001
        log.exception("sales_fact qayta qurilmadi — API keyingi so'rovda quradi")


def _res(res: dict, mx: int) -> dict:
    return {"ok": True, "sales_rows": res["rows"], "sales_amount": res["amount"], "stock_rows": res.get("stock_rows", 0),
            "stock_qty": res.get("stock_qty", 0), "mx_rows": mx, "rec_rows": res.get("rec_rows", 0),
            "rec_qty": res.get("rec_qty", 0)}


@router.post("/save")
async def pending_save(req: SaveReq, request: Request, user: User = Depends(uploader)):
    pool = request.app.state.pool
    async with pool.acquire() as con:
        async with con.transaction():
            await _insert(con, req, user.id)
        res, mx = await _after_save(con, pool)
    await _fact(pool)
    log.info("Kutayotgan tovar qo'lda qo'shildi: %s (%s) — user %s", req.product_id, req.name, user.id)
    return _res(res, mx)


# ---------------------------------------------------------------------------
# Tezroq to'ldirish: takliflar, ommaviy saqlash, kuzatilmaydigan kategoriyalar
@router.get("/suggest")
async def pending_suggest(cat: str, request: Request, user: User = Depends(uploader)):
    """Fayldagi kategoriya bo'yicha kutayotgan SKU'lar va har biriga eng o'xshash tovardan taklif."""
    key = name_key(cat) if cat != "—" else None
    async with request.app.state.pool.acquire() as con:
        rep = await _report(con)
        skus = [s for s in rep.get("unknown_skus") or [] if name_key(s.get("category")) == key]
        sug = await suggest(con, skus)
    out = []
    for s in skus:
        x = _item(s)
        x["sug"] = sug.get(s["product_id"])
        out.append(x)
    out.sort(key=lambda x: (0 if x["sales_amount"] > 0 else 1, -x["sales_amount"], -x["stock_amount"], -x["stock_qty"]))
    return {"items": out, "auto": 90}


class BulkReq(BaseModel):
    items: list[SaveReq]


@router.post("/save_bulk")
async def pending_save_bulk(req: BulkReq, request: Request, user: User = Depends(uploader)):
    """Tanlangan takliflarni birdaniga saqlash. Har bir tovar alohida (xatosi qolganlariga ta'sir qilmaydi)."""
    if not req.items:
        raise HTTPException(400, "Hech narsa tanlanmagan")
    if len(req.items) > 500:
        raise HTTPException(400, "Bir martada 500 tadan ko'p emas")
    pool = request.app.state.pool
    saved, errs = 0, []
    async with pool.acquire() as con:
        for it in req.items:
            try:
                async with con.transaction():
                    await _insert(con, it, user.id)
                saved += 1
            except HTTPException as e:
                errs.append({"id": it.product_id, "err": e.detail})
        res, mx = await _after_save(con, pool) if saved else ({"rows": 0, "amount": 0}, 0)
    if saved:
        await _fact(pool)
    log.info("Kutayotgan tovarlar ommaviy qo'shildi: %s ta (%s xato) — user %s", saved, len(errs), user.id)
    return {**_res(res, mx), "saved": saved, "errors": errs}


class IgnoreReq(BaseModel):
    cat: str
    on: bool = True


@router.post("/ignore")
async def pending_ignore(req: IgnoreReq, request: Request, user: User = Depends(uploader)):
    """Fayldagi kategoriyani kuzatilmaydigan qilish (on) yoki qaytarish. Botda bor kategoriyani yashirib bo'lmaydi."""
    name = clean_text(req.cat)
    key = name_key(name)
    if not key:
        raise HTTPException(400, "Kategoriya nomi bo'sh")
    async with request.app.state.pool.acquire() as con:
        if req.on:
            known = {name_key(r[0]) for r in await con.fetch("SELECT name FROM categories")}
            if key in known:
                raise HTTPException(400, "Bu kategoriya botda bor — yashirib bo'lmaydi")
            await con.execute("""INSERT INTO pending_ignore (cat_key, name, created_by) VALUES ($1, $2, $3)
                                 ON CONFLICT (cat_key) DO UPDATE SET name = EXCLUDED.name""", key, name, user.id)
        else:
            await con.execute("DELETE FROM pending_ignore WHERE cat_key = $1", key)
    log.info("Kutayotgan: kategoriya %s %s — user %s", name, "yashirildi" if req.on else "qaytarildi", user.id)
    return {"ok": True}


# ---------------------------------------------------------------------------
# Kirim faylida nomi topilmagan tovarlar (receipt_pending): bog'lash
async def _alias(con, key: str, pid: int, uid: int) -> None:
    """Kirimdagi nom va uning «Товар коди»lari → tovar (keyingi fayllarda o'zi bog'lanadi)."""
    codes = [r[0] for r in await con.fetch("SELECT DISTINCT product_code FROM receipt_pending WHERE prod_key = $1 "
                                           "AND product_code IS NOT NULL", key)]
    await con.executemany(
        """INSERT INTO product_aliases (alias_key, product_id, created_by, src) VALUES ($1, $2, $3, 'manual')
           ON CONFLICT (alias_key) DO UPDATE SET product_id = EXCLUDED.product_id, created_by = EXCLUDED.created_by,
             created_at = now(), src = 'manual'""", [("n:" + key, pid, uid)] + [("c:" + c, pid, uid) for c in codes])


@router.get("/kirim")
async def kirim_list(request: Request, user: User = Depends(uploader)):
    async with request.app.state.pool.acquire() as con:
        # Artel jo'natmalaridagi bog'lanmagan kodlar (kalit «a:<material>»)
        arts = await con.fetch(
            """SELECT material, max(mat_name) name, sum(qty)::float8 qty, coalesce(sum(value_usd), 0)::float8 usd,
                      count(DISTINCT doc_no) docs, min(doc_date) d1, max(doc_date) d2
               FROM sup_ship WHERE product_id IS NULL GROUP BY 1 ORDER BY usd DESC""")
        rows = await con.fetch(
            """SELECT prod_key, max(product_name) name, max(category) cat, max(brand) brand,
                      string_agg(DISTINCT product_code, ', ') codes, sum(qty)::float8 qty,
                      coalesce(sum(value_usd), 0)::float8 usd, count(DISTINCT nullif(order_code, '')) orders,
                      count(DISTINCT loc_key) locs, min(rec_date) d1, max(rec_date) d2
               FROM receipt_pending WHERE product_id IS NULL GROUP BY prod_key ORDER BY usd DESC, qty DESC""")
    return {"items": sorted([{"key": r["prod_key"], "name": r["name"], "cat": r["cat"], "brand": r["brand"], "codes": r["codes"],
                       "qty": r["qty"], "usd": r["usd"], "orders": r["orders"], "locs": r["locs"],
                       "d1": r["d1"], "d2": r["d2"]} for r in rows]
                      + [{"key": "a:" + r["material"], "name": r["name"] or r["material"], "cat": None, "brand": None,
                          "codes": r["material"], "qty": r["qty"], "usd": r["usd"], "orders": r["docs"], "locs": 0,
                          "d1": r["d1"], "d2": r["d2"], "src": "a"} for r in arts], key=lambda x: -(x["usd"] or 0))}


@router.get("/kirim/cand")
async def kirim_cand(key: str, request: Request, user: User = Depends(uploader)):
    if key.startswith("a:"):
        return await _art_cand(request, key[2:])
    async with request.app.state.pool.acquire() as con:
        k = await con.fetchrow("""SELECT max(product_name) name, max(brand) brand, max(category) cat
                                  FROM receipt_pending WHERE prod_key = $1 AND product_id IS NULL""", key)
        if not k or not k["name"]:
            raise HTTPException(404, "Bu tovar endi kutayotganlar ro'yxatida yo'q")
        cand = []
        if k["brand"]:
            cand = await con.fetch("SELECT p.product_id, p.name, c.name cname FROM products p JOIN categories c "
                                   "ON c.id = p.category_id WHERE lower(p.brand) = lower($1) LIMIT 8000", k["brand"])
        if not cand:
            cid = await con.fetchval("SELECT id FROM categories WHERE lower(name) = lower($1)", k["cat"] or "")
            if cid:
                cand = await con.fetch("SELECT p.product_id, p.name, c.name cname FROM products p JOIN categories c "
                                       "ON c.id = p.category_id WHERE p.category_id = $1 LIMIT 8000", cid)
    kk = _lk(k["name"])
    sc = sorted(((difflib.SequenceMatcher(None, kk, _lk(r["name"])).ratio(), r) for r in cand), key=lambda x: -x[0])
    return {"name": k["name"], "similar": [{"id": r["product_id"], "name": r["name"], "cat": r["cname"],
                                            "score": round(s * 100)} for s, r in sc[:3] if s >= 0.5]}


# Artel nomi («Ст м/а AVL-WM7060 B Neo Чёрный») → spravochnik: model kodi + rang
_COL = {"бел": ("white", "оқ", "white"), "чер": ("black", "қора"), "чёр": ("black", "қора"), "сер": ("gray", "grey", "silver", "кулранг"),
        "кор": ("brown", "жигарранг"), "беж": ("beige",), "зол": ("gold",), "син": ("blue",), "крас": ("red",), "кра": ("red",),
        "нерж": ("inox", "steel", "нерж"), "инокс": ("inox",), "inx": ("inox",), "мат": ("mat",), "зел": ("green",),
        "мок": ("asphalt",), "асф": ("asphalt",)}


def _model_tokens(name: str) -> list[str]:
    import re
    out = []
    parts = [re.sub(r"[^0-9a-zа-я]", "", t.lower()) for t in re.split(r"[\s(),/]+", name or "")]
    parts = [c for c in parts if c]
    # «HD 276» — harf va raqam alohida yozilgan bo'lsa, qo'shib ham olinadi (hd276)
    cand = parts + [a + b for a, b in zip(parts, parts[1:]) if re.fullmatch(r"[a-z]{1,5}", a) and re.match(r"\d", b)]
    for c in cand:
        if re.search(r"\d", c) and re.search(r"[a-zа-я]", c) and len(c) >= 4 and not re.fullmatch(r"\d+(кг|л|kw|s)", c):
            out.append(c)
    return sorted(set(out), key=len, reverse=True)


async def _art_cand(request, material: str):
    async with request.app.state.pool.acquire() as con:
        name = await con.fetchval("SELECT max(mat_name) FROM sup_ship WHERE material = $1", material)
        if name is None:
            raise HTTPException(404, "Bu kod jo'natmalarda topilmadi")
        return await _name_cand(con, name)


async def _name_cand(con, name: str) -> dict:
    """Nom (Artel / kirim fayli) → spravochnikdan o'xshashlar: model kodi bo'yicha, rang hisobga olinadi."""
    import re
    if True:
        toks = _model_tokens(name)
        cand = []
        for t in toks[:2]:
            cand = await con.fetch(
                """SELECT p.product_id, p.name, c.name cname FROM products p JOIN categories c ON c.id = p.category_id
                   WHERE regexp_replace(lower(p.name), '[^0-9a-zа-я]', '', 'g') LIKE '%' || $1 || '%' LIMIT 300""", t)
            if cand:
                break
    low = (name or "").lower()
    cols = [v for k, v in _COL.items() if re.search(r"(^|[\s/])" + k, low)]
    kk = _lk(name)

    def score(r):
        n = r["name"].lower()
        s = difflib.SequenceMatcher(None, kk, _lk(r["name"])).ratio() * 0.5 + 0.4
        if cols and any(any(w in n for w in ws) for ws in cols):
            s += 0.1
        return min(s, 0.99)
    sc = sorted(((score(r), r) for r in cand), key=lambda x: -x[0])
    return {"name": name, "similar": [{"id": r["product_id"], "name": r["name"], "cat": r["cname"],
                                        "score": round(s * 100)} for s, r in sc[:5]]}


@router.get("/search")
async def product_search(q: str, request: Request, user: User = Depends(uploader)):
    q = (q or "").strip()
    if len(q) < 2:
        return {"items": []}
    async with request.app.state.pool.acquire() as con:
        pid = int(q) if q.isdigit() else None
        words = [w for w in q.split() if w][:6]
        cond = " AND ".join(f"p.name ILIKE ${i + 2}" for i in range(len(words))) or "FALSE"
        rows = await con.fetch(
            f"""SELECT p.product_id, p.name, c.name cname FROM products p JOIN categories c ON c.id = p.category_id
                WHERE p.product_id = $1 OR ({cond}) ORDER BY p.product_id = $1 DESC, length(p.name) LIMIT 20""",
            pid, *[f"%{w}%" for w in words])
    return {"items": [{"id": r["product_id"], "name": r["name"], "cat": r["cname"]} for r in rows]}


class BindReq(BaseModel):
    key: str
    product_id: int


@router.post("/kirim/bind")
async def kirim_bind(req: BindReq, request: Request, user: User = Depends(uploader)):
    from pending import resolve_pending
    async with request.app.state.pool.acquire() as con:
        if not await con.fetchval("SELECT 1 FROM products WHERE product_id = $1", req.product_id):
            raise HTTPException(404, "Tovar spravochnikda topilmadi")
        if req.key.startswith("a:"):               # Artel kodi → Товар ИД
            from loaders_ship import rebind_ship
            async with con.transaction():
                await con.execute(
                    """INSERT INTO product_aliases (alias_key, product_id, created_by, src) VALUES ($1, $2, $3, 'manual')
                       ON CONFLICT (alias_key) DO UPDATE SET product_id = EXCLUDED.product_id, created_by = EXCLUDED.created_by,
                       created_at = now(), src = 'manual'""", "am:" + req.key[2:], req.product_id, user.id)
                n = await rebind_ship(con)
            log.info("Artel kodi bog'landi: %s → %s (user %s)", req.key, req.product_id, user.id)
            return {"ok": True, "ship_rows": n, "rec_rows": 0, "rec_qty": 0}
        async with con.transaction():
            await _alias(con, req.key, req.product_id, user.id)
            res = await resolve_pending(con)
    log.info("Kirim nomi qo'lda bog'landi: %s → %s (user %s)", req.key, req.product_id, user.id)
    return {"ok": True, "rec_rows": res.get("rec_rows", 0), "rec_qty": res.get("rec_qty", 0)}


# ---------------------------------------------------------------------------
# Bog'langanlar: Artel kodi / kirim nomi → tovar (ko'rish, qayta bog'lash, o'chirish)
@router.get("/bound")
async def bound_list(kind: str, request: Request, q: str = "", limit: int = 60, user: User = Depends(uploader)):
    """kind=art — Artel kodlari ('am:'), kind=kir — kirim nomlari ('n:'). q — kod / nom / tovar / ID bo'yicha."""
    pre = "am:" if kind == "art" else "n:"
    q = (q or "").strip()
    words = [w for w in q.split() if w][:5]
    async with request.app.state.pool.acquire() as con:
        params: list = [pre + "%", min(max(limit, 1), 300)]
        conds = []
        for w in words:
            params += [f"%{w}%", w]
            i = len(params) - 1
            conds.append(f"(a.alias_key ILIKE ${i} OR p.name ILIKE ${i} OR p.product_id::text = ${i + 1} "
                         f"OR s.mat_name ILIKE ${i})")
        rows = await con.fetch(f"""
WITH s AS (SELECT material, max(mat_name) mat_name, count(DISTINCT doc_no) docs, sum(qty)::float8 qty
           FROM sup_ship GROUP BY 1)
SELECT a.alias_key, a.product_id, a.src, a.created_at, a.created_by, p.name pname, c.name cname,
       u.first_name uname, s.mat_name, s.docs, s.qty
FROM product_aliases a JOIN products p USING (product_id) JOIN categories c ON c.id = p.category_id
LEFT JOIN users u ON u.tg_id = a.created_by
LEFT JOIN s ON a.alias_key = 'am:' || s.material
WHERE a.alias_key LIKE $1 {('AND ' + ' AND '.join(conds)) if conds else ''}
ORDER BY (a.src = 'manual') DESC NULLS LAST, a.created_at DESC LIMIT $2""", *params)
        total = await con.fetchval("SELECT count(*) FROM product_aliases WHERE alias_key LIKE $1", pre + "%")
    out = []
    for r in rows:
        k = r["alias_key"]
        out.append({"key": ("a:" if kind == "art" else "n:") + k.split(":", 1)[1], "code": k.split(":", 1)[1],
                    "name": r["mat_name"] if kind == "art" else k.split(":", 1)[1],
                    "pid": r["product_id"], "pname": r["pname"], "cat": r["cname"], "src": r["src"],
                    "by": r["uname"], "at": r["created_at"], "docs": r["docs"], "qty": r["qty"]})
    return {"items": out, "total": total}


class RebindReq(BaseModel):
    key: str                      # a:<material> | n:<nom kaliti>
    product_id: int | None = None  # None — bog'lanishni o'chirish


@router.post("/rebind")
async def rebind(req: RebindReq, request: Request, user: User = Depends(uploader)):
    kind, _, code = req.key.partition(":")
    if kind not in ("a", "n") or not code:
        raise HTTPException(422, "Noto'g'ri kalit")
    akey = ("am:" if kind == "a" else "n:") + code
    async with request.app.state.pool.acquire() as con:
        if req.product_id is not None and not await con.fetchval("SELECT 1 FROM products WHERE product_id = $1",
                                                                 req.product_id):
            raise HTTPException(404, "Tovar spravochnikda topilmadi")
        old = await con.fetchval("SELECT product_id FROM product_aliases WHERE alias_key = $1", akey)
        n = 0
        async with con.transaction():
            if req.product_id is None:
                await con.execute("DELETE FROM product_aliases WHERE alias_key = $1", akey)
                if kind == "a":                 # jo'natmalari — yana «Bog'lanmagan»ga
                    n = int((await con.execute("UPDATE sup_ship SET product_id = NULL WHERE material = $1", code)).split()[-1])
            else:
                await con.execute(
                    """INSERT INTO product_aliases (alias_key, product_id, created_by, src) VALUES ($1, $2, $3, 'manual')
                       ON CONFLICT (alias_key) DO UPDATE SET product_id = EXCLUDED.product_id, created_by = EXCLUDED.created_by,
                       created_at = now(), src = 'manual'""", akey, req.product_id, user.id)
                if kind == "a":
                    from loaders_ship import rebind_ship
                    n = await rebind_ship(con)
    log.info("Bog'lanish o'zgardi: %s %s → %s (user %s)", akey, old, req.product_id, user.id)
    return {"ok": True, "old": old, "rows": n}


@router.get("/bound/cand")
async def bound_cand(key: str, request: Request, user: User = Depends(uploader)):
    """Qayta bog'lash uchun o'xshashlar: Artel kodi — Artel nomidan, kirim nomi — nomning o'zidan."""
    kind, _, code = key.partition(":")
    if kind == "a":
        return await _art_cand(request, code)
    async with request.app.state.pool.acquire() as con:
        return await _name_cand(con, code)


# ---------------------------------------------------------------------------
# ✏️ Tovarlar: spravochnikdagi tovarni fayl yuklamay tahrirlash (024_edits.sql, product_edits.py)
def _attrs_js(v):
    return v if isinstance(v, dict) else json.loads(v or "{}")


@router.get("/prod/search")
async def prod_search(q: str, request: Request, user: User = Depends(uploader)):
    q = (q or "").strip()
    if len(q) < 2:
        return {"items": []}
    async with request.app.state.pool.acquire() as con:
        pid = int(q) if q.isdigit() else None
        words = [w for w in q.split() if w][:6]
        cond = " AND ".join(f"p.name ILIKE ${i + 2}" for i in range(len(words))) or "FALSE"
        rows = await con.fetch(
            f"""SELECT p.product_id, p.name, p.brand, p.status, p.attrs, p.category_id, c.name cname,
                       e.product_id IS NOT NULL edited, COALESCE(e.diff, '{{}}'::jsonb) <> '{{}}'::jsonb has_diff
                FROM products p JOIN categories c ON c.id = p.category_id
                LEFT JOIN product_edits e ON e.product_id = p.product_id
                WHERE p.product_id = $1 OR ({cond}) ORDER BY p.product_id = $1 DESC, length(p.name) LIMIT 30""",
            pid, *[f"%{w}%" for w in words])
        names = {(r["category_id"], r["slot"]): r["name"] for r in await con.fetch(
            "SELECT category_id, slot, name FROM category_attributes WHERE category_id = ANY($1::int[]) AND is_filter",
            list({r["category_id"] for r in rows}))}
    out = []
    for r in rows:
        a = _attrs_js(r["attrs"])
        chips = [f"{names[(r['category_id'], int(k[1:]))]}: {v}" for k, v in a.items()
                 if k[1:].isdigit() and (r["category_id"], int(k[1:])) in names and v not in (None, "")][:4]
        out.append({"id": r["product_id"], "name": r["name"], "brand": r["brand"], "cat": r["cname"],
                    "status": r["status"], "chips": chips, "edited": r["edited"], "diff": r["has_diff"]})
    return {"items": out}


@router.get("/prod/{pid}")
async def prod_get(pid: int, request: Request, user: User = Depends(uploader)):
    async with request.app.state.pool.acquire() as con:
        p = await con.fetchrow("""SELECT p.*, u.file_name, u.finished_at FROM products p
                                  LEFT JOIN uploads u ON u.id = p.upload_id WHERE p.product_id = $1""", pid)
        if not p:
            raise HTTPException(404, "Tovar topilmadi")
        e = await con.fetchrow("SELECT vals, diff, updated_at, updated_by FROM product_edits WHERE product_id = $1", pid)
        cats = [dict(r) for r in await con.fetch("SELECT id, name, grp FROM categories ORDER BY grp, name")]
        statuses = [r[0] for r in await con.fetch(
            "SELECT status FROM products WHERE status IS NOT NULL GROUP BY 1 ORDER BY count(*) DESC LIMIT 8")]
    a = _attrs_js(p["attrs"])
    return {"item": {"id": pid, "name": p["name"], "category_id": p["category_id"], "brand": p["brand"],
                     "status": p["status"], "attrs": {k[1:]: v for k, v in a.items() if k[1:].isdigit()},
                     "file": p["file_name"], "file_at": p["finished_at"]},
            "edits": {"vals": _attrs_js(e["vals"]), "diff": _attrs_js(e["diff"]), "at": e["updated_at"]} if e else None,
            "categories": cats, "statuses": statuses}


class ProdEditReq(BaseModel):
    name: str
    category_id: int
    brand: str
    status: str | None = None
    attrs: dict[int, str | float | None] = {}


@router.post("/prod/{pid}")
async def prod_save(pid: int, req: ProdEditReq, request: Request, user: User = Depends(uploader)):
    import product_edits as PE
    name, brand = clean_text(req.name), clean_text(req.brand)
    if not name or not brand:
        raise HTTPException(400, "Tovar nomi va brend majburiy")
    async with request.app.state.pool.acquire() as con:
        p = await con.fetchrow("SELECT name, category_id, brand, status, attrs FROM products WHERE product_id = $1", pid)
        if not p:
            raise HTTPException(404, "Tovar topilmadi")
        if not await con.fetchval("SELECT 1 FROM categories WHERE id = $1", req.category_id):
            raise HTTPException(400, "Kategoriya topilmadi")
        types = {r["slot"]: r["data_type"] for r in await con.fetch(
            "SELECT slot, data_type FROM category_attributes WHERE category_id = $1", req.category_id)}
        new = {"name": name, "category_id": req.category_id, "brand": brand, "status": clean_text(req.status)}
        for slot, v in req.attrs.items():
            if slot not in types:
                continue
            if v is None or (isinstance(v, str) and not v.strip()):
                new[f"a{slot}"] = None
            elif types[slot] == "number":
                n = to_number(v)
                new[f"a{slot}"] = n if n is not None else str(v).strip()
            else:
                new[f"a{slot}"] = clean_text(v)
        cur = PE.current(p)
        changed = {k: v for k, v in new.items() if not PE.same(cur.get(k), v)}
        if not changed:
            return {"ok": True, "changed": []}
        async with con.transaction():
            await PE.write_fields(con, pid, changed)
            e = await con.fetchrow("SELECT vals, diff FROM product_edits WHERE product_id = $1", pid)
            vals, diff = (_attrs_js(e["vals"]), _attrs_js(e["diff"])) if e else ({}, {})
            vals.update(changed)
            for k in changed:
                diff.pop(k, None)
            await con.execute(
                """INSERT INTO product_edits (product_id, vals, diff, updated_by) VALUES ($1, $2::jsonb, $3::jsonb, $4)
                   ON CONFLICT (product_id) DO UPDATE SET vals = EXCLUDED.vals, diff = EXCLUDED.diff,
                   updated_by = EXCLUDED.updated_by, updated_at = now()""",
                pid, json.dumps(vals, ensure_ascii=False, default=str), json.dumps(diff, ensure_ascii=False, default=str),
                user.id)
            try:                                   # brend / kategoriya o'zgarsa — ta'minotchi qoidasi ham
                from suppliers import refresh
                await refresh(con)
            except Exception:  # noqa: BLE001
                log.exception("Ta'minotchi qayta hisoblanmadi")
    log.info("Tovar qo'lda o'zgartirildi: %s %s (user %s)", pid, list(changed), user.id)
    return {"ok": True, "changed": list(changed)}


class RevertReq(BaseModel):
    field: str                    # name | category_id | brand | status | a<slot> | * (hammasi)


@router.post("/prod/{pid}/revert")
async def prod_revert(pid: int, req: RevertReq, request: Request, user: User = Depends(uploader)):
    """Qo'lda kiritilganni bekor qilish: fayldagi qiymat (diff) yoziladi, maydon qo'lda o'zgartirilganlardan chiqadi."""
    import product_edits as PE
    async with request.app.state.pool.acquire() as con:
        e = await con.fetchrow("SELECT vals, diff FROM product_edits WHERE product_id = $1", pid)
        if not e:
            raise HTTPException(404, "Bu tovarda qo'lda o'zgartirish yo'q")
        vals, diff = _attrs_js(e["vals"]), _attrs_js(e["diff"])
        fields = list(vals) if req.field == "*" else [req.field]
        async with con.transaction():
            back = {k: diff[k] for k in fields if k in diff}
            if back:
                await PE.write_fields(con, pid, back)
            for k in fields:
                vals.pop(k, None)
                diff.pop(k, None)
            if vals:
                await con.execute("UPDATE product_edits SET vals = $2::jsonb, diff = $3::jsonb, updated_at = now() "
                                  "WHERE product_id = $1", pid, json.dumps(vals, ensure_ascii=False, default=str),
                                  json.dumps(diff, ensure_ascii=False, default=str))
            else:
                await con.execute("DELETE FROM product_edits WHERE product_id = $1", pid)
    return {"ok": True, "restored": list(back)}
