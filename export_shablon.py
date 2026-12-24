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


def _theme_colors(tpl) -> list[str]:
    """Shablon mavzusi ranglari Excel tartibida: 0 lt1, 1 dk1, 2 lt2, 3 dk2, 4–9 accent1–6."""
    import re
    t = tpl.loaded_theme
    t = t.decode("utf-8", "ignore") if isinstance(t, bytes) else (t or "")
    def one(tag, dflt):
        m = re.search(fr"<a:{tag}>\s*<a:(?:srgbClr val|sysClr [^>]*lastClr)=\"([0-9A-Fa-f]{{6}})\"", t)
        return m.group(1) if m else dflt
    return [one("lt1", "FFFFFF"), one("dk1", "000000"), one("lt2", "E7E6E6"), one("dk2", "44546A"),
            one("accent1", "4472C4"), one("accent2", "ED7D31"), one("accent3", "A5A5A5"), one("accent4", "FFC000"),
            one("accent5", "5B9BD5"), one("accent6", "70AD47")]


def _rgb(color, theme) -> str | None:
    """openpyxl Color → «#RRGGBB» (mavzu rangi + tint ham)."""
    import colorsys
    if color is None:
        return None
    try:
        if color.type == "rgb" and isinstance(color.rgb, str) and len(color.rgb) >= 6:
            return "#" + color.rgb[-6:]
        if color.type == "theme" and color.theme is not None and color.theme < len(theme):
            h = theme[color.theme]
            r, g, b = (int(h[i:i + 2], 16) / 255 for i in (0, 2, 4))
            hh, ll, ss = colorsys.rgb_to_hls(r, g, b)
            tint = color.tint or 0
            ll = ll * (1 + tint) if tint < 0 else ll * (1 - tint) + tint
            r, g, b = colorsys.hls_to_rgb(hh, ll, ss)
            return "#%02X%02X%02X" % (round(r * 255), round(g * 255), round(b * 255))
    except Exception:  # noqa: BLE001
        return None
    return None


def _fmt(cell, theme, **extra) -> dict:
    """Shablon katagining bezagi — xlsxwriter formati uchun."""
    f, fl, al = cell.font, cell.fill, cell.alignment
    d = {"font_name": f.name or "Calibri", "font_size": f.sz or 11, "bold": bool(f.b), "italic": bool(f.i)}
    fc = _rgb(f.color, theme)
    if fc and fc != "#000000":
        d["font_color"] = fc
    if fl is not None and fl.fill_type == "solid":
        bg = _rgb(fl.fgColor, theme)
        if bg:
            d["bg_color"] = bg
    if al.horizontal:
        d["align"] = {"centerContinuous": "center_across"}.get(al.horizontal, al.horizontal)
    if al.vertical:
        d["valign"] = {"center": "vcenter"}.get(al.vertical, al.vertical)
    if al.wrap_text:
        d["text_wrap"] = True
    if cell.number_format and cell.number_format != "General":
        d["num_format"] = cell.number_format
    d.update(extra)
    return d


def build_shablon(data: dict, cat_ids: list[int]) -> bytes:
    """xlsxwriter bilan (umumiy satrlar jadvali, tez va ixcham): 1-varaq — shablon, 2 — filial, 3 — ombor qoldiqlari.
    Har varaqda sarlavha ustida «Промежуточный итог» — SUBTOTAL(9, …): filtrga qarab jamlanadi."""
    import xlsxwriter
    try:
        import base64
        from shablon_tpl import DATA
        tpl = load_workbook(io.BytesIO(base64.b64decode(DATA)))
    except Exception:  # noqa: BLE001
        tpl = load_workbook(TEMPLATE) if TEMPLATE.exists() else _blank()
    t = tpl.active
    theme = _theme_colors(tpl)
    buf = io.BytesIO()
    wb = xlsxwriter.Workbook(buf, {"in_memory": True, "strings_to_numbers": False, "strings_to_formulas": False})
    cache: dict = {}

    def F(d: dict):
        k = tuple(sorted(d.items()))
        if k not in cache:
            cache[k] = wb.add_format(d)
        return cache[k]
    L = get_column_letter
    nb = len(WH_ORDER)
    ncol = 11 + (nb + 1) * _BLK                                  # 1-asosli oxirgi ustun
    HR, IR, D0 = 4, 3, 5                                        # 0-asosli: sarlavha, itog, birinchi ma'lumot
    n = len(data["rows"])
    last = D0 + max(n, 1)                                       # Excel'dagi oxirgi ma'lumot qatori (1-asosli)
    ws = wb.add_worksheet("Лист1")
    dims = _col_dims(t)
    for c in range(1, ncol + 1):
        w, hid, lvl = dims.get(_old_col(c), (None, False, 0))
        if c == 4:
            w, hid, lvl = 13, False, 0
        ws.set_column(c - 1, c - 1, w or 9, None, {"hidden": bool(hid), "level": lvl or 0})
    ws.set_row(2, 27.75)
    ws.set_row(HR, 55.5)
    attr_n = data["attr_names"].get(cat_ids[0], []) if len(cat_ids) == 1 else []
    no_sum = {9, 10, 11}                                         # kirim narxi, Доп%, net narx — jamlanmaydi
    for c in range(1, ncol + 1):
        oc = _old_col(c)
        v2 = t.cell(2, oc).value if c < 12 and c != 4 else None
        v3 = t.cell(3, oc).value if (c < 12 and c != 4) or (c >= 12 and (c - 12) % _BLK == 0) else None
        if c < 12:
            v4 = "Бренд" if c == 4 else t.cell(4, oc).value
            if 5 <= c <= 7 and c - 5 < len(attr_n):
                v4 = attr_n[c - 5]
        else:
            j = (c - 12) % _BLK
            v4 = t.cell(4, oc).value if j < _BLK_OLD else _SALES_H[j - _BLK_OLD]
        ws.write(1, c - 1, v2, F(_fmt(t.cell(2, oc), theme)))
        ws.write(2, c - 1, v3, F(_fmt(t.cell(3, oc), theme)))
        ws.write(HR, c - 1, v4, F(_fmt(t.cell(4, oc), theme)))
        if c >= 12 and n:
            ws.write_formula(IR, c - 1, f"=SUBTOTAL(9,{L(c)}{D0 + 1}:{L(c)}{last})",
                             F(_fmt(t.cell(FIRST, oc), theme, bold=True, num_format="#,##0")))
        elif c == 3 and n:
            ws.write(IR, c - 1, "Промежуточный итог", F(_fmt(t.cell(FIRST, oc), theme, bold=True, align="right")))
    dfmt = {c: F(_fmt(t.cell(FIRST, _old_col(c)), theme)) for c in range(1, ncol + 1)}
    dfmt[9] = dfmt[11] = F(_fmt(t.cell(FIRST, 8), theme, num_format="#,##0.00"))
    dfmt[10] = F(_fmt(t.cell(FIRST, 9), theme, num_format="0.0%"))
    for k, r in enumerate(data["rows"]):
        i0 = D0 + k
        i = i0 + 1                                              # Excel qator raqami
        put = lambda c, v: ws.write(i0, c - 1, v, dfmt[c])  # noqa: E731
        for c, v in ((2, r["cat"]), (3, r["name"]), (4, r["brand"]), (5, r["attrs"][0]), (6, r["attrs"][1]),
                     (7, r["attrs"][2]), (8, "матричный" if r["mx"] else "нематричный"),
                     (9, round(r["price"], 2) if r["price"] else None), (10, r["pct"] or 0)):
            if v is not None:
                put(c, v)
        ws.write_formula(i0, 10, f"=I{i}*(1-J{i})", dfmt[11])
        for w in range(nb):
            c0 = 12 + w * _BLK
            wq, bq, nbr, nm, s90, s30, s15 = r["w"][w]
            for j, v in enumerate((wq, bq, nbr, nm)):            # 0 — yozilmaydi (fayl ixcham, formulalar 0 deb oladi)
                if v:
                    ws.write_number(i0, c0 + j - 1, v, dfmt[c0 + j])
            ws.write_formula(i0, c0 + 3, f"={L(c0)}{i}+{L(c0 + 1)}{i}", dfmt[c0 + 4])
            for j, v in enumerate((s90, s30, s15)):
                if round(v):
                    ws.write_number(i0, c0 + 4 + j, round(v), dfmt[c0 + 5 + j])
        t0 = 12 + nb * _BLK
        for j in range(_BLK):
            f = (f"={L(t0)}{i}+{L(t0 + 1)}{i}" if j == 4
                 else "=" + "+".join(f"{L(12 + w * _BLK + j)}{i}" for w in range(nb)))
            ws.write_formula(i0, t0 + j - 1, f, dfmt[t0 + j])
    ws.freeze_panes(D0, 0)
    ws.autofilter(HR, 1, D0 + max(n, 1) - 1, ncol - 1)
    ws.outline_settings(True, False, False, False)
    # 2-varaq: filial qoldiqlari, 3-varaq: ombor qoldiqlari
    P, rate = data["prods"], data["rate"] or 0
    base = _fmt(t.cell(FIRST, 2), theme)
    hd = F({**_fmt(t.cell(4, 2), theme)})
    tx, num, dec = F(base), F({**base, "num_format": "#,##0"}), F({**base, "num_format": "#,##0.00"})
    itg = F({**base, "bold": True, "num_format": "#,##0"})

    def sheet(title, head, widths, kinds, rows):
        s2 = wb.add_worksheet(title)
        for k, wdt in enumerate(widths):
            s2.set_column(k, k, wdt)
        s2.set_row(1, 32)
        for k, h in enumerate(head):
            s2.write(1, k, h, hd)
        m = 0
        for m, x in enumerate(rows, start=2):
            for k, v in enumerate(x):
                if v is None:
                    continue
                s2.write(m, k, v, num if kinds[k] == "n" else dec if kinds[k] in ("d", "p") else tx)
        end = max(m, 2) + 1
        for k, kd in enumerate(kinds):
            if kd in ("n", "d") and head[k].split(",")[0] not in ("Товар ИД",):
                s2.write_formula(0, k, f"=SUBTOTAL(9,{L(k + 1)}3:{L(k + 1)}{end})", itg)
        s2.freeze_panes(2, 0)
        s2.autofilter(1, 0, end - 1, len(head) - 1)

    def nm(pid):
        p = P.get(pid)
        return (p["brand"], p["name"]) if p else (None, None)
    sheet("Филиал қолдиқлари",
          ["Омбор", "Филиал", "Бренд", "Товар ИД", "Товар номи", "Статус", "Қолдиқ, дона", "Таннарх, сўм"],
          [12, 24, 12, 10, 46, 12, 10, 15], ["t", "t", "t", "i", "t", "t", "n", "n"],
          ([(x["wh"] or "—").replace(" омбори", ""), x["branch"], *nm(x["product_id"])[:1], x["product_id"],
            nm(x["product_id"])[1], "матричный" if x["mx"] else "нематричный", round(x["q"]), round(x["c"])]
           for x in data["br"] if x["product_id"] in P))
    sheet("Омбор қолдиқлари",
          ["Омбор", "Категория", "Бренд", "Товар ИД", "Товар номи", "Қолдиқ, дона", "A нарх, $/дона", "Қиймат, $"],
          [12, 18, 12, 10, 46, 10, 12, 12], ["t", "t", "t", "i", "t", "n", "p", "d"],
          ([x["wh"].replace(" омбори", ""), (P.get(x["product_id"]) or {}).get("cat"), *nm(x["product_id"])[:1],
            x["product_id"], nm(x["product_id"])[1],
            round(x["q"]), round(x["v"] / x["q"], 2) if x["q"] and x["v"] else None, round(x["v"], 2) if x["v"] else None]
           for x in data["wh"] if x["product_id"] in P))
    wb.close()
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
