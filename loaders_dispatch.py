"""Fayl turini sarlavhalar bo'yicha aniqlash va mos loaderni chaqirish (bot va skript uchun umumiy)."""
from __future__ import annotations

import asyncio
import json
import logging

import asyncpg

import loaders_bonus as bonus
import loaders_branches as branches
import loaders_owners as owners
import loaders_plan as plan
import loaders_products as products
import loaders_receipts as receipts
import loaders_ship as ship
import loaders_sales as sales
import loaders_stock as stock
from fact import ensure_fact
from pending import format_resolved, resolve_pending
from loaders_common import LoaderError, read_headers, release_memory

log = logging.getLogger(__name__)

KIND_NAMES = {"products": "Tovar spravochnigi", "branches": "Filial spravochnigi", "sales": "Savdo fayli",
              "bonus": "Qo'shimcha daromad %", "owners": "Mas'ullar ro'yxati",
              "plan": "Savdo rejasi", "stock_branch": "Filial qoldig'i", "stock_wh": "Ombor qoldig'i",
              "receipts": "Omborga kirim", "sup_rules": "Ta'minotchi qoidalari",
              "ship": "Artel jo'natmalari", "ship_map": "Artel kodi ↔ Товар ид", "kpi": "KPI"}


def detect_kind(data: bytes) -> str | None:
    try:
        rows = read_headers(data)
    except Exception:  # noqa: BLE001
        return None
    import loaders_kpi
    for h in rows:
        if loaders_kpi.is_kpi_file(h):
            return "kpi"
        if {"Kategoriya ID", "Brend"} <= set(h) and any("minotchi" in x for x in h):
            return "sup_rules"
        if ship.is_ship_file(h):
            return "ship"
        if receipts.is_receipts_file(h):
            return "receipts"
        if stock.is_wh_stock_file(h):
            return "stock_wh"
        if stock.is_branch_stock_file(h):
            return "stock_branch"
        if sales.is_sales_file(h):
            return "sales"
        if products.is_products_file(list(h)):
            return "products"
        if branches.is_branches_file(h):
            return "branches"
        if bonus.is_bonus_file(h):
            return "bonus"
        if owners.is_owners_file(h):
            return "owners"
        if plan.is_plan_file(h):
            return "plan"
    if ship.is_map_file(data):                 # istalgan varaqda «Материал» + «Товар ид»
        return "ship_map"
    return None


async def load_any_ex(pool, data: bytes | list[bytes], file_name: str | None, tg_user_id: int | None,
                      finalize: bool = True) -> tuple[str, str, int]:
    """Faylni yuklaydi. Qaytaradi: (tur, HTML hisobot, upload_id). LoaderError tashqariga chiqadi.
    finalize=True — yuklashdan keyin sales_fact kerak bo'lsa qayta quriladi (tekshiruvda — yo'q)."""
    try:
        res = await _load_any_ex(pool, data, file_name, tg_user_id)
    finally:
        release_memory()                 # o'qilgan Excel/DataFrame xotirasi — tizimga qaytariladi
    if finalize:
        try:
            await ensure_fact(pool)
        except Exception:  # noqa: BLE001
            log.exception("sales_fact qayta qurilmadi — API keyingi so'rovda quradi")
        finally:
            release_memory()
    return res


async def _sup_note(pool) -> str:
    """Kirimdan keyin: yangi ta'minotchilar (guruh taklif qilingan) va tovar → ta'minotchi qayta hisobi."""
    from html import escape
    from suppliers import safe_refresh
    r = await safe_refresh(pool)
    if not r or not r["new"]:
        return ""
    names = ", ".join(escape(n) for n in r["new"][:8]) + (f" va yana {len(r['new']) - 8} ta" if len(r["new"]) > 8 else "")
    return (f"\n\n🏭 <b>Yangi ta'minotchilar: {len(r['new'])}</b> — {names}\n"
            "<i>Guruh avtomatik taklif qilindi — Mini App → Ta'minot → Ta'minotchi'da tasdiqlang.</i>")


async def _resolve(pool, upload_id: int) -> str:
    """Spravochnik yuklangach — kutayotgan savdo/qoldiqni ulash; natija upload hisobotiga ham yoziladi.
    Spravochnik allaqachon saqlangan — bu qadam xato bersa ham yuklash muvaffaqiyatli hisoblanadi."""
    try:
        async with pool.acquire() as con:
            async with con.transaction():
                r = await resolve_pending(con)
            if r["rows"] or r["comp_rows"] or r.get("stock_rows"):
                await con.execute("UPDATE uploads SET report = COALESCE(report, '{}'::jsonb) || jsonb_build_object('pending_resolved', $2::jsonb) "
                                  "WHERE id = $1", upload_id, json.dumps(r, default=str))
            mx = ""
            try:                                    # matritsadagi ID bo'yicha kutayotgan qatorlar
                from matrix_sync import rebind_products
                n = await rebind_products(con)
                if n:
                    mx = f"\n🧩 <b>Matritsa ulandi:</b> {n} qator (Товар ИД bo'yicha)"
            except Exception:  # noqa: BLE001
                log.exception("Matritsa ID bo'yicha qayta bog'lanmadi")
            from suppliers import safe_refresh
            await safe_refresh(con)                 # yangi tovarlar — brend + kategoriya qoidasidan ta'minotchi
        return format_resolved(r) + mx
    except Exception:  # noqa: BLE001
        log.exception("Kutayotgan ma'lumotni ulab bo'lmadi")
        return "\n⚠️ Spravochnik saqlandi, lekin kutayotgan savdo/qoldiqni ulashda xato — keyingi yuklashda qayta uriniladi."


async def _load_any_ex(pool, data: bytes | list[bytes], file_name: str | None, tg_user_id: int | None) -> tuple[str, str, int]:
    if isinstance(data, list):                       # qismlarga bo'lingan fayl (parts.py) — faqat savdo
        kind = await asyncio.to_thread(detect_kind, data[0])
        if kind != "sales":
            raise LoaderError("Qismlarga bo'lingan fayl faqat savdo fayli uchun birlashtiriladi")
        r = await sales.load_sales(pool, data, file_name, tg_user_id)
        return kind, sales.format_report(r), r.upload_id
    kind = await asyncio.to_thread(detect_kind, data)
    if kind == "products":
        r = await products.load_products(pool, data, file_name, tg_user_id)
        return kind, products.format_report(r) + await _resolve(pool, r.upload_id), r.upload_id
    if kind == "branches":
        r = await branches.load_branches(pool, data, file_name, tg_user_id)
        return kind, branches.format_report(r) + await _resolve(pool, r.upload_id), r.upload_id
    if kind == "sales":
        r = await sales.load_sales(pool, data, file_name, tg_user_id)
        return kind, sales.format_report(r), r.upload_id
    if kind == "stock_branch":
        r = await stock.load_branch_stock(pool, data, file_name, tg_user_id)
        return kind, stock.format_report(r), r.upload_id
    if kind == "stock_wh":
        r = await stock.load_wh_stock(pool, data, file_name, tg_user_id)
        return kind, stock.format_report(r), r.upload_id
    if kind == "receipts":
        r = await receipts.load_receipts(pool, data, file_name, tg_user_id)
        return kind, receipts.format_report(r) + await _sup_note(pool), r.upload_id
    if kind == "ship":
        r = await ship.load_ship(pool, data, file_name, tg_user_id)
        return kind, ship.format_report(r), r.upload_id
    if kind == "ship_map":
        r = await ship.load_map(pool, data, file_name, tg_user_id)
        return kind, ship.format_map_report(r), r["upload_id"]
    if kind == "sup_rules":
        import loaders_suprules
        r = await loaders_suprules.load_rules(pool, data, file_name, tg_user_id)
        return kind, loaders_suprules.format_report(r), r["upload_id"]
    if kind == "kpi":
        import loaders_kpi
        r = await loaders_kpi.load_kpi(pool, data, file_name, tg_user_id)
        return kind, loaders_kpi.format_report(r), r["upload_id"]
    if kind == "owners":
        r = await owners.load_owners(pool, data, file_name, tg_user_id)
        return kind, owners.format_report(r), r.upload_id
    if kind == "plan":
        r = await plan.load_plan(pool, data, file_name, tg_user_id)
        return kind, plan.format_report(r), r.upload_id
    if kind == "bonus":
        r = await bonus.load_bonus(pool, data, file_name, tg_user_id)
        return kind, bonus.format_report(r), r.upload_id
    raise LoaderError(
        "Fayl turi aniqlanmadi. Kutilgan sarlavhalar:\n"
        "• Savdo: Филиал, Категория, Товар ИД, Сана, Сони, Жами(Кирим нархи), Жами(Чиқим нархи)\n"
        "• Tovar spravochnigi: Категория, Товар Ид, Товар номи, Бренд + xususiyat ustunlari (Turi, Balandlik (sm), Rang…)\n"
        "• Filial spravochnigi: Территория, Филиал, Кластер (+ Омбор)\n"
        "• Filial qoldig'i: Filial, Tovar Id, Qoldiq (sana — fayl nomida: …_17.10.2026.xlsx)\n"
        "• Ombor qoldig'i: ID, Омбор, Мижоз учун қолдиқ (sana — fayl nomida)\n"
        "• Artel jo'natmalari: ДатаДокум, Материал, КумулКлчЗк, Статус, Номер заказа на поставку\n"
        "• Artel kodi ↔ Товар ид: Материал, Товар ид\n"
        "• Omborga kirim: Таъминотчи, Омбор, Товар, Миқдори, Кабул вақти (+ Буюртма коди, Товар коди, Кирим нархи, Валюта)\n"
        "• Qo'shimcha daromad: Категория, Бренд, Қўшимча даромад %\n"
        "• Mas'ullar ro'yxati: Группа, Категория, Жавобгар КМ\n"
        "• Savdo rejasi: Гурух, Категория, январь … декабрь (sarlavha ustida yil)\n"
        "• KPI: Oy, Kategoriya, Ko'rsatkich, Joy, Maqsad turi, Maqsad, Izoh")


async def load_any(pool, data: bytes, file_name: str | None, tg_user_id: int | None) -> str:
    """Faylni yuklaydi va Telegram uchun HTML hisobot qaytaradi. LoaderError tashqariga chiqadi."""
    return (await load_any_ex(pool, data, file_name, tg_user_id))[1]
