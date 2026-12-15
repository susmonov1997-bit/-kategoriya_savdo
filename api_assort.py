"""Tovarlar → «Assortiment» va «Narx ta'siri» (2026-12-15, dizayn tasdiqlangan).

POST /api/assort        SKU bo'yicha: savdo, marja, ABC (savdo × marja), GMROI, qoldiq, o'lik qoldiq, matritsada sotilmayapti.
                        Davr: sukut — oxirgi 90 kun (savdoning oxirgi kunidan); period=1 — tepadagi tanlangan davr.
POST /api/price_impact  narxi barqaror o'zgargan SKU'lar: o'zgarishdan oldin va keyin (dona/kun, savdo/kun, marja).

Tepadagi filtrlar (kategoriya, brend, xususiyat, joy, mas'ul…) ishlaydi.
"""
from __future__ import annotations

import io
import statistics
from collections import defaultdict
from datetime import date, timedelta

from fastapi import APIRouter, Depends, Request

from api_auth import User, current_user
from api_schemas import Filters
from api_stock import _SQL, _ctx, _days_eff, snapshots

router = APIRouter(prefix="/api")
DAYS = 90
DEAD_DAYS = 60
STOCK_SAMPLES = 10          # o'rtacha qoldiq — davrdagi qoldiq sanalaridan shuncha nuqta (tezlik uchun)


def _M():
    import api_main
    return api_main


class AssortReq(Filters):
    period: bool = False        # True — tepadagi davr; False — oxirgi 90 kun


async def _span(con, f: Filters, period: bool) -> tuple[date, date]:
    last = await con.fetchval("SELECT max(sale_date) FROM sales_fact")
    end = min(f.date_to, last) if last else f.date_to
    if period:
        return f.date_from, end
    return end - timedelta(days=DAYS - 1), end


def _abc(vals: dict) -> dict:
    """{pid: qiymat} → {pid: 'A'|'B'|'C'} — 80% / 95% chegarasi (manfiy va 0 — C)."""
    pos = sorted(((v, k) for k, v in vals.items() if v > 0), reverse=True)
    tot = sum(v for v, _ in pos)
    out, acc = {}, 0.0
    for v, k in pos:
        out[k] = "A" if acc < tot * 0.8 else "B" if acc < tot * 0.95 else "C"
        acc += v
    for k in vals:
        out.setdefault(k, "C")
    return out


async def _assort(con, f: AssortReq, user: User) -> dict:
    cats, attrs = await _ctx(con, f, user)
    d0, d1 = await _span(con, f, f.period)
    ndays = (d1 - d0).days + 1
    sn = await snapshots(con, d1)
    rate = float(await con.fetchval("SELECT rate FROM fx_periods WHERE $1 >= valid_from AND $1 < valid_to",
                                    sn["w"] or sn["b"] or d1) or 0)
    # --- davr savdosi
    s = _SQL(f, cats, attrs)
    w = s.ctes()
    A, B = s.p(d0), s.p(d1)
    sales = {r["product_id"]: r for r in await con.fetch(f"""WITH {w}
SELECT e.product_id, sum(e.amount)::float8 a, sum(e.margin)::float8 m, sum(e.qty)::float8 q
FROM sales_fact e JOIN pd USING (product_id) WHERE e.sale_date BETWEEN {A} AND {B}
  AND e.branch_id IN (SELECT branch_id FROM bb) GROUP BY 1""", *s.params)}
    # --- hozirgi qoldiq (filial tannarxda + ombor) va 60 kunlik savdo — oxirgi qoldiq sanasi
    now: dict = defaultdict(lambda: {"bq": 0.0, "bv": 0.0, "wq": 0.0, "wv": 0.0, "q30": 0.0, "q7": 0.0, "q60": 0.0})
    E = sn["sales_to"] or d1
    if sn["b"]:
        s2 = _SQL(f, cats, attrs)
        w2 = s2.ctes()
        D, E2 = s2.p(sn["b"]), s2.p(E)
        for r in await con.fetch(f"""WITH {w2},
st AS (SELECT s.product_id, sum(s.qty)::float8 q, sum(COALESCE(s.cost_uzs, 0))::float8 v FROM stock_branch s
       JOIN pd USING (product_id) WHERE s.snap_date = {D}::date AND s.qty > 0 AND s.branch_id IN (SELECT branch_id FROM bb)
       GROUP BY 1),
sl AS (SELECT e.product_id, sum(e.qty) FILTER (WHERE e.sale_date > {E2}::date - 30)::float8 q30,
              sum(e.qty) FILTER (WHERE e.sale_date > {E2}::date - 7)::float8 q7, sum(e.qty)::float8 q60
       FROM sales_fact e JOIN pd USING (product_id) WHERE e.sale_date > {E2}::date - {DEAD_DAYS} AND e.sale_date <= {E2}::date
         AND e.branch_id IN (SELECT branch_id FROM bb) GROUP BY 1)
SELECT COALESCE(st.product_id, sl.product_id) product_id, COALESCE(st.q, 0) bq, COALESCE(st.v, 0) bv,
       COALESCE(sl.q30, 0) q30, COALESCE(sl.q7, 0) q7, COALESCE(sl.q60, 0) q60
FROM st FULL JOIN sl USING (product_id)""", *s2.params):
            x = now[r["product_id"]]
            x.update(bq=r["bq"], bv=r["bv"], q30=r["q30"], q7=r["q7"], q60=r["q60"])
    locf = bool(f.region_ids or f.cluster_ids or f.branch_ids)
    if sn["w"]:
        s3 = _SQL(f, cats, attrs)
        w3 = s3.ctes()
        DW = s3.p(sn["w"])
        wc = "AND s.warehouse_id IN (SELECT warehouse_id FROM bb WHERE warehouse_id IS NOT NULL)" if locf else ""
        for r in await con.fetch(f"""WITH {w3}
SELECT s.product_id, sum(s.qty)::float8 q, sum(COALESCE(s.value_usd, 0))::float8 v FROM stock_wh s JOIN pd USING (product_id)
WHERE s.snap_date = {DW}::date AND s.qty > 0 {wc} GROUP BY 1""", *s3.params):
            x = now[r["product_id"]]
            x["wq"], x["wv"] = r["q"], r["v"] * rate
    # --- o'rtacha qoldiq (tannarxda) davr ichida: filial — tannarx; ombor — dona × filial tannarxi (bo'lmasa A narx)
    dates = [r[0] for r in await con.fetch("SELECT DISTINCT snap_date FROM stock_branch WHERE snap_date BETWEEN $1 AND $2 "
                                           "ORDER BY 1", d0, d1)]
    if len(dates) > STOCK_SAMPLES:
        step = len(dates) / STOCK_SAMPLES
        dates = sorted({dates[int(i * step)] for i in range(STOCK_SAMPLES)} | {dates[-1]})
    avg: dict = defaultdict(float)
    unit_cost: dict = {}
    if dates:
        s4 = _SQL(f, cats, attrs)
        w4 = s4.ctes()
        DS = s4.p(dates)
        for r in await con.fetch(f"""WITH {w4}
SELECT s.product_id, sum(COALESCE(s.cost_uzs, 0))::float8 v, sum(s.qty)::float8 q FROM stock_branch s JOIN pd USING (product_id)
WHERE s.snap_date = ANY({DS}::date[]) AND s.qty > 0 AND s.branch_id IN (SELECT branch_id FROM bb) GROUP BY 1""", *s4.params):
            avg[r["product_id"]] += r["v"] / len(dates)
            if r["q"]:
                unit_cost[r["product_id"]] = r["v"] / r["q"]
        wdates = [r[0] for r in await con.fetch("SELECT DISTINCT snap_date FROM stock_wh WHERE snap_date = ANY($1::date[])", dates)]
        if wdates:
            s5 = _SQL(f, cats, attrs)
            w5 = s5.ctes()
            DS5 = s5.p(wdates)
            wc = "AND s.warehouse_id IN (SELECT warehouse_id FROM bb WHERE warehouse_id IS NOT NULL)" if locf else ""
            for r in await con.fetch(f"""WITH {w5}
SELECT s.product_id, sum(s.qty)::float8 q, sum(COALESCE(s.value_usd, 0))::float8 v FROM stock_wh s JOIN pd USING (product_id)
WHERE s.snap_date = ANY({DS5}::date[]) AND s.qty > 0 {wc} GROUP BY 1""", *s5.params):
                uc = unit_cost.get(r["product_id"])
                avg[r["product_id"]] += (r["q"] * uc if uc else r["v"] * rate) / len(wdates)
    # --- matritsa: shu SKU matritsada bo'lgan filiallar va ulardan 60 kunda sotmaganlari
    s6 = _SQL(f, cats, attrs)
    w6 = s6.ctes()
    E6 = s6.p(E)
    mx = {r["product_id"]: (r["n"], r["z"]) for r in await con.fetch(f"""WITH {w6},
m AS (SELECT DISTINCT m.branch_id, m.product_id FROM matrix_rows m JOIN pd USING (product_id)
      WHERE m.branch_id IN (SELECT branch_id FROM bb)),
sl AS (SELECT DISTINCT e.branch_id, e.product_id FROM sales_fact e
       WHERE e.sale_date > {E6}::date - {DEAD_DAYS} AND e.sale_date <= {E6}::date AND e.qty > 0
         AND (e.branch_id, e.product_id) IN (SELECT branch_id, product_id FROM m))
SELECT m.product_id, count(*) n, count(*) FILTER (WHERE sl.product_id IS NULL) z
FROM m LEFT JOIN sl USING (branch_id, product_id) GROUP BY 1""", *s6.params)}
    pids = set(sales) | {p for p, x in now.items() if x["bq"] + x["wq"] > 0}
    # o'lik qoldiq: qancha kundan beri sotilmagan
    dead = [p for p in pids if now[p]["bq"] + now[p]["wq"] > 0 and now[p]["q60"] <= 0]
    lastd = {r[0]: r[1] for r in await con.fetch(
        "SELECT product_id, max(sale_date) FROM sales_fact WHERE product_id = ANY($1::bigint[]) GROUP BY 1", dead)} if dead else {}
    prods = {r["product_id"]: r for r in await con.fetch(
        """SELECT p.product_id, p.name, p.brand, c.name cat FROM products p JOIN categories c ON c.id = p.category_id
           WHERE p.product_id = ANY($1::bigint[])""", list(pids))}
    abc_s = _abc({p: (sales[p]["a"] if p in sales else 0) for p in pids})
    abc_m = _abc({p: (sales[p]["m"] if p in sales else 0) for p in pids})
    rows = []
    for p in pids:
        if p not in prods:
            continue
        sl, x = sales.get(p), now[p]
        a, m, q = (sl["a"], sl["m"], sl["q"]) if sl else (0.0, 0.0, 0.0)
        st_v = x["bv"] + x["wv"]
        gm = (m * 365 / ndays / avg[p]) if avg.get(p, 0) > 0 and sl else None
        dd = None
        if p in dead:
            ld = lastd.get(p)
            dd = (E - ld).days if ld else -1          # -1 — umuman sotilmagan
        days = _days_eff(x["bq"] + x["wq"], x["q30"], x["q7"]) if x["bq"] + x["wq"] > 0 else None
        n, z = mx.get(p, (0, 0))
        pr = prods[p]
        rows.append([p, pr["name"], pr["brand"] or '—', pr["cat"], round(a), round(m), round(q, 1), abc_s[p] + abc_m[p],
                     round(gm, 2) if gm is not None else None, round(st_v), round(x["bq"] + x["wq"], 1),
                     round(days, 1) if days is not None else None, dd, n, z])
    rows.sort(key=lambda r: -r[4])
    return {"from": d0, "to": d1, "days": ndays, "period": f.period, "rate": rate,
            "snap": {k: (v.isoformat() if v else None) for k, v in sn.items()}, "rows": rows}


@router.post("/assort")
async def assort(f: AssortReq, request: Request, user: User = Depends(current_user)):
    async def run():
        async with request.app.state.pool.acquire() as con:
            return await _assort(con, f, user)
    ex = {"share_by", "cur", "compare"} | (set() if f.period else {"date_from"})
    return await _M().cached(request, user, "assort", f.model_dump(mode="json", exclude=ex), run)


@router.post("/assort/export")
async def assort_export(f: AssortReq, request: Request, user: User = Depends(current_user)):
    """Assortiment jadvali — Excel, botga."""
    d = await assort(f, request, user)
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill
    wb = Workbook()
    ws = wb.active
    ws.title = "Assortiment"
    hd = ["Товар ИД", "Товар", "Бренд", "Категория", "Savdo (so'm)", "Marja (so'm)", "Marja %", "Dona", "ABC savdo",
          "ABC marja", "GMROI", "Qoldiq (so'm)", "Qoldiq (dona)", "Kunga yetadi", "Sotilmagan (kun)",
          "Matritsada (filial)", "Ulardan 60 kun sotilmagan"]
    ws.append(hd)
    for c in ws[1]:
        c.font, c.fill = Font(bold=True, color="FFFFFF"), PatternFill("solid", fgColor="4338CA")
    for r in d["rows"]:
        ws.append([r[0], r[1], r[2], r[3], r[4], r[5], round(r[5] / r[4] * 100, 1) if r[4] else None, r[6], r[7][0], r[7][1],
                   r[8], r[9], r[10], r[11], ("hech qachon" if r[12] == -1 else r[12]), r[13] or None, r[14] or None])
    for i, wdt in enumerate([10, 44, 14, 26, 14, 13, 8, 8, 8, 8, 8, 14, 10, 10, 12, 12, 14], 1):
        ws.column_dimensions[ws.cell(1, i).column_letter].width = wdt
    ws.freeze_panes = "C2"
    ws.auto_filter.ref = ws.dimensions
    buf = io.BytesIO()
    wb.save(buf)
    import config
    from aiogram import Bot
    from aiogram.types import BufferedInputFile
    from fastapi import HTTPException
    if not config.BOT_TOKEN:
        raise HTTPException(503, "Bot sozlanmagan")
    bot = Bot(config.BOT_TOKEN)
    try:
        await bot.send_document(user.id, BufferedInputFile(buf.getvalue(), filename=f"assortiment_{d['to']}.xlsx"),
                                caption=f"📦 Assortiment · {d['from']:%d.%m}–{d['to']:%d.%m} · {len(d['rows'])} SKU")
    except Exception as e:  # noqa: BLE001
        raise HTTPException(503, f"Botga yuborib bo'lmadi — botga /start bosilganini tekshiring ({e})")
    finally:
        await bot.session.close()
    return {"ok": True, "n": len(d["rows"])}


# ---------------------------------------------------------------------------
PRICE_MIN = 0.03            # kamida 3% o'zgarish
STABLE_DAYS = 5             # yangi narx kamida shuncha savdo kuni ushlab turilgan
WIN = 14                    # oldin / keyin oynasi (kun)


def _detect(days: list) -> dict | None:
    """days: [(sana, dona, savdo, marja)] (dona > 0). Oxirgi barqaror narx o'zgarishini topadi."""
    if len(days) < STABLE_DAYS * 2:
        return None
    pr = [a / q for _, q, a, _ in days]
    hits = []
    for i in range(STABLE_DAYS, len(days) - STABLE_DAYS + 1):
        before = pr[max(0, i - 10):i]
        after = pr[i:i + 10]
        pb, pa = statistics.median(before), statistics.median(after)
        if pb <= 0:
            continue
        ch = pa / pb - 1
        if abs(ch) < PRICE_MIN:
            continue
        # yangi narx barqaror: keyingi kunlarning 80% i yangi medianadan ±2% ichida; oldingilarning 70% i — eskisidan
        ok = sum(1 for x in after if abs(x / pa - 1) <= 0.02) >= 0.8 * len(after)
        okb = sum(1 for x in before if abs(x / pb - 1) <= 0.02) >= 0.7 * len(before)
        if ok and okb and len(after) >= STABLE_DAYS:
            hits.append((i, pb, pa, ch))
    if not hits:
        return None
    # oxirgi o'zgarish: ketma-ket kelgan oxirgi guruh; uning ichida — narx haqiqatan almashgan kun
    run = [hits[-1]]
    for h in reversed(hits[:-1]):
        if h[0] == run[0][0] - 1:
            run.insert(0, h)
        else:
            break
    best = next((h for h in run if abs(pr[h[0]] / h[2] - 1) <= 0.02 and abs(pr[h[0] - 1] / h[1] - 1) <= 0.02),
                run[len(run) // 2])
    i, pb, pa, ch = best
    return {"date": days[i][0], "pb": pb, "pa": pa, "ch": ch}


async def _price(con, f: AssortReq, user: User) -> dict:
    cats, attrs = await _ctx(con, f, user)
    d0, d1 = await _span(con, f, f.period)
    s = _SQL(f, cats, attrs)
    w = s.ctes()
    A, B = s.p(d0 - timedelta(days=WIN)), s.p(d1)
    rows = await con.fetch(f"""WITH {w}
SELECT e.product_id, e.sale_date d, sum(e.qty)::float8 q, sum(e.amount)::float8 a, sum(e.margin)::float8 m
FROM sales_fact e JOIN pd USING (product_id) WHERE NOT e.is_bonus AND e.sale_date BETWEEN {A} AND {B}
  AND e.branch_id IN (SELECT branch_id FROM bb) GROUP BY 1, 2 HAVING sum(e.qty) > 0 AND sum(e.amount) > 0
ORDER BY 1, 2""", *s.params)
    by = defaultdict(list)
    for r in rows:
        by[r["product_id"]].append((r["d"], r["q"], r["a"], r["m"]))
    found = []
    for pid, days in by.items():
        x = _detect(days)
        if not x or not (d0 <= x["date"] <= d1):
            continue
        t = x["date"]
        b0, b1 = t - timedelta(days=WIN), t - timedelta(days=1)
        a1 = min(t + timedelta(days=WIN - 1), d1)
        nb, na = WIN, (a1 - t).days + 1
        if na < STABLE_DAYS:
            continue
        sb = [d for d in days if b0 <= d[0] <= b1]
        sa = [d for d in days if t <= d[0] <= a1]
        agg = lambda L, n: (sum(d[1] for d in L) / n, sum(d[2] for d in L) / n, sum(d[3] for d in L) / n)  # noqa: E731
        qb, ab, mb = agg(sb, nb)
        qa, aa, ma = agg(sa, na)
        found.append({"pid": pid, "date": t, "pb": x["pb"], "pa": x["pa"], "ch": x["ch"], "nb": nb, "na": na,
                      "qb": qb, "qa": qa, "ab": ab, "aa": aa, "mb": mb, "ma": ma,
                      "series": [[d[0].isoformat(), round(d[2] / d[1]), round(d[1], 1)] for d in days
                                 if t - timedelta(days=WIN + 7) <= d[0] <= a1]})
    if not found:
        return {"from": d0, "to": d1, "items": []}
    # ishonchlilik: o'zgarishdan oldin va keyin qoldig'i bor filiallar soni (OOS ko'paygan bo'lsa — ishonchsiz)
    pids = [x["pid"] for x in found]
    snaps = [r[0] for r in await con.fetch("SELECT DISTINCT snap_date FROM stock_branch WHERE snap_date BETWEEN $1 AND $2",
                                           d0 - timedelta(days=WIN), d1)]
    cov = defaultdict(dict)
    if snaps:
        for r in await con.fetch("""SELECT product_id, snap_date, count(*) FILTER (WHERE qty > 0) n FROM stock_branch
                                    WHERE product_id = ANY($1::bigint[]) AND snap_date = ANY($2::date[]) GROUP BY 1, 2""",
                                 pids, snaps):
            cov[r["product_id"]][r["snap_date"]] = r["n"]
    prods = {r["product_id"]: r for r in await con.fetch(
        """SELECT p.product_id, p.name, p.brand, c.name cat FROM products p JOIN categories c ON c.id = p.category_id
           WHERE p.product_id = ANY($1::bigint[])""", pids)}

    def near(pid, d, after):
        c = cov.get(pid) or {}
        ks = sorted(k for k in c if (k >= d if after else k < d))
        return c[ks[len(ks) // 2]] if ks and after else (c[ks[-1]] if ks else None)
    items = []
    for x in found:
        p = prods.get(x["pid"])
        if not p:
            continue
        nb_, na_ = near(x["pid"], x["date"], False), near(x["pid"], x["date"], True)
        shaky = bool(nb_ and na_ is not None and na_ < nb_ * 0.7)
        dm = (x["ma"] / x["mb"] - 1) if x["mb"] > 0 else None
        if shaky:
            verdict = "shaky"
        elif x["ma"] - x["mb"] >= 0.05 * abs(x["mb"]) and x["ma"] > x["mb"]:
            verdict = "good"
        elif x["ma"] < x["mb"] - 0.1 * abs(x["mb"]):
            verdict = "bad"
        else:
            verdict = "flat"
        el = ((x["qa"] / x["qb"] - 1) / x["ch"]) if x["qb"] > 0 and x["ch"] else None
        items.append({**x, "date": x["date"].isoformat(), "name": p["name"], "brand": p["brand"], "cat": p["cat"],
                      "verdict": verdict, "el": el, "dm": dm, "cov_b": nb_, "cov_a": na_})
    items.sort(key=lambda i: -abs((i["ma"] - i["mb"]) * i["na"]))
    return {"from": d0, "to": d1, "items": items}


@router.post("/price_impact")
async def price_impact(f: AssortReq, request: Request, user: User = Depends(current_user)):
    async def run():
        async with request.app.state.pool.acquire() as con:
            return await _price(con, f, user)
    ex = {"share_by", "cur", "compare"} | (set() if f.period else {"date_from"})
    return await _M().cached(request, user, "price_impact", f.model_dump(mode="json", exclude=ex), run)
