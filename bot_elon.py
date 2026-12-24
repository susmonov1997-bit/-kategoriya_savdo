"""/elon — admin foydalanuvchilarga e'lon yuboradi (2026-12-25).

  /elon            — tayyor e'lon (qoldiq shabloni) ko'rinishi va «Hammaga yuborish» tugmasi
  /elon <matn>     — o'z matningiz (HTML: <b>, <i> …), xuddi shunday ko'rib, keyin yuboriladi
Yuborishdan oldin har doim ko'rinish va tasdiq so'raladi. Tasdiqlangan (approved) foydalanuvchilar va adminlarga
boradi; Mini App ochish tugmasi bilan.
"""
from __future__ import annotations

import asyncio
import html
import logging

import asyncpg
from aiogram import Bot, F, Router
from aiogram.filters import Command
from aiogram.types import CallbackQuery, InlineKeyboardButton as Btn, InlineKeyboardMarkup, Message, WebAppInfo

import config
from access import get_access
from notify import get_setting, set_setting

log = logging.getLogger(__name__)
router = Router()

SHABLON = """📋 <b>Yangi: kategoriya bo'yicha qoldiq shabloni</b>

Endi botdan bitta Excel faylda kategoriyangiz bo'yicha qoldiq, matritsa va savdoni olishingiz mumkin.

<b>Qanday olinadi:</b>
• Mini App → <b>Qoldiq</b> → 📦 Qoldiq → pastdagi <b>«📋 Shablon (Excel botga)»</b> tugmasi (tepada tanlangan kategoriya bo'yicha)
• yoki botga <b>/shablon</b> deb yozing va kategoriyani tanlang

Fayl shu botga keladi.

<b>Faylda nimalar bor:</b>
1️⃣ <b>Asosiy varaq</b> — har bir tovar uchun:
• brend, 3 ta asosiy xususiyat, matritsadami yoki yo'q
• kirim narxi, Доп% va net narx
• 5 ta ombor bo'yicha: ombor va filial qoldig'i, nechta filialda bor, nechta filial matritsasida
• 3 oylik, 1 oylik va 15 kunlik savdo (dona)

2️⃣ <b>Filial qoldiqlari</b> — qaysi filialda qaysi tovardan qancha bor
3️⃣ <b>Ombor qoldiqlari</b> — har ombordagi qoldiq va qiymati

💡 Har ustun tepasida jami bor — filtr qo'ysangiz, faqat tanlanganlarni jamlaydi. Ombor ustunlari yig'ilgan: ochish uchun tepadagi «+» ni bosing."""


def _app_kb() -> InlineKeyboardMarkup | None:
    if not config.WEBAPP_URL:
        return None
    return InlineKeyboardMarkup(inline_keyboard=[[Btn(text="📊 Mini App'ni ochish", web_app=WebAppInfo(url=config.WEBAPP_URL))]])


async def _targets(pool) -> list[int]:
    ids = {r["tg_id"] for r in await pool.fetch("SELECT tg_id FROM users WHERE status = 'approved'")}
    return sorted(ids | set(config.ADMIN_IDS))


@router.message(Command("elon"))
async def elon_cmd(m: Message, pool: asyncpg.Pool) -> None:
    if not (await get_access(pool, m.from_user.id)).is_admin:
        await m.answer("⛔ E'lonni faqat admin yuboradi.")
        return
    parts = (m.html_text or m.text or "").split(maxsplit=1)
    text = parts[1].strip() if len(parts) > 1 else SHABLON
    await set_setting(pool, f"elon_draft:{m.from_user.id}", text, m.from_user.id)
    n = len([u for u in await _targets(pool) if u != m.from_user.id])
    try:
        await m.answer(text, reply_markup=_app_kb())            # foydalanuvchi ko'radigan ko'rinish
    except Exception as e:  # noqa: BLE001 — HTML xato bo'lsa
        await m.answer(f"❌ Matnni ko'rsatib bo'lmadi (HTML teglarini tekshiring): {html.escape(str(e))[:300]}")
        return
    kb = InlineKeyboardMarkup(inline_keyboard=[[Btn(text=f"📨 Hammaga yuborish ({n} kishi)", callback_data="elon:send"),
                                                Btn(text="✖ Bekor", callback_data="elon:no")]])
    await m.answer(f"👆 Yuqoridagi e'lon <b>{n} kishiga</b> (tasdiqlangan foydalanuvchilar va adminlar) yuboriladi. "
                   "Yuboraymi?\n<i>O'z matningiz uchun: /elon matn…</i>", reply_markup=kb)


@router.callback_query(F.data.startswith("elon:"))
async def elon_cb(c: CallbackQuery, pool: asyncpg.Pool, bot: Bot) -> None:
    if not (await get_access(pool, c.from_user.id)).is_admin:
        await c.answer("Faqat admin uchun", show_alert=True)
        return
    key = f"elon_draft:{c.from_user.id}"
    if c.data == "elon:no":
        await set_setting(pool, key, None, c.from_user.id)
        await c.message.edit_text("✖ E'lon bekor qilindi.")
        await c.answer()
        return
    text = await get_setting(pool, key)
    if not text:
        await c.answer("E'lon topilmadi — /elon ni qayta yuboring", show_alert=True)
        return
    await set_setting(pool, key, None, c.from_user.id)          # ikki marta bosilsa ham bir marta ketadi
    await c.answer("Yuborilmoqda…")
    await c.message.edit_text("⏳ Yuborilmoqda…")
    ok = bad = 0
    kb = _app_kb()
    for u in await _targets(pool):
        if u == c.from_user.id:
            continue
        try:
            await bot.send_message(u, text, reply_markup=kb)
            ok += 1
        except Exception as e:  # noqa: BLE001
            bad += 1
            log.warning("E'lon yuborilmadi (%s): %s", u, e)
        await asyncio.sleep(0.05)
    log.info("E'lon yuborildi: %s ta, xato %s — admin %s", ok, bad, c.from_user.id)
    await c.message.edit_text(f"✅ E'lon yuborildi: <b>{ok}</b> kishiga" + (f" · {bad} tasiga bormadi (botni bloklagan "
                                                                          "yoki /start bosmagan)" if bad else ""))
