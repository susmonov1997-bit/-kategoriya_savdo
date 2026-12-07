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

METRICS = {"ox_usd": "Nematritsa qoldiq, $", "ox_sku": "Toza nematritsa variant soni"}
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


async def month_values(con, m0: date, cats: list[int]) -> dict:
    """Oy uchun: timeline sanalari va {(kat, joy, metric): [qiymat har sanada]}; brendlar uchun tovar to'plamlari ham."""
    from api_matrix import _hist_ready, ensure_dsum
    m1 = month_end(m0)
    await _hist_ready(con)
    bb, db = await _dates(con, "stock_branch", m0, m1)
    bw, dw = await _dates(con, "stock_wh", m0, m1)
    await ensure_dsum(con, "p", db)
    await ensure_dsum(con, "q", dw)
    rows = await con.fetch("""SELECT o.kind, o.snap_date, o.category_id, o.product_id, o.usd, COALESCE(o.inmx, false) inmx
                              FROM mx_osku o WHERE o.category_id = ANY($1::int[])
                                AND ((o.kind = 'b' AND o.snap_date = ANY($2::date[])) OR (o.kind = 'w' AND o.snap_date = ANY($3::date[])))""",
                           cats, db, dw)
    S: dict = defaultdict(dict)                 # (kind, date, cat) → {pid: usd}
    Z: dict = defaultdict(set)                  # (kind, date, cat) → «toza» nematritsa tovarlar (hech bir matritsada yo'q)
    known = await mx_known(con, cats)
    for r in rows:
        S[(r["kind"], r["snap_date"], r["category_id"])][r["product_id"]] = r["usd"]
        if not r["inmx"] and r["product_id"] not in known:
            Z[(r["kind"], r["snap_date"], r["category_id"])].add(r["product_id"])
    tl = sorted(set(db) | set(dw))
    start = min([d for d in (bb, bw) if d] or [m0])
    tl = [d for d in tl if d >= start]

    def at(dates: list[date], d: date) -> date | None:
        prev = [x for x in dates if x <= d]
        return prev[-1] if prev else (dates[0] if dates else None)
    out = {"dates": [d.isoformat() for d in tl], "vals": {}, "snap": {"b": db[-1].isoformat() if db else None,
                                                                    "w": dw[-1].isoformat() if dw else None}}
    for c in cats:
        for sc in ("b", "w", "a"):
            usd, sku = [], []
            for d in tl:
                pb = S.get(("b", at(db, d), c), {}) if sc in ("b", "a") else {}
                pw = S.get(("w", at(dw, d), c), {}) if sc in ("w", "a") else {}
                usd.append(sum(pb.values()) + sum(pw.values()))
                zb = Z.get(("b", at(db, d), c), set()) if sc in ("b", "a") else set()
                zw = Z.get(("w", at(dw, d), c), set()) if sc in ("w", "a") else set()
                sku.append(len(zb | zw))
            out["vals"][(c, sc, "ox_usd")] = usd
            out["vals"][(c, sc, "ox_sku")] = sku
    out["_S"], out["_Z"], out["_db"], out["_dw"], out["_tl"] = S, Z, db, dw, tl
    return out


def evaluate(item: dict, mv: dict, m0: date) -> dict:
    """KPI holati: boshlang'ich, joriy, maqsad, bugungi reja yo'li, bajarilish %, holat."""
    m1 = month_end(m0)
    v = mv["vals"].get((item["category_id"], item["scope"], item["metric"])) or []
    tl = mv["_tl"]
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
    return {"start": start, "cur": cur, "target": target, "exp": exp, "pct": max(0.0, min(100.0, done)),
            "exp_pct": frac * 100, "status": st, "start_date": tl[0].isoformat(), "cur_date": last.isoformat(),
            "day_need": (cur - target) / max(1, (m1 - last).days) if cur > target and not closed else 0,
            "other": {sc: (mv["vals"].get((item["category_id"], sc, item["metric"])) or [None])[-1] for sc in ("b", "w", "a")}}


async def _items(con, m0: date, user: User) -> list[dict]:
    ok = await _cats_ok(user)
    rows = await con.fetch("""SELECT k.*, c.name cat FROM kpi_items k JOIN categories c ON c.id = k.category_id
                              WHERE k.month = $1 ORDER BY c.name, k.metric, k.scope""", m0)
    return [dict(r) for r in rows if ok is None or r["category_id"] in ok]


def _pub(it: dict) -> dict:
    return {"id": it["id"], "category_id": it["category_id"], "cat": it["cat"], "metric": it["metric"],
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


@router.post("/item")
async def kpi_item(req: ItemReq, request: Request, user: User = Depends(current_user)):
    async def run():
        async with request.app.state.pool.acquire() as con:
            r = await con.fetchrow("""SELECT k.*, c.name cat FROM kpi_items k JOIN categories c ON c.id = k.category_id
                                      WHERE k.id = $1""", req.id)
            ok = await _cats_ok(user)
            if not r or (ok is not None and r["category_id"] not in ok):
                raise HTTPException(404, "KPI topilmadi")
            it = dict(r)
            m0 = it["month"]
            mv = await month_values(con, m0, [it["category_id"]])
            ev = evaluate(it, mv, m0)
            S, Z, db, dw, tl = mv["_S"], mv["_Z"], mv["_db"], mv["_dw"], mv["_tl"]
            brands = []
            if tl:
                def at(dates, d):
                    prev = [x for x in dates if x <= d]
                    return prev[-1] if prev else (dates[0] if dates else None)

                def pset(d):
                    pb = S.get(("b", at(db, d), it["category_id"]), {}) if it["scope"] in ("b", "a") else {}
                    pw = S.get(("w", at(dw, d), it["category_id"]), {}) if it["scope"] in ("w", "a") else {}
                    m = defaultdict(float)
                    for x in (pb, pw):
                        for k, v in x.items():
                            m[k] += v
                    return m
                def zset(d):
                    zb = Z.get(("b", at(db, d), it["category_id"]), set()) if it["scope"] in ("b", "a") else set()
                    zw = Z.get(("w", at(dw, d), it["category_id"]), set()) if it["scope"] in ("w", "a") else set()
                    return zb | zw
                p0, p1 = pset(tl[0]), pset(tl[-1])
                z0, z1 = zset(tl[0]), zset(tl[-1])
                pids = list(set(p0) | set(p1))
                br = {x["product_id"]: x["brand"] for x in await con.fetch(
                    "SELECT product_id, COALESCE(brand, '—') brand FROM products WHERE product_id = ANY($1::bigint[])", pids)}
                agg = defaultdict(lambda: [0.0, 0.0, 0, 0])
                for k, v in p0.items():
                    a = agg[br.get(k, "—")]
                    a[0] += v
                    a[2] += k in z0
                for k, v in p1.items():
                    a = agg[br.get(k, "—")]
                    a[1] += v
                    a[3] += k in z1
                key = 1 if it["metric"] == "ox_usd" else 3
                brands = sorted(({"brand": b, "usd0": a[0], "usd1": a[1], "sku0": a[2], "sku1": a[3]} for b, a in agg.items()
                                 if key == 1 or a[2] or a[3]),
                                key=lambda x: -(x["usd1"] if key == 1 else x["sku1"]))[:15]
            v = mv["vals"].get((it["category_id"], it["scope"], it["metric"])) or []
            by = await con.fetchval("SELECT COALESCE(NULLIF(trim(concat(first_name, ' ', last_name)), ''), username) FROM users WHERE tg_id = $1",
                                    it["updated_by"] or it["created_by"]) if (it["updated_by"] or it["created_by"]) else None
        return {**_pub(it), **ev, "month": m0.isoformat()[:7], "days": (month_end(m0) - m0).days + 1,
                "series": [{"date": d.isoformat(), "v": x} for d, x in zip(tl, v)], "brands": brands, "by": by}
    return await _M().cached(request, user, "kpi_item", {"id": req.id}, run)


# ---------------------------------------------------------------------------
def _admin(user: User):
    if not user.is_admin:
        raise HTTPException(403, "Faqat admin")


class SaveReq(BaseModel):
    id: int | None = None
    month: str
    category_id: int
    metric: Literal["ox_usd", "ox_sku"]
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
        ws.append([m0.strftime("%Y-%m"), cats[0]["name"] if cats else "", METRICS["ox_usd"], SCOPES["b"], GOALS["value"],
                   900000, "namuna — o'chirib, o'zingiznikini yozing"])
    for i, w in enumerate([10, 30, 30, 16, 20, 12, 30, 14, 14, 14, 13], 1):
        ws.column_dimensions[get_column_letter(i)].width = w
    ws.freeze_panes = "A2"
    n = 500
    for col, vals in (("C", list(METRICS.values())), ("D", list(SCOPES.values())), ("E", list(GOALS.values()))):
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
    metric: Literal["ox_usd", "ox_sku"]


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
            names = {r["id"]: r["name"] for r in await con.fetch("SELECT id, name FROM categories WHERE id = ANY($1::int[])", cats)}
            mv = await month_values(con, m0, cats)
        rows = []
        for c in cats:
            x = {"id": c, "name": names.get(c)}
            for sc in ("b", "w", "a"):
                for met in ("ox_usd", "ox_sku"):
                    v = mv["vals"].get((c, sc, met)) or []
                    x[f"{sc}_{met}"] = [v[0], v[-1]] if v else [None, None]
            if any((x[f"{sc}_ox_usd"][1] or 0) > 0 for sc in ("b", "w")):
                rows.append(x)
        rows.sort(key=lambda r: -(r["b_ox_usd"][1] or 0))
        return {"rows": rows, "dates": [mv["dates"][0], mv["dates"][-1]] if mv["dates"] else []}
    return await _M().cached(request, user, "kpi_facts", {"m": m0.isoformat()}, run)


class FactXReq(MonthReq):
    scope: Literal["b", "w", "a"] = "b"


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
        pids = set()
        for c in cats:
            if req.scope in ("b", "a") and lb:
                pids |= Z.get(("b", lb, c), set())
            if req.scope in ("w", "a") and lw:
                pids |= Z.get(("w", lw, c), set())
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
    ws.title = "Toza nematritsa"
    ws.append(["Kategoriya", "Brend", "Tovar ID", "Tovar", "Filiallarda, dona", "Filiallar soni", "Omborlarda, dona",
               "Filiallar (dona)", "Omborlar (dona)"])
    for c in ws[1]:
        c.font, c.fill = Font(bold=True, color="FFFFFF"), PatternFill("solid", fgColor="1F6E43")
    rows = sorted(pl, key=lambda p: (info[p]["cat"] if p in info else "", info[p]["brand"] if p in info else "", p))
    for p in rows:
        i, b, w = info.get(p), br.get(p), wh.get(p)
        ws.append([i["cat"] if i else "", i["brand"] if i else "", p, i["name"] if i else "",
                   round(b["q"]) if b else None, b["n"] if b else None, round(w["q"]) if w else None,
                   (b["w"] or "")[:1000] if b else "", (w["w"] or "") if w else ""])
    for k, wd in enumerate([18, 12, 10, 45, 10, 9, 10, 60, 40], 1):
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
        await bot.send_document(user.id, BufferedInputFile(buf.getvalue(), filename=f"Toza_nematritsa_{SCOPES[req.scope].replace(' ', '')}_{d:%d.%m}.xlsx"),
                                caption=f"🧩 Toza nematritsa variantlari — {len(pl)} ta SKU ({SCOPES[req.scope]})")
    except Exception as e:  # noqa: BLE001
        raise HTTPException(503, f"Botga yuborib bo'lmadi — botga /start bosilganini tekshiring ({e})")
    finally:
        await bot.session.close()
    return {"ok": True, "n": len(pl)}
