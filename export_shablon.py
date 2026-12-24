"""Kategoriya bo'yicha qoldiq shabloni (Sanjarbekning «Шаблон.xlsx» formati, 2026-12-24).

Har SKU: kategoriya, nom, 3 ta xususiyat, status (матричный / нематричный — biror filial matritsasida bormi),
kirim narxi ($/dona: A narx (ombor fayli), bo'lmasa filial tannarxi ÷ kurs), Доп% (qo'shimcha daromad, brend bonusi),
Нет нархи (formula), va har ombor bo'yicha: ombor qoldig'i, shu ombor filiallari qoldig'i, qoldig'i bor filial soni,
matritsasida bor filial soni, jami (formula), savdo (dona, bonussiz) 90 / 30 / 15 kun — bugundan oldingi kunlar;
oxirida — Жами. Brend — xususiyatlardan oldin. 2-varaq — filial qoldiqlari, 3-varaq — ombor qoldiqlari (2026-12-25).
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


async def shablon_data(con, cat_ids: list[int], today: date | None = None) -> dict:
    today = today or date.today()
    db = await con.fetchval("SELECT max(snap_date) FROM stock_branch")
    dw = await con.fetchval("SELECT max(snap_date) FROM stock_wh")
    rate = float(await con.fetchval("SELECT rate FROM fx_periods WHERE $1 >= valid_from AND $1 < valid_to",
                                    db or dw or today) or 0)
    whs = {r["id"]: r["name"] for r in await con.fetch("SELECT id, name FROM warehouses")}
    wcol = {}                                                     # ombor id → shablondagi tartib raqami
    for wid, n in whs.items():
        for i, k in enumerate(WH_ORDER):
            if n.lower().startswith(k.lower()):
                wcol[wid] = i
    P: dict = {}

    def rec(pid):
        # har ombor: [ombor qoldig'i, filial qoldig'i, qoldig'i bor filial, matritsadagi filial, savdo 90, 30, 15 kun]
        return P.setdefault(pid, {"w": [[0.0, 0.0, 0, 0, 0.0, 0.0, 0.0] for _ in WH_ORDER], "bq": 0.0, "bc": 0.0,
                                  "wq": 0.0, "wv": 0.0, "mx": False, "stock": False})
    if db:
        for r in await con.fetch("""SELECT s.product_id, b.warehouse_id, sum(s.qty)::float8 q,
                                           sum(COALESCE(s.cost_uzs, 0))::float8 c, count(DISTINCT s.branch_id) nb
                                    FROM stock_branch s JOIN products p USING (product_id) JOIN branches b ON b.id = s.branch_id
                                    WHERE s.snap_date = $1 AND s.qty > 0 AND p.category_id = ANY($2::int[])
                                    GROUP BY 1, 2""", db, cat_ids):
            x = rec(r["product_id"])
            x["stock"] = True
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
            x["stock"] = True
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
    # savdo (dona, bonussiz): bugundan oldingi 90 / 30 / 15 kun — filialning omboriga yoziladi
    for r in await con.fetch("""SELECT f.product_id, b.warehouse_id,
                                       COALESCE(sum(f.qty) FILTER (WHERE f.sale_date >= $2::date - 90), 0)::float8 s90,
                                       COALESCE(sum(f.qty) FILTER (WHERE f.sale_date >= $2::date - 30), 0)::float8 s30,
                                       COALESCE(sum(f.qty) FILTER (WHERE f.sale_date >= $2::date - 15), 0)::float8 s15
                                FROM sales_fact f JOIN products p USING (product_id) JOIN branches b ON b.id = f.branch_id
                                WHERE f.sale_date >= $2::date - 90 AND f.sale_date < $2::date AND NOT f.is_bonus
                                  AND p.category_id = ANY($1::int[]) GROUP BY 1, 2""", cat_ids, today):
        if r["product_id"] not in P:                  # savdosi bor, lekin qoldig'i yo'q va matritsada emas — kirmaydi
            continue
        i = wcol.get(r["warehouse_id"])
        if i is not None:
            w = P[r["product_id"]]["w"][i]
            w[4] += r["s90"]
            w[5] += r["s30"]
            w[6] += r["s15"]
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
    # 2- va 3-varaq: filial va ombor qoldiqlari (SKU × joy)
    br = await con.fetch("""SELECT w.name wh, rg.name region, b.name branch, s.product_id, sum(s.qty)::float8 q,
                                   sum(COALESCE(s.cost_uzs, 0))::float8 c,
                                   EXISTS (SELECT 1 FROM matrix_rows m WHERE m.branch_id = s.branch_id
                                           AND m.product_id = s.product_id) mx
                            FROM stock_branch s JOIN products p USING (product_id) JOIN branches b ON b.id = s.branch_id
                            LEFT JOIN warehouses w ON w.id = b.warehouse_id LEFT JOIN regions rg ON rg.id = b.region_id
                            WHERE s.snap_date = $1 AND s.qty > 0 AND p.category_id = ANY($2::int[])
                            GROUP BY 1, 2, 3, 4, s.branch_id ORDER BY 1, 3""", db, cat_ids) if db else []
    wh = await con.fetch("""SELECT w.name wh, s.product_id, sum(s.qty)::float8 q, sum(COALESCE(s.value_usd, 0))::float8 v
                            FROM stock_wh s JOIN products p USING (product_id) JOIN warehouses w ON w.id = s.warehouse_id
                            WHERE s.snap_date = $1 AND s.qty > 0 AND p.category_id = ANY($2::int[])
                            GROUP BY 1, 2 ORDER BY 1""", dw, cat_ids) if dw else []
    return {"rows": rows, "attr_names": names, "snap_b": db, "snap_w": dw, "rate": rate, "today": today,
            "prods": prods, "br": br, "wh": wh}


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


# --- 1-varaq ustunlari: (yangi ustun) → shablondagi ustun (bezak, kenglik, guruh) ---
_BLK_OLD = 5                       # shablonda ombor bloki: 5 ustun
_BLK = 8                           # yangi blok: + savdo 3 ustun
_SALES_H = ["Савдо 3 ой (90 кун)", "Савдо 1 ой (30 кун)", "Савдо 15 кун"]
_HEAD_OLD = {2: 2, 3: 3, 4: 3, 5: 4, 6: 5, 7: 6, 8: 7, 9: 8, 10: 9, 11: 10}   # D — Бренд (C bezagida)


def _old_col(c: int) -> int:
    if c < 12:
        return _HEAD_OLD.get(c, c)
    b, j = divmod(c - 12, _BLK)
    return 11 + b * _BLK_OLD + min(j, _BLK_OLD - 1)


def _col_dims(ws) -> dict:
    out = {}
    for d in ws.column_dimensions.values():
        for c in range(d.min or 0, (d.max or 0) + 1):
            out[c] = (d.width, d.hidden, d.outlineLevel)
    return out


def _style(cell):
    return {"font": copy(cell.font), "fill": copy(cell.fill), "border": copy(cell.border),
            "alignment": copy(cell.alignment), "number_format": cell.number_format}


def _cell(ws, v, st):
    from openpyxl.cell import WriteOnlyCell
    c = WriteOnlyCell(ws, v)
    c.font, c.fill, c.border, c.alignment, c.number_format = st["font"], st["fill"], st["border"], st["alignment"], st["number_format"]
    return c


def build_shablon(data: dict, cat_ids: list[int]) -> bytes:
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    try:
        import base64
        from shablon_tpl import DATA
        tpl = load_workbook(io.BytesIO(base64.b64decode(DATA)))
    except Exception:  # noqa: BLE001
        tpl = load_workbook(TEMPLATE) if TEMPLATE.exists() else _blank()
    t = tpl.active
    ncol = 11 + (len(WH_ORDER) + 1) * _BLK
    S = {(r, c): _style(t.cell(r, _old_col(c))) for r in (2, 3, 4, FIRST) for c in range(1, ncol + 1)}
    dims = _col_dims(t)
    wb = Workbook(write_only=True)
    wb.loaded_theme = tpl.loaded_theme                         # shablon ranglari (mavzu) aynan saqlanadi
    ws = wb.create_sheet("Лист1")
    L = get_column_letter
    for c in range(1, ncol + 1):
        w, hid, lvl = dims.get(_old_col(c), (None, False, 0))
        cd = ws.column_dimensions[L(c)]
        cd.width = 13 if c == 4 else (w or 9)
        if c != 4:
            cd.hidden, cd.outlineLevel = bool(hid), lvl or 0
    ws.freeze_panes = f"A{FIRST}"
    # 2–4-qatorlar: belgi, ombor nomlari, sarlavhalar
    attr_n = data["attr_names"].get(cat_ids[0], []) if len(cat_ids) == 1 else []
    r2, r3, r4 = [], [], []
    for c in range(1, ncol + 1):
        oc = _old_col(c)
        v2 = t.cell(2, oc).value if c < 12 else None
        v3 = t.cell(3, oc).value if c < 12 else None
        if c >= 12 and (c - 12) % _BLK == 0:
            v3 = t.cell(3, oc).value
        if c < 12:
            v4 = "Бренд" if c == 4 else t.cell(4, oc).value
            if 5 <= c <= 7 and c - 5 < len(attr_n):
                v4 = attr_n[c - 5]
            if c == 4:
                v2 = v3 = None
        else:
            j = (c - 12) % _BLK
            v4 = t.cell(4, oc).value if j < _BLK_OLD else _SALES_H[j - _BLK_OLD]
        r2.append(_cell(ws, v2, S[(2, c)]))
        r3.append(_cell(ws, v3, S[(3, c)]))
        r4.append(_cell(ws, v4, S[(4, c)]))
    ws.append([])
    ws.append(r2)
    ws.append(r3)
    ws.append(r4)
    nb = len(WH_ORDER)
    for k, r in enumerate(data["rows"]):
        i = FIRST + k
        vals = {2: r["cat"], 3: r["name"], 4: r["brand"], 5: r["attrs"][0], 6: r["attrs"][1], 7: r["attrs"][2],
                8: "матричный" if r["mx"] else "нематричный", 9: round(r["price"], 2) if r["price"] else None,
                10: r["pct"] or 0, 11: f"=I{i}*(1-J{i})"}
        for w in range(nb):
            c0 = 12 + w * _BLK
            wq, bq, nbr, nm, s90, s30, s15 = r["w"][w]
            vals.update({c0: wq or 0, c0 + 1: bq or 0, c0 + 2: nbr or 0, c0 + 3: nm or 0,
                         c0 + 4: f"={L(c0)}{i}+{L(c0 + 1)}{i}", c0 + 5: round(s90) or 0, c0 + 6: round(s30) or 0,
                         c0 + 7: round(s15) or 0})
        t0 = 12 + nb * _BLK                                       # Жами bloki
        for j in range(_BLK):
            if j == 4:
                vals[t0 + j] = f"={L(t0)}{i}+{L(t0 + 1)}{i}"
            else:
                vals[t0 + j] = "=" + "+".join(f"{L(12 + w * _BLK + j)}{i}" for w in range(nb))
        row = []
        for c in range(1, ncol + 1):
            st = S[(FIRST, c)]
            if c == 10:
                st = {**st, "number_format": "0.0%"}
            elif c in (9, 11):
                st = {**st, "number_format": "#,##0.00"}
            row.append(_cell(ws, vals.get(c), st))
        ws.append(row)
    ws.auto_filter.ref = f"B4:{L(ncol)}{FIRST + max(0, len(data['rows']) - 1)}"
    # 2-varaq: filial qoldiqlari, 3-varaq: ombor qoldiqlari
    P, rate = data["prods"], data["rate"] or 0
    hf, hb = PatternFill("solid", fgColor="DDE7F5"), Font(bold=True)

    def sheet(title, head, widths, rows, fmts=None):
        s2 = wb.create_sheet(title)
        for k, wdt in enumerate(widths, start=1):
            s2.column_dimensions[L(k)].width = wdt
        s2.freeze_panes = "A2"
        from openpyxl.cell import WriteOnlyCell
        hc = []
        for h in head:
            c = WriteOnlyCell(s2, h)
            c.fill, c.font, c.alignment = hf, hb, Alignment(wrap_text=True, vertical="center")
            hc.append(c)
        s2.append(hc)
        n = 0
        fmts = fmts or {}
        for x in rows:
            if fmts:
                x = list(x)
                for k, f in fmts.items():
                    if x[k] is not None:
                        c = WriteOnlyCell(s2, x[k])
                        c.number_format = f
                        x[k] = c
            s2.append(x)
            n += 1
        s2.auto_filter.ref = f"A1:{L(len(head))}{max(2, n + 1)}"

    def prow(pid):
        p = P.get(pid)
        return [p["cat"], p["brand"], pid, p["name"]] if p else [None, None, pid, None]
    sheet("Филиал қолдиқлари",
          ["Омбор", "Ҳудуд", "Филиал", "Категория", "Бренд", "Товар ИД", "Товар номи", "Статус", "Қолдиқ, дона",
           "Таннарх, сўм", "Таннарх, $"],
          [16, 16, 26, 18, 12, 10, 46, 13, 11, 15, 11],
          ([(x["wh"] or "—").replace(" омбори", ""), x["region"], x["branch"], *prow(x["product_id"]),
            "матричный" if x["mx"] else "нематричный", round(x["q"]), round(x["c"]),
            round(x["c"] / rate, 2) if rate and x["c"] else None] for x in data["br"] if x["product_id"] in P),
          {8: "#,##0", 9: "#,##0", 10: "#,##0.00"})
    sheet("Омбор қолдиқлари",
          ["Омбор", "Категория", "Бренд", "Товар ИД", "Товар номи", "Қолдиқ, дона", "A нарх, $/дона", "Қиймат, $"],
          [18, 18, 12, 10, 46, 11, 12, 12],
          ([x["wh"].replace(" омбори", ""), *prow(x["product_id"]), round(x["q"]),
            round(x["v"] / x["q"], 2) if x["q"] and x["v"] else None, round(x["v"], 2) if x["v"] else None]
           for x in data["wh"] if x["product_id"] in P),
          {5: "#,##0", 6: "#,##0.00", 7: "#,##0.00"})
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
            f"bo'lmasa filial tannarxi ÷ kurs " + f"{data['rate']:,.0f}".replace(",", " ")
            + f". Savdo — {d(data['today'])} dan oldingi 90 / 30 / 15 kun, dona.\n2-varaq — filial qoldiqlari, 3-varaq — ombor qoldiqlari.")
