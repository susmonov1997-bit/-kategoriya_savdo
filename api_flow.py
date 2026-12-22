"""Ta'minot → «Oqim» va «Nematritsa: qayerda».

POST /api/supply/flow   tanlangan davrda urilgan zakazlar (ta'minotchi jo'natma fayli — hozircha Artel):
                        zakaz = kirim qilindi + yo'lda + chiqarilmadi (+ filialga to'g'ri jo'natilgan);
                        har qator — tovar × ombor × bosqich; nematritsa belgisi (shu ombor filiallari matritsasida yo'q).
POST /api/supply/nmx    nematritsa tovar hozir qayerda: filialda / omborda / yo'lda / zakazda (+ signallari).

Nematritsa — joy darajasida (signallar va Zakaz tabi bilan bir xil): filialda — shu filial matritsasida yo'q;
omborda / yo'lda / zakazda — shu ombor filiallarining birortasi matritsasida yo'q. Faqat matritsasi bor kategoriyalar.
"""
from __future__ import annotations

import json
from collections import defaultdict
from datetime import timedelta

from fastapi import APIRouter, Depends, Request

from api_auth import User, current_user
from api_schemas import Filters
from api_ship import DEFAULT_LEAD, LATE_EXTRA, WINDOW, _base, _today, fifo

router = APIRouter(prefix="/api/supply")


def _M():
    import api_main
    return api_main


async def mx_ctx(con) -> tuple[set, set]:
    """(ombor, tovar) — shu ombor filiallaridan birining matritsasida bor; matritsasi bor kategoriyalar."""
    wmx = {(r[0], r[1]) for r in await con.fetch(
        """SELECT DISTINCT b.warehouse_id, m.product_id FROM matrix_rows m JOIN branches b ON b.id = m.branch_id
           WHERE m.product_id IS NOT NULL AND b.warehouse_id IS NOT NULL""")}
    mc = {r[0] for r in await con.fetch("SELECT DISTINCT category_id FROM matrix_rows WHERE category_id IS NOT NULL")}
    return wmx, mc


def mflag(wid, pid, cat, wmx: set, mc: set) -> int:
    """0 — nematritsa, 1 — matritsada, 2 — baholab bo'lmaydi (manzil noma'lum / kategoriyada matritsa yo'q)."""
    if wid is None or cat not in mc:
        return 2
    return 1 if (wid, pid) in wmx else 0


async def _prods(con, pids) -> dict:
    return {str(r["product_id"]): [r["name"], r["cname"], r["brand"] or '—', r["category_id"]] for r in await con.fetch(
        """SELECT p.product_id, p.name, c.name cname, p.brand, p.category_id FROM products p
           JOIN categories c ON c.id = p.category_id WHERE p.product_id = ANY($1::bigint[])""", list(pids))}


async def _sup_label(con, names: list[str]) -> str:
    if not names:
        return ''
    r = await con.fetch("""SELECT DISTINCT COALESCE(g.name, s.name) n FROM suppliers s LEFT JOIN sup_groups g ON g.id = s.group_id
                           WHERE s.name = ANY($1::text[])""", names)
    return ', '.join(sorted(x["n"] for x in r)) or ', '.join(names)


# ---------------------------------------------------------------------------
async def _flow(con, f: Filters, user: User, detail: bool = False) -> dict:
    q, w_, cond, locf = await _base(con, f, user)
    A, B, today = f.date_from, f.date_to, _today()
    d0 = min(A - timedelta(days=WINDOW), today - timedelta(days=WINDOW))
    P0 = q.p(d0)
    rows = await con.fetch(f"""WITH {w_}
SELECT s.doc_no, s.doc_date, s.warehouse_id, s.direct, s.dest_key, s.base, s.product_id, s.supplier, s.status,
       p.category_id, COALESCE(s.acc_month, date_trunc('month', s.doc_date)::date) acc,
       sum(s.qty)::float8 qty, coalesce(sum(s.value_usd), 0)::float8 usd
FROM sup_ship s JOIN pd p USING (product_id)
WHERE (s.doc_date >= {P0}::date OR s.acc_month >= {P0}::date) {cond}
GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11""", *q.params)
    # davr — hisob oyi bo'yicha (031_ship_month.sql: fayl oyi), hujjat sanasi emas
    MA, MB = A.replace(day=1), B.replace(day=1)
    inp = lambda r: MA <= r["acc"] <= MB      # noqa: E731
    before = lambda r: r["acc"] < MA          # noqa: E731
    wmx, mc = await mx_ctx(con)
    cat = {r["product_id"]: r["category_id"] for r in rows}
    G: dict = defaultdict(lambda: [0.0, 0.0])          # (pid, wid, bosqich, m, kechikkan) → [dona, $]
    prev = {"y": [0.0, 0.0], "c": [0.0, 0.0], "yl": [0.0, 0.0]}
    docs = set()

    def add(k, qty, usd, doc=None):
        if detail:                     # Excel: hujjat darajasida (№, sana, manzil)
            k = k + doc
        g = G[k]
        g[0] += qty
        g[1] += usd
    ships = [r for r in rows if r["status"] != "work" and r["warehouse_id"] is not None]
    lead = {}
    if ships:
        rem, lead = await fifo(con, ships)
        for s, got, need in rem:
            pu = s["usd"] / s["qty"] if s["qty"] else 0
            m = mflag(s["warehouse_id"], s["product_id"], cat.get(s["product_id"]), wmx, mc)
            late = need > 1e-9 and (today - s["doc_date"]).days > (lead.get(s["warehouse_id"]) or DEFAULT_LEAD) + LATE_EXTRA
            if inp(s):
                docs.add(s["doc_no"])
                if got > 1e-9:
                    add((s["product_id"], s["warehouse_id"], "k", m, 0), got, got * pu, (s["doc_no"], s["doc_date"], s["dest_key"]))
                if need > 1e-9:
                    add((s["product_id"], s["warehouse_id"], "y", m, 1 if late else 0), need, need * pu,
                        (s["doc_no"], s["doc_date"], s["dest_key"]))
            elif before(s) and need > 1e-9 and (today - s["doc_date"]).days <= WINDOW:
                prev["y"][0] += need
                prev["y"][1] += need * pu
                if late:
                    prev["yl"][0] += need
                    prev["yl"][1] += need * pu
    for r in rows:
        if r["status"] == "work":
            m = mflag(r["warehouse_id"], r["product_id"], r["category_id"], wmx, mc)
            if inp(r):
                docs.add(r["doc_no"])
                add((r["product_id"], r["warehouse_id"], "c", m, 0), r["qty"], r["usd"], (r["doc_no"], r["doc_date"], r["dest_key"]))
            elif before(r) and (today - r["doc_date"]).days <= WINDOW:
                prev["c"][0] += r["qty"]
                prev["c"][1] += r["usd"]
        elif r["warehouse_id"] is None and inp(r):     # filialning o'ziga / manzil noma'lum
            docs.add(r["doc_no"])
            add((r["product_id"], None, "f", 2, 0), r["qty"], r["usd"], (r["doc_no"], r["doc_date"], r["dest_key"]))
    unb = await con.fetchrow("""SELECT count(DISTINCT material) n, coalesce(sum(value_usd), 0)::float8 usd FROM sup_ship
                                WHERE product_id IS NULL
                                  AND COALESCE(acc_month, date_trunc('month', doc_date)::date) BETWEEN $1 AND $2""",
                                MA, MB)
    # fayl bo'yicha jami (hisob oyi) va ekranda ko'rinmaydigan qismlar: spravochnikda yo'q Товар ИД, filtrdan tashqari
    PA, PB = q.p(MA), q.p(MB)
    tot = await con.fetchrow(f"""WITH {w_}
SELECT coalesce(sum(s.value_usd), 0)::float8 usd,
       coalesce(sum(s.value_usd) FILTER (WHERE s.product_id IS NOT NULL AND p.product_id IS NULL), 0)::float8 ns,
       count(DISTINCT s.product_id) FILTER (WHERE s.product_id IS NOT NULL AND p.product_id IS NULL) ns_n,
       coalesce(sum(s.qty) FILTER (WHERE s.product_id IS NOT NULL AND p.product_id IS NULL), 0)::float8 ns_q
FROM sup_ship s LEFT JOIN products p ON p.product_id = s.product_id
WHERE COALESCE(s.acc_month, date_trunc('month', s.doc_date)::date) BETWEEN {PA}::date AND {PB}::date AND {P0}::date IS NOT NULL {cond}""", *q.params)
    out = {"has": bool(await con.fetchval("SELECT 1 FROM sup_ship LIMIT 1")),
           "file": {"usd": tot["usd"], "ns": tot["ns"], "ns_n": tot["ns_n"], "ns_q": tot["ns_q"]},
           "last": await con.fetchval("SELECT max(doc_date) FROM sup_ship"),
           "kirim_last": await con.fetchval("SELECT max(rec_date) FROM wh_receipts"),
           "from": A, "to": B, "acc": [MA, MB], "today": today, "docs": len(docs),
           "sup": await _sup_label(con, sorted({r["supplier"] for r in rows})),
           "rows": [[k[0], k[1], k[2], round(v[0], 3), round(v[1], 2), k[3], k[4]] + ([k[5], k[6], k[7]] if detail else [])
                    for k, v in G.items()],
           "prev": prev, "unbound": {"n": unb["n"], "usd": unb["usd"]}}
    out["prods"] = await _prods(con, {k[0] for k in G})
    out["whs"] = {str(r["id"]): r["name"] for r in await con.fetch("SELECT id, name FROM warehouses")}
    return out


@router.post("/flow")
async def flow(f: Filters, request: Request, user: User = Depends(current_user)):
    async def run():
        async with request.app.state.pool.acquire() as con:
            return await _flow(con, f, user)
    return await _M().cached(request, user, "sup_flow",
                             [_today(), f.model_dump(mode="json", exclude={"share_by", "cur", "compare"})], run)


@router.post("/flow/export")
async def flow_export(f: Filters, request: Request, user: User = Depends(current_user)):
    """Oqim — Excel (botga): hujjat × ombor × tovar × bosqich (kirim qilindi / yo'lda / zakazda / filialga to'g'ri)."""
    import io
    import config
    from aiogram import Bot
    from aiogram.types import BufferedInputFile
    from fastapi import HTTPException
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill
    async with request.app.state.pool.acquire() as con:
        d = await _flow(con, f, user, detail=True)
    P, W = d["prods"], d["whs"]
    stage = {"k": "Kirim qilindi", "y": "Yo'lda", "c": "Zakazda (chiqarilmadi)", "f": "Filialga to'g'ri"}
    order = {"k": 0, "y": 1, "c": 2, "f": 3}
    rows = sorted(d["rows"], key=lambda r: (order[r[2]], W.get(str(r[1])) or r[9] or "", str(r[8]), r[7]))
    wb = Workbook()
    hfill, hfont = PatternFill("solid", fgColor="4338CA"), Font(bold=True, color="FFFFFF")
    ws = wb.active
    ws.title = "Oqim"
    ws.append(["Bosqich", "Ombor / manzil", "Artel hujjati", "Hujjat sanasi", "Kategoriya", "Brend", "Товар ИД", "Товар",
               "Dona", "$", "Matritsa", "Kechikmoqda"])
    for c in ws[1]:
        c.fill, c.font = hfill, hfont
    for r in rows:
        p = P.get(str(r[0])) or ["", "", ""]
        wh = W.get(str(r[1])) if r[1] is not None else f"Filialga: {(r[9] or '').capitalize()}"
        ws.append([stage[r[2]], wh, r[7], r[8], p[1], p[2], r[0], p[0], r[3], round(r[4], 2),
                   {0: "🚫 nematritsa", 1: "matritsada"}.get(r[5], "—"), "ha" if r[6] else ""])
        ws.cell(ws.max_row, 4).number_format = "DD.MM.YYYY"
    for i, w_ in enumerate([22, 22, 12, 12, 26, 14, 10, 48, 8, 12, 10, 11], 1):
        ws.column_dimensions[ws.cell(1, i).column_letter].width = w_
    ws.freeze_panes = "A2"
    ws.auto_filter.ref = ws.dimensions
    # jami: kategoriya × bosqich
    ws2 = wb.create_sheet("Jami")
    ws2.append(["Kategoriya", "Zakaz urildi, $", "Kirim qilindi, $", "Yo'lda, $", "Zakazda, $", "Filialga to'g'ri, $",
                "Zakaz, dona", "Kirim, dona", "Yo'lda, dona", "Zakazda, dona", "Filialga, dona"])
    for c in ws2[1]:
        c.fill, c.font = hfill, hfont
    T: dict = {}
    for r in d["rows"]:
        cat = (P.get(str(r[0])) or ["", "—"])[1]
        t = T.setdefault(cat, {k: [0.0, 0.0] for k in "kycf"})
        t[r[2]][0] += r[3]
        t[r[2]][1] += r[4]
    for cat, t in sorted(T.items(), key=lambda kv: -sum(v[1] for v in kv[1].values())):
        ws2.append([cat, round(sum(v[1] for v in t.values()), 2)] + [round(t[k][1], 2) for k in "kycf"]
                   + [round(sum(v[0] for v in t.values()))] + [round(t[k][0]) for k in "kycf"])
    for i in range(1, 12):
        ws2.column_dimensions[ws2.cell(1, i).column_letter].width = 26 if i == 1 else 14
    ws2.freeze_panes = "B2"
    buf = io.BytesIO()
    wb.save(buf)
    if not config.BOT_TOKEN:
        raise HTTPException(503, "Bot sozlanmagan")
    bot = Bot(config.BOT_TOKEN)
    try:
        await bot.send_document(user.id, BufferedInputFile(buf.getvalue(), filename=f"oqim_{d['from']:%d.%m}-{d['to']:%d.%m}.xlsx"),
                                caption=f"🔄 Oqim · {d['sup'] or 'Artel'} · {d['from']:%d.%m}–{d['to']:%d.%m} zakazlari: "
                                        f"kirim qilindi / yo'lda / zakazda · {len(rows)} qator")
    except Exception as e:  # noqa: BLE001
        raise HTTPException(503, f"Botga yuborib bo'lmadi — botga /start bosilganini tekshiring ({e})")
    finally:
        await bot.session.close()
    return {"ok": True, "n": len(rows)}


# ---------------------------------------------------------------------------
async def _nmx(con, f: Filters, user: User) -> dict:
    from api_matrix import USD_MAX_UNIT
    q, w_, cond, locf = await _base(con, f, user)
    wmx, mc = await mx_ctx(con)
    db = await con.fetchval("SELECT max(snap_date) FROM stock_branch")
    dw = await con.fetchval("SELECT max(snap_date) FROM stock_wh")
    R: dict = {}                                     # pid → yozuv

    def rec(pid):
        if pid not in R:
            R[pid] = {"pid": pid, "b": [0.0, 0.0, 0], "w": [0.0, 0.0, 0], "y": [0.0, 0.0, 0], "z": [0.0, 0.0, 0],
                      "bl": [], "wl": defaultdict(lambda: [0.0, 0.0, 0.0])}   # wl: ombor → [omborda, yo'lda, zakazda]
        return R[pid]
    MC = q.p(sorted(mc))
    if db:
        DB = q.p(db)
        for r in await con.fetch(f"""WITH {w_}
SELECT s.product_id, sum(s.qty)::float8 qty,
       COALESCE(sum(COALESCE(s.cost_uzs, 0)) / NULLIF((SELECT rate FROM fx_periods WHERE {DB}::date >= valid_from
                                                        AND {DB}::date < valid_to LIMIT 1)::float8, 0), 0) usd,
       count(DISTINCT s.branch_id) nb,
       (array_agg(b.name || ' ' || round(s.qty)::int ORDER BY s.qty DESC))[1:6] top
FROM stock_branch s JOIN pd p USING (product_id) JOIN branches b ON b.id = s.branch_id
WHERE s.snap_date = {DB}::date AND s.qty > 0 AND p.category_id = ANY({MC}::int[])
  AND s.branch_id IN (SELECT branch_id FROM bb)
  AND NOT EXISTS (SELECT 1 FROM matrix_rows m WHERE m.branch_id = s.branch_id AND m.product_id = s.product_id)
GROUP BY 1""", *q.params):
            x = rec(r["product_id"])
            x["b"] = [r["qty"], r["usd"], r["nb"]]
            x["bl"] = list(r["top"] or [])
    q2, w2, _c, _l = await _base(con, f, user)
    if dw:
        DW, MC2 = q2.p(dw), q2.p(sorted(mc))
        wc = "AND s.warehouse_id IN (SELECT warehouse_id FROM bb WHERE warehouse_id IS NOT NULL)" if locf else ""
        for r in await con.fetch(f"""WITH {w2}
SELECT s.product_id, s.warehouse_id, sum(s.qty)::float8 qty,
       COALESCE(sum(CASE WHEN s.value_usd / NULLIF(s.qty, 0) > {USD_MAX_UNIT}
                         THEN s.value_usd / NULLIF((SELECT rate FROM fx_periods WHERE {DW}::date >= valid_from
                                                    AND {DW}::date < valid_to LIMIT 1)::float8, 0)
                         ELSE s.value_usd END), 0)::float8 usd
FROM stock_wh s JOIN pd p USING (product_id)
WHERE s.snap_date = {DW}::date AND s.qty > 0 AND p.category_id = ANY({MC2}::int[]) {wc}
GROUP BY 1, 2""", *q2.params):
            if (r["warehouse_id"], r["product_id"]) in wmx:
                continue
            x = rec(r["product_id"])
            x["w"][0] += r["qty"]
            x["w"][1] += r["usd"]
            x["w"][2] += 1
            x["wl"][r["warehouse_id"]][0] += r["qty"]
    # yo'lda va zakazda — Zakaz / Yo'lda tablari bilan bir xil hisob
    from api_ship import _orders, _transit
    o = await _orders(con, f, user)
    for r in o["rows"]:                       # [hujjat, sana, ombor, direct, kalit, baza, tovar, dona, $, m]
        if r[9] != 0:
            continue
        x = rec(r[6])
        x["z"][0] += r[7]
        x["z"][1] += r[8]
        x["wl"][r[2]][2] += r[7]
    t = await _transit(con, f, user)
    cats = {int(k): v for k, v in (await _prods(con, {i[0] for d in t["docs"] for i in d["items"]})).items()}
    for d in t["docs"]:
        for i in d["items"]:                  # [tovar, jo'natildi, keldi, yo'lda, $]
            p = cats.get(i[0])
            if not p or mflag(d["wid"], i[0], p[3], wmx, mc) != 0:
                continue
            x = rec(i[0])
            x["y"][0] += i[3]
            x["y"][1] += i[4]
            x["wl"][d["wid"]][1] += i[3]
    for x in R.values():
        x["z"][2] = sum(1 for v in x["wl"].values() if v[2] > 0)
        x["y"][2] = sum(1 for v in x["wl"].values() if v[1] > 0)
    whs = {r["id"]: r["name"] for r in await con.fetch("SELECT id, name FROM warehouses")}
    prods = await _prods(con, set(R))
    items = [{"pid": pid, "b": x["b"], "w": x["w"], "y": x["y"], "z": x["z"], "bl": x["bl"],
              "wl": [[whs.get(w, '—'), round(v[0]), round(v[1]), round(v[2])] for w, v in x["wl"].items() if any(v)]}
             for pid, x in R.items() if str(pid) in prods]
    hints = {}
    if items:
        from api_supply import _mx_hints
        hints = await _mx_hints(con, {(it["pid"], prods[str(it["pid"])][0]) for it in items})
    for it in items:
        if it["pid"] in hints:
            it["mx"] = hints[it["pid"]]
    return {"items": items, "prods": prods, "snap": {"b": db, "w": dw}, "ship_last": t.get("last")}


async def _nmx_sig(con, f: Filters, user: User, core: dict) -> dict:
    """Signallar keshsiz qo'shiladi («✓ Ko'rildi» darhol ko'rinsin). Faqat signali (yangi) bor tovar ham chiqadi."""
    from supply import recheck_signals
    await recheck_signals(con)
    have = {it["pid"] for it in core["items"]}
    sig = defaultdict(list)
    for r in await con.fetch(
            """SELECT s.id, s.kind, s.product_id, s.data, s.seen_at, s.note, w.name wname
               FROM supply_signals s LEFT JOIN warehouses w ON w.id = s.warehouse_id
               WHERE s.kind IN ('kirim_nomx', 'ship_nomx') AND (s.product_id = ANY($1::bigint[]) OR s.seen_at IS NULL)
               ORDER BY s.created_at DESC""", list(have)):
        d = r["data"] if isinstance(r["data"], dict) else json.loads(r["data"] or "{}")
        sig[r["product_id"]].append([r["id"], r["kind"], r["wname"] or '—', 1 if r["seen_at"] else 0, d.get("date"),
                                     d.get("qty"), d.get("usd"), r["note"]])
    extra = [p for p in sig if p not in have]
    prods = dict(core["prods"])
    items = [{**it, "sig": sig.get(it["pid"], [])} for it in core["items"]]
    if extra:                                    # faqat signali bor tovar — tepadagi filtr va doiradan o'tganmi
        q3, w3, _c, _l = await _base(con, f, user)
        E = q3.p(extra)
        okx = [r[0] for r in await con.fetch(f"WITH {w3} SELECT product_id FROM pd WHERE product_id = ANY({E}::bigint[])",
                                             *q3.params)]
        if okx:
            prods.update(await _prods(con, okx))
            from api_supply import _mx_hints
            hints = await _mx_hints(con, {(p, prods[str(p)][0]) for p in okx if str(p) in prods})
            z = [0, 0, 0]
            for p in okx:
                if str(p) in prods:
                    it = {"pid": p, "b": z, "w": z, "y": z, "z": z, "bl": [], "wl": [], "sig": sig[p]}
                    if p in hints:
                        it["mx"] = hints[p]
                    items.append(it)
    return {**core, "items": items, "prods": prods}


@router.post("/nmx")
async def nmx(f: Filters, request: Request, user: User = Depends(current_user)):
    async def run():
        async with request.app.state.pool.acquire() as con:
            return await _nmx(con, f, user)
    core = await _M().cached(request, user, "sup_nmx",
                             [_today(), f.model_dump(mode="json", exclude={"share_by", "cur", "date_from", "date_to", "compare"})], run)
    async with request.app.state.pool.acquire() as con:
        return await _nmx_sig(con, f, user, core)
