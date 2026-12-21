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

AUTO = 90                       # shu % va undan yuqori, ziddiyatsiz — ishonchli (✓ avtomatik)
MIN = 60                        # bundan past — taklif yo'q
_NUM = re.compile(r"\d+(?:[.,]\d+)?")

try:
    from rapidfuzz import fuzz, process

    def _best(q: str, keys: list[str]):
        r = process.extractOne(q, keys, scorer=fuzz.ratio)
        return (r[2], r[1]) if r else (None, 0)
except ImportError:                                   # pragma: no cover
    import difflib

    def _best(q: str, keys: list[str]):
        bi, bs = None, 0.0
        for i, k in enumerate(keys):
            sm = difflib.SequenceMatcher(None, q, k)
            if sm.real_quick_ratio() * 100 <= bs or sm.quick_ratio() * 100 <= bs:
                continue
            s = sm.ratio() * 100
            if s > bs:
                bi, bs = i, s
        return bi, bs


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
    types, anames, order = {}, {}, {}
    for r in await con.fetch("""SELECT category_id, slot, data_type, name FROM category_attributes
                                WHERE category_id = ANY($1::int[]) ORDER BY category_id, sort_order, slot""", cids):
        types[(r["category_id"], r["slot"])] = r["data_type"]
        anames[(r["category_id"], r["slot"])] = r["name"]
        order.setdefault(r["category_id"], []).append(r["slot"])
    out: dict[int, dict] = {}
    for s in skus:
        cid = cats.get(name_key(s.get("category")))
        rows = pool.get(cid) or []
        if not rows:
            continue
        q = _lk(s.get("name"))
        if not q:
            continue
        i, score = _best(q, keys[cid])
        if i is None or score < MIN:
            continue
        c = rows[i]
        attrs = {int(k[1:]): v for k, v in _js(c["attrs"]).items() if k[:1] == "a" and k[1:].isdigit()}
        # nomdagi raqamlar: o'xshash tovarnikida bor, bunisida yo'q — son turidagi xususiyat shu raqam bo'lsa almashtiriladi
        cn, pn = _nums(c["name"]), _nums(s.get("name"))
        c_only = [x for x in cn if x not in pn]
        p_only = [x for x in pn if x not in cn]
        warn, fixed = [], set()
        for slot, v in list(attrs.items()):
            if types.get((cid, slot)) != "number" or isinstance(v, bool) or not isinstance(v, (int, float)):
                continue
            if float(v) in c_only:
                an = (anames.get((cid, slot)) or "").lower()
                if len(p_only) == 1:
                    nv = p_only[0]
                    attrs[slot] = int(nv) if nv == int(nv) else nv
                    fixed.add(slot)
                    warn.append(f"{an} farq: {nv:g} ≠ {v:g}")
                else:
                    warn.append(f"{an}: {v:g} nomga mos emas")
        out[s["product_id"]] = {
            "category_id": cid, "score": round(score),
            "sug": {"id": c["product_id"], "name": c["name"], "brand": c["brand"], "status": c["status"]},
            "brand": s.get("brand") or c["brand"], "status": c["status"],
            "attrs": {str(k): v for k, v in attrs.items()},
            # ko'rsatish uchun: xususiyatlar tartibida [qiymat, nomdan olinganmi]
            "vals": [[attrs[k], k in fixed] for k in order.get(cid, []) if attrs.get(k) not in (None, "")],
            "warn": "; ".join(warn) or None,
            "auto": score >= AUTO and not warn,
        }
    return out
