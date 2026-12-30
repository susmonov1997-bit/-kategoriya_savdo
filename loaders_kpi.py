"""KPI fayli (Reja → 🎯 KPI → «⬇ Excel» shabloni): Oy · Kategoriya · Ko'rsatkich · Joy · Maqsad turi · Maqsad · Izoh.
Fayldagi har oyning KPI'lari to'liq almashtiriladi (boshqa oylar o'zgarmaydi)."""
from __future__ import annotations

import asyncio
import io
import json
from datetime import date, datetime
from html import escape

import pandas as pd

from loaders_common import EXCEL_ENGINE, LoaderError, clean_text, name_key, to_number

NEED = {"oy", "kategoriya", "korsatkich", "maqsad turi", "maqsad"}


def _k(v) -> str:
    return (name_key(v) or "").replace("'", "")


def is_kpi_file(h: set[str]) -> bool:
    return NEED <= {_k(x) for x in h}


def _metric(v) -> str | None:
    s = _k(v)
    if "variant" in s or "sku" in s or "soni" in s:
        return "ox_sku"
    # KPI faqat toza nematritsa bo'yicha (033_kpi_toza.sql): «hammasi» / «boshqa joyda» ham toza $ deb olinadi
    if "toza" in s or "boshqa" in s or "joyda" in s or "qoldiq" in s or "$" in s or "usd" in s or "nematritsa" in s:
        return "ox_tusd"
    return None


def _scope(v) -> str:
    s = _k(v)
    if "filial" in s and "ombor" in s or "jami" in s or "+" in s:
        return "a"
    if "ombor" in s:
        return "w"
    return "b"


def _gtype(v) -> str | None:
    s = _k(v)
    if "%" in s or "kamay" in s or "foiz" in s:
        return "pct"
    if "qiymat" in s or "oxir" in s or s == "":
        return "value"
    return None


def _month(v) -> date | None:
    if isinstance(v, (datetime, pd.Timestamp)):
        return date(v.year, v.month, 1)
    if isinstance(v, date):
        return date(v.year, v.month, 1)
    s = clean_text(v)
    if not s:
        return None
    s = s.replace(".", "-").replace("/", "-")
    p = s.split("-")
    try:
        if len(p[0]) == 4:
            return date(int(p[0]), int(p[1]), 1)
        if len(p) >= 2 and len(p[-1]) == 4:     # 12-2026 yoki 01-12-2026
            return date(int(p[-1]), int(p[-2]), 1)
    except (ValueError, IndexError):
        return None
    return None


def _read(data: bytes) -> pd.DataFrame:
    try:
        raw = pd.read_excel(io.BytesIO(data), header=None, dtype=object, engine=EXCEL_ENGINE)
    except Exception as e:  # noqa: BLE001
        raise LoaderError(f"Excel faylni o'qib bo'lmadi: {e}") from e
    for i in range(min(15, len(raw))):
        if NEED <= {_k(x) for x in raw.iloc[i].tolist()}:
            df = raw.iloc[i + 1:].copy()
            df.columns = [_k(x) for x in raw.iloc[i].tolist()]
            return df
    raise LoaderError("KPI faylida sarlavha topilmadi: Oy, Kategoriya, Ko'rsatkich, Maqsad turi, Maqsad")


async def load_kpi(pool, data: bytes, file_name: str | None, tg_user_id: int | None) -> dict:
    if tg_user_id is not None:                  # KPI — faqat admin (Mini App'da ham shunday)
        from access import get_access
        if not (await get_access(pool, tg_user_id)).is_admin:
            raise LoaderError("KPI faylini faqat administrator yuklay oladi")
    df = await asyncio.to_thread(_read, data)
    async with pool.acquire() as con:
        upload_id = await con.fetchval("INSERT INTO uploads(kind, file_name, tg_user_id) VALUES ('kpi',$1,$2) RETURNING id",
                                       file_name, tg_user_id)
        cats = {name_key(r["name"]): r["id"] for r in await con.fetch("SELECT id, name FROM categories")}
        rows, errs = {}, []
        for n, (_, r) in enumerate(df.iterrows(), start=2):
            vals = [clean_text(r.get(c)) for c in ("oy", "kategoriya", "korsatkich", "maqsad")]
            if not any(vals):
                continue
            m = _month(r.get("oy"))
            cid = cats.get(name_key(r.get("kategoriya")))
            met = _metric(r.get("korsatkich"))
            gt = _gtype(r.get("maqsad turi"))
            goal = to_number(r.get("maqsad"))
            sc = _scope(r.get("joy")) if "joy" in df.columns else "b"
            bad = [x for x, ok in (("oy", m), ("kategoriya", cid), ("ko'rsatkich", met), ("maqsad turi", gt),
                                   ("maqsad", goal is not None and goal >= 0)) if not ok]
            if gt == "pct" and goal is not None and goal > 100:
                bad.append("foiz > 100")
            if bad:
                errs.append(f"{n}-qator: {', '.join(bad)} noto'g'ri — «{escape(str(r.get('kategoriya') or ''))}»")
                continue
            rows[(m, cid, met, sc)] = (gt, float(goal), clean_text(r.get("izoh")) if "izoh" in df.columns else None)
        if not rows and errs:
            await con.execute("UPDATE uploads SET status='failed', finished_at=now(), report=$2 WHERE id=$1",
                              upload_id, json.dumps({"errors": errs[:30]}))
            raise LoaderError("KPI faylidan birorta qator o'qilmadi:\n" + "\n".join(errs[:10]))
        months = sorted({k[0] for k in rows})
        async with con.transaction():
            old = await con.fetchval("SELECT count(*) FROM kpi_items WHERE month = ANY($1::date[])", months)
            await con.execute("DELETE FROM kpi_items WHERE month = ANY($1::date[])", months)
            for (m, cid, met, sc), (gt, goal, note) in rows.items():
                await con.execute("""INSERT INTO kpi_items (month, category_id, metric, scope, goal_type, goal, note,
                                     created_by, updated_by, upload_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9)""",
                                  m, cid, met, sc, gt, goal, note, tg_user_id, upload_id)
        rep = {"upload_id": upload_id, "rows": len(rows), "months": [x.isoformat()[:7] for x in months],
               "replaced": old, "errors": errs[:30]}
        await con.execute("UPDATE uploads SET status='done', finished_at=now(), rows_total=$3, rows_loaded=$3, report=$2 WHERE id=$1",
                          upload_id, json.dumps(rep), len(rows))
    return rep


def format_report(r: dict) -> str:
    s = (f"🎯 <b>KPI yuklandi:</b> {r['rows']} ta — {', '.join(r['months'])}"
         + (f"\n♻️ Shu oy(lar)ning avvalgi {r['replaced']} ta KPI'si almashtirildi" if r["replaced"] else ""))
    if r["errors"]:
        s += f"\n⚠️ O'tkazib yuborildi: {len(r['errors'])} qator\n" + "\n".join("• " + e for e in r["errors"][:8])
    return s + "\n<i>Mini App → Reja → 🎯 KPI</i>"
