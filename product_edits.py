"""Mini App'da qo'lda o'zgartirilgan tovar maydonlari (024_edits.sql).

Qoida (foydalanuvchi tanlovi, 2-variant): qo'lda kiritilgan qiymat ustun. Spravochnik fayli yuklanganda shu tovarning
qo'lda o'zgartirilgan maydoni fayldagidan farq qilsa — qo'lda kiritilgani qaytariladi, fayldagi qiymat diff'ga
yoziladi (Mini App → ✏️ Tovarlar'da ko'rinadi va bitta tugma bilan fayldagiga qaytarish mumkin).
Maydonlar: name, category_id, brand, status, a<slot> (xususiyat).
"""
from __future__ import annotations

import json

BASE = ("name", "category_id", "brand", "status")


def _js(v):
    return v if isinstance(v, dict) else json.loads(v or "{}")


def same(a, b) -> bool:
    if a in (None, "") and b in (None, ""):
        return True
    try:
        return abs(float(a) - float(b)) < 1e-9
    except (TypeError, ValueError):
        return str(a).strip().lower() == str(b).strip().lower()


def current(row) -> dict:
    """products qatoridan maydon → qiymat."""
    out = {k: row[k] for k in BASE}
    out.update(_js(row["attrs"]))
    return out


async def write_fields(con, pid: int, vals: dict) -> None:
    """Maydonlarni products'ga yozadi (xususiyatlar attrs'ga qo'shiladi, None — o'chiriladi)."""
    base = {k: v for k, v in vals.items() if k in BASE}
    attrs = {k: v for k, v in vals.items() if k.startswith("a") and k[1:].isdigit()}
    sets, params = [], [pid]
    for k, v in base.items():
        params.append(v)
        sets.append(f"{k} = ${len(params)}")
    if attrs:
        keep = {k: v for k, v in attrs.items() if v not in (None, "")}
        drop = [k for k, v in attrs.items() if v in (None, "")]
        params.append(json.dumps(keep, ensure_ascii=False))
        expr = f"COALESCE(attrs, '{{}}'::jsonb) || ${len(params)}::jsonb"
        if drop:
            params.append(drop)
            expr = f"({expr}) - ${len(params)}::text[]"
        sets.append(f"attrs = {expr}")
    if sets:
        await con.execute(f"UPDATE products SET {', '.join(sets)}, updated_at = now() WHERE product_id = $1", *params)


async def apply_after_load(con, upload_id: int) -> dict:
    """Spravochnik yuklangandan keyin (o'sha tranzaksiyada, _p — fayldagi tovarlar): qo'lda o'zgartirilganlarni
    qaytaradi va fayldagi farqni diff'ga yozadi. {"products": N, "fields": M}"""
    rows = await con.fetch(
        """SELECT e.product_id, e.vals, p.name, p.category_id, p.brand, p.status, p.attrs
           FROM product_edits e JOIN products p USING (product_id)
           WHERE e.product_id IN (SELECT product_id FROM _p)""")
    n = f = 0
    for r in rows:
        vals, cur = _js(r["vals"]), current(r)
        diff = {k: cur.get(k) for k, v in vals.items() if not same(cur.get(k), v)}
        if diff:
            await write_fields(con, r["product_id"], {k: vals[k] for k in diff})
            n += 1
            f += len(diff)
        await con.execute("UPDATE product_edits SET diff = $2::jsonb, diff_upload = $3 WHERE product_id = $1",
                          r["product_id"], json.dumps(diff, ensure_ascii=False, default=str), upload_id if diff else None)
    return {"products": n, "fields": f, "edited": len(rows)}
