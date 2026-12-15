"""FastAPI backend — Mini App uchun ma'lumot.

Ishga tushirish:  uvicorn api_main:app --host 0.0.0.0 --port 8000

Endpointlar (hammasi Authorization: tma <initData> talab qiladi):
  GET  /api/meta        kategoriyalar, xususiyatlar, diapazonlar, ma'lumot davri, drill-down tartibi
  POST /api/options     filtr qiymatlari (faceted: har bir filtr qolgan filtrlarga moslashadi)
  POST /api/summary     KPI kartalar: joriy davr, solishtirma davr, o'zgarish
  POST /api/daily       kunlik dinamika (joriy va solishtirma davr kunma-kun)
  POST /api/breakdown   qirqim jadvali: qatorlar o'lchovi (+ ixtiyoriy ustunlar o'lchovi), ulush, ulush o'zgarishi (pp)
  POST /api/share-daily kunlar bo'yicha ulush: tanlangan o'lchovning TOP-N qiymati + "Boshqalar"
  GET  /api/product/{id} SKU kartasi (xususiyatlar)
  POST /api/attributes  xususiyatlar bloklari: har bir xususiyat va brend bo'yicha barcha qiymatlar, ulush va pp
  GET  /api/plan?year=  yillik reja (oy × kategoriya) va fakt (oy × kategoriya): savdo va gross marja
  POST /api/stock/*     qoldiq: signals, map, detail, overview, by (api_stock.py)
"""
from __future__ import annotations

import asyncio
import json
import logging
from collections import OrderedDict
from contextlib import asynccontextmanager
from datetime import timedelta

from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import RedirectResponse
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware

import config
from db import create_pool, migrate
from fact import ensure_fact
from api_auth import User, allowed_categories, current_user
from api_queries import (JOINS, Q, compare_period, delta, dimension, kpi_from, load_attrs, metrics_sql)
from api_schemas import BreakdownRequest, Filters, Kpi
from api_upload import can_upload, router as upload_router
from loaders_common import name_key

log = logging.getLogger(__name__)

LOCATION_PATH = ["region", "cluster", "branch"]
MAX_PIVOT_COLS = 30


async def _warm_loop(app: FastAPI) -> None:
    """Ma'lumot versiyasi o'zgarsa — sales_fact'ni qayta quradi va Matritsa tabini oldindan hisoblaydi (fonda),
    shunda foydalanuvchi birinchi ochganda kutmaydi."""
    import asyncio
    last = None
    await asyncio.sleep(5)
    while True:
        try:
            v = await ensure_fact(app.state.pool)
            if v != last:
                from api_kpi import prewarm as prewarm_kpi
                from api_matrix import prewarm
                try:
                    log.info("KPI oldindan hisoblandi: %.1f s", await prewarm_kpi(app))
                except Exception:  # noqa: BLE001
                    log.exception("KPI oldindan hisoblash xatosi")
                sec = await prewarm(app)
                sec2 = await prewarm_main(app)
                last = v
                log.info("Oldindan hisoblandi: matritsa %.1f s, savdo/qoldiq %.1f s (versiya %s)", sec, sec2, v)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            log.exception("Oldindan hisoblash xatosi")
        await asyncio.sleep(20)


async def prewarm_main(app: FastAPI) -> float:
    """Ilova ochilganda so'raladigan standart ko'rinishlar («Barcha kategoriyalar», filtrsiz): shu oy va shu yil —
    Umumiy, Qirqim, Tovarlar, Qoldiq. Natija keshga tushadi; birinchi ochish ham darhol bo'ladi."""
    import time
    from datetime import date as _d
    from types import SimpleNamespace
    from api_stock import StockReq, signals, stock_by
    t0 = time.time()
    span = await app.state.pool.fetchrow("SELECT min(sale_date) d1, max(sale_date) d2 FROM sales_daily")
    if not span or not span["d2"]:
        return 0.0
    d1, d2 = span["d1"], span["d2"]
    req, u = SimpleNamespace(app=app), User(id=0, is_admin=True, level="admin")
    await cached(req, u, "meta", None, lambda: _meta_core(req, u))
    month = dict(scope="a:", date_from=max(d2.replace(day=1), d1), date_to=d2, compare="mom")
    year = dict(scope="a:", date_from=max(_d(d2.year, 1, 1), d1), date_to=d2, compare="yoy")
    for F in (month, year):
        await summary(Filters(**F), req, u)
        await daily(Filters(**F), req, u)
        await breakdown(BreakdownRequest(**F, rows="category", sort="amount", limit=500), req, u)
    await breakdown(BreakdownRequest(**month, rows="region", sort="amount", desc=True, limit=500), req, u)
    await attributes(Filters(**month), req, u)
    await breakdown(BreakdownRequest(**month, rows="sku", sort="amount", limit=10), req, u)
    for dim in ("category", "all", "region"):
        await stock_by(StockReq(**month, dim=dim), req, u)
    await signals(StockReq(**month, loc="all", limit=30), req, u)
    return time.time() - t0


@asynccontextmanager
async def lifespan(app: FastAPI):
    import asyncio
    app.state.pool = await create_pool()
    await migrate(app.state.pool)
    await ensure_fact(app.state.pool)          # tayyor hisob-kitob jadvali (birinchi ishga tushishda quriladi)
    from suppliers import safe_refresh
    await safe_refresh(app.state.pool)         # ta'minotchilar: yangi spravochnik tovarlari ham qoidadan oladi
    warm = asyncio.create_task(_warm_loop(app), name="warm")
    yield
    warm.cancel()
    await app.state.pool.close()


app = FastAPI(title="Savdo Mini App API", lifespan=lifespan, docs_url="/api/docs", openapi_url="/api/openapi.json")
app.include_router(upload_router)
app.add_middleware(GZipMiddleware, minimum_size=1000)
if config.CORS_ORIGINS:
    app.add_middleware(CORSMiddleware, allow_origins=config.CORS_ORIGINS, allow_methods=["*"], allow_headers=["*"])


async def _check_category(user: User, category_id: int) -> None:
    allowed = await allowed_categories(user)
    if allowed is not None and category_id not in allowed:
        raise HTTPException(403, "Bu kategoriya sizga ochiq emas")


async def scope_ctx(con, f: Filters, user: User) -> tuple[list[int], dict, bool]:
    """Ko'rinish doirasini kategoriyalar ro'yxatiga aylantiradi: c:<id> | g:<guruh> | o:<mas'ul> | a:"""
    kind, _, val = (f.scope or "").partition(":")
    if kind == "c":
        try:
            cid = int(val)
            if not 0 < cid < 2**31:
                raise ValueError
            cats = [r["id"] for r in await con.fetch("SELECT id FROM categories WHERE id = $1", cid)]
        except ValueError:
            raise HTTPException(422, "Noto'g'ri kategoriya")
    elif kind == "g":
        cats = [r["id"] for r in await con.fetch("SELECT id FROM categories WHERE grp = $1", val)]
    elif kind == "o":
        cats = [r["id"] for r in await con.fetch("SELECT id FROM categories WHERE owner = $1", val)]
    elif kind == "a":
        cats = [r["id"] for r in await con.fetch("SELECT id FROM categories")]
    else:
        raise HTTPException(422, "Noto'g'ri doira (scope)")
    allowed = await allowed_categories(user)
    if allowed is not None:
        if kind == "c" and cats and cats[0] not in allowed:
            raise HTTPException(403, "Bu kategoriya sizga ochiq emas")
        cats = [c for c in cats if c in allowed]
    if not cats:
        raise HTTPException(404, "Kategoriya topilmadi")
    multi = kind != "c"
    attrs = {} if multi else await load_attrs(con, cats[0])
    return cats, attrs, multi


# ---------------------------------------------------------------------------
# Kompaniya jami (company_daily, «К»siz) — ulush maxraji. Faqat joy filtrlari qo'llanadi
# (hudud/klaster/filial), tovar filtrlari maxrajga ta'sir qilmaydi.
COMPANY_KEYS = {"region": "b.region_id::text", "cluster": "b.cluster_id::text", "branch": "b.id::text"}


async def company_totals(con, f: Filters, dim: str | None = None) -> dict[str, dict]:
    params: list = []
    p = lambda v: (params.append(v), f"${len(params)}")[1]  # noqa: E731
    c1, c2 = p(f.date_from), p(f.date_to)
    cmp = compare_period(f)
    period = f"e.sale_date BETWEEN {c1} AND {c2}"
    if cmp:
        p1, p2 = p(cmp[0]), p(cmp[1])
        period = f"({period} OR e.sale_date BETWEEN {p1} AND {p2})"
    conds = [period]
    if f.region_ids:
        conds.append(f"b.region_id = ANY({p(f.region_ids)}::int[])")
    if f.cluster_ids:
        conds.append(f"b.cluster_id = ANY({p(f.cluster_ids)}::int[])")
    if f.branch_ids:
        conds.append(f"b.id = ANY({p(f.branch_ids)}::int[])")
    key = COMPANY_KEYS.get(dim or "", "'all'")
    cur = f"e.sale_date BETWEEN {c1} AND {c2}"
    rows = await con.fetch(
        f"""SELECT {key} AS key,
                   sum(e.amount) FILTER (WHERE {cur}) c_amount, sum(e.amount - e.cost) FILTER (WHERE {cur}) c_gross,
                   sum(e.qty) FILTER (WHERE {cur}) c_qty, count(DISTINCT e.sale_date) FILTER (WHERE {cur}) c_days,
                   sum(e.amount) FILTER (WHERE NOT {cur}) p_amount, sum(e.amount - e.cost) FILTER (WHERE NOT {cur}) p_gross,
                   sum(e.qty) FILTER (WHERE NOT {cur}) p_qty, count(DISTINCT e.sale_date) FILTER (WHERE NOT {cur}) p_days
            FROM {'company_enriched_usd' if f.cur == 'usd' else 'company_enriched'} e JOIN branches b ON b.id = e.branch_id
            WHERE {' AND '.join(conds)} GROUP BY 1""", *params)
    return {r["key"]: {k: float(r[k] or 0) for k in ("c_amount", "c_gross", "c_qty", "c_days",
                                                      "p_amount", "p_gross", "p_qty", "p_days")} for r in rows}


@app.get("/api/health")
async def health(request: Request):
    return {"ok": True, "db": await request.app.state.pool.fetchval("SELECT 1") == 1}


# ---------------------------------------------------------------------------
@app.get("/api/meta")
async def meta(request: Request, user: User = Depends(current_user)):
    """Ilova ochilganda — kategoriyalar, xususiyatlar, sanalar. Og'ir qismi (90 kunlik savdo bo'yicha tartib)
    keshlanadi; foydalanuvchiga xos maydonlar har safar qo'shiladi."""
    core = await cached(request, user, "meta", None, lambda: _meta_core(request, user))
    return {**core, "user": {"id": user.id, "name": user.first_name},
            "can_upload": can_upload(user), "max_upload_mb": config.MAX_UPLOAD_MB, "is_admin": user.is_admin}


async def _meta_core(request: Request, user: User) -> dict:
    pool = request.app.state.pool
    allowed = await allowed_categories(user)
    cats = await pool.fetch(
        """SELECT c.id, c.grp, c.name, c.owner, count(p.*) skus,
                  max(r.amount) recent
           FROM categories c LEFT JOIN products p ON p.category_id = c.id
           LEFT JOIN (SELECT p3.category_id, sum(f.amount) amount FROM sales_fact f JOIN products p3 USING (product_id)
                      WHERE f.sale_date > (SELECT max(sale_date) FROM sales_fact) - 90 GROUP BY 1) r ON r.category_id = c.id
           GROUP BY c.id ORDER BY recent DESC NULLS LAST, c.name""")
    attrs = await pool.fetch(
        """SELECT category_id, slot, name, data_type, unit, sort_order FROM category_attributes
           WHERE is_filter ORDER BY category_id, sort_order, slot""")
    ranges = await pool.fetch(
        "SELECT category_id, slot, sort_order, label, lo, hi FROM attribute_ranges ORDER BY category_id, slot, sort_order")
    span = await pool.fetchrow("SELECT min(sale_date) d1, max(sale_date) d2 FROM sales_daily")
    last = await pool.fetchrow(
        "SELECT finished_at FROM uploads WHERE kind='sales' AND status='done' ORDER BY id DESC LIMIT 1")
    rate = await pool.fetchrow("SELECT rate, valid_from FROM fx_rates ORDER BY valid_from DESC LIMIT 1")

    out = []
    for c in cats:
        if allowed is not None and c["id"] not in allowed:
            continue
        a_list = [{
            "slot": a["slot"], "dim": f"attr:{a['slot']}", "name": a["name"], "type": a["data_type"], "unit": a["unit"],
            "ranges": [{"label": r["label"], "lo": r["lo"], "hi": r["hi"]} for r in ranges
                       if r["category_id"] == c["id"] and r["slot"] == a["slot"]],
        } for a in attrs if a["category_id"] == c["id"]]
        out.append({
            "key": f"c:{c['id']}", "kind": "cat", "id": c["id"], "group": c["grp"], "owner": c["owner"],
            "name": c["name"], "skus": c["skus"], "attributes": a_list, "extra_dims": [], "cat_ids": [c["id"]],
            # drill-down: Tovar — xususiyatlar → brend → SKU
            "product_path": [a["dim"] for a in a_list] + ["brand", "sku"],
            # to'liq drill-down: Hudud → Klaster → Filial → xususiyatlar → Brend → SKU
            "drill_path": LOCATION_PATH + [a["dim"] for a in a_list] + ["brand", "sku"],
        })

    def multi_scope(key: str, kind: str, name: str, members: list[dict]) -> dict:
        owners = {m["owner"] for m in members if m["owner"]}
        extra = ["category"] + (["owner"] if len(owners) > 1 else [])
        return {"key": key, "kind": kind, "id": None, "name": name, "group": None, "owner": None,
                "skus": sum(m["skus"] for m in members), "attributes": [], "extra_dims": extra,
                "cat_ids": [m["id"] for m in members], "n_cats": len(members),
                "product_path": ["category", "brand", "sku"],
                "drill_path": LOCATION_PATH + ["category", "brand", "sku"]}

    groups, owners = {}, {}
    for c in out:
        if c["group"]:
            groups.setdefault(c["group"], []).append(c)
        if c["owner"]:
            owners.setdefault(c["owner"], []).append(c)
    scopes = ([multi_scope("a:", "all", "Barcha kategoriyalar", out)] if len(out) > 1 else [])
    scopes += [multi_scope(f"g:{g}", "group", f"Butun {g}", m) for g, m in sorted(groups.items())]
    scopes += [multi_scope(f"o:{o}", "owner", o, m) for o, m in sorted(owners.items())]
    return {
        "categories": out, "scopes": scopes,
        "location_path": LOCATION_PATH,
        "dimensions": {"region": "Hudud", "cluster": "Klaster", "branch": "Filial", "brand": "Brend",
                       "sku": "SKU", "status": "Status", "category": "Kategoriya", "owner": "Mas'ul",
                       "supg": "Ta'minotchi guruhi", "sup": "Ta'minotchi"},
        # ta'minotchilar: guruhlar va ta'minotchi → guruh (filtrdagi daraxt uchun)
        "sup": {"groups": [[r["id"], r["name"]] for r in await pool.fetch("SELECT id, name FROM sup_groups ORDER BY name")],
                "items": [[r["id"], r["name"], r["group_id"]] for r in await pool.fetch(
                    "SELECT id, name, group_id FROM suppliers ORDER BY name")]},
        "data_from": span["d1"], "data_to": span["d2"],
        "last_upload": last["finished_at"] if last else None,
        "plan_years": [r["year"] for r in await pool.fetch("SELECT DISTINCT year FROM sales_plan ORDER BY year")],
        "fx_rate": float(rate["rate"]) if rate else None, "fx_from": rate["valid_from"] if rate else None,
    }



# ---------------------------------------------------------------------------
# Faceted guruhlash: filtri yo'q o'lchovlar BITTA so'rovda (GROUPING SETS), filtri bor o'lchov — alohida
# (o'z filtrisiz). Avval har bir o'lchov uchun alohida to'liq skan qilinardi.
def _active(f: Filters, dim: str):
    if dim.startswith("attr:"):
        return f.attrs.get(int(dim[5:]))
    return {"region": f.region_ids, "cluster": f.cluster_ids, "branch": f.branch_ids, "brand": f.brands,
            "status": f.statuses, "category": f.category_ids, "owner": f.owners, "sku": f.product_ids,
            "supg": f.sup_groups, "sup": f.suppliers}.get(dim)


async def facet_rows(con, f: Filters, attrs, cats, dims: list[str], metrics: bool, with_cmp: bool = True) -> dict:
    sel = (f"{metrics_sql('c', False)}, {metrics_sql('p', False)}" if metrics
           else "sum(x.amount) AS amount")
    free = [d for d in dims if not _active(f, d)]
    groups = ([(None, free)] if free else []) + [(d, [d]) for d in dims if _active(f, d)]
    out: dict[str, list] = {}
    for exclude, ds in groups:
        q = Q(f, attrs, cats)
        cte = q.base_cte(exclude=exclude, with_cmp=with_cmp)
        defs = [dimension(d, attrs) for d in ds]
        if len(ds) == 1:
            dd = defs[0]
            rows = await con.fetch(cte + f"\nSELECT {dd['key']} AS key, {dd['label']} AS label, {dd['sort']} AS sort, "
                                         f"{sel} FROM x {JOINS} GROUP BY 1, 2, 3", *q.params)
            out[ds[0]] = [dict(r) for r in rows]
            continue
        cols = ", ".join(f"{dd['key']} AS k{i}, {dd['label']} AS l{i}, {dd['sort']} AS s{i}, GROUPING({dd['key']}) AS g{i}"
                         for i, dd in enumerate(defs))
        sets = ", ".join(f"({dd['key']}, {dd['label']}, {dd['sort']})" for dd in defs)
        rows = await con.fetch(cte + f"\nSELECT {cols}, {sel} FROM x {JOINS} GROUP BY GROUPING SETS ({sets})", *q.params)
        for i, d in enumerate(ds):
            out[d] = [{**dict(r), "key": r[f"k{i}"], "label": r[f"l{i}"], "sort": r[f"s{i}"]} for r in rows if r[f"g{i}"] == 0]
    return out


# ---------------------------------------------------------------------------
async def _options(f: Filters, request: Request, user: User = Depends(current_user)):
    """Har bir filtr uchun qiymatlar ro'yxati (joriy davrdagi savdo bilan, kamayish tartibida).
    Faceted: masalan hudud tanlansa, filial ro'yxati shu hududnikiga qisqaradi, hudud ro'yxati esa to'liq qoladi."""
    pool = request.app.state.pool
    async with pool.acquire() as con:
        cats, attrs, multi = await scope_ctx(con, f, user)
        dims = (["region", "cluster", "branch"] + (["category", "owner"] if multi else []) + ["brand", "status"]
                + [f"attr:{s}" for s in attrs] + ["supg", "sup"])
        rows_by = await facet_rows(con, f, attrs, cats, dims, metrics=False, with_cmp=False)
        # davrda savdosi yo'q qiymatlar ham (yangi / qo'lda tahrirlangan tovar, faqat qoldiqda bor) — oxirida, 0 bilan:
        # aks holda masalan «Тури: Washtower» filtrda chiqmaydi, Qoldiq/Matritsa tablarida esa kerak
        from api_queries import _attr_cols
        prow = await con.fetch(f"""SELECT DISTINCT p.brand, COALESCE(p.status, '—') status {_attr_cols(attrs)}
                                   FROM products p WHERE p.category_id = ANY($1::int[])""", cats)
        for dim in ["brand", "status"] + [f"attr:{s}" for s in attrs]:
            col = dim if not dim.startswith("attr:") else "d_a" + dim[5:]
            have = {r["key"] for r in rows_by.get(dim, [])}
            seen = set()
            for r in prow:
                v = r[col]
                if v is None or v in have or v in seen:
                    continue
                seen.add(v)
                rows_by.setdefault(dim, []).append({"key": v, "label": v, "amount": 0,
                                                    "sort": r["s_a" + dim[5:]] if dim.startswith("attr:") else None})
        result = {}
        for dim in dims:
            rows = rows_by.get(dim, [])
            if dim.startswith("attr:"):
                rows = sorted(rows, key=lambda r: (r["sort"] is None, r["sort"] or 0, r["label"] or ""))
            else:
                rows = sorted(rows, key=lambda r: -(r["amount"] or 0))
            result[dim] = [{"key": r["key"], "label": r["label"], "amount": float(r["amount"] or 0)} for r in rows]
    return result


# ---------------------------------------------------------------------------
async def _summary(f: Filters, request: Request, user: User = Depends(current_user)):
    pool = request.app.state.pool
    async with pool.acquire() as con:
        cats, attrs, multi = await scope_ctx(con, f, user)

    async def sums():
        q = Q(f, attrs, cats)
        async with pool.acquire() as c:
            return q, await c.fetchrow(q.base_cte() + f"\nSELECT {metrics_sql('c', False)}, {metrics_sql('p', False)}, "
                                       "count(DISTINCT x.sale_date) FILTER (WHERE x.per = 'c') c_days, "
                                       "count(DISTINCT x.sale_date) FILTER (WHERE x.per = 'p') p_days FROM x", *q.params)

    async def distinct(col: str):
        # SKU / filial soni — alohida (hash) so'rov, parallel: count(DISTINCT) bilan birga qilinsa 2–3 barobar sekin
        q = Q(f, attrs, cats)
        async with pool.acquire() as c:
            rows = await c.fetch(q.base_cte() + f"\nSELECT per, count(*) n FROM (SELECT DISTINCT x.per, x.{col} FROM x) d "
                                 "GROUP BY per", *q.params)
        return {r["per"]: r["n"] for r in rows}

    async def comp_all():
        async with pool.acquire() as c:
            return (await company_totals(c, f)).get("all")

    (q, row), skus, branches, comp = await asyncio.gather(sums(), distinct("product_id"), distinct("branch_id"), comp_all())
    row = dict(row)
    for per in ("c", "p"):
        row[f"{per}_skus"], row[f"{per}_branches"] = skus.get(per, 0), branches.get(per, 0)
    cur = kpi_from(row, "c")
    prev = kpi_from(row, "p") if q.cmp else None
    return {
        "period": {"from": f.date_from, "to": f.date_to},
        "compare_period": {"from": q.cmp[0], "to": q.cmp[1]} if q.cmp else None,
        "current": cur, "previous": prev, "delta": delta(cur, prev),
        # kompaniya jami (ulush maxraji) va kunlar qamrovi: kompaniya ma'lumoti bizning savdo kunlaridan kam bo'lsa — to'liq emas
        "company": comp, "days": {"c": row["c_days"], "p": row["p_days"]},
    }


# ---------------------------------------------------------------------------
async def _daily(f: Filters, request: Request, user: User = Depends(current_user)):
    async with request.app.state.pool.acquire() as con:
        cats, attrs, multi = await scope_ctx(con, f, user)
        q = Q(f, attrs, cats)
        rows = await con.fetch(
            q.base_cte() + """
            SELECT x.sale_date, x.per, sum(x.amount) amount, sum(x.qty) qty, sum(x.margin) margin,
                   sum(x.gross_margin) gross
            FROM x GROUP BY 1, 2""", *q.params)
    by = {(r["sale_date"], r["per"]): r for r in rows}
    n = (f.date_to - f.date_from).days + 1
    cmp = compare_period(f)
    series = []
    for i in range(n):
        d = f.date_from + timedelta(days=i)
        c = by.get((d, "c"))
        item = {"date": d, "amount": float(c["amount"]) if c else 0, "qty": float(c["qty"]) if c else 0,
                "margin": float(c["margin"]) if c else 0, "gross": float(c["gross"]) if c else 0}
        if cmp:
            pd_ = cmp[0] + timedelta(days=i)
            p = by.get((pd_, "p")) if pd_ <= cmp[1] else None
            item |= {"prev_date": pd_ if pd_ <= cmp[1] else None,
                     "prev_amount": float(p["amount"]) if p else 0, "prev_margin": float(p["margin"]) if p else 0,
                     "prev_qty": float(p["qty"]) if p else 0}
        series.append(item)
    return {"series": series}


# ---------------------------------------------------------------------------
def _sort_key(item: dict, metric: str, share_by: str = "amount"):
    if metric == "name":
        return (item["sort"] is None, item["sort"] or 0, item["label"] or "")
    k: Kpi = item["current"]
    v = getattr(k, share_by) if metric == "share" else getattr(k, metric)
    return v if v is not None else float("-inf")


async def _breakdown(req: BreakdownRequest, request: Request, user: User = Depends(current_user)):
    """Qirqim jadvali. rows — qator o'lchovi, cols — ixtiyoriy ustun o'lchovi (kesma).
    Ulush (share) — joriy filtrlar bo'yicha jami savdoga nisbatan."""
    async with request.app.state.pool.acquire() as con:
        cats, attrs, multi = await scope_ctx(con, req, user)
        try:
            rd = dimension(req.rows, attrs)
            cd = dimension(req.cols, attrs) if req.cols else None
        except ValueError as e:
            raise HTTPException(422, str(e))
        if cd and req.cols == req.rows:
            raise HTTPException(422, "Qator va ustun o'lchovi bir xil bo'lmasin")

        q = Q(req, attrs, cats)
        base = q.base_cte()
        m = f"{metrics_sql('c', False)}, {metrics_sql('p', False)}"
        rows = await con.fetch(
            base + f"\nSELECT {rd['key']} AS key, {rd['label']} AS label, {rd['sort']} AS sort, {rd['sub']} AS sub, "
                   f"{m} FROM x {JOINS} GROUP BY 1, 2, 3, 4", *q.params)
        comp_rows = await company_totals(con, req, req.rows) if req.rows in COMPANY_KEYS else {}
        comp_total = (await company_totals(con, req)).get("all")
        cells_raw = []
        if cd:
            cells_raw = await con.fetch(
                base + f"\nSELECT {rd['key']} AS rkey, {cd['key']} AS ckey, {cd['label']} AS clabel, "
                       f"{cd['sort']} AS csort, {m} FROM x {JOINS} GROUP BY 1, 2, 3, 4", *q.params)

    has_cmp = q.cmp is not None
    items = []
    for r in rows:
        cur = kpi_from(r, "c")
        prev = kpi_from(r, "p") if has_cmp else None
        if cur.amount == 0 and cur.qty == 0 and (prev is None or prev.amount == 0):
            continue
        items.append({"key": r["key"], "label": r["label"], "sub": r["sub"], "sort": r["sort"], "current": cur,
                      "previous": prev, "delta": delta(cur, prev), "company": comp_rows.get(r["key"])})
    total_cur = Kpi(**{k: sum(getattr(i["current"], k) for i in items)
                       for k in ("amount", "qty", "bonus_qty", "gross", "income", "margin",
                                 "cov_amount", "cov_qty", "cov_gross")})
    total_cur.gross_pct = round(total_cur.gross / total_cur.amount * 100, 2) if total_cur.amount else None
    total_cur.margin_pct = round(total_cur.margin / total_cur.amount * 100, 2) if total_cur.amount else None
    sb = req.share_by
    tot_c = getattr(total_cur, sb)
    total_prev = sum(getattr(i["previous"], sb) for i in items) if has_cmp else 0
    for i in items:
        i["share"] = round(getattr(i["current"], sb) / tot_c * 100, 2) if tot_c else None
        i["prev_share"] = round(getattr(i["previous"], sb) / total_prev * 100, 2) if has_cmp and total_prev else None
        i["share_pp"] = (round(i["share"] - i["prev_share"], 2)
                         if i["share"] is not None and i["prev_share"] is not None else None)

    items.sort(key=lambda i: _sort_key(i, req.sort, req.share_by), reverse=req.desc and req.sort != "name")
    if req.sort == "name" and req.desc:
        items.reverse()
    total_rows = len(items)
    items = items[: req.limit]

    result = {
        "rows_dim": req.rows, "rows_title": rd["title"],
        "cols_dim": req.cols, "cols_title": cd["title"] if cd else None,
        "total": total_cur, "total_rows": total_rows, "company_total": comp_total,
        "rows": [{k: v for k, v in i.items() if k != "sort"} for i in items],
    }

    if cd:
        # ustunlar: joriy davr savdosi bo'yicha TOP-N, qolganlari "Boshqalar"
        col_amt: dict[str, dict] = {}
        for c in cells_raw:
            e = col_amt.setdefault(c["ckey"], {"key": c["ckey"], "label": c["clabel"], "sort": c["csort"],
                                               "amount": 0.0, "qty": 0.0})
            e["amount"] += float(c["c_amount"] or 0)
            e["qty"] += float(c["c_qty"] or 0)
        cols = sorted(col_amt.values(), key=lambda c: -c[sb])
        if cd["sort"] != "NULL::numeric":      # diapazonli/raqamli xususiyat — tabiiy tartib
            cols = sorted(cols, key=lambda c: (c["sort"] is None, c["sort"] or 0, c["label"] or ""))
        keep = {c["key"] for c in sorted(col_amt.values(), key=lambda c: -c[sb])[:MAX_PIVOT_COLS]}
        other = len(col_amt) > MAX_PIVOT_COLS
        cols_out = [{"key": c["key"], "label": c["label"], "amount": c["amount"], "qty": c["qty"]}
                    for c in cols if c["key"] in keep]
        if other:
            cols_out.append({"key": "__other__", "label": "Boshqalar",
                             "amount": sum(c["amount"] for c in col_amt.values() if c["key"] not in keep),
                             "qty": sum(c["qty"] for c in col_amt.values() if c["key"] not in keep)})
        row_keys = {i["key"] for i in items}
        acc: dict[str, dict[str, dict]] = {}
        for c in cells_raw:
            if c["rkey"] not in row_keys:
                continue
            ck = c["ckey"] if c["ckey"] in keep else "__other__"
            a = acc.setdefault(c["rkey"], {}).setdefault(ck, {"amount": 0.0, "qty": 0.0, "margin": 0.0, "gross": 0.0,
                                                             "prev_amount": 0.0, "prev_qty": 0.0})
            a["amount"] += float(c["c_amount"] or 0)
            a["qty"] += float(c["c_qty"] or 0)
            a["margin"] += float(c["c_margin"] or 0)
            a["gross"] += float(c["c_gross"] or 0)
            a["prev_amount"] += float(c["p_amount"] or 0)
            a["prev_qty"] += float(c["p_qty"] or 0)
        for row in acc.values():
            for a in row.values():
                a["margin_pct"] = round(a["margin"] / a["amount"] * 100, 2) if a["amount"] else None
                a["delta_amount"] = (round((a["amount"] - a["prev_amount"]) / a["prev_amount"] * 100, 1)
                                     if has_cmp and a["prev_amount"] else None)
                a["delta_qty"] = (round((a["qty"] - a["prev_qty"]) / a["prev_qty"] * 100, 1)
                                  if has_cmp and a["prev_qty"] else None)
        result["cols"] = cols_out
        result["cells"] = acc
    return result


# ---------------------------------------------------------------------------
async def _share_daily(req: BreakdownRequest, request: Request, user: User = Depends(current_user)):
    """Kunlar bo'yicha savdo ulushi (100% ustunlar grafigi uchun). req.rows — o'lchov, req.limit — TOP-N (sukut 5)."""
    top_n = min(req.limit, 8) if req.limit != 200 else 5
    async with request.app.state.pool.acquire() as con:
        cats, attrs, multi = await scope_ctx(con, req, user)
        try:
            rd = dimension(req.rows, attrs)
        except ValueError as e:
            raise HTTPException(422, str(e))
        q = Q(req, attrs, cats)
        rows = await con.fetch(
            q.base_cte(with_cmp=False) + f"\nSELECT x.sale_date, {rd['key']} AS key, {rd['label']} AS label, "
            f"sum(x.{'qty' if req.share_by == 'qty' else 'amount'}) amount FROM x {JOINS} GROUP BY 1, 2, 3", *q.params)
    totals: dict[str, dict] = {}
    for r in rows:
        t = totals.setdefault(r["key"], {"key": r["key"], "label": r["label"], "amount": 0.0})
        t["amount"] += float(r["amount"] or 0)
    top = sorted(totals.values(), key=lambda t: -t["amount"])[:top_n]
    keys = [t["key"] for t in top]
    n = (req.date_to - req.date_from).days + 1
    days = [{"date": req.date_from + timedelta(days=i), "total": 0.0, "values": [0.0] * (len(keys) + 1)} for i in range(n)]
    idx = {k: i for i, k in enumerate(keys)}
    for r in rows:
        d = days[(r["sale_date"] - req.date_from).days]
        v = float(r["amount"] or 0)
        d["values"][idx.get(r["key"], len(keys))] += v
        d["total"] += v
    for d in days:
        d["shares"] = [round(v / d["total"] * 100, 2) if d["total"] else 0 for v in d["values"]]
    return {"series": [{"key": t["key"], "label": t["label"]} for t in top] + [{"key": "__other__", "label": "Boshqalar"}],
            "days": days}


# ---------------------------------------------------------------------------
async def _attributes(f: Filters, request: Request, user: User = Depends(current_user)):
    """Xususiyatlar bloklari: har bir xususiyat (va brend) bo'yicha barcha qiymatlar — savdo, dona, marja,
    ulush, o'tgan davr ulushi, pp. Faceted: blokning o'z filtri hisobga olinmaydi, tanlangan qiymatlar selected=true."""
    out = []
    async with request.app.state.pool.acquire() as con:
        cats, attrs, multi = await scope_ctx(con, f, user)
        dims = (["category", "owner"] if multi else [f"attr:{s}" for s in attrs]) + ["brand"]
        rows_by = await facet_rows(con, f, attrs, cats, dims, metrics=True)
        for dim in dims:
            d = dimension(dim, attrs)
            rows = rows_by.get(dim, [])
            has_cmp = compare_period(f) is not None
            items = [{"key": r["key"], "label": r["label"], "sort": r["sort"], "current": kpi_from(r, "c"),
                      "previous": kpi_from(r, "p") if has_cmp else None} for r in rows]
            sb = f.share_by
            # o'tgan davr jami — joriy davrda sotilmagan qiymatlar ham (breakdown bilan bir xil maxraj)
            tp = sum(getattr(i["previous"], sb) for i in items) if has_cmp else 0
            items = [i for i in items if i["current"].amount or i["current"].qty]
            tc = sum(getattr(i["current"], sb) for i in items)
            selected = set()
            if dim == "brand":
                selected = set(f.brands)
            elif dim == "category":
                selected = {str(c) for c in f.category_ids}
            elif dim == "owner":
                selected = set(f.owners)
            elif dim.startswith("attr:"):
                selected = set(f.attrs.get(int(dim[5:]), []))
            for i in items:
                i["share"] = round(getattr(i["current"], sb) / tc * 100, 2) if tc else None
                i["prev_share"] = round(getattr(i["previous"], sb) / tp * 100, 2) if has_cmp and tp else None
                i["share_pp"] = (round(i["share"] - i["prev_share"], 2)
                                 if i["share"] is not None and i["prev_share"] is not None else None)
                i["delta"] = delta(i["current"], i["previous"])
                i["selected"] = i["key"] in selected
            if any(i["sort"] is not None for i in items):
                items.sort(key=lambda i: (i["sort"] is None, i["sort"] or 0, -getattr(i["current"], sb)))
            else:
                items.sort(key=lambda i: -getattr(i["current"], sb))
            out.append({"dim": dim, "title": d["title"],
                        "unit": attrs[int(dim[5:])].unit if dim.startswith("attr:") else None,
                        "total": tc, "items": [{k: v for k, v in i.items() if k != "sort"} for i in items]})
    return {"blocks": out}


async def _plan(request: Request, year: int | None = None, user: User = Depends(current_user), cur: str = "uzs"):
    """Reja va fakt: har bir kategoriya uchun 12 oylik massivlar. Bajarilish %, davr rejasi va prognoz —
    mijozda (data_to bo'yicha) hisoblanadi. Kategoriya menejeriga faqat o'z kategoriyalari rejasi ko'rinadi."""
    pool = request.app.state.pool
    years = [r["year"] for r in await pool.fetch("SELECT DISTINCT year FROM sales_plan ORDER BY year")]
    span = await pool.fetchrow("SELECT min(sale_date) d1, max(sale_date) d2 FROM sales_daily")
    data_from, data_to = span["d1"], span["d2"]
    # bugungi (Toshkent) savdo yuklangan bo'lsa — kun tugallanmagan: reja hisobi kechagacha, bugun alohida
    from datetime import datetime as _dt, timezone as _tz
    partial = data_to if data_to and data_to == (_dt.now(_tz.utc) + timedelta(hours=5)).date() else None
    if partial:
        data_to = partial - timedelta(days=1)
    if not years:
        return {"year": year, "years": [], "data_from": data_from, "data_to": data_to, "cats": []}
    if year is None or year not in years:
        year = data_to.year if data_to and data_to.year in years else years[-1]
    allowed = await allowed_categories(user)
    cats = {name_key(r["name"]): r for r in await pool.fetch("SELECT id, name, grp FROM categories")}
    out: dict[str, dict] = {}
    for r in await pool.fetch("SELECT month, name_key, category, grp, plan_amount, plan_gross FROM sales_plan "
                              "WHERE year = $1 ORDER BY category, month", year):
        c = cats.get(r["name_key"])
        if allowed is not None and (c is None or c["id"] not in allowed):
            continue
        d = out.setdefault(r["name_key"], {
            "key": r["name_key"], "id": c["id"] if c else None, "name": c["name"] if c else r["category"],
            "grp": r["grp"] or (c["grp"] if c else None) or "—", "in_db": c is not None,
            "plan_amount": [None] * 12, "plan_gross": [None] * 12, "fact_amount": [0.0] * 12, "fact_gross": [0.0] * 12,
            "today_amount": 0.0, "today_gross": 0.0})
        m = r["month"] - 1
        d["plan_amount"][m] = float(r["plan_amount"]) if r["plan_amount"] is not None else None
        d["plan_gross"][m] = float(r["plan_gross"]) if r["plan_gross"] is not None else None
    ids = {d["id"]: d for d in out.values() if d["id"] is not None}
    if ids:
        from datetime import date as _date
        rows = await pool.fetch(
            f"""SELECT extract(month FROM e.sale_date)::int m, p.category_id cid, sum(e.amount) a, sum(e.margin) g
               FROM {'sales_fact_usd' if cur == 'usd' else 'sales_fact'} e JOIN products p USING (product_id)
               WHERE e.sale_date BETWEEN $1 AND $2 AND p.category_id = ANY($3::int[]) GROUP BY 1, 2""",
            _date(year, 1, 1), min(_date(year, 12, 31), data_to) if data_to else _date(year, 12, 31), list(ids))
        for r in rows:
            d = ids[r["cid"]]
            d["fact_amount"][r["m"] - 1] = float(r["a"] or 0)
            d["fact_gross"][r["m"] - 1] = float(r["g"] or 0)
        if partial and partial.year == year:
            for r in await pool.fetch(
                    f"""SELECT p.category_id cid, sum(e.amount) a, sum(e.margin) g
                       FROM {'sales_fact_usd' if cur == 'usd' else 'sales_fact'} e JOIN products p USING (product_id)
                       WHERE e.sale_date = $1 AND p.category_id = ANY($2::int[]) GROUP BY 1""", partial, list(ids)):
                ids[r["cid"]]["today_amount"] = float(r["a"] or 0)
                ids[r["cid"]]["today_gross"] = float(r["g"] or 0)
    if cur == "usd":                 # reja so'mda — har oy o'sha oyning 15-kunidagi kurs bilan
        from datetime import date as _d2
        mr = []
        for m in range(12):
            mr.append(float(await pool.fetchval("SELECT rate FROM fx_periods WHERE $1 >= valid_from AND $1 < valid_to",
                                                _d2(year, m + 1, 15)) or 0))
        for d in out.values():
            for k in ("plan_amount", "plan_gross"):
                d[k] = [(v / mr[i] if v is not None and mr[i] else None) for i, v in enumerate(d[k])]
    return {"year": year, "years": years, "data_from": data_from, "data_to": data_to, "cur": cur, "partial": partial,
            "cats": sorted(out.values(), key=lambda d: (d["grp"], -sum(v or 0 for v in d["plan_amount"])))}


# ---------------------------------------------------------------------------
# Kesh: bir xil so'rov (filtrlar + ruxsat + ma'lumot versiyasi) qayta hisoblanmaydi. Versiya har qanday
# yuklash/kurs/spravochnik o'zgarishida oshadi (008_fact.sql triggerlari) — eski natijalar avtomatik eskiradi.
_CACHE: "OrderedDict[str, object]" = OrderedDict()
_CACHE_MAX = 600
_CACHE_VER = {"v": None}
_INFLIGHT: "dict[str, asyncio.Future]" = {}


async def cached(request: Request, user: User, name: str, payload, fn):
    ver = await ensure_fact(request.app.state.pool)
    if ver != _CACHE_VER["v"]:
        _CACHE.clear()
        _CACHE_VER["v"] = ver
    allowed = await allowed_categories(user)
    key = json.dumps([name, sorted(allowed) if allowed is not None else None, payload], sort_keys=True, default=str)
    hit = _CACHE.get(key)
    if hit is not None:
        _CACHE.move_to_end(key)
        return hit
    # bir xil so'rov hozir hisoblanayotgan bo'lsa — kutiladi (ikki marta hisoblanmaydi: masalan, overview va extra
    # bir vaqtda stock_base'ni so'raydi)
    run = _INFLIGHT.get(key)
    if run is not None:
        return await asyncio.shield(run)
    run = asyncio.ensure_future(fn())
    _INFLIGHT[key] = run
    try:
        res = await asyncio.shield(run)
    finally:
        if run.done():
            _INFLIGHT.pop(key, None)
        else:       # chaqiruvchi bekor qilindi — hisob davom etadi, tugaganda kalit o'chadi
            run.add_done_callback(lambda _t, k=key: _INFLIGHT.pop(k, None))
    if _CACHE_VER["v"] == ver:
        _CACHE[key] = res
        while len(_CACHE) > _CACHE_MAX:
            _CACHE.popitem(last=False)
    return res


@app.post("/api/options")
async def options(f: Filters, request: Request, user: User = Depends(current_user)):
    return await cached(request, user, "options", f.model_dump(mode="json"), lambda: _options(f, request, user))


@app.post("/api/summary")
async def summary(f: Filters, request: Request, user: User = Depends(current_user)):
    return await cached(request, user, "summary", f.model_dump(mode="json"), lambda: _summary(f, request, user))


@app.post("/api/daily")
async def daily(f: Filters, request: Request, user: User = Depends(current_user)):
    return await cached(request, user, "daily", f.model_dump(mode="json"), lambda: _daily(f, request, user))


@app.post("/api/breakdown")
async def breakdown(req: BreakdownRequest, request: Request, user: User = Depends(current_user)):
    return await cached(request, user, "breakdown", req.model_dump(mode="json"), lambda: _breakdown(req, request, user))


@app.post("/api/share-daily")
async def share_daily(req: BreakdownRequest, request: Request, user: User = Depends(current_user)):
    return await cached(request, user, "share", req.model_dump(mode="json"), lambda: _share_daily(req, request, user))


@app.post("/api/attributes")
async def attributes(f: Filters, request: Request, user: User = Depends(current_user)):
    return await cached(request, user, "attributes", f.model_dump(mode="json"), lambda: _attributes(f, request, user))


@app.get("/api/plan")
async def plan(request: Request, year: int | None = None, cur: str = "uzs", user: User = Depends(current_user)):
    cur = "usd" if cur == "usd" else "uzs"
    return await cached(request, user, "plan", [year, cur], lambda: _plan(request, year, user, cur))


# ---------------------------------------------------------------------------
# Mini App statik fayllari: /app/  (Telegram'da WEBAPP_URL = https://<domen>/app/)
# Faqat 3 ta fayl beriladi — papkadagi boshqa fayllar (.py, .env) tashqariga ochilmaydi.
from fastapi.responses import FileResponse

@app.get("/api/product/{product_id}")
async def product_card(product_id: int, request: Request, user: User = Depends(current_user)):
    """SKU kartasi: nomi, brend, status va kategoriya xususiyatlari (nomi + qiymati)."""
    async with request.app.state.pool.acquire() as con:
        p = await con.fetchrow(
            """SELECT p.product_id, p.name, p.brand, p.status, p.category_id, p.attrs::text AS attrs, c.name AS category
               FROM products p JOIN categories c ON c.id = p.category_id WHERE p.product_id = $1""", product_id)
        if not p:
            raise HTTPException(404, "Tovar topilmadi")
        await _check_category(user, p["category_id"])
        defs = await con.fetch(
            "SELECT slot, name, unit FROM category_attributes WHERE category_id = $1 AND is_filter ORDER BY sort_order, slot",
            p["category_id"])
    raw = json.loads(p["attrs"]) if p["attrs"] else {}
    attrs = []
    for d in defs:
        v = raw.get(f"a{d['slot']}")
        if v is None or v == "":
            continue
        if isinstance(v, float) and v.is_integer():
            v = int(v)
        val = str(v)
        if d["unit"] and isinstance(v, (int, float)):
            val = f"{val} {d['unit']}"
        attrs.append({"name": d["name"], "value": val})
    return {"product_id": p["product_id"], "name": p["name"], "brand": p["brand"], "status": p["status"],
            "category": p["category"], "attrs": attrs}


# ---------------------------------------------------------------------------
BASE_DIR = Path(__file__).resolve().parent
WEBAPP_FILES = {"": ("index.html", "text/html"), "index.html": ("index.html", "text/html"),
                "app.css": ("app.css", "text/css"), "app.js": ("app.js", "application/javascript")}


# Qoldiq API (api_stock.py importda shu moduldagi scope_ctx va cached dan foydalanadi)
from api_stock import router as stock_router  # noqa: E402
app.include_router(stock_router)
from api_stock2 import router as stock2_router  # noqa: E402
app.include_router(stock2_router)
from api_kpi import router as kpi_router  # noqa: E402
app.include_router(kpi_router)
from api_matrix import router as matrix_router  # noqa: E402
app.include_router(matrix_router)
from api_pending import router as pending_router  # noqa: E402
app.include_router(pending_router)
from api_supply import router as supply_router  # noqa: E402
app.include_router(supply_router)
from api_suppliers import router as suppliers_router  # noqa: E402
app.include_router(suppliers_router)
from api_ship import router as ship_router  # noqa: E402
app.include_router(ship_router)
from api_flow import router as flow_router  # noqa: E402
app.include_router(flow_router)
from api_assort import router as assort_router  # noqa: E402
app.include_router(assort_router)


@app.get("/", include_in_schema=False)
async def root():
    return RedirectResponse("/app/")


@app.get("/app", include_in_schema=False)
async def app_noslash():
    return RedirectResponse("/app/")


@app.get("/app/{name}", include_in_schema=False)
@app.get("/app/", include_in_schema=False)
async def webapp_file(name: str = ""):
    if name not in WEBAPP_FILES:
        raise HTTPException(404)
    fname, media = WEBAPP_FILES[name]
    return FileResponse(BASE_DIR / fname, media_type=media, headers={"Cache-Control": "no-cache"})
