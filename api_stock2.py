"""Qoldiq tabi — qo'shimchalar (📦 Qoldiq ko'rinishi):
  POST /api/stock/extra       omborlarga yo'lda / ochiq zakaz, «kelgani bilan N kunga», kategoriyalar bloki,
                              «Bugun qilinadiganlar» hisoblagichlari (zakaz · ko'chirish · OOS)
  POST /api/stock/actions     amal ro'yxati: kind = zakaz | move | oos
  POST /api/stock/hist        qoldiq dinamikasi (30 / 90 kun): har qoldiq sanasi — filial + ombor; kunlik savdo
  POST /api/stock/search      SKU qidiruvi: model nomi yoki ID → omborlar, filiallar, yo'lda, zakazda
  POST /api/stock/wh_export   bitta ombor: SKU × filiallar Excel → botga

Ta'riflar (zona = ombor + u ta'minlaydigan filiallar):
  🔴 Zakaz kerak  — zona × SKU: 30 kunda sotilgan, (zona qoldig'i + yo'lda + ochiq zakaz) < ZAKAZ_DAYS kunga yetadi.
                    Taklif = me'yor (norm_days kunlik savdo) − qoldiq − yo'lda − zakaz.
  ↔️ Ko'chirish   — omborda shu SKU yo'q (bo'lsa «🚚 ombordan yuborish»), bir filialda ortiqcha
                    (30 kunda sotilmagan yoki > DONOR_DAYS kunga yetadi), shu omborning boshqa filialida < trig_days kunga.
                    Beruvchida 30 kunlik savdosi qoladi; avval shu hududdagi filial.
  🚫 OOS          — filialda 0, 30 kunda sotilgan (qoldiq fayliga kirgan filiallar).
"""
from __future__ import annotations

import asyncio
import io
import math
from collections import defaultdict
from datetime import date, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import Field

import api_stock as S
from api_auth import User, current_user
from api_stock import WINDOW, StockReq, _days_eff, _r, _SQL, _ctx, _end, snapshots

router = APIRouter(prefix="/api/stock")

ZAKAZ_DAYS = 15      # zakaz kerak: kelayotgani bilan ham shundan kamga yetsa
DONOR_DAYS = 60      # ko'chirish: beruvchi filialda shundan ko'pga yetsa (yoki 30 kunda sotilmagan)


def _M():
    import api_main
    return api_main


def _today() -> date:
    import api_ship
    return api_ship._today()


async def _pids(con, f, cats, attrs) -> list[int]:
    s = _SQL(f, cats, attrs)
    w = s.ctes()
    return [r[0] for r in await con.fetch(f"WITH {w} SELECT product_id FROM pd", *s.params)]


async def _incoming(con, pids: list[int]) -> tuple[dict, dict]:
    """(ombor, tovar) → yo'lda, ochiq zakaz (dona) — Artel jo'natmalari (api_ship.ship_state)."""
    import api_ship
    st = await api_ship.ship_state(con, pids)
    return st["t"], st["o"]


# ---------------------------------------------------------------------------
# Amallar (zakaz · ko'chirish · OOS) — _sku_level ma'lumotidan
def build_actions(br_rows, wh_rows, prod: dict, meta: dict, zone_sales: dict | None, tr: dict, op: dict,
                  norm_days: int, trig_days: int) -> dict:
    br, whn = meta["branches"], meta["wh"]
    avail: dict[tuple, float] = {(r["warehouse_id"], r["product_id"]): r["wq"] for r in wh_rows}
    # --- zona × SKU
    zone: dict[tuple, dict] = {}
    for r in br_rows:
        wid = br.get(r["branch_id"], {}).get("warehouse_id")
        if not wid:
            continue
        z = zone.setdefault((wid, r["product_id"]), {"bq": 0.0, "q30": 0.0, "q7": 0.0, "a30": 0.0, "wq": 0.0, "oos": 0})
        z["bq"] += r["sq"]
        z["q30"] += r["q30"]
        z["q7"] += r["q7"]
        z["a30"] += r["a30"]
        if r["sq"] <= 0 and r["q30"] > 0:
            z["oos"] += 1
    for (wid, pid), wq in avail.items():       # ombor qoldig'i doim hisobga olinadi (omborda bor tovarga zakaz kerak emas)
        zone.setdefault((wid, pid), {"bq": 0.0, "q30": 0.0, "q7": 0.0, "a30": 0.0, "wq": 0.0, "oos": 0})["wq"] = wq
    if zone_sales is not None:
        for (wid, pid), z in zone.items():
            zq = zone_sales.get((wid, pid))
            if zq and zq[0] > z["q30"]:     # omborning barcha filiallari savdosi (qoldiq fayliga kirmaganlari ham)
                z["a30"] *= zq[0] / z["q30"] if z["q30"] else 1
                z["q30"] = zq[0]
    zakaz = []
    for (wid, pid), z in zone.items():
        if z["q30"] <= 0:
            continue
        t, o = tr.get((wid, pid), 0.0), op.get((wid, pid), 0.0)
        stock = z["bq"] + z["wq"]
        d_all = _days_eff(stock + t + o, z["q30"], z["q7"])
        if d_all is None or d_all >= ZAKAZ_DAYS:
            continue
        norm = math.ceil(z["q30"] / WINDOW * norm_days - 1e-9)
        p = prod.get(pid, {})
        zakaz.append({"wid": wid, "zone": whn.get(wid), "pid": pid, "name": p.get("name"), "brand": p.get("brand"),
                      "cat": p.get("cat"), "stock": stock, "br_stock": z["bq"], "wh_stock": z["wq"], "t": t, "o": o,
                      "days": _r(_days_eff(stock, z["q30"], z["q7"])), "days_in": _r(d_all),
                      "sd": round(z["q30"] / WINDOW, 2), "risk": round(z["a30"] / WINDOW), "oos": z["oos"],
                      "need": max(0, norm - math.floor(stock + t + o)), "norm": norm})
    zakaz.sort(key=lambda x: (-x["risk"], x["days_in"] if x["days_in"] is not None else 1e9))
    # --- ko'chirish: omborda yo'q SKU, shu ombor filiallari orasida
    by: dict[tuple, list] = defaultdict(list)
    for r in br_rows:
        wid = br.get(r["branch_id"], {}).get("warehouse_id")
        if wid and avail.get((wid, r["product_id"]), 0) <= 0:
            by[(wid, r["product_id"])].append(r)
    move = []
    for (wid, pid), rows in by.items():
        donors, takers = [], []
        for r in rows:
            sq, q30 = r["sq"], r["q30"]
            d = _days_eff(sq, q30, r["q7"])
            if sq >= 1 and (q30 <= 0 or (d is not None and d > DONOR_DAYS)):
                keep = math.ceil(q30 / WINDOW * WINDOW - 1e-9) if q30 > 0 else 0
                ex = math.floor(sq - keep + 1e-9)
                if ex >= 1:
                    donors.append([r, ex, d])
            elif q30 > 0 and d is not None and d < trig_days:
                need = math.ceil(q30 / WINDOW * norm_days - 1e-9) - sq
                if need >= 1:
                    takers.append([r, int(math.ceil(need - 1e-9)), d])
        if not donors or not takers:
            continue
        takers.sort(key=lambda x: (x[2], -x[0]["a30"]))
        p = prod.get(pid, {})
        for tk in takers:
            rg = br.get(tk[0]["branch_id"], {}).get("region_id")
            while tk[1] >= 1:
                cand = [dn for dn in donors if dn[1] >= 1]
                if not cand:
                    break
                cand.sort(key=lambda dn: (br.get(dn[0]["branch_id"], {}).get("region_id") != rg, -dn[1]))
                dn = cand[0]
                q = int(min(dn[1], tk[1]))
                dn[1] -= q
                tk[1] -= q
                fb, tb = br.get(dn[0]["branch_id"], {}), br.get(tk[0]["branch_id"], {})
                move.append({"wid": wid, "zone": whn.get(wid), "pid": pid, "name": p.get("name"), "brand": p.get("brand"),
                             "cat": p.get("cat"), "qty": q, "same": fb.get("region_id") == rg,
                             "from": fb.get("name"), "from_reg": fb.get("region"), "from_have": dn[0]["sq"],
                             "from_days": _r(dn[2]), "to": tb.get("name"), "to_reg": tb.get("region"),
                             "to_have": tk[0]["sq"], "to_days": _r(tk[2]), "risk": round(tk[0]["a30"] / WINDOW)})
    move.sort(key=lambda x: (-x["risk"], x["to_days"] if x["to_days"] is not None else 1e9))
    # --- OOS
    oos = []
    for r in br_rows:
        if r["sq"] > 0 or r["q30"] <= 0:
            continue
        bi = br.get(r["branch_id"], {})
        wid, pid = bi.get("warehouse_id"), r["product_id"]
        p = prod.get(pid, {})
        oos.append({"branch": bi.get("name"), "region": bi.get("region"), "wid": wid, "zone": whn.get(wid),
                    "pid": pid, "name": p.get("name"), "brand": p.get("brand"), "cat": p.get("cat"),
                    "sd": round(r["q30"] / WINDOW, 2), "risk": round(r["a30"] / WINDOW),
                    "wh": avail.get((wid, pid), 0.0), "t": tr.get((wid, pid), 0.0), "o": op.get((wid, pid), 0.0)})
    oos.sort(key=lambda x: -x["risk"])
    return {"zakaz": zakaz, "move": move, "oos": oos,
            "summary": {"zakaz": {"positions": len(zakaz), "risk": sum(x["risk"] for x in zakaz),
                                  "need": sum(x["need"] for x in zakaz)},
                        "move": {"positions": len(move), "qty": sum(x["qty"] for x in move)},
                        "oos": {"positions": len(oos), "risk": sum(x["risk"] for x in oos)}},
            "zakaz_days": ZAKAZ_DAYS, "donor_days": DONOR_DAYS, "norm_days": norm_days, "send_days": trig_days}


async def _inc_all(request: Request, user: User, f: StockReq) -> dict:
    """Filtrdagi barcha tovarlar bo'yicha yo'lda / ochiq zakaz — keshlanadi (extra va amallar uchun umumiy)."""
    async def run():
        async with request.app.state.pool.acquire() as con:
            cats, attrs = await _ctx(con, f, user)
            tr, op = await _incoming(con, await _pids(con, f, cats, attrs))
            ship_last = await con.fetchval("SELECT max(doc_date) FROM sup_ship")
        return {"t": tr, "o": op, "ship_last": ship_last}
    payload = {**f.model_dump(mode="json", include=S._SK), "today": _today().isoformat()}
    return await _M().cached(request, user, "stock_inc", payload, run)


async def _actions(request: Request, user: User, f: StockReq) -> dict:
    nd, td = f.norm_days, f.trig_days

    async def run():
        x, inc = await asyncio.gather(S.sku_data(request, user, f), _inc_all(request, user, f))
        if not x:
            return {"snap": None}
        out = build_actions(x["br"], x["wh"], x["prod"], x["meta"], x["zs"], inc["t"], inc["o"], nd, td)
        out["snap"] = {k: (v.isoformat() if v else None) for k, v in x["sn"].items()}
        return out
    payload = {**f.model_dump(mode="json", include=S._SK), "nd": nd, "td": td, "today": _today().isoformat()}
    return await _M().cached(request, user, "stock_actions", payload, run)


class ActReq(StockReq):
    kind: Literal["zakaz", "move", "oos"] = "zakaz"


@router.post("/actions")
async def stock_actions(req: ActReq, request: Request, user: User = Depends(current_user)):
    d = await _actions(request, user, req)
    if not d.get("snap"):
        return {"snap": None, "summary": None, "items": [], "total": 0}
    items = d[req.kind]
    return {k: d[k] for k in ("snap", "summary", "zakaz_days", "donor_days", "norm_days", "send_days")} | {
        "items": items[req.offset:req.offset + req.limit], "total": len(items)}


# ---------------------------------------------------------------------------
# Overview qo'shimchalari
async def _cat_prev(con, f, cats, attrs, d: date | None, tbl: str) -> dict:
    """Oldingi qoldiq sanasida kategoriya bo'yicha dona."""
    if not d:
        return {}
    s = _SQL(f, cats, attrs)
    w = s.ctes()
    D = s.p(d)
    if tbl == "stock_branch":
        sql = f"""WITH {w} SELECT pd.category_id, sum(s.qty)::float8 FROM stock_branch s JOIN bb USING (branch_id)
                  JOIN pd USING (product_id) WHERE s.snap_date = {D} GROUP BY 1"""
    else:
        sql = f"""WITH {w} SELECT pd.category_id, sum(s.qty)::float8 FROM stock_wh s JOIN pd USING (product_id)
                  WHERE s.snap_date = {D} AND s.warehouse_id IN (SELECT warehouse_id FROM bb) GROUP BY 1"""
    return {r[0]: r[1] for r in await con.fetch(sql, *s.params)}


@router.post("/extra")
async def stock_extra(req: StockReq, request: Request, user: User = Depends(current_user)):
    base = await S._base(request, user, req)
    if not base["b"] and not base["w"]:
        return {"snap": base["snap"], "warehouses": {}, "total": None, "cats": [], "actions": None}

    async def run():
        inc = await _inc_all(request, user, req)
        tr, op = inc["t"], inc["o"]
        async with request.app.state.pool.acquire() as con:
            cats, attrs = await _ctx(con, req, user)
            sn = await snapshots(con, req.date_to)
            no_wh = bool(req.region_ids or req.cluster_ids or req.branch_ids)
            pb = await _cat_prev(con, req, cats, attrs, sn["pb"], "stock_branch")
            pw = {} if no_wh else await _cat_prev(con, req, cats, attrs, sn["pw"], "stock_wh")
            wt: dict = defaultdict(lambda: [0.0, 0.0])
            for (wid, _), v in tr.items():
                wt[wid][0] += v
            for (wid, _), v in op.items():
                wt[wid][1] += v
            return {"wt": {str(k): v for k, v in wt.items()}, "pb": pb, "pw": pw, "no_wh": no_wh,
                    "has_prev": bool(sn["pb"] or sn["pw"]), "ship_last": inc["ship_last"]}
    payload = {**req.model_dump(mode="json", include=S._SK), "today": _today().isoformat()}
    # og'ir qismlar parallel: kategoriya/yo'lda, amallar (zakaz · ko'chirish · OOS), ro'yxatlar (yuborish · ortiqcha · harakatsiz)
    x, acts, lists = await asyncio.gather(_M().cached(request, user, "stock_extra", payload, run),
                                          _actions(request, user, req), S._lists(request, user, req))
    meta, rate = base["meta"], base.get("rate") or 0
    wt = x["wt"]
    # omborlar: yo'lda / zakazda / kelgani bilan
    whs: dict = {}
    for wid, c, brand, sq, sv, q, a, oos, q7 in base["w"]:
        z = whs.setdefault(wid, [0.0, 0.0, 0.0])
        z[0] += sq
        z[1] += q
        z[2] += q7
    br_wh: dict = {}
    for b, c, brand, sq, sv, q, a, oos, q7 in base["b"]:
        wid = meta["branches"].get(b, {}).get("warehouse_id")
        z = br_wh.setdefault(wid, [0.0, 0.0, 0.0, 0.0])
        z[0] += sq
        z[1] += q
        z[2] += q7
        z[3] += a
    warehouses = {}
    for wid in set(whs) | {k for k in br_wh if k}:
        t, o = wt.get(str(wid), [0.0, 0.0])
        sq, q, q7 = whs.get(wid) or [0.0] + (br_wh.get(wid) or [0.0, 0.0, 0.0])[1:3]
        warehouses[str(wid)] = {"t": t, "o": o, "days_in": _r(_days_eff(sq + t + o, q, q7)),
                                "risk": round((br_wh.get(wid) or [0, 0, 0, 0])[3] / WINDOW)}
    # jami
    tb = [sum(r[3] for r in base["b"]), sum(r[5] for r in base["b"]), sum(r[8] for r in base["b"])]
    tw = [sum(r[3] for r in base["w"]), sum(r[5] for r in base["w"]), sum(r[8] for r in base["w"])]
    zw = {str(k) for k in warehouses}       # faqat filtrdagi filiallarning omborlari
    T = sum(v[0] for k, v in wt.items() if k in zw)
    O = sum(v[1] for k, v in wt.items() if k in zw)
    q, q7 = (tw[1], tw[2]) if base["w"] else (tb[1], tb[2])
    total = {"t": T, "o": O, "days_in": _r(_days_eff(tb[0] + tw[0] + T + O, q, q7))}
    # kategoriyalar
    cz: dict = {}
    nz = lambda: {"bq": 0.0, "bv": 0.0, "bqs": 0.0, "bq7": 0.0, "a": 0.0, "oos": 0, "wq": 0.0, "wv": 0.0, "wqs": 0.0, "wq7": 0.0}  # noqa: E731
    for b, c, brand, sq, sv, qq, a, oos, qq7 in base["b"]:
        z = cz.setdefault(c, nz())
        z["bq"] += sq
        z["bv"] += sv
        z["bqs"] += qq
        z["bq7"] += qq7
        z["a"] += a
        z["oos"] += oos
    if not x["no_wh"]:
        for wid, c, brand, sq, sv, qq, a, oos, qq7 in base["w"]:
            z = cz.setdefault(c, nz())
            z["wq"] += sq
            z["wv"] += sv * rate
            z["wqs"] += qq
            z["wq7"] += qq7
    cats_out = []
    for c, z in cz.items():
        stock = z["bq"] + z["wq"]
        qs, qs7 = (z["wqs"], z["wq7"]) if z["wqs"] > 0 else (z["bqs"], z["bq7"])
        if stock <= 0 and qs <= 0:
            continue
        prev = (x["pb"].get(c, x["pb"].get(str(c))) or 0) + (x["pw"].get(c, x["pw"].get(str(c))) or 0)
        cats_out.append({"id": c, "name": meta["cats"].get(c), "stock": stock, "br": z["bq"], "wh": z["wq"],
                         "br_value": z["bv"], "wh_value": z["wv"],
                         "value": z["bv"] + z["wv"], "days": _r(_days_eff(stock, qs, qs7)), "oos": z["oos"],
                         "sales_day": z["a"] / WINDOW,
                         "chg": _r((stock / prev - 1) * 100) if x["has_prev"] and prev > 0 else None})
    cats_out.sort(key=lambda r: -r["value"])
    return {"snap": base["snap"], "warehouses": warehouses, "total": total, "cats": cats_out,
            "actions": acts.get("summary"), "lists": lists.get("summary"), "zakaz_days": ZAKAZ_DAYS,
            "ship_last": x["ship_last"]}


# ---------------------------------------------------------------------------
class HistReq(StockReq):
    days: Literal[30, 90] = 30


@router.post("/hist")
async def stock_hist(req: HistReq, request: Request, user: User = Depends(current_user)):
    """Qoldiq dinamikasi: har qoldiq sanasi — filial + ombor (dona, so'm); shu kunlardagi savdo."""
    async def run():
        async with request.app.state.pool.acquire() as con:
            cats, attrs = await _ctx(con, req, user)
            sn = await snapshots(con, req.date_to)
            end = max([d for d in (sn["b"], sn["w"]) if d] or [None]) if (sn["b"] or sn["w"]) else None
            if end is None:
                return {"dates": []}
            start = end - timedelta(days=req.days - 1)
            no_wh = bool(req.region_ids or req.cluster_ids or req.branch_ids)
            s = _SQL(req, cats, attrs)
            w = s.ctes()
            A0, B = s.p(start - timedelta(days=14)), s.p(end)   # 14 kun oldindan — boshlang'ich qoldiq uchun
            rows_b = await con.fetch(f"""WITH {w}
SELECT s.snap_date d, sum(s.qty)::float8 q, coalesce(sum(s.cost_uzs), 0)::float8 v FROM stock_branch s
JOIN bb USING (branch_id) JOIN pd USING (product_id) WHERE s.snap_date BETWEEN {A0} AND {B} GROUP BY 1""", *s.params)
            rows_w = [] if no_wh else await con.fetch(f"""WITH {w}
SELECT s.snap_date d, sum(s.qty)::float8 q, coalesce(sum(s.value_uzs), 0)::float8 v FROM stock_wh_enriched s
JOIN pd USING (product_id) WHERE s.snap_date BETWEEN {A0} AND {B}
  AND s.warehouse_id IN (SELECT warehouse_id FROM bb) GROUP BY 1""", *s.params)
            # savdo — filtrdagi filiallar (joy filtri bo'lmasa — hammasi)
            sales = await con.fetch(f"""WITH {w}
SELECT e.sale_date d, sum(e.qty)::float8 q, sum(e.amount)::float8 a FROM sales_fact e
WHERE e.sale_date BETWEEN {A0}::date + 14 AND {B} AND e.branch_id IN (SELECT branch_id FROM bb)
  AND e.product_id IN (SELECT product_id FROM pd) GROUP BY 1""", *s.params)
            # (sales_fact.amount — so'mda)
            mb = {r["d"]: (r["q"], r["v"]) for r in rows_b}
            mw = {r["d"]: (r["q"], r["v"]) for r in rows_w}
            ms = {r["d"]: (r["q"], r["a"]) for r in sales}
            dates = sorted(set(mb) | set(mw))
            out, lb, lw = [], None, None
            for d in dates:
                lb = mb.get(d, lb)
                lw = mw.get(d, lw)
                if d < start:      # davrdan oldingi oxirgi qoldiq — faqat boshlang'ich qiymat uchun
                    continue
                out.append({"date": d.isoformat(), "bq": lb[0] if lb else 0, "bv": lb[1] if lb else 0,
                            "wq": lw[0] if lw else 0, "wv": lw[1] if lw else 0,
                            "sq": ms.get(d, (0, 0))[0], "sa": ms.get(d, (0, 0))[1]})
            n = (end - start).days + 1
            tq = sum(v[0] for v in ms.values())
            ta = sum(v[1] for v in ms.values())
            half = start + timedelta(days=n // 2)
            q1 = sum(v[0] for k, v in ms.items() if k < half)
            q2 = sum(v[0] for k, v in ms.items() if k >= half)
            return {"dates": out, "start": start.isoformat(), "end": end.isoformat(), "days": req.days,
                    "no_wh": no_wh, "sales_day": tq / n, "sales_amt_day": ta / n,
                    "sales_chg": _r((q2 / q1 - 1) * 100) if q1 > 0 else None}
    payload = {**req.model_dump(mode="json", include=S._SK), "days": req.days}
    return await _M().cached(request, user, "stock_hist", payload, run)


# ---------------------------------------------------------------------------
class SearchReq(StockReq):
    q: str = Field("", max_length=60)
    all: bool = False           # qoldig'i yo'q (filial va omborlarda 0) tovarlarni ham ko'rsatish


def _fold(s: str) -> str:
    return "".join(ch for ch in (s or "").lower() if ch.isalnum())


@router.post("/search")
async def stock_search(req: SearchReq, request: Request, user: User = Depends(current_user)):
    qs = _fold(req.q)
    if len(qs) < 2:
        return {"items": [], "q": req.q}

    async def run():
        async with request.app.state.pool.acquire() as con:
            cats, attrs = await _ctx(con, req, user)
            sn = await snapshots(con, req.date_to)
            ls = sn["sales_to"]
            s = _SQL(req, cats, attrs)
            w = s.ctes()
            Q = s.p(qs)
            E = s.p(_end(sn["b"] or sn["w"], ls) or req.date_to)
            SB, SW = s.p(sn["b"]), s.p(sn["w"])
            # qoldig'i bor (filial yoki omborda, oxirgi qoldiq sanasida) tovarlar; qoldig'i 0 lari — faqat «hammasi» bilan
            allm = await con.fetch(f"""WITH {w},
m AS (SELECT product_id, pname, brand, cname FROM pd
      WHERE regexp_replace(lower(pname), '[^[:alnum:]]', '', 'g') LIKE '%' || {Q} || '%' OR product_id::text = {Q}),
sl AS (SELECT product_id, sum(qty) q FROM sales_fact WHERE sale_date > {E}::date - {WINDOW}
       AND product_id IN (SELECT product_id FROM m) GROUP BY 1),
sk AS (SELECT product_id FROM stock_branch WHERE snap_date = {SB}::date AND qty > 0
         AND product_id IN (SELECT product_id FROM m) AND branch_id IN (SELECT branch_id FROM bb)
       UNION SELECT product_id FROM stock_wh WHERE snap_date = {SW}::date AND qty > 0
         AND product_id IN (SELECT product_id FROM m))
SELECT m.*, coalesce(sl.q, 0)::float8 q, m.product_id IN (SELECT product_id FROM sk) has
FROM m LEFT JOIN sl USING (product_id) ORDER BY has DESC, q DESC, pname LIMIT 300""", *s.params)
            n_zero = sum(1 for r in allm if not r["has"])
            found = [r for r in allm if r["has"] or req.all][:15]
            if not found:
                return {"items": [], "q": req.q, "zero": n_zero}
            pids = [r["product_id"] for r in found]
            s2 = _SQL(req, cats, attrs)
            w2 = s2.ctes()
            P, D, E2 = s2.p(pids), s2.p(sn["b"]), s2.p(_end(sn["b"] or sn["w"], ls) or req.date_to)
            brs = await con.fetch(f"""WITH {w2},
st AS (SELECT branch_id, product_id, qty FROM stock_branch WHERE snap_date = {D}::date AND product_id = ANY({P}::bigint[])
       AND branch_id IN (SELECT branch_id FROM bb)),
sl AS (SELECT branch_id, product_id, sum(qty) q, sum(qty) FILTER (WHERE sale_date > {E2}::date - 7) q7 FROM sales_fact
       WHERE sale_date BETWEEN {E2}::date - {WINDOW - 1} AND {E2} AND product_id = ANY({P}::bigint[])
         AND branch_id IN (SELECT branch_id FROM bb) GROUP BY 1, 2)
SELECT branch_id, product_id, coalesce(st.qty, 0)::float8 sq, coalesce(sl.q, 0)::float8 q, coalesce(sl.q7, 0)::float8 q7,
       branch_id IN (SELECT DISTINCT branch_id FROM stock_branch WHERE snap_date = {D}::date) cov
FROM st FULL JOIN sl USING (branch_id, product_id)""", *s2.params)
            s3 = _SQL(req, cats, attrs)
            w3 = s3.ctes()
            P3, DW = s3.p(pids), s3.p(sn["w"])
            whs = await con.fetch(f"""WITH {w3}
SELECT warehouse_id, product_id, sum(qty)::float8 q FROM stock_wh WHERE snap_date = {DW}::date AND product_id = ANY({P3}::bigint[])
  AND qty > 0 AND warehouse_id IN (SELECT warehouse_id FROM bb) GROUP BY 1, 2""", *s3.params)
            tr, op = await _incoming(con, pids)
            s4 = _SQL(req, cats, attrs)
            w4 = s4.ctes()
            zw = {r[0] for r in await con.fetch(f"WITH {w4} SELECT DISTINCT warehouse_id FROM bb WHERE warehouse_id IS NOT NULL "
                                                f"AND EXISTS (SELECT 1 FROM pd LIMIT 1)", *s4.params)}
            tr = {k: v for k, v in tr.items() if k[0] in zw}
            op = {k: v for k, v in op.items() if k[0] in zw}
            bn = {r["id"]: (r["name"], r["warehouse_id"], r["region"]) for r in await con.fetch(
                "SELECT b.id, b.name, b.warehouse_id, rg.name region FROM branches b JOIN regions rg ON rg.id = b.region_id")}
            whn = {r["id"]: r["name"] for r in await con.fetch("SELECT id, name FROM warehouses")}
            items = []
            for r in found:
                pid = r["product_id"]
                bl = [x for x in brs if x["product_id"] == pid]
                wl = sorted([x for x in whs if x["product_id"] == pid], key=lambda x: -x["q"])
                bq = sum(x["sq"] for x in bl)
                q30 = sum(x["q"] for x in bl)
                q7 = sum(x["q7"] for x in bl)
                wq = sum(x["q"] for x in wl)
                t = sum(v for (wid, p), v in tr.items() if p == pid)
                o = sum(v for (wid, p), v in op.items() if p == pid)
                blist = sorted([{"name": bn.get(x["branch_id"], ("?",))[0], "region": bn.get(x["branch_id"], (0, 0, ""))[2],
                                 "wh": whn.get(bn.get(x["branch_id"], (0, None))[1]),
                                 "qty": x["sq"], "sd": _r(x["q"] / WINDOW, 2), "days": _r(_days_eff(x["sq"], x["q"], x["q7"])),
                                 "oos": bool(x["cov"] and x["sq"] <= 0 and x["q"] > 0)} for x in bl],
                               key=lambda x: (not x["oos"], -x["qty"]))
                wsum: dict = defaultdict(lambda: [0.0, 0.0, 0.0])
                for x in wl:
                    wsum[x["warehouse_id"]][0] += x["q"]
                for (wid, p), v in tr.items():
                    if p == pid:
                        wsum[wid][1] += v
                for (wid, p), v in op.items():
                    if p == pid:
                        wsum[wid][2] += v
                items.append({"pid": pid, "name": r["pname"], "brand": r["brand"], "cat": r["cname"],
                              "br": bq, "wh": wq, "t": t, "o": o, "stock": bq + wq,
                              "days": _r(_days_eff(bq + wq, q30, q7)), "sd": _r(q30 / WINDOW, 2),
                              "nb": sum(1 for x in bl if x["sq"] > 0), "oos": sum(1 for x in blist if x["oos"]),
                              "whs": [{"name": whn.get(k), "qty": v[0], "t": v[1], "o": v[2]}
                                      for k, v in sorted(wsum.items(), key=lambda kv: -(kv[1][0] + kv[1][1] + kv[1][2]))],
                              "branches": blist})
            return {"items": items, "q": req.q, "zero": n_zero,
                    "snap": {k: (v.isoformat() if v else None) for k, v in sn.items()}}
    payload = {**req.model_dump(mode="json", include=S._SK), "q": qs, "all": req.all, "today": _today().isoformat()}
    return await _M().cached(request, user, "stock_search", payload, run)


# ---------------------------------------------------------------------------
class WhReq(StockReq):
    wid: int | None = None      # None — hamma omborlar (har biri alohida varaq + umumiy varaq)


async def _wh_rows(con, f, cats, attrs, sn: dict, wid: int):
    """Bitta ombor zonasi: filiallar ro'yxati va SKU qatorlari (ombor qoldig'i, filiallar qoldig'i, savdo)."""
    import json
    ls = sn["sales_to"]
    s0 = _SQL(f, cats, attrs)
    w0 = s0.ctes()
    W0 = s0.p(wid)
    brs = await con.fetch(f"""WITH {w0}
SELECT b.id, b.name FROM branches b WHERE b.warehouse_id = {W0}::int AND b.id IN (SELECT branch_id FROM bb)
  AND EXISTS (SELECT 1 FROM pd LIMIT 1) ORDER BY b.name""", *s0.params)
    s = _SQL(f, cats, attrs)
    w = s.ctes()
    W, D, DW, E = s.p(wid), s.p(sn["b"]), s.p(sn["w"]), s.p(_end(sn["b"] or sn["w"], ls) or f.date_to)
    rows = await con.fetch(f"""WITH {w},
bw AS (SELECT branch_id FROM bb WHERE warehouse_id = {W}::int),
st AS (SELECT branch_id, product_id, qty FROM stock_branch WHERE snap_date = {D}::date AND branch_id IN (SELECT branch_id FROM bw)
       AND product_id IN (SELECT product_id FROM pd)),
sl AS (SELECT product_id, sum(qty) q, sum(qty) FILTER (WHERE sale_date > {E}::date - 7) q7 FROM sales_fact
       WHERE sale_date BETWEEN {E}::date - {WINDOW - 1} AND {E} AND branch_id IN (SELECT branch_id FROM bw)
         AND product_id IN (SELECT product_id FROM pd) GROUP BY 1),
wq AS (SELECT product_id, sum(qty) q FROM stock_wh WHERE snap_date = {DW}::date AND warehouse_id = {W}::int
       AND product_id IN (SELECT product_id FROM pd) GROUP BY 1),
ids AS (SELECT product_id FROM st WHERE qty > 0 UNION SELECT product_id FROM sl UNION SELECT product_id FROM wq WHERE q > 0)
SELECT pd.product_id, pd.pname, pd.brand, pd.cname, coalesce(wq.q, 0)::float8 wq, coalesce(sl.q, 0)::float8 q,
       coalesce(sl.q7, 0)::float8 q7,
       (SELECT json_object_agg(st.branch_id, st.qty) FROM st WHERE st.product_id = pd.product_id) bq
FROM ids JOIN pd USING (product_id) LEFT JOIN wq USING (product_id) LEFT JOIN sl USING (product_id)
ORDER BY pd.cname, pd.brand, pd.pname""", *s.params)
    out = []
    for r in rows:
        bq = {int(k): v for k, v in (json.loads(r["bq"]) if r["bq"] else {}).items()}
        out.append({"pid": r["product_id"], "name": r["pname"], "brand": r["brand"], "cat": r["cname"], "wq": r["wq"],
                    "q": r["q"], "q7": r["q7"], "bq": bq, "tb": sum(bq.values())})
    return list(brs), out


async def wh_xlsx(con, f, cats, attrs, wid: int | None) -> tuple[bytes, str] | None:
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter
    sn = await snapshots(con, f.date_to)
    if not sn["b"] and not sn["w"]:
        return None
    whn = {r["id"]: r["name"] for r in await con.fetch("SELECT id, name FROM warehouses ORDER BY name")}
    if wid is not None:
        if wid not in whn:
            return None
        wids = [wid]
    else:
        s0 = _SQL(f, cats, attrs)
        w0 = s0.ctes()
        have = {r[0] for r in await con.fetch(f"WITH {w0} SELECT DISTINCT warehouse_id FROM bb WHERE warehouse_id IS NOT NULL "
                                             f"AND EXISTS (SELECT 1 FROM pd LIMIT 1)", *s0.params)}
        wids = [k for k in whn if k in have]
    data = {k: await _wh_rows(con, f, cats, attrs, sn, k) for k in wids}
    tr, op = await _incoming(con, list({x["pid"] for _, rows in data.values() for x in rows}))
    hf, hfont = PatternFill("solid", fgColor="1F6E43"), Font(bold=True, color="FFFFFF")
    red, yel = PatternFill("solid", fgColor="FCE8E8"), PatternFill("solid", fgColor="FFF3D6")
    BASE = ["Kategoriya", "Brend", "Tovar ID", "Tovar", "Omborda", "Yo'lda", "Zakazda", "Filiallarda", "Savdo, dona/kun",
            "Kunga yetadi (zona)", "Kelgani bilan, kun"]
    BW = [16, 12, 10, 42, 9, 8, 8, 10, 10, 11, 11]

    def head(ws, cols):
        ws.append(cols)
        for c in ws[1]:
            c.fill, c.font, c.alignment = hf, hfont, Alignment(vertical="center", wrap_text=True)

    def base_vals(k, x):
        t, o = tr.get((k, x["pid"]), 0.0), op.get((k, x["pid"]), 0.0)
        d = _days_eff(x["tb"] + x["wq"], x["q"], x["q7"])
        di = _days_eff(x["tb"] + x["wq"] + t + o, x["q"], x["q7"])
        return [x["cat"], x["brand"], x["pid"], x["name"], round(x["wq"]), round(t) or None, round(o) or None,
                round(x["tb"]), round(x["q"] / WINDOW, 2), _r(d), _r(di)], di

    def mark(ws, col, di):
        if di is not None and di < 7:
            ws.cell(ws.max_row, col).fill = red
        elif di is not None and di < ZAKAZ_DAYS:
            ws.cell(ws.max_row, col).fill = yel

    wb = Workbook()
    first = True
    if len(wids) > 1:          # hamma omborlar bitta varaqda (Ombor ustuni bilan) — filtr va yig'ma jadval uchun
        ws = wb.active
        ws.title = "Hamma omborlar"
        first = False
        head(ws, ["Ombor"] + BASE)
        for k in wids:
            for x in data[k][1]:
                vals, di = base_vals(k, x)
                ws.append([whn[k]] + vals)
                mark(ws, 12, di)
        for i, wd in enumerate([18] + BW, 1):
            ws.column_dimensions[get_column_letter(i)].width = wd
        ws.freeze_panes = "F2"
        ws.auto_filter.ref = ws.dimensions
    for k in wids:
        brs, rows = data[k]
        ws = wb.active if first else wb.create_sheet()
        first = False
        ws.title = whn[k].replace(" омбори", "")[:31]
        head(ws, BASE + [b["name"] for b in brs])
        for x in rows:
            vals, di = base_vals(k, x)
            ws.append(vals + [round(x["bq"][b["id"]]) if x["bq"].get(b["id"]) else None for b in brs])
            mark(ws, 11, di)
        for i, wd in enumerate(BW + [9] * len(brs), 1):
            ws.column_dimensions[get_column_letter(i)].width = wd
        for i in range(12, 12 + len(brs)):
            ws.cell(1, i).alignment = Alignment(text_rotation=90, vertical="bottom")
        ws.row_dimensions[1].height = 120
        ws.freeze_panes = "E2"
        ws.auto_filter.ref = ws.dimensions
    buf = io.BytesIO()
    wb.save(buf)
    short = whn[wid].replace(" омбори", "") if wid is not None else "hamma_omborlar"
    return buf.getvalue(), f"Qoldiq_{short}_{(sn['b'] or sn['w']):%d.%m.%Y}.xlsx"


@router.post("/wh_export")
async def stock_wh_export(req: WhReq, request: Request, user: User = Depends(current_user)):
    import config
    from aiogram import Bot
    from aiogram.types import BufferedInputFile
    async with request.app.state.pool.acquire() as con:
        cats, attrs = await _ctx(con, req, user)
        res = await wh_xlsx(con, req, cats, attrs, req.wid)
    if res is None:
        raise HTTPException(404, "Qoldiq hali yuklanmagan")
    data, fname = res
    if not config.BOT_TOKEN:
        raise HTTPException(503, "Bot sozlanmagan")
    bot = Bot(config.BOT_TOKEN)
    try:
        await bot.send_document(user.id, BufferedInputFile(data, filename=fname),
                                caption="📦 Ombor qoldig'i: SKU × filiallar, yo'lda, zakazda")
    except Exception as e:  # noqa: BLE001
        raise HTTPException(503, f"Botga yuborib bo'lmadi — botga /start bosilganini tekshiring ({e})")
    finally:
        await bot.session.close()
    return {"ok": True}


# ---------------------------------------------------------------------------
# Kategoriya → Brend → Tovar daraxti (Qoldiq → «Kategoriyalar») va tovar varag'i (kirim narxi)
@router.post("/skus")
async def stock_skus(req: StockReq, request: Request, user: User = Depends(current_user)):
    """SKU bo'yicha qoldiq (filial + ombor) — frontend kategoriya/brend/tovar bo'yicha yig'adi.
    rows: [id, kategoriya, brend, nom, filial dona, filial so'm (tannarx), ombor dona, ombor so'm (A narx × kurs),
           30 kun savdo, 7 kun savdo, kirim narxi $/dona (filial tannarxi ÷ kurs), A narx $/dona]"""
    async def run():
        x = await S.sku_data(request, user, req)
        if not x:
            return {"snap": None, "rows": []}
        rate = x["rate"] or 0
        Z: dict = defaultdict(lambda: [0.0, 0.0, 0.0, 0.0, 0.0, 0.0])
        for r in x["br"]:
            z = Z[r["product_id"]]
            z[0] += r["sq"]
            z[1] += r["sv"]
            z[4] += r["q30"]
            z[5] += r["q7"]
        for r in x["wh"]:
            z = Z[r["product_id"]]
            z[2] += r["wq"]
            z[3] += r["wv"]
        rows = []
        for pid, z in Z.items():
            if z[0] <= 0 and z[2] <= 0:
                continue
            p = x["prod"].get(pid) or {}
            kn = z[1] / z[0] / rate if z[0] > 0 and rate else None
            an = z[3] / z[2] if z[2] > 0 else None
            rows.append([pid, p.get("cat") or '—', p.get("brand") or '—', p.get("name") or f"ID {pid}",
                         round(z[0], 2), round(z[1]), round(z[2], 2), round(z[3] * rate), round(z[4], 2), round(z[5], 2),
                         _r(kn, 2) if kn else None, _r(an, 2) if an else None])
        return {"snap": {k: (v.isoformat() if v else None) for k, v in x["sn"].items()}, "rate": rate, "rows": rows}
    return await _M().cached(request, user, "stock_skus", req.model_dump(mode="json", include=S._SK), run)


class CardReq(StockReq):
    pid: int


@router.post("/sku_card")
async def stock_sku_card(req: CardReq, request: Request, user: User = Depends(current_user)):
    """Tovar varag'i: kirim narxi (filial tannarxi o'rtacha, oxirgi kirim, A narx, filialdagi sotuv narxi) va
    oxirgi 60 kun kirimlari. Narxlar — butun tarmoq bo'yicha (joy filtri ta'sir qilmaydi)."""
    async def run():
        async with request.app.state.pool.acquire() as con:
            cats, _a = await _ctx(con, req, user)
            p = await con.fetchrow("""SELECT p.product_id, p.name, p.brand, p.category_id, c.name cat FROM products p
                                      JOIN categories c ON c.id = p.category_id WHERE p.product_id = $1""", req.pid)
            if not p or p["category_id"] not in set(cats):
                raise HTTPException(404, "Tovar topilmadi")
            sn = await snapshots(con, req.date_to)
            rate = float(await con.fetchval("SELECT rate FROM fx_periods WHERE $1 >= valid_from AND $1 < valid_to",
                                            sn["w"] or sn["b"] or req.date_to) or 0)
            b = await con.fetchrow("""SELECT sum(qty)::float8 q, sum(cost_uzs)::float8 c, sum(price_uzs)::float8 pr,
                                             count(*) FILTER (WHERE qty > 0) nb
                                      FROM stock_branch WHERE snap_date = $1 AND product_id = $2 AND qty > 0""",
                                   sn["b"], req.pid) if sn["b"] else None
            w = await con.fetchrow("""SELECT sum(qty)::float8 q, sum(value_usd)::float8 v FROM stock_wh
                                      WHERE snap_date = $1 AND product_id = $2 AND qty > 0""", sn["w"], req.pid) if sn["w"] else None
            ls = sn["sales_to"]
            sl = await con.fetchrow("""SELECT sum(qty)::float8 q, sum(amount)::float8 a FROM sales_fact
                                       WHERE product_id = $1 AND sale_date > $2::date - 30 AND sale_date <= $2::date AND qty > 0""",
                                    req.pid, ls) if ls else None
            rec = await con.fetch("""SELECT r.rec_date, w.name wh, r.supplier, sum(r.qty)::float8 q, sum(r.value_usd)::float8 v
                                     FROM wh_receipts r JOIN warehouses w ON w.id = r.warehouse_id
                                     WHERE r.product_id = $1 AND r.rec_date > (SELECT max(rec_date) FROM wh_receipts) - 60
                                     GROUP BY 1, 2, 3 ORDER BY 1 DESC, 4 DESC LIMIT 20""", req.pid)
            last = rec[0] if rec else await con.fetchrow(
                """SELECT r.rec_date, w.name wh, r.supplier, sum(r.qty)::float8 q, sum(r.value_usd)::float8 v
                   FROM wh_receipts r JOIN warehouses w ON w.id = r.warehouse_id WHERE r.product_id = $1
                   GROUP BY 1, 2, 3 ORDER BY 1 DESC LIMIT 1""", req.pid)
        bq = (b["q"] or 0) if b else 0
        cost_u = (b["c"] or 0) / bq if bq else None                 # so'm / dona
        price_u = (sl["a"] / sl["q"]) if sl and sl["q"] and sl["a"] else None   # o'rtacha sotuv narxi (30 kun savdosi)
        wq = (w["q"] or 0) if w else 0
        a_u = (w["v"] or 0) / wq if wq and w["v"] else None          # $ / dona
        unit = lambda r: (r["v"] / r["q"]) if r and r["q"] and r["v"] else None  # noqa: E731
        return {"pid": req.pid, "name": p["name"], "brand": p["brand"], "cat": p["cat"], "rate": rate,
                "snap": {k: (v.isoformat() if v else None) for k, v in sn.items()},
                "cost_uzs": cost_u, "cost_usd": (cost_u / rate) if cost_u and rate else None,
                "price_uzs": price_u, "a_usd": a_u, "bq": bq, "wq": wq, "nb": (b["nb"] if b else 0),
                "last": {"date": last["rec_date"].isoformat(), "wh": last["wh"], "sup": last["supplier"],
                         "usd": unit(last), "qty": last["q"]} if last else None,
                "rec": [[r["rec_date"].isoformat(), r["wh"], r["supplier"], r["q"], unit(r)] for r in rec]}
    payload = {**req.model_dump(mode="json", include=S._SK), "pid": req.pid}
    return await _M().cached(request, user, "stock_card", payload, run)


@router.post("/shablon")
async def stock_shablon(req: StockReq, request: Request, user: User = Depends(current_user)):
    """Kategoriya bo'yicha qoldiq shabloni (export_shablon.py) — Excel botga yuboriladi. Tanlangan kategoriya(lar)
    bo'yicha, joy / brend filtrlarisiz (butun tarmoq, 5 ombor)."""
    import config
    from aiogram import Bot
    from aiogram.client.default import DefaultBotProperties
    from aiogram.enums import ParseMode
    from aiogram.types import BufferedInputFile
    from export_shablon import build_shablon, caption, file_name, shablon_data
    async with request.app.state.pool.acquire() as con:
        cats, _a = await _ctx(con, req, user)
        if not cats:
            raise HTTPException(404, "Kategoriya tanlanmagan")
        data = await shablon_data(con, cats)
        names = [r[0] for r in await con.fetch("SELECT name FROM categories WHERE id = ANY($1::int[]) ORDER BY name", cats)]
    if not data["rows"]:
        raise HTTPException(404, "Bu kategoriyada qoldig'i bor yoki matritsadagi tovar yo'q")
    label = names[0] if len(names) == 1 else f"{len(names)} ta kategoriya"
    xlsx = await asyncio.to_thread(build_shablon, data, cats)
    if not config.BOT_TOKEN:
        raise HTTPException(503, "Bot sozlanmagan")
    bot = Bot(config.BOT_TOKEN, default=DefaultBotProperties(parse_mode=ParseMode.HTML))
    try:
        await bot.send_document(user.id, BufferedInputFile(xlsx, filename=file_name(label)), caption=caption(data, label))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(503, f"Botga yuborib bo'lmadi — botga /start bosilganini tekshiring ({e})")
    finally:
        await bot.session.close()
    return {"ok": True, "n": len(data["rows"])}
