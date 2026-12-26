"""Katta Excel faylni ≤ N MB bo'laklarga bo'lish (2026-12-27) — boshqa joyga yuborish uchun, bazaga yozilmaydi.

Ma'lumot «shundayicha» ko'chiriladi: har bo'lakda sarlavha (va undan yuqoridagi qatorlar) takrorlanadi, keyin
qatorlar tartib bilan. Qiymatlar saqlanadi (son, matn, sana), bezaklar (rang, kenglik) saqlanmaydi.
Oqimli: python-calamine qatorma-qator o'qiydi, xlsxwriter (constant_memory) yozadi — 50 MB fayl ham xotirani to'ldirmaydi.
Bo'lak chegaradan oshib ketsa — o'sha bo'lak yana ikkiga bo'linadi.
"""
from __future__ import annotations

import datetime as dt
import os
from pathlib import Path

LIMIT_MB = 20
SAFETY = 0.90                       # bo'laklar soni chegaraning 90% i bo'yicha hisoblanadi, qatorlar teng taqsimlanadi
HEAD_SCAN = 15                      # sarlavha shu qatorlar ichidan izlanadi


def _nonempty(r) -> int:
    return sum(1 for v in r if v not in (None, ""))


def _writer(path: Path):
    import xlsxwriter
    wb = xlsxwriter.Workbook(str(path), {"constant_memory": True, "strings_to_numbers": False,
                                         "strings_to_formulas": False, "strings_to_urls": False})
    fmts = {"d": wb.add_format({"num_format": "dd.mm.yyyy"}), "dt": wb.add_format({"num_format": "dd.mm.yyyy hh:mm"}),
            "t": wb.add_format({"num_format": "hh:mm:ss"}), "h": wb.add_format({"bold": True})}
    return wb, fmts


def _put(ws, i, row, fm, bold=False):
    for j, v in enumerate(row):
        if v is None or v == "":
            continue
        if isinstance(v, bool):
            ws.write_boolean(i, j, v)
        elif isinstance(v, (int, float)):
            ws.write_number(i, j, v)
        elif isinstance(v, dt.datetime):
            ws.write_datetime(i, j, v, fm["dt"] if (v.hour or v.minute or v.second) else fm["d"])
        elif isinstance(v, dt.date):
            ws.write_datetime(i, j, dt.datetime(v.year, v.month, v.day), fm["d"])
        elif isinstance(v, dt.time):
            ws.write_datetime(i, j, v, fm["t"])
        elif isinstance(v, dt.timedelta):
            ws.write_number(i, j, v.total_seconds() / 86400)
        else:
            ws.write_string(i, j, str(v), fm["h"] if bold else None)


def _write(path: Path, sheet: str, head: list, rows: list) -> int:
    wb, fm = _writer(path)
    ws = wb.add_worksheet(sheet[:31] or "Sheet1")
    for i, r in enumerate(head):
        _put(ws, i, r, fm, bold=(i == len(head) - 1))
    if head:
        ws.freeze_panes(len(head), 0)
    for k, r in enumerate(rows):
        _put(ws, len(head) + k, r, fm)
    wb.close()
    return path.stat().st_size


def split_xlsx(src: str, out_dir: str, base: str, limit_mb: float = LIMIT_MB) -> list[dict]:
    """Bo'laklar ro'yxati: [{path, name, sheet, rows, mb}]. Fayl chegaradan kichik bo'lsa — bo'sh ro'yxat."""
    from python_calamine import CalamineWorkbook
    limit = limit_mb * 1024 * 1024
    size = os.path.getsize(src)
    if size <= limit:
        return []
    wb = CalamineWorkbook.from_path(src)
    sheets = []
    for name in wb.sheet_names:
        sh = wb.get_sheet_by_name(name)
        sheets.append((name, sh, sh.total_height or sh.height or 0))
    total_rows = max(1, sum(h for _n, _s, h in sheets))
    per_row = size / total_rows                         # manba fayl bo'yicha bitta qatorning o'rtacha hajmi
    import math
    parts = max(2, math.ceil(size / (limit * SAFETY)))  # nechta bo'lak (taxmin) — qatorlar teng bo'linadi
    target = max(1000, math.ceil(total_rows / parts))
    out, n = [], 0
    od = Path(out_dir)

    def emit(sheet, head, rows):
        nonlocal n
        n += 1
        p = od / f"{base}_{n}.xlsx"
        mb = _write(p, sheet, head, rows)
        if mb > limit * 0.98 and len(rows) > 1:          # taxmin xato chiqdi — ikkiga bo'linadi
            p.unlink(missing_ok=True)
            n -= 1
            h = len(rows) // 2
            emit(sheet, head, rows[:h])
            emit(sheet, head, rows[h:])
            return
        out.append({"path": str(p), "name": p.name, "sheet": sheet, "rows": len(rows), "mb": round(mb / 1048576, 1)})

    for name, sh, height in sheets:
        if not height:
            continue
        it = sh.iter_rows()
        first = []
        for r in it:
            first.append(list(r))
            if len(first) >= HEAD_SCAN:
                break
        if not first:
            continue
        cnt = [_nonempty(r) for r in first]
        hi = cnt.index(max(cnt))                         # eng ko'p to'ldirilgan qator — sarlavha
        head, buf = first[:hi + 1], first[hi + 1:]
        for r in it:
            buf.append(list(r))
            if len(buf) >= target:
                emit(name, head, buf)
                buf = []
        if buf or not out:
            emit(name, head, buf)
    k = len(out)                                         # nomlar: «fayl_1-3.xlsx» ko'rinishida
    for i, x in enumerate(out, start=1):
        newp = od / f"{base}_{i}-{k}.xlsx"
        os.replace(x["path"], newp)
        x["path"], x["name"] = str(newp), newp.name
    return out
