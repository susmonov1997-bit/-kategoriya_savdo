"""KPI (Reja → 🎯 KPI) — oylik maqsadlar kategoriya kesimida (025_kpi.sql).

Ko'rsatkichlar (har kungi qoldiq fayllaridan avtomatik, Matritsa → Nematritsa bilan bir xil ta'rif):
  ox_usd — nematritsa qoldiq, $        ox_sku — «toza» nematritsa variant soni: qoldig'i bor, lekin HECH BIR filial matritsasida yo'q turli SKU'lar
           (boshqa filial matritsasida bor tovar — noto'g'ri joyda tursa ham — sanalmaydi; 026_kpi_toza.sql)
Joy: b — filiallar (asosiy), w — omborlar, a — filial + ombor (SKU — ikkalasidagi turli tovarlar birlashmasi).
Boshlang'ich qiymat — oyning 1-sanasigacha (yoki o'sha kuni) eng so'nggi qoldiq; bo'lmasa — oydagi birinchi qoldiq.
Maqsad: value — oy oxiridagi qiymat; pct — boshlang'ichdan % kamayish.
Reja yo'li — boshlang'ichdan maqsadgacha to'g'ri chiziq (oy kunlari bo'yicha); joriy qiymat undan yuqori bo'lsa — «orqada».

Endpointlar:
  POST /api/kpi/list    {month}         oy KPI'lari + holati
  POST /api/kpi/item    {id}            tafsilot: kunlik qator, brendlar (boshlang'ich va bugun)
  POST /api/kpi/save    (admin)         qo'shish / tahrirlash
  POST /api/kpi/delete  (admin)
  POST /api/kpi/copy    (admin)         o'tgan oy KPI'larini shu oyga ko'chirish
  POST /api/kpi/export  {month}         Excel (yuklash shabloni sifatida ham) → botga
"""
from __future__ import annotations

import calendar
import io
from collections import defaultdict
from datetime import date, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from api_auth import User, allowed_categories, current_user

router = APIRouter(prefix="/api/kpi")

METRICS = {"ox_usd": "Nematritsa qoldiq, $ (hammasi)", "ox_tusd": "Toza nematritsa, $",
           "ox_musd": "Boshqa joyda matritsada, $", "ox_sku": "Toza nematritsa variant soni"}
# faqat «Hozirgi holat»da (KPI emas): boshqa joyda matritsadagi variantlar soni
ALL_VALS = ("ox_usd", "ox_tusd", "ox_musd", "ox_sku", "ox_msku",
            "ox_asku", "ox_qty", "ox_tqty", "ox_mqty")      # hammasi — variant; dona: hammasi / toza / boshqa joyda (2026-12-30)
CNT = ("ox_sku", "ox_msku", "ox_asku")
SCOPES = {"b": "Filiallar", "w": "Omborlar", "a": "Filial + ombor"}
GOALS = {"value": "Oy oxiridagi qiymat", "pct": "% kamayish"}


def _M():
    import api_main
    return api_main


def month_of(s: str | None) -> date:
    if not s:
        t = date.today()
        return date(t.year, t.month, 1)
    try:
        y, m = (int(x) for x in s[:7].split("-"))
        return date(y, m, 1)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, "Oy noto'g'ri (YYYY-MM)") from e


def month_end(m0: date) -> date:
    return date(m0.year, m0.month, calendar.monthrange(m0.year, m0.month)[1])


async def _cats_ok(user: User) -> set[int] | None:
    return await allowed_categories(user)


# ---------------------------------------------------------------------------
# Kunlik qiymatlar
async def _dates(con, table: str, m0: date, m1: date) -> tuple[date | None, list[date]]:
    """Boshlang'ich sana (1-sanagacha eng so'nggi yoki oydagi birinchi) va oy ichidagi qoldiq sanalari."""
    base = await con.fetchval(f"SELECT max(snap_date) FROM {table} WHERE snap_date <= $1", m0)
    ds = [r[0] for r in await con.fetch(f"SELECT DISTINCT snap_date FROM {table} WHERE snap_date > $1 AND snap_date <= $2 "
                                        f"ORDER BY 1", m0, m1)]
    if base is None and ds:
        base = ds[0]
    return base, sorted(set(([base] if base else []) + ds))


async def mx_known(con, cats: list[int]) -> set[int]:
    """Matritsada (Google Sheet'da) qaysidir ko'rinishda bor tovarlar — «toza» nematritsadan chiqariladi:
    filial nomi botga bog'lanmagan qatorlar ham, «ID» ustunidagi tovar ham, ID'siz qatorlar — nom bo'yicha ham
    (matrix_hist faqat filial + tovar bog'langan qatorlarni saqlaydi, shuning uchun yolg'iz u yetmaydi)."""
    from matrix_sync import loose_key
    known = {r[0] for r in await con.fetch(
        "SELECT product_id FROM matrix_rows WHERE product_id IS NOT NULL UNION SELECT product_ext FROM matrix_rows "
        "WHERE product_ext IS NOT NULL")}
    names = {loose_key(r[0]) for r in await con.fetch("SELECT DISTINCT product_name FROM matrix_rows WHERE product_id IS NULL")}
    names.discard(None)
    if names:
        for r in await con.fetch("SELECT product_id, name FROM products WHERE category_id = ANY($1::int[])", cats):
            if loose_key(r["name"]) in names:
                known.add(r["product_id"])
    return known


_MV: dict = {}          # (ma'lumot versiyasi, oy) → asyncio.Task — barcha kategoriyalar bo'yicha bitta hisob


async def _all_cats(con, m0: date) -> set[int]:
    return {r[0] for r in await con.fetch(
        "SELECT DISTINCT category_id FROM matrix_hist WHERE ver = (SELECT max(ver) FROM matrix_hist) "
        "UNION SELECT category_id FROM kpi_items WHERE month = $1", m0)}


async def month_values(con, m0: date, cats: list[int]) -> dict:
    """Oy qiymatlari — barcha kategoriyalar uchun bir marta hisoblanadi va ma'lumot o'zgarmaguncha xotirada turadi
    (ro'yxat, «Hozirgi holat», KPI kartasi va kategoriya varag'i bitta hisobdan foydalanadi)."""
    import asyncio
    from api_matrix import _hist_ready
    await _hist_ready(con)
    ver = await _M().ensure_fact(_M().app.state.pool)
    key = (ver, m0)
    t = _MV.get(key)
    if t is None:
        for k in [k for k in _MV if k[0] != ver]:
            _MV.pop(k, None)

        async def calc():
            async with _M().app.state.pool.acquire() as c2:
                return await _month_values(c2, m0, sorted(await _all_cats(c2, m0)))
        t = asyncio.ensure_future(calc())
        _MV[key] = t
    try:
        mv = await asyncio.shield(t)
    except Exception:
        _MV.pop(key, None)
        raise
    if not set(cats) <= mv["_cats"]:            # yangi kategoriya (masalan, KPI hozirgina qo'shildi)
        _MV.pop(key, None)
        return await _month_values(con, m0, cats)
    return mv


async def prewarm(app) -> float:
    """Ma'lumot yangilangach shu oy KPI qiymatlarini fonda hisoblab qo'yadi."""
    import time
    t0 = time.time()
    async with app.state.pool.acquire() as con:
        await month_values(con, month_of(None), [])
    return time.time() - t0


async def _freeze_start(con, m0: date, cats: list[int], S: dict, Z: dict, starts) -> None:
    """Oy boshidagi «toza» nematritsa tarkibini qotiradi: birinchi hisobda saqlanadi, keyin matritsa o'zgarsa ham
    boshlang'ich sanadagi tovarlar o'sha holatida tasniflanadi. Keyin paydo bo'lgan tovar (qoldiq qayta yuklansa) —
    joriy qoida bo'yicha. Boshlang'ich sana o'zgarsa — qayta qotiriladi."""
    fz = {(r["kind"], r["category_id"]): r for r in await con.fetch(
        "SELECT kind, category_id, snap_date, pids_all, pids_z FROM kpi_start_z WHERE month = $1", m0)}
    new = []
    for kind, sd in starts:
        if not sd:
            continue
        for c in cats:
            key = (kind, sd, c)
            r = fz.get((kind, c))
            if r and r["snap_date"] == sd:
                alls, zs = set(r["pids_all"]), set(r["pids_z"])
                cur = Z.get(key, set())
                Z[key] = {p for p in S.get(key, {}) if (p in zs if p in alls else p in cur)}
            else:
                new.append((m0, kind, c, sd, sorted(S.get(key, {})), sorted(Z.get(key, set()))))
    if new:
        await con.executemany(
            """INSERT INTO kpi_start_z (month, kind, category_id, snap_date, pids_all, pids_z) VALUES ($1,$2,$3,$4,$5,$6)
               ON CONFLICT (month, kind, category_id) DO UPDATE
               SET snap_date = EXCLUDED.snap_date, pids_all = EXCLUDED.pids_all, pids_z = EXCLUDED.pids_z, frozen_at = now()""",
            new)


async def _month_values(con, m0: date, cats: list[int]) -> dict:
    """Oy uchun: timeline sanalari va {(kat, joy, metric): [qiymat har sanada]}; brendlar uchun tovar to'plamlari ham."""
    from api_matrix import _hist_ready, ensure_dsum
    m1 = month_end(m0)
    await _hist_ready(con)
    bb, db = await _dates(con, "stock_branch", m0, m1)
    bw, dw = await _dates(con, "stock_wh", m0, m1)
    await ensure_dsum(con, "p", db)
    await ensure_dsum(con, "q", dw)
    rows = await con.fetch("""SELECT o.kind, o.snap_date, o.category_id, o.product_id, o.usd, o.qty, COALESCE(o.inmx, false) inmx
                              FROM mx_osku o WHERE o.category_id = ANY($1::int[])
                                AND ((o.kind = 'b' AND o.snap_date = ANY($2::date[])) OR (o.kind = 'w' AND o.snap_date = ANY($3::date[])))""",
                           cats, db, dw)
    S: dict = defaultdict(dict)                 # (kind, date, cat) → {pid: usd}
    Q: dict = defaultdict(dict)                 # (kind, date, cat) → {pid: dona}
    Z: dict = defaultdict(set)                  # (kind, date, cat) → «toza» nematritsa tovarlar (hech bir matritsada yo'q)
    known = await mx_known(con, cats)
    for r in rows:
        S[(r["kind"], r["snap_date"], r["category_id"])][r["product_id"]] = r["usd"]
        Q[(r["kind"], r["snap_date"], r["category_id"])][r["product_id"]] = r["qty"] or 0
        if not r["inmx"] and r["product_id"] not in known:
            Z[(r["kind"], r["snap_date"], r["category_id"])].add(r["product_id"])
    await _freeze_start(con, m0, cats, S, Z, (("b", bb), ("w", bw)))
    tl = sorted(set(db) | set(dw))
    start = min([d for d in (bb, bw) if d] or [m0])
    tl = [d for d in tl if d >= start]

    def at(dates: list[date], d: date) -> date | None:
        prev = [x for x in dates if x <= d]
        return prev[-1] if prev else (dates[0] if dates else None)
    # har joy o'z qoldiq sanalari bo'yicha (filial fayli bo'lmagan kunda filiallar «o'zgarmadi» bo'lib chiqmasin)
    tls = {"b": [d for d in db if d >= (bb or start)], "w": [d for d in dw if d >= (bw or start)], "a": tl}
    out = {"dates": [d.isoformat() for d in tl], "vals": {}, "snap": {"b": db[-1].isoformat() if db else None,
                                                                    "w": dw[-1].isoformat() if dw else None},
           "sdates": {k: [d.isoformat() for d in v] for k, v in tls.items()}}
    for c in cats:
        for sc in ("b", "w", "a"):
            V = {k: [] for k in ALL_VALS}
            for d in tls[sc]:
                pb = S.get(("b", at(db, d), c), {}) if sc in ("b", "a") else {}
                pw = S.get(("w", at(dw, d), c), {}) if sc in ("w", "a") else {}
                zb = Z.get(("b", at(db, d), c), set()) if sc in ("b", "a") else set()
                zw = Z.get(("w", at(dw, d), c), set()) if sc in ("w", "a") else set()
                qb = Q.get(("b", at(db, d), c), {}) if sc in ("b", "a") else {}
                qw = Q.get(("w", at(dw, d), c), {}) if sc in ("w", "a") else {}
                tot = sum(pb.values()) + sum(pw.values())
                tq = sum(qb.values()) + sum(qw.values())
                zq = sum(v for k, v in qb.items() if k in zb) + sum(v for k, v in qw.items() if k in zw)
                V["ox_asku"].append(len(set(pb) | set(pw)))
                V["ox_qty"].append(tq)
                V["ox_tqty"].append(zq)
                V["ox_mqty"].append(tq - zq)
                tz = sum(v for k, v in pb.items() if k in zb) + sum(v for k, v in pw.items() if k in zw)
                V["ox_usd"].append(tot)
                V["ox_tusd"].append(tz)
                V["ox_musd"].append(tot - tz)
                V["ox_sku"].append(len(zb | zw))
                V["ox_msku"].append(len((set(pb) - zb) | (set(pw) - zw)))
            for k, v in V.items():
                out["vals"][(c, sc, k)] = v
    out["_Q"] = Q
    out["_S"], out["_Z"], out["_db"], out["_dw"], out["_tl"], out["_tls"] = S, Z, db, dw, tl, tls
    out["_cats"] = set(cats)
    return out


def evaluate(item: dict, mv: dict, m0: date) -> dict:
    """KPI holati: boshlang'ich, joriy, maqsad, bugungi reja yo'li, bajarilish %, holat."""
    m1 = month_end(m0)
    v = mv["vals"].get((item["category_id"], item["scope"], item["metric"])) or []
    tl = mv["_tls"][item["scope"]]
    if not v:
        return {"start": None, "cur": None, "target": None, "status": "nodata"}
    start, cur = v[0], v[-1]
    goal = float(item["goal"])
    target = goal if item["goal_type"] == "value" else start * (1 - goal / 100)
    nd = (m1 - m0).days + 1
    last = tl[-1]
    frac = min(1.0, max(0.0, ((last - m0).days + 1) / nd)) if last >= m0 else 0.0
    exp = start + (target - start) * frac
    done = (start - cur) / (start - target) * 100 if start != target else (100.0 if cur <= target else 0.0)
    closed = last >= m1 or date.today() > m1
    if closed:
        st = "ok" if cur <= target else "fail"
    elif cur > start and cur > exp:
        st = "up"
    elif cur <= exp + 1e-9:
        st = "on"
    else:
        st = "behind"
    # kunlik: oxirgi ikki qoldiq sanasi orasidagi o'zgarish; 7 kunlik o'rtacha; qolgan kunlarda kuniga kerak
    prev = v[-2] if len(v) > 1 else None
    i7 = max(0, len(v) - 8)
    span = max(1, (tl[-1] - tl[i7]).days)
    left = max(1, (m1 - last).days)
    return {"start": start, "cur": cur, "target": target, "exp": exp, "pct": max(0.0, min(100.0, done)),
            "prev": prev, "prev_date": tl[-2].isoformat() if len(tl) > 1 else None,
            "dd": None if prev is None else cur - prev, "avg7": (cur - v[i7]) / span if len(v) > 1 else None,
            "need_day": (target - cur) / left if cur > target and not closed else 0.0, "left": 0 if closed else left,
            "gap": cur - exp, "spark": v[-31:],
            "exp_pct": frac * 100, "status": st, "start_date": tl[0].isoformat(), "cur_date": last.isoformat(),
            "day_need": (cur - target) / left if cur > target and not closed else 0,
            "other": {sc: (mv["vals"].get((item["category_id"], sc, item["metric"])) or [None])[-1] for sc in ("b", "w", "a")}}


async def _items(con, m0: date, user: User) -> list[dict]:
    ok = await _cats_ok(user)
    rows = await con.fetch("""SELECT k.*, c.name cat, COALESCE(c.owner, '') owner FROM kpi_items k
                              JOIN categories c ON c.id = k.category_id WHERE k.month = $1 ORDER BY c.name, k.metric, k.scope""", m0)
    return [dict(r) for r in rows if ok is None or r["category_id"] in ok]


def _pub(it: dict) -> dict:
    return {"id": it["id"], "category_id": it["category_id"], "cat": it["cat"], "owner": it.get("owner") or "", "metric": it["metric"],
            "metric_name": METRICS[it["metric"]], "scope": it["scope"], "scope_name": SCOPES[it["scope"]],
            "goal_type": it["goal_type"], "goal": float(it["goal"]), "note": it["note"],
            "updated_at": it["updated_at"].isoformat() if it.get("updated_at") else None}


class MonthReq(BaseModel):
    month: str | None = None


@router.post("/list")
async def kpi_list(req: MonthReq, request: Request, user: User = Depends(current_user)):
    m0 = month_of(req.month)

    async def run():
        async with request.app.state.pool.acquire() as con:
            items = await _items(con, m0, user)
            cats_all = [{"id": r["id"], "name": r["name"]} for r in await con.fetch("SELECT id, name FROM categories ORDER BY name")]
            ok = await _cats_ok(user)
            cats_all = [c for c in cats_all if ok is None or c["id"] in ok]
            prev = date(m0.year - (m0.month == 1), 12 if m0.month == 1 else m0.month - 1, 1)
            n_prev = await con.fetchval("SELECT count(*) FROM kpi_items WHERE month = $1", prev)
            if not items:
                return {"month": m0.isoformat()[:7], "items": [], "cats": cats_all, "prev_n": n_prev, "dates": []}
            mv = await month_values(con, m0, sorted({i["category_id"] for i in items}))
        out = []
        for it in items:
            out.append({**_pub(it), **evaluate(it, mv, m0)})
        return {"month": m0.isoformat()[:7], "items": out, "cats": cats_all, "prev_n": n_prev,
                "dates": mv["dates"], "snap": mv["snap"], "days": (month_end(m0) - m0).days + 1}
    return await _M().cached(request, user, "kpi_list", {"m": m0.isoformat(), "adm": user.is_admin}, run)


class ItemReq(BaseModel):
    id: int


def _at(dates: list, d):
    prev = [x for x in dates if x <= d]
    return prev[-1] if prev else (dates[0] if dates else None)


def pid_vals(mv: dict, cat: int, scope: str, metric: str, d) -> dict:
    """Shu kun, shu kategoriya va joyda: {tovar: qiymat} — ko'rsatkichga mos (usd yoki 1 — variant)."""
    S, Z, db, dw = mv["_S"], mv["_Z"], mv["_db"], mv["_dw"]
    out: dict = defaultdict(float)
    for kind, dates, on in (("b", db, scope in ("b", "a")), ("w", dw, scope in ("w", "a"))):
        if not on or not dates:
            continue
        dd = _at(dates, d)
        p, z = S.get((kind, dd, cat), {}), Z.get((kind, dd, cat), set())
        for k, v in p.items():
            tz = k in z
            if metric == "ox_usd" or (metric == "ox_tusd" and tz) or (metric == "ox_musd" and not tz):
                out[k] += v
            elif metric == "ox_sku" and tz:
                out[k] = 1.0
            elif metric == "ox_msku" and not tz:
                out[k] = 1.0
            elif metric == "ox_asku":
                out[k] = 1.0
    return out


async def place_vals(con, mv: dict, cat: int, scope: str, metric: str, d) -> dict:
    """Joy kesimida (filial / ombor): shu tovarlar to'plami bo'yicha qiymat. {nom: qiymat}."""
    from api_matrix import USD_MAX_UNIT, _ver_for
    db, dw = mv["_db"], mv["_dw"]
    out: dict = {}
    for kind, dates, on in (("b", db, scope in ("b", "a")), ("w", dw, scope in ("w", "a"))):
        if not on or not dates:
            continue
        dd = _at(dates, d)
        pids = list(pid_vals(mv, cat, kind, metric, d))
        if not pids:
            continue
        ver = await _ver_for(con, dd)
        rate = float(await con.fetchval("SELECT rate FROM fx_periods WHERE $1 >= valid_from AND $1 < valid_to", dd) or 0) or 1
        cnt = metric in CNT
        if kind == "b":
            rows = await con.fetch("""SELECT b.name, sum(COALESCE(s.cost_uzs, 0))::float8 / $4 v, count(DISTINCT s.product_id) n
                FROM stock_branch s JOIN branches b ON b.id = s.branch_id
                WHERE s.snap_date = $1 AND s.qty > 0 AND s.product_id = ANY($2::bigint[])
                  AND NOT EXISTS (SELECT 1 FROM matrix_hist h WHERE h.ver = $3 AND h.branch_id = s.branch_id AND h.product_id = s.product_id)
                GROUP BY 1""", dd, pids, ver, rate)
        else:
            rows = await con.fetch(f"""WITH wmx AS MATERIALIZED (SELECT DISTINCT b.warehouse_id, h.product_id FROM matrix_hist h
                    JOIN branches b ON b.id = h.branch_id WHERE h.ver = $3 AND b.warehouse_id IS NOT NULL)
                SELECT w.name, sum(CASE WHEN s.value_usd / s.qty > {USD_MAX_UNIT} THEN s.value_usd / $4 ELSE s.value_usd END)::float8 v,
                       count(DISTINCT s.product_id) n
                FROM stock_wh s JOIN warehouses w ON w.id = s.warehouse_id
                WHERE s.snap_date = $1 AND s.qty > 0 AND s.product_id = ANY($2::bigint[])
                  AND NOT EXISTS (SELECT 1 FROM wmx WHERE wmx.warehouse_id = s.warehouse_id AND wmx.product_id = s.product_id)
                GROUP BY 1""", dd, pids, ver, rate)
        for r in rows:
            out[r["name"]] = out.get(r["name"], 0) + (r["n"] if cnt else (r["v"] or 0))
    return out


async def breakdown(con, mv: dict, cat: int, scope: str, metric: str, d0, d1, places: bool = True) -> dict:
    """Ikki sana (kecha va bugun yoki oy boshi va bugun) bo'yicha: brend, joy, SKU — [nom, oldin, hozir, farq]."""
    a, b = pid_vals(mv, cat, scope, metric, d0), pid_vals(mv, cat, scope, metric, d1)
    pids = list(set(a) | set(b))
    info = {r["product_id"]: r for r in await con.fetch(
        "SELECT product_id, name, COALESCE(brand, '—') brand FROM products WHERE product_id = ANY($1::bigint[])", pids)}
    br: dict = defaultdict(lambda: [0.0, 0.0])
    for k, v in a.items():
        br[info[k]["brand"] if k in info else "—"][0] += v
    for k, v in b.items():
        br[info[k]["brand"] if k in info else "—"][1] += v
    def rows(m, lim=30):
        L = [[k, x[0], x[1], x[1] - x[0]] for k, x in m.items() if x[0] or x[1]]
        L.sort(key=lambda r: (-abs(r[3]), -r[2]))
        return L[:lim]
    sku = {f"{info[k]['name'] if k in info else 'ID ' + str(k)}": [a.get(k, 0.0), b.get(k, 0.0)] for k in pids}
    out = {"brand": rows(br), "sku": rows(sku, 40)}
    if places:
        pa, pb = await place_vals(con, mv, cat, scope, metric, d0), await place_vals(con, mv, cat, scope, metric, d1)
        out["place"] = rows({k: [pa.get(k, 0.0), pb.get(k, 0.0)] for k in set(pa) | set(pb)}, 40)
    return out


@router.post("/item")
async def kpi_item(req: ItemReq, request: Request, user: User = Depends(current_user)):
    async def run():
        async with request.app.state.pool.acquire() as con:
            r = await con.fetchrow("""SELECT k.*, c.name cat, COALESCE(c.owner, '') owner FROM kpi_items k
                                      JOIN categories c ON c.id = k.category_id WHERE k.id = $1""", req.id)
            ok = await _cats_ok(user)
            if not r or (ok is not None and r["category_id"] not in ok):
                raise HTTPException(404, "KPI topilmadi")
            it = dict(r)
            m0 = it["month"]
            mv = await month_values(con, m0, [it["category_id"]])
            ev = evaluate(it, mv, m0)
            tl = mv["_tls"][it["scope"]]
            bd = {}
            if len(tl) > 1:
                bd = await breakdown(con, mv, it["category_id"], it["scope"], it["metric"], tl[-2], tl[-1])
            v = mv["vals"].get((it["category_id"], it["scope"], it["metric"])) or []
            uid = it["updated_by"] or it["created_by"]
            by = await con.fetchval("SELECT COALESCE(NULLIF(trim(concat(first_name, ' ', last_name)), ''), username) FROM users "
                                    "WHERE tg_id = $1", uid) if uid else None
        return {**_pub(it), **ev, "month": m0.isoformat()[:7], "days": (month_end(m0) - m0).days + 1,
                "series": [{"date": d.isoformat(), "v": x} for d, x in zip(tl, v)], "bd": bd, "by": by}
    return await _M().cached(request, user, "kpi_item", {"id": req.id}, run)


class CatReq(MonthReq):
    category_id: int
    scope: Literal["b", "w", "a"] = "b"
    cmp: Literal["day", "month"] = "day"


@router.post("/cat")
async def kpi_cat(req: CatReq, request: Request, user: User = Depends(current_user)):
    """«Hozirgi holat»da kategoriya: toza va boshqa joyda matritsada — brend va SKU kesimida (kecha yoki oy boshi → bugun)."""
    m0 = month_of(req.month)

    async def run():
        async with request.app.state.pool.acquire() as con:
            ok = await _cats_ok(user)
            if ok is not None and req.category_id not in ok:
                raise HTTPException(404, "Kategoriya topilmadi")
            mv = await month_values(con, m0, [req.category_id])
            tl = mv["_tls"][req.scope]
            if not tl:
                return {"dates": []}
            d0 = tl[-2] if req.cmp == "day" and len(tl) > 1 else tl[0]
            out = {"dates": [d0.isoformat(), tl[-1].isoformat()]}
            for k, met in (("toza", "ox_tusd"), ("toza_n", "ox_sku"), ("boshqa", "ox_musd"), ("boshqa_n", "ox_msku"),
                           ("hammasi", "ox_usd"), ("hammasi_n", "ox_asku")):
                out[k] = await breakdown(con, mv, req.category_id, req.scope, met, d0, tl[-1], places=met.endswith("usd"))
        return out
    return await _M().cached(request, user, "kpi_cat", req.model_dump(), run)


# ---------------------------------------------------------------------------
def _admin(user: User):
    if not user.is_admin:
        raise HTTPException(403, "Faqat admin")


class SaveReq(BaseModel):
    id: int | None = None
    month: str
    category_id: int
    metric: Literal["ox_tusd", "ox_sku"]
    scope: Literal["b", "w", "a"] = "b"
    goal_type: Literal["value", "pct"]
    goal: float = Field(ge=0)
    note: str | None = Field(None, max_length=300)


@router.post("/save")
async def kpi_save(req: SaveReq, request: Request, user: User = Depends(current_user)):
    _admin(user)
    m0 = month_of(req.month)
    if req.goal_type == "pct" and req.goal > 100:
        raise HTTPException(400, "Foiz 0–100 oralig'ida bo'lsin")
    async with request.app.state.pool.acquire() as con:
        if not await con.fetchval("SELECT 1 FROM categories WHERE id = $1", req.category_id):
            raise HTTPException(400, "Kategoriya topilmadi")
        dup = await con.fetchval("""SELECT id FROM kpi_items WHERE month = $1 AND category_id = $2 AND metric = $3 AND scope = $4
                                    AND id IS DISTINCT FROM $5""", m0, req.category_id, req.metric, req.scope, req.id)
        if dup:
            raise HTTPException(409, "Bu oy shu kategoriya va ko'rsatkich uchun KPI allaqachon bor — o'shani tahrirlang")
        note = (req.note or "").strip() or None
        if req.id:
            n = await con.execute("""UPDATE kpi_items SET month=$2, category_id=$3, metric=$4, scope=$5, goal_type=$6, goal=$7,
                                     note=$8, updated_by=$9, updated_at=now() WHERE id=$1""",
                                  req.id, m0, req.category_id, req.metric, req.scope, req.goal_type, req.goal, note, user.id)
            if n.endswith(" 0"):
                raise HTTPException(404, "KPI topilmadi")
            kid = req.id
        else:
            kid = await con.fetchval("""INSERT INTO kpi_items (month, category_id, metric, scope, goal_type, goal, note, created_by, updated_by)
                                        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) RETURNING id""",
                                     m0, req.category_id, req.metric, req.scope, req.goal_type, req.goal, note, user.id)
    return {"ok": True, "id": kid}


@router.post("/delete")
async def kpi_delete(req: ItemReq, request: Request, user: User = Depends(current_user)):
    _admin(user)
    async with request.app.state.pool.acquire() as con:
        await con.execute("DELETE FROM kpi_items WHERE id = $1", req.id)
    return {"ok": True}


@router.post("/copy")
async def kpi_copy(req: MonthReq, request: Request, user: User = Depends(current_user)):
    """O'tgan oy KPI'larini shu oyga ko'chiradi (bor bo'lganlari qoladi). «value» maqsad o'zgarmaydi — keyin tahrirlanadi."""
    _admin(user)
    m0 = month_of(req.month)
    prev = date(m0.year - (m0.month == 1), 12 if m0.month == 1 else m0.month - 1, 1)
    async with request.app.state.pool.acquire() as con:
        r = await con.execute("""INSERT INTO kpi_items (month, category_id, metric, scope, goal_type, goal, note, created_by, updated_by)
                                 SELECT $1, category_id, metric, scope, goal_type, goal, note, $3, $3 FROM kpi_items WHERE month = $2
                                 ON CONFLICT (month, category_id, metric, scope) DO NOTHING""", m0, prev, user.id)
    return {"ok": True, "n": int(r.split()[-1])}


# ---------------------------------------------------------------------------
# Excel: shu oy KPI'lari (to'ldirib qayta yuklash mumkin) + kategoriyalar ro'yxati
XL_HEAD = ["Oy", "Kategoriya", "Ko'rsatkich", "Joy", "Maqsad turi", "Maqsad", "Izoh",
           "Boshlang'ich", "Joriy", "Maqsad qiymati", "Holat"]
ST_NAMES = {"on": "yo'lda", "behind": "orqada", "up": "o'smoqda", "ok": "bajarildi", "fail": "bajarilmadi", "nodata": "ma'lumot yo'q"}


def build_xlsx(m0: date, items: list[dict], cats: list[dict]) -> bytes:
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter
    from openpyxl.worksheet.datavalidation import DataValidation
    wb = Workbook()
    ws = wb.active
    ws.title = "KPI"
    ws.append(XL_HEAD)
    hf, hfont = PatternFill("solid", fgColor="1F6E43"), Font(bold=True, color="FFFFFF")
    grey = PatternFill("solid", fgColor="EEEEEE")
    for c in ws[1]:
        c.fill, c.font, c.alignment = hf, hfont, Alignment(vertical="center", wrap_text=True)
    for i in range(8, 12):
        ws.cell(1, i).fill = PatternFill("solid", fgColor="7F7F7F")
    for it in items:
        ws.append([m0.strftime("%Y-%m"), it["cat"], METRICS[it["metric"]], SCOPES[it["scope"]], GOALS[it["goal_type"]],
                   it["goal"], it.get("note") or "", _rn(it.get("start")), _rn(it.get("cur")), _rn(it.get("target")),
                   ST_NAMES.get(it.get("status"), "")])
        for i in range(8, 12):
            ws.cell(ws.max_row, i).fill = grey
    if not items:          # namuna qatori
        ws.append([m0.strftime("%Y-%m"), cats[0]["name"] if cats else "", METRICS["ox_tusd"], SCOPES["b"], GOALS["value"],
                   900000, "namuna — o'chirib, o'zingiznikini yozing"])
    for i, w in enumerate([10, 30, 30, 16, 20, 12, 30, 14, 14, 14, 13], 1):
        ws.column_dimensions[get_column_letter(i)].width = w
    ws.freeze_panes = "A2"
    n = 500
    for col, vals in (("C", [METRICS["ox_tusd"], METRICS["ox_sku"]]), ("D", list(SCOPES.values())), ("E", list(GOALS.values()))):
        dv = DataValidation(type="list", formula1='"' + ",".join(vals) + '"', allow_blank=True)
        ws.add_data_validation(dv)
        dv.add(f"{col}2:{col}{n}")
    if cats:
        cs = wb.create_sheet("Kategoriyalar")
        cs.append(["Kategoriya"])
        for c in cats:
            cs.append([c["name"]])
        cs.column_dimensions["A"].width = 36
        dv = DataValidation(type="list", formula1=f"=Kategoriyalar!$A$2:$A${len(cats) + 1}", allow_blank=True)
        ws.add_data_validation(dv)
        dv.add(f"B2:B{n}")
    hs = wb.create_sheet("Izoh")
    for line in ("Har qator — bitta KPI. Oy: 2026-12 ko'rinishida.",
                 "Ko'rsatkich: «Nematritsa qoldiq, $» yoki «Toza nematritsa variant soni» (hech bir filial matritsasida yo'q SKU'lar).",
                 "Joy: Filiallar (asosiy) · Omborlar · Filial + ombor.",
                 "Maqsad turi: «Oy oxiridagi qiymat» — Maqsad ustunida qiymat ($ yoki dona); «% kamayish» — foiz (20 → −20%).",
                 "Kulrang ustunlar (Boshlang'ich, Joriy, Maqsad qiymati, Holat) — faqat ma'lumot uchun, yuklashda o'qilmaydi.",
                 "Faylni botga yoki Mini App «📥» bo'limiga yuklang — fayldagi oylarning KPI'lari to'liq almashtiriladi."):
        hs.append([line])
    hs.column_dimensions["A"].width = 120
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _rn(v):
    return None if v is None else round(v, 0)


@router.post("/export")
async def kpi_export(req: MonthReq, request: Request, user: User = Depends(current_user)):
    import config
    from aiogram import Bot
    from aiogram.types import BufferedInputFile
    m0 = month_of(req.month)
    d = await kpi_list(MonthReq(month=m0.isoformat()[:7]), request, user)
    data = build_xlsx(m0, d["items"], d["cats"])
    if not config.BOT_TOKEN:
        raise HTTPException(503, "Bot sozlanmagan")
    bot = Bot(config.BOT_TOKEN)
    try:
        await bot.send_document(user.id, BufferedInputFile(data, filename=f"KPI_{m0:%Y-%m}.xlsx"),
                                caption="🎯 KPI — to'ldirib yoki o'zgartirib, shu yerga qayta yuklashingiz mumkin")
    except Exception as e:  # noqa: BLE001
        raise HTTPException(503, f"Botga yuborib bo'lmadi — botga /start bosilganini tekshiring ({e})")
    finally:
        await bot.session.close()
    return {"ok": True}


class PrevReq(BaseModel):
    month: str
    category_id: int
    metric: Literal["ox_tusd", "ox_sku"]


@router.post("/preview")
async def kpi_preview(req: PrevReq, request: Request, user: User = Depends(current_user)):
    """Forma uchun: shu oy boshlang'ich va joriy qiymat (uchala joy bo'yicha)."""
    m0 = month_of(req.month)

    async def run():
        async with request.app.state.pool.acquire() as con:
            mv = await month_values(con, m0, [req.category_id])
        v = {sc: mv["vals"].get((req.category_id, sc, req.metric)) or [] for sc in ("b", "w", "a")}
        return {"start": {k: (x[0] if x else None) for k, x in v.items()}, "cur": {k: (x[-1] if x else None) for k, x in v.items()},
                "start_date": mv["dates"][0] if mv["dates"] else None, "days": (month_end(m0) - m0).days + 1,
                "left": max(1, (month_end(m0) - max(date.fromisoformat(mv["dates"][-1]), m0)).days + 1) if mv["dates"] else None}
    return await _M().cached(request, user, "kpi_prev", req.model_dump(), run)


@router.post("/facts")
async def kpi_facts(req: MonthReq, request: Request, user: User = Depends(current_user)):
    """KPI qo'yilmagan bo'lsa ham — har kategoriya bo'yicha hozirgi nematritsa: $ va variant soni (filial / ombor / jami),
    oy boshiga nisbatan o'zgarish. Faqat matritsada bor kategoriyalar."""
    m0 = month_of(req.month)

    async def run():
        async with request.app.state.pool.acquire() as con:
            from api_matrix import _hist_ready
            await _hist_ready(con)
            ok = await _cats_ok(user)
            cats = [r["id"] for r in await con.fetch(
                "SELECT DISTINCT category_id id FROM matrix_hist WHERE ver = (SELECT max(ver) FROM matrix_hist)")]
            cats = [c for c in cats if ok is None or c in ok]
            if not cats:
                return {"rows": [], "dates": []}
            names = {r["id"]: (r["name"], r["owner"]) for r in await con.fetch(
                "SELECT id, name, COALESCE(owner, '') owner FROM categories WHERE id = ANY($1::int[])", cats)}
            mv = await month_values(con, m0, cats)
        rows = []
        for c in cats:
            x = {"id": c, "name": names.get(c, ("", ""))[0], "owner": names.get(c, ("", ""))[1]}
            for sc in ("b", "w", "a"):
                for met in ALL_VALS:
                    v = mv["vals"].get((c, sc, met)) or []
                    # [oy boshi, kecha (oldingi qoldiq sanasi), bugun]
                    x[f"{sc}_{met}"] = [v[0], v[-2] if len(v) > 1 else v[0], v[-1]] if v else [None, None, None]
            if any((x[f"{sc}_ox_usd"][2] or 0) > 0 for sc in ("b", "w")):
                rows.append(x)
        rows.sort(key=lambda r: -(r["b_ox_usd"][2] or 0))
        sd = {k: ([v[0], v[-2] if len(v) > 1 else v[0], v[-1]] if v else []) for k, v in mv["sdates"].items()}
        return {"rows": rows, "dates": sd.get("a", []), "sdates": sd}
    return await _M().cached(request, user, "kpi_facts", {"m": m0.isoformat()}, run)


class FactXReq(MonthReq):
    scope: Literal["b", "w", "a"] = "b"
    kind: Literal["t", "m", "a"] = "t"          # t — toza, m — boshqa joyda matritsada, a — hammasi


@router.post("/facts_export")
async def kpi_facts_export(req: FactXReq, request: Request, user: User = Depends(current_user)):
    """«Toza» nematritsa variantlari ro'yxati (oxirgi qoldiq sanasi) — raqamni tekshirish uchun: har SKU, qayerda, qancha."""
    import config
    from aiogram import Bot
    from aiogram.types import BufferedInputFile
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill
    from openpyxl.utils import get_column_letter
    m0 = month_of(req.month)
    async with request.app.state.pool.acquire() as con:
        from api_matrix import _hist_ready
        await _hist_ready(con)
        ok = await _cats_ok(user)
        cats = [r["id"] for r in await con.fetch(
            "SELECT DISTINCT category_id id FROM matrix_hist WHERE ver = (SELECT max(ver) FROM matrix_hist)")]
        cats = [c for c in cats if ok is None or c in ok]
        mv = await month_values(con, m0, cats)
        Z, db, dw, tl = mv["_Z"], mv["_db"], mv["_dw"], mv["_tl"]
        if not tl:
            raise HTTPException(404, "Qoldiq ma'lumoti yo'q")
        d = tl[-1]
        lb = max([x for x in db if x <= d] or [None]) if db else None
        lw = max([x for x in dw if x <= d] or [None]) if dw else None
        S = mv["_S"]
        pids, zall = set(), set()
        for c in cats:
            for kd, dd, on in (("b", lb, req.scope in ("b", "a")), ("w", lw, req.scope in ("w", "a"))):
                if not on or not dd:
                    continue
                allp, z = set(S.get((kd, dd, c), {})), Z.get((kd, dd, c), set())
                pids |= z if req.kind == "t" else (allp - z) if req.kind == "m" else allp
                zall |= z
        pl = list(pids)
        info = {r["product_id"]: r for r in await con.fetch(
            """SELECT p.product_id, p.name, p.brand, c.name cat FROM products p JOIN categories c ON c.id = p.category_id
               WHERE p.product_id = ANY($1::bigint[])""", pl)}
        br = {r["product_id"]: r for r in await con.fetch(
            """SELECT s.product_id, sum(s.qty)::float8 q, count(DISTINCT s.branch_id) n,
                      string_agg(b.name || ' ' || round(s.qty)::text, ', ' ORDER BY s.qty DESC) w
               FROM stock_branch s JOIN branches b ON b.id = s.branch_id
               WHERE s.snap_date = $1 AND s.qty > 0 AND s.product_id = ANY($2::bigint[]) GROUP BY 1""", lb, pl)} if lb else {}
        wh = {r["product_id"]: r for r in await con.fetch(
            """SELECT s.product_id, sum(s.qty)::float8 q, string_agg(w.name || ' ' || round(s.qty)::text, ', ') w
               FROM stock_wh s JOIN warehouses w ON w.id = s.warehouse_id
               WHERE s.snap_date = $1 AND s.qty > 0 AND s.product_id = ANY($2::bigint[]) GROUP BY 1""", lw, pl)} if lw else {}
    wb = Workbook()
    ws = wb.active
    KN = {"t": "Toza nematritsa", "m": "Boshqa joyda matritsada", "a": "Nematritsa (hammasi)"}[req.kind]
    ws.title = KN[:31]
    ws.append(["Kategoriya", "Brend", "Tovar ID", "Tovar", "Filiallarda, dona", "Filiallar soni", "Omborlarda, dona",
               "Filiallar (dona)", "Omborlar (dona)", "Tur"])
    for c in ws[1]:
        c.font, c.fill = Font(bold=True, color="FFFFFF"), PatternFill("solid", fgColor="1F6E43")
    rows = sorted(pl, key=lambda p: (info[p]["cat"] if p in info else "", info[p]["brand"] if p in info else "", p))
    for p in rows:
        i, b, w = info.get(p), br.get(p), wh.get(p)
        ws.append([i["cat"] if i else "", i["brand"] if i else "", p, i["name"] if i else "",
                   round(b["q"]) if b else None, b["n"] if b else None, round(w["q"]) if w else None,
                   (b["w"] or "")[:1000] if b else "", (w["w"] or "") if w else "",
                   "toza" if p in zall else "boshqa joyda matritsada"])
    for k, wd in enumerate([18, 12, 10, 45, 10, 9, 10, 60, 40, 22], 1):
        ws.column_dimensions[get_column_letter(k)].width = wd
    ws.freeze_panes = "E2"
    ws.auto_filter.ref = ws.dimensions
    hs = wb.create_sheet("Izoh")
    for line in (f"Sana: filial qoldig'i {lb or '—'}, ombor qoldig'i {lw or '—'}. Joy: {SCOPES[req.scope]}.",
                 "«Toza» nematritsa — qoldig'i bor, lekin Google Sheet matritsasida hech qaysi filial uchun yo'q tovar:",
                 "ID bo'yicha ham, «ID» ustuni bo'yicha ham, nomi bo'yicha ham (filial nomi botga bog'lanmagan qatorlar ham hisobga olinadi).",
                 "Har qator — bitta SKU (rang/variant bo'yicha alohida ID bo'lsa, alohida sanaladi)."):
        hs.append([line])
    hs.column_dimensions["A"].width = 120
    buf = io.BytesIO()
    wb.save(buf)
    if not config.BOT_TOKEN:
        raise HTTPException(503, "Bot sozlanmagan")
    bot = Bot(config.BOT_TOKEN)
    try:
        await bot.send_document(user.id, BufferedInputFile(buf.getvalue(), filename=f"{KN.replace(' ', '_').replace('(', '').replace(')', '')}_{SCOPES[req.scope].replace(' ', '')}_{d:%d.%m}.xlsx"),
                                caption=f"{ {'t': '🧩', 'm': '↔️', 'a': 'Σ'}[req.kind] } {KN} — {len(pl)} ta SKU ({SCOPES[req.scope]})")
    except Exception as e:  # noqa: BLE001
        raise HTTPException(503, f"Botga yuborib bo'lmadi — botga /start bosilganini tekshiring ({e})")
    finally:
        await bot.session.close()
    return {"ok": True, "n": len(pl)}
