"""Kategoriya bo'yicha qoldiq shabloni (Sanjarbekning «Шаблон.xlsx» formati, 2026-12-24).

Har SKU: kategoriya, nom, 3 ta xususiyat, status (матричный / нематричный — biror filial matritsasida bormi),
kirim narxi ($/dona: A narx (ombor fayli), bo'lmasa filial tannarxi ÷ kurs), Доп% (qo'shimcha daromad, brend bonusi),
Нет нархи (formula), va har ombor bo'yicha: ombor qoldig'i, shu ombor filiallari qoldig'i, qoldig'i bor filial soni,
matritsasida bor filial soni, jami (formula); oxirida — Жами.
Tovarlar: oxirgi qoldiqda (filial yoki ombor) bor yoki matritsadagi SKU'lar. Asos — shablon_tpl.py (Sanjarbekning shabloni, base64; bezagi bilan).
"""
from __future__ import annotations

import io
import json
from copy import copy
from datetime import date
from pathlib import Path

from openpyxl import load_workbook
from openpyxl.utils import get_column_letter

TEMPLATE = Path(__file__).with_name("shablon_qoldiq.xlsx")
WH_ORDER = ["Кукон", "Самарканд", "Гузор", "Охангарон", "Хоразм"]      # shablondagi tartib (K, P, U, Z, AE)
FIRST = 5                                                                 # birinchi ma'lumot qatori


def _js(v) -> dict:
    return v if isinstance(v, dict) else json.loads(v or "{}")


async def shablon_data(con, cat_ids: list[int]) -> dict:
    db = await con.fetchval("SELECT max(snap_date) FROM stock_branch")
    dw = await con.fetchval("SELECT max(snap_date) FROM stock_wh")
    rate = float(await con.fetchval("SELECT rate FROM fx_periods WHERE $1 >= valid_from AND $1 < valid_to",
                                    db or dw or date.today()) or 0)
    whs = {r["id"]: r["name"] for r in await con.fetch("SELECT id, name FROM warehouses")}
    wcol = {}                                                     # ombor id → shablondagi tartib raqami
    for wid, n in whs.items():
        for i, k in enumerate(WH_ORDER):
            if n.lower().startswith(k.lower()):
                wcol[wid] = i
    P: dict = {}

    def rec(pid):
        return P.setdefault(pid, {"w": [[0.0, 0.0, 0, 0] for _ in WH_ORDER], "bq": 0.0, "bc": 0.0, "wq": 0.0, "wv": 0.0,
                                  "mx": False})
    if db:
        for r in await con.fetch("""SELECT s.product_id, b.warehouse_id, sum(s.qty)::float8 q,
                                           sum(COALESCE(s.cost_uzs, 0))::float8 c, count(DISTINCT s.branch_id) nb
                                    FROM stock_branch s JOIN products p USING (product_id) JOIN branches b ON b.id = s.branch_id
                                    WHERE s.snap_date = $1 AND s.qty > 0 AND p.category_id = ANY($2::int[])
                                    GROUP BY 1, 2""", db, cat_ids):
            x = rec(r["product_id"])
            x["bq"] += r["q"]
            x["bc"] += r["c"]
            i = wcol.get(r["warehouse_id"])
            if i is not None:
                x["w"][i][1] += r["q"]
                x["w"][i][2] += r["nb"]
    if dw:
        for r in await con.fetch("""SELECT s.product_id, s.warehouse_id, sum(s.qty)::float8 q,
                                           sum(COALESCE(s.value_usd, 0))::float8 v
                                    FROM stock_wh s JOIN products p USING (product_id)
                                    WHERE s.snap_date = $1 AND s.qty > 0 AND p.category_id = ANY($2::int[])
                                    GROUP BY 1, 2""", dw, cat_ids):
            x = rec(r["product_id"])
            x["wq"] += r["q"]
            x["wv"] += r["v"]
            i = wcol.get(r["warehouse_id"])
            if i is not None:
                x["w"][i][0] += r["q"]
    for r in await con.fetch("""SELECT m.product_id, b.warehouse_id, count(DISTINCT m.branch_id) n
                                FROM matrix_rows m JOIN products p ON p.product_id = m.product_id
                                LEFT JOIN branches b ON b.id = m.branch_id
                                WHERE m.product_id IS NOT NULL AND m.branch_id IS NOT NULL
                                  AND p.category_id = ANY($1::int[]) GROUP BY 1, 2""", cat_ids):
        x = rec(r["product_id"])
        x["mx"] = True
        i = wcol.get(r["warehouse_id"])
        if i is not None:
            x["w"][i][3] += r["n"]
    prods = {r["product_id"]: r for r in await con.fetch(
        """SELECT p.product_id, p.name, p.brand, p.category_id, p.attrs, c.name cat, COALESCE(b.pct, 0)::float8 pct
           FROM products p JOIN categories c ON c.id = p.category_id
           LEFT JOIN product_bonus_pct b ON b.product_id = p.product_id
           WHERE p.product_id = ANY($1::bigint[])""", list(P))}
    attrs: dict = {}
    for r in await con.fetch("""SELECT category_id, slot, name FROM category_attributes
                                WHERE category_id = ANY($1::int[]) AND is_filter ORDER BY category_id, sort_order, slot""",
                             cat_ids):
        attrs.setdefault(r["category_id"], []).append((r["slot"], r["name"]))
    rows = []
    for pid, x in P.items():
        p = prods.get(pid)
        if not p:
            continue
        a = _js(p["attrs"])
        sl = attrs.get(p["category_id"], [])[:3]
        price = x["wv"] / x["wq"] if x["wq"] and x["wv"] else (x["bc"] / x["bq"] / rate if x["bq"] and x["bc"] and rate else None)
        rows.append({"pid": pid, "cat": p["cat"], "name": p["name"], "brand": p["brand"],
                     "attrs": [a.get(f"a{s}") for s, _n in sl] + [None] * (3 - len(sl)),
                     "mx": x["mx"], "price": price, "pct": p["pct"] / 100, "w": x["w"],
                     "tot": x["bq"] + x["wq"]})
    rows.sort(key=lambda r: (r["cat"], 0 if r["mx"] else 1, -r["tot"], r["name"]))
    names = {c: [n for _s, n in v[:3]] for c, v in attrs.items()}
    return {"rows": rows, "attr_names": names, "snap_b": db, "snap_w": dw, "rate": rate}


def _blank():
    """shablon_qoldiq.xlsx topilmasa — xuddi shu sarlavhalar bilan oddiy varaq."""
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    wb = Workbook()
    ws = wb.active
    ws.title = "Лист1"
    head = ["Категория", "Товар номи", "Хусусият-1", "Хусусият-2", "Хусусият-3", "Статус", "Кирим нархи", "Доп%",
            "Нет нархи"] + ["Склад остатка", "Филиал остатка", "Остаткасида бор филиал сони",
                            "Матрицасида бор филиал сони", "Жами остатка"] * (len(WH_ORDER) + 1)
    fill, bold = PatternFill("solid", fgColor="E2EFDA"), Font(bold=True)
    for i, h in enumerate(head, start=2):
        c = ws.cell(4, i, h)
        c.fill, c.font, c.alignment = fill, bold, Alignment(wrap_text=True, horizontal="center", vertical="center")
    for w, n in enumerate(WH_ORDER + ["Жами"]):
        c = ws.cell(3, 11 + w * 5, n if n == "Жами" else f"{n} омбор")
        c.fill, c.font = fill, bold
    ws.cell(2, 3, "*"), ws.cell(2, 7, "нематричный"), ws.cell(3, 3, "*"), ws.cell(3, 7, "матричный")
    ws.column_dimensions["B"].width, ws.column_dimensions["C"].width = 14, 42
    ws.row_dimensions[4].height = 55
    ws.freeze_panes = "A5"
    for c in range(11, 11 + (len(WH_ORDER) + 1) * 5):
        ws.cell(FIRST, c).number_format = '#,##0'
    return wb


def build_shablon(data: dict, cat_ids: list[int]) -> bytes:
    try:
        import base64
        from shablon_tpl import DATA
        wb = load_workbook(io.BytesIO(base64.b64decode(DATA)))
    except Exception:  # noqa: BLE001
        wb = load_workbook(TEMPLATE) if TEMPLATE.exists() else _blank()
    ws = wb.active
    last_col = ws.max_column
    style = {c: copy(ws.cell(FIRST, c)._style) for c in range(1, last_col + 1)}
    if ws.max_row >= FIRST:
        ws.delete_rows(FIRST, ws.max_row - FIRST + 1)
    if len(cat_ids) == 1:                                         # bitta kategoriya — xususiyat nomlari sarlavhada
        for i, n in enumerate(data["attr_names"].get(cat_ids[0], [])[:3]):
            ws.cell(4, 4 + i).value = n
    L = get_column_letter
    for k, r in enumerate(data["rows"]):
        i = FIRST + k
        vals = {2: r["cat"], 3: r["name"], 4: r["attrs"][0], 5: r["attrs"][1], 6: r["attrs"][2],
                7: "матричный" if r["mx"] else "нематричный", 8: round(r["price"], 2) if r["price"] else None,
                9: r["pct"] or 0, 10: f"=H{i}*(1-I{i})"}
        for w in range(len(WH_ORDER)):
            c0 = 11 + w * 5
            wq, bq, nb, nm = r["w"][w]
            vals[c0], vals[c0 + 1], vals[c0 + 2], vals[c0 + 3] = wq or 0, bq or 0, nb or 0, nm or 0
            vals[c0 + 4] = f"={L(c0)}{i}+{L(c0 + 1)}{i}"
        t0 = 11 + len(WH_ORDER) * 5                               # AJ
        for j in range(4):
            vals[t0 + j] = "=" + "+".join(f"{L(11 + w * 5 + j)}{i}" for w in range(len(WH_ORDER)))
        vals[t0 + 4] = f"={L(t0)}{i}+{L(t0 + 1)}{i}"
        for c in range(1, last_col + 1):
            cell = ws.cell(i, c)
            cell._style = copy(style[c])
            if c in vals:
                cell.value = vals[c]
        ws.cell(i, 9).number_format = "0.0%"
        ws.cell(i, 8).number_format = ws.cell(i, 10).number_format = '#,##0.00'
    ws.auto_filter.ref = f"B4:{L(last_col)}{FIRST + max(0, len(data['rows']) - 1)}"
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def file_name(cat_name: str) -> str:
    safe = "".join(ch if ch.isalnum() or ch in " -_" else "_" for ch in cat_name).strip().replace(" ", "_")
    return f"Shablon_{safe or 'kategoriya'}_{date.today().strftime('%d.%m.%Y')}.xlsx"


def caption(data: dict, label: str) -> str:
    d = lambda v: v.strftime("%d.%m") if v else "—"  # noqa: E731
    n = len(data["rows"])
    m = sum(1 for r in data["rows"] if r["mx"])
    return (f"📋 <b>Shablon: {label}</b> · {n} SKU (matritsada {m})\n"
            f"Qoldiq: filial {d(data['snap_b'])} · ombor {d(data['snap_w'])}. Kirim narxi — A narx (ombor fayli), "
            f"bo'lmasa filial tannarxi ÷ kurs " + f"{data['rate']:,.0f}".replace(",", " "))
