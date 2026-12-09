"""Ta'minot tabi API (021_receipts.sql): omborga kirim va signallar.

POST /api/supply/kirim              davr kirimi (Filters: davr, solishtirish, doira, brend/xususiyat, joy → ombor)
GET  /api/supply/signals            signallar (status=all|new|seen)
POST /api/supply/signals/{id}/seen  «✓ Ko'rildi» (+ izoh)
"""
from __future__ import annotations

import json
from datetime import timedelta

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from api_auth import User, allowed_categories, current_user
from api_queries import compare_period
from api_schemas import Filters

router = APIRouter(prefix="/api/supply")


def _M():
    import api_main
    return api_main


async def _kirim(con, f: Filters, user: User) -> dict:
    from api_stock import _SQL
    cats, attrs, _ = await _M().scope_ctx(con, f, user)
    last = await con.fetchval("SELECT max(rec_date) FROM wh_receipts")
    pend = await con.fetchrow("SELECT count(DISTINCT prod_key) n, coalesce(sum(qty), 0)::float8 q FROM receipt_pending "
                              "WHERE product_id IS NULL")
    out = {"has": last is not None, "last": last, "from": f.date_from, "to": f.date_to,
           "pending": {"skus": pend["n"], "qty": pend["q"]}}
    if last is None:
        return out
    cmp = compare_period(f)
    out["cmp"] = list(cmp) if cmp else None
    locf = bool(f.region_ids or f.cluster_ids or f.branch_ids)

    async def fetch(d1, d2, by_order: bool):
        q = _SQL(f, cats, attrs, sup=False)
        w_ = q.ctes()
        A, B = q.p(d1), q.p(d2)
        wcond = "AND r.warehouse_id IN (SELECT warehouse_id FROM bb WHERE warehouse_id IS NOT NULL)" if locf else ""
        wcond += " " + q.sup_cond()
        oc = ", r.order_code" if by_order else ""
        # m: 1 — shu ombor filiallaridan birortasining matritsasida bor, 0 — nematritsa, 2 — kategoriyasi matritsada yo'q
        return await con.fetch(f"""WITH {w_},
mc AS (SELECT DISTINCT category_id FROM matrix_rows WHERE category_id IS NOT NULL),
wmx AS (SELECT DISTINCT b.warehouse_id, m.product_id FROM matrix_rows m JOIN branches b ON b.id = m.branch_id
        WHERE m.product_id IS NOT NULL AND b.warehouse_id IS NOT NULL)
SELECT r.product_id, r.warehouse_id, r.supplier{oc}, sum(r.qty)::float8 qty, coalesce(sum(r.value_usd), 0)::float8 usd,
       CASE WHEN EXISTS (SELECT 1 FROM wmx WHERE wmx.warehouse_id = r.warehouse_id AND wmx.product_id = r.product_id) THEN 1
            WHEN max(p.category_id) IN (SELECT category_id FROM mc) THEN 0 ELSE 2 END m
FROM wh_receipts r JOIN pd p USING (product_id) WHERE r.rec_date BETWEEN {A} AND {B} {wcond}
GROUP BY 1, 2, 3{', 4' if by_order else ''}""", *q.params)

    async def daily(d1, d2):
        q = _SQL(f, cats, attrs, sup=False)
        w_ = q.ctes()
        A, B = q.p(d1), q.p(d2)
        wcond = "AND r.warehouse_id IN (SELECT warehouse_id FROM bb WHERE warehouse_id IS NOT NULL)" if locf else ""
        wcond += " " + q.sup_cond()
        return await con.fetch(f"""WITH {w_}
SELECT r.rec_date d, sum(r.qty)::float8 qty, coalesce(sum(r.value_usd), 0)::float8 usd
FROM wh_receipts r WHERE r.rec_date BETWEEN {A} AND {B} AND r.product_id IN (SELECT product_id FROM pd) {wcond}
GROUP BY 1 ORDER BY 1""", *q.params)

    cur = await fetch(f.date_from, f.date_to, True)
    prev = await fetch(cmp[0], cmp[1], False) if cmp else []
    dd = {r["d"]: r for r in await daily(f.date_from, f.date_to)}
    sups, orders = {}, {}
    si = lambda s: sups.setdefault(s, len(sups))  # noqa: E731
    oi = lambda s: orders.setdefault(s, len(orders))  # noqa: E731
    out["rows"] = [[r["product_id"], r["warehouse_id"], si(r["supplier"]), oi(r["order_code"]), r["qty"], r["usd"], r["m"]]
                   for r in cur]
    out["prev"] = [[r["product_id"], r["warehouse_id"], si(r["supplier"]), r["qty"], r["usd"], r["m"]] for r in prev]
    n = (f.date_to - f.date_from).days + 1
    out["daily"] = [[(f.date_from + timedelta(days=i)).isoformat(),
                     dd[f.date_from + timedelta(days=i)]["usd"] if f.date_from + timedelta(days=i) in dd else 0,
                     dd[f.date_from + timedelta(days=i)]["qty"] if f.date_from + timedelta(days=i) in dd else 0]
                    for i in range(n)] if n <= 400 else []
    out["sups"] = list(sups)
    out["orders"] = list(orders)
    pids = list({r[0] for r in out["rows"]} | {r[0] for r in out["prev"]})
    out["prods"] = {str(r["product_id"]): [r["name"], r["category_id"], r["cname"], r["brand"]] for r in await con.fetch(
        """SELECT p.product_id, p.name, p.category_id, c.name cname, p.brand FROM products p
           JOIN categories c ON c.id = p.category_id WHERE p.product_id = ANY($1::bigint[])""", pids)}
    out["whs"] = {str(r["id"]): r["name"] for r in await con.fetch("SELECT id, name FROM warehouses")}
    return out


@router.post("/kirim")
async def kirim(f: Filters, request: Request, user: User = Depends(current_user)):
    async def run():
        async with request.app.state.pool.acquire() as con:
            return await _kirim(con, f, user)
    return await _M().cached(request, user, "supply_kirim",
                             f.model_dump(mode="json", exclude={"share_by", "cur"}), run)


async def _signals(con, f: Filters, user: User, status: str = "all") -> dict:
    """Signallar tepadagi filtrlar bilan: doira (kategoriyalar, ruxsat), brend/status/xususiyat/SKU/mas'ul,
    joy filtri (hudud/klaster/filial) — shu filiallar biriktirilgan omborlar."""
    from api_stock import _SQL
    from supply import recheck_signals
    await recheck_signals(con)
    cats, attrs, _ = await _M().scope_ctx(con, f, user)
    q = _SQL(f, cats, attrs)
    w_ = q.ctes()
    locf = bool(f.region_ids or f.cluster_ids or f.branch_ids)
    wcond = "AND s.warehouse_id IN (SELECT warehouse_id FROM bb WHERE warehouse_id IS NOT NULL)" if locf else ""
    # tepadagi davr: kirim signali — shu davrda kirim bo'lgan bo'lsa (dona/$ — davrdagi kirimlar); Artel jo'natmasi
    # (zakaz / yo'lda — hali kelmagan, ochiq holat) — davr oxirigacha jo'natilgan bo'lsa (davr boshidan oldingisi ham). «📅 Kun bo'yicha kirimlar» bilan bir xil qoida.
    A, B = q.p(f.date_from), q.p(f.date_to)
    rows = await con.fetch(f"""WITH {w_}
SELECT s.id, s.kind, s.data, s.created_at, s.seen_at, s.note, s.product_id, p.name pname, p.brand,
       c.name cname, p.category_id, w.name wname, pr.q pq, pr.u pu, pr.d pdt, pr.ord pord, pr.sup psup
FROM supply_signals s JOIN products p ON p.product_id = s.product_id
JOIN categories c ON c.id = p.category_id LEFT JOIN warehouses w ON w.id = s.warehouse_id
LEFT JOIN LATERAL (SELECT sum(r.qty)::float8 q, coalesce(sum(r.value_usd), 0)::float8 u, max(r.rec_date) d,
                          string_agg(DISTINCT nullif(r.order_code, ''), ', ') ord, string_agg(DISTINCT nullif(r.supplier, ''), ', ') sup
                   FROM wh_receipts r
                   WHERE s.kind = 'kirim_nomx' AND r.warehouse_id = s.warehouse_id AND r.product_id = s.product_id
                     AND to_char(r.rec_date, 'YYYY-MM') = split_part(s.skey, ':', 2)
                     AND r.rec_date BETWEEN {A} AND {B}) pr ON true
WHERE s.product_id IN (SELECT product_id FROM pd) {wcond}
  AND CASE WHEN s.kind = 'kirim_nomx' THEN pr.q IS NOT NULL
           WHEN s.kind = 'ship_nomx' AND s.data ? 'date' THEN (s.data->>'date')::date <= {B}
           WHEN s.data ? 'date' THEN (s.data->>'date')::date BETWEEN {A} AND {B}
           ELSE true END
ORDER BY s.seen_at IS NOT NULL, s.created_at DESC, (s.data->>'usd')::float8 DESC NULLS LAST
LIMIT 5000""", *q.params)
    items = []
    for r in rows:
        d = r["data"] if isinstance(r["data"], dict) else json.loads(r["data"] or "{}")
        if r["kind"] == "kirim_nomx" and r["pq"] is not None:     # davrdagi kirimlar (oy jami emas)
            d = {**d, "qty": r["pq"], "usd": r["pu"], "date": r["pdt"].isoformat(), "order": r["pord"] or "",
                 "supplier": r["psup"] or d.get("supplier")}
        items.append({"id": r["id"], "kind": r["kind"], "pid": r["product_id"], "name": r["pname"], "brand": r["brand"],
                      "cat": r["cname"], "wh": r["wname"], "created": r["created_at"], "seen": r["seen_at"], "note": r["note"],
                      "data": d})
    hints = await _mx_hints(con, {(x["pid"], x["name"]) for x in items if not x["seen"]})
    for x in items:
        if x["pid"] in hints:
            x["mx"] = hints[x["pid"]]
    cnt = {"all": len(items), "new": sum(1 for x in items if not x["seen"])}
    if status == "new":
        items = [x for x in items if not x["seen"]]
    elif status == "seen":
        items = [x for x in items if x["seen"]]
    return {"count": cnt, "items": items}


async def _mx_hints(con, prods: set) -> dict:
    """Nega «matritsada yo'q»: matritsada shu nomli qator boshqa ID'ga bog'langan / bog'lanmagan (kutayotgan) /
    shu ID faqat boshqa omborlar filiallarida. {pid: {k: other|id|pend, ...}}"""
    if not prods:
        return {}
    from matrix_sync import loose_key
    pids = [p for p, _ in prods]
    out: dict = {}
    other = {r["product_id"]: r["n"] for r in await con.fetch(
        "SELECT product_id, count(DISTINCT branch_id) n FROM matrix_rows WHERE product_id = ANY($1::bigint[]) GROUP BY 1", pids)}
    want = {}
    for pid, name in prods:
        k = loose_key(name)
        if k:
            want.setdefault(k, []).append(pid)
    by = {}
    allm = await con.fetch("SELECT product_name, product_id, max(product_ext) ext, count(DISTINCT branch_name) n "
                           "FROM matrix_rows GROUP BY 1, 2")
    for r in allm:
        k = loose_key(r["product_name"])
        if k in want:
            by.setdefault(k, []).append(r)
    for k, ps in want.items():
        for pid in ps:
            rows = [r for r in by.get(k, []) if r["product_id"] != pid]
            bound = [r for r in rows if r["product_id"]]
            if bound:
                r = max(bound, key=lambda r: r["n"])
                out[pid] = {"k": "id", "id": r["product_id"], "n": r["n"]}
            elif rows:
                r = max(rows, key=lambda r: r["n"])
                out[pid] = {"k": "pend", "ext": r["ext"], "n": r["n"]}
            elif other.get(pid):
                out[pid] = {"k": "other", "n": other[pid]}
    # nomi ham mos emas — model kodi bo'yicha o'xshashi (masalan boshqa rang / boshqa ID bilan yozilgan)
    import re
    from api_pending import _model_tokens
    cmp_ = lambda s: re.sub(r"[^0-9a-zа-я]", "", (s or "").lower())  # noqa: E731
    lst = None
    for pid, name in prods:
        if pid in out:
            continue
        if lst is None:
            lst = [(cmp_(r["product_name"]), r) for r in allm]
        for t in _model_tokens(name)[:2]:
            c = [r for lk, r in lst if t in lk and r["product_id"] != pid]
            if c:
                r = max(c, key=lambda r: r["n"])
                out[pid] = {"k": "sim", "name": r["product_name"], "id": r["product_id"], "n": r["n"]}
                break
    return out


@router.post("/signals")
async def signals(f: Filters, request: Request, status: str = "all", user: User = Depends(current_user)):
    async with request.app.state.pool.acquire() as con:
        return await _signals(con, f, user, status)


@router.post("/signals/days")
async def signals_days(f: Filters, request: Request, status: str = "all", user: User = Depends(current_user)):
    """Signal berilgan kirimlar kun bo'yicha (tepadagi davr: date_from … date_to). Signal — ombor × tovar × oy;
    bu yerda shu signal oyidagi haqiqiy kirim qatorlari (wh_receipts) sanasi bilan ko'rsatiladi."""
    from api_stock import _SQL
    async with request.app.state.pool.acquire() as con:
        cats, attrs, _ = await _M().scope_ctx(con, f, user)
        q = _SQL(f, cats, attrs)
        w_ = q.ctes()
        A, B = q.p(f.date_from), q.p(f.date_to)
        locf = bool(f.region_ids or f.cluster_ids or f.branch_ids)
        wcond = "AND r.warehouse_id IN (SELECT warehouse_id FROM bb WHERE warehouse_id IS NOT NULL)" if locf else ""
        scond = {"new": "AND s.seen_at IS NULL", "seen": "AND s.seen_at IS NOT NULL"}.get(status, "")
        rows = await con.fetch(f"""WITH {w_}
SELECT r.rec_date, r.warehouse_id, w.name wname, r.product_id, p.name pname, p.brand, c.name cname,
       sum(r.qty)::float8 qty, coalesce(sum(r.value_usd), 0)::float8 usd,
       string_agg(DISTINCT nullif(r.supplier, ''), ', ') sup, string_agg(DISTINCT nullif(r.order_code, ''), ', ') ord,
       s.id sid, s.seen_at IS NOT NULL seen, s.note
FROM wh_receipts r
JOIN supply_signals s ON s.kind = 'kirim_nomx'
     AND s.skey = 'kn:' || to_char(r.rec_date, 'YYYY-MM') || ':' || r.warehouse_id || ':' || r.product_id
JOIN products p ON p.product_id = r.product_id JOIN categories c ON c.id = p.category_id
JOIN warehouses w ON w.id = r.warehouse_id
WHERE r.rec_date BETWEEN {A} AND {B} AND r.product_id IN (SELECT product_id FROM pd) {wcond} {scond}
GROUP BY 1, 2, 3, 4, 5, 6, 7, 12, 13, 14
ORDER BY 1 DESC, usd DESC""", *q.params)
    days: dict = {}
    for r in rows:
        d = days.setdefault(r["rec_date"], {"date": r["rec_date"].isoformat(), "usd": 0.0, "qty": 0.0, "items": []})
        d["usd"] += r["usd"]
        d["qty"] += r["qty"]
        d["items"].append({"sid": r["sid"], "seen": r["seen"], "pid": r["product_id"], "name": r["pname"], "brand": r["brand"],
                           "cat": r["cname"], "wh": r["wname"], "qty": r["qty"], "usd": r["usd"], "sup": r["sup"], "ord": r["ord"],
                           "note": r["note"]})
    out = list(days.values())
    return {"days": out, "usd": sum(d["usd"] for d in out), "qty": sum(d["qty"] for d in out),
            "n": sum(len(d["items"]) for d in out), "from": f.date_from, "to": f.date_to}


class SeenReq(BaseModel):
    note: str | None = None
    unseen: bool = False


@router.post("/signals/{sid}/seen")
async def signal_seen(sid: int, req: SeenReq, request: Request, user: User = Depends(current_user)):
    async with request.app.state.pool.acquire() as con:
        r = await con.execute(
            "UPDATE supply_signals SET seen_at = CASE WHEN $4 THEN NULL ELSE now() END, seen_by = $2, "
            "note = COALESCE($3, note) WHERE id = $1", sid, user.id, (req.note or "").strip() or None, req.unseen)
    if r.endswith(" 0"):
        raise HTTPException(404, "Signal topilmadi")
    return {"ok": True}


class BulkSeenReq(BaseModel):
    ids: list[int]
    unseen: bool = False
    note: str | None = None


@router.post("/signals/seen")
async def signals_seen(req: BulkSeenReq, request: Request, user: User = Depends(current_user)):
    """Bir nechta signal birdan «✓ Ko'rildi» (kategoriya / brend bo'yicha)."""
    if not req.ids:
        return {"ok": True, "n": 0}
    async with request.app.state.pool.acquire() as con:
        r = await con.execute(
            "UPDATE supply_signals SET seen_at = CASE WHEN $3 THEN NULL ELSE now() END, seen_by = $2, "
            "note = COALESCE(NULLIF($4, ''), note) WHERE id = ANY($1::int[])", req.ids[:2000], user.id, req.unseen,
            (req.note or '').strip()[:500])
    return {"ok": True, "n": int(r.split()[-1])}


# ---------------------------------------------------------------------------
# Signallar Excel'i (botga yuboriladi)
def signals_xlsx(items: list[dict], status: str) -> bytes:
    import io
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill
    from openpyxl.utils import get_column_letter
    B, H = Font(name="Arial", bold=True), PatternFill("solid", fgColor="DDE7F5")
    F = Font(name="Arial")
    wb = Workbook()

    def sheet(ws, head, rows, money_cols=(), widths=None):
        ws.append(head)
        for c in ws[1]:
            c.font, c.fill = B, H
        for r in rows:
            ws.append(r)
        for row in ws.iter_rows(min_row=2):
            for c in row:
                c.font = F
                if c.column in money_cols:
                    c.number_format = "#,##0"
        for i, w in enumerate(widths or [], 1):
            ws.column_dimensions[get_column_letter(i)].width = w
        ws.freeze_panes = "A2"
        if rows:
            ws.auto_filter.ref = ws.dimensions

    # 1. Kategoriya bo'yicha jami
    agg: dict[str, list] = {}
    for x in items:
        d = x["data"]
        a = agg.setdefault(x["cat"] or "—", [x["cat"] or "—", set(), set(), 0, 0.0, 0.0])
        a[1].add(x["brand"] or "—")
        a[2].add(x["pid"])
        a[3] += 1
        a[4] += float(d.get("qty") or 0)
        a[5] += float(d.get("usd") or 0)
    ws = wb.active
    ws.title = "Kategoriya"
    sheet(ws, ["Kategoriya", "Brendlar", "Tovarlar", "Signallar", "Dona", "Summa, $"],
          [[a[0], len(a[1]), len(a[2]), a[3], a[4], round(a[5])] for a in sorted(agg.values(), key=lambda a: -a[5])],
          money_cols=(5, 6), widths=[34, 10, 10, 10, 10, 14])
    # 2. Batafsil: kategoriya → brend → tovar → ombor
    rows = []
    for x in sorted(items, key=lambda x: (x["cat"] or "", x["brand"] or "", x["name"] or "", -(x["data"].get("usd") or 0))):
        d = x["data"]
        m = x.get("mx") or {}
        why = (f"Matritsada o'xshashi: {m['name']} (ID {m['id']}, {m['n']} filial)" if m.get("k") == "sim" else
               f"Matritsada shu nom boshqa ID bilan: {m['id']} ({m['n']} filial)" if m.get("k") == "id" else
               f"Matritsada bor ({m['n']} filial), ID bog'lanmagan" + (f" (Товар ИД {m['ext']})" if m.get("ext") else "")
               if m.get("k") == "pend" else f"Faqat boshqa omborlar filiallari matritsasida ({m['n']} filial)"
               if m.get("k") == "other" else "")
        rows.append([x["cat"], x["brand"], x["pid"], x["name"], x["wh"], d.get("qty"), round(float(d.get("usd") or 0)),
                     str(d.get("date") or "")[:10], d.get("supplier"), d.get("order"),
                     "ko'rilgan" if x["seen"] else "yangi", x["note"], why])
    sheet(wb.create_sheet("Signallar"),
          ["Kategoriya", "Brend", "Товар Ид", "Tovar", "Ombor", "Dona", "Summa, $", "Oxirgi kirim", "Ta'minotchi",
           "Zakazlar", "Holat", "Izoh", "Sabab (matritsa)"], rows, money_cols=(6, 7),
          widths=[28, 14, 11, 44, 20, 8, 12, 12, 24, 36, 11, 28, 50])
    wi = wb.create_sheet("Izoh")
    for r in [["Signal", "Matritsada yo'q tovar kirimi — tovar kategoriyasi matritsada bor, lekin shu ombor filiallarining birortasi matritsasida bu tovar yo'q."],
              ["Birlik", "bitta signal = ombor × tovar × oy (oy ichida qayta kelsa — dona va summa yangilanadi)"],
              ["Ro'yxat", {"new": "faqat yangi (ko'rilmagan) signallar", "seen": "faqat ko'rilgan signallar"}.get(status, "barcha signallar")]]:
        wi.append(r)
    wi.column_dimensions["A"].width, wi.column_dimensions["B"].width = 12, 110
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


@router.post("/signals/export")
async def signals_export(f: Filters, request: Request, status: str = "new", user: User = Depends(current_user)):
    import config
    from datetime import datetime, timezone
    from aiogram import Bot
    from aiogram.types import BufferedInputFile
    async with request.app.state.pool.acquire() as con:
        d = await _signals(con, f, user, status)
    if not d["items"]:
        raise HTTPException(404, "Signal yo'q")
    if not config.BOT_TOKEN:
        raise HTTPException(503, "Bot sozlanmagan")
    fname = f"signallar_{datetime.now(timezone(timedelta(hours=5))):%d.%m.%Y}.xlsx"
    bot = Bot(config.BOT_TOKEN)
    try:
        await bot.send_document(user.id, BufferedInputFile(signals_xlsx(d["items"], status), filename=fname),
                                caption=f"⚠️ Ta'minot signallari ({len(d['items'])}): kategoriya bo'yicha jami + batafsil "
                                        "(kategoriya → brend → tovar → ombor)")
    except Exception as e:  # noqa: BLE001
        raise HTTPException(503, f"Botga yuborib bo'lmadi — botga /start bosilganini tekshiring ({e})")
    finally:
        await bot.session.close()
    return {"ok": True}
