"""Bot buyruqlari ro'yxati (Telegram'da «/» bosilganda chiqadi) va /yordam — rolga qarab (2026-12-25).

Ko'ruvchi — umumiy ro'yxat; yuklovchi va admin — har biriga o'z ro'yxati (chat bo'yicha). Bot ishga tushganda va
foydalanuvchi roli o'zgarganda yangilanadi.
"""
from __future__ import annotations

import logging

from aiogram import Bot, Router
from aiogram.filters import Command
from aiogram.types import BotCommand, BotCommandScopeChat, BotCommandScopeDefault, Message

import config
from access import get_access

log = logging.getLogger(__name__)
router = Router()

VIEW = [("start", "Bosh menyu va Mini App"), ("yordam", "Barcha buyruqlar"),
        ("qoldiq", "Tovar qayerda qancha bor: /qoldiq ART-12"), ("shablon", "Kategoriya bo'yicha qoldiq shabloni (Excel)"),
        ("status", "Bazadagi ma'lumotlar holati"), ("attrs", "Kategoriyalar va xususiyatlar"),
        ("kurs", "Dollar kursi")]
UPLOAD = [("kutayotgan", "Spravochnikda yo'q tovarlar (Excel)"), ("spravochnik", "Umumiy tovar spravochnigi (Excel)")]
ADMIN = [("users", "Foydalanuvchilar va kirish so'rovlari"), ("xabar", "Yuklashdan keyingi xabarlarni yoqish/o'chirish"),
         ("yangi", "Yangi filial va ombor bo'limlari"), ("matritsa", "Matritsani Google Sheet'dan o'qish"),
         ("elon", "Foydalanuvchilarga e'lon yuborish")]


def _list(level: str | None) -> list[tuple[str, str]]:
    out = list(VIEW)
    if level in ("uploader", "admin"):
        out += UPLOAD
    if level == "admin":
        out += ADMIN
    return out


def _cmds(level: str | None) -> list[BotCommand]:
    return [BotCommand(command=c, description=d) for c, d in _list(level)]


async def set_for(bot: Bot, tg_id: int, level: str | None) -> None:
    """Bitta foydalanuvchining «/» ro'yxati (rol o'zgarganda chaqiriladi)."""
    try:
        if level in ("uploader", "admin"):
            await bot.set_my_commands(_cmds(level), scope=BotCommandScopeChat(chat_id=tg_id))
        else:
            await bot.delete_my_commands(scope=BotCommandScopeChat(chat_id=tg_id))
    except Exception as e:  # noqa: BLE001
        log.info("Buyruqlar ro'yxati o'rnatilmadi (%s): %s", tg_id, e)


async def setup(bot: Bot, pool) -> None:
    """Ishga tushganda: umumiy ro'yxat + yuklovchi/adminlarga o'z ro'yxati."""
    try:
        await bot.set_my_commands(_cmds("viewer"), scope=BotCommandScopeDefault())
    except Exception as e:  # noqa: BLE001
        log.warning("Buyruqlar ro'yxati o'rnatilmadi: %s", e)
        return
    rows = await pool.fetch("SELECT tg_id, role FROM users WHERE status = 'approved' AND role IN ('uploader', 'admin')")
    lv = {r["tg_id"]: r["role"] for r in rows}
    lv.update({a: "admin" for a in config.ADMIN_IDS})
    for tg, level in lv.items():
        await set_for(bot, tg, level)


@router.message(Command("yordam", "help", "buyruqlar"))
async def help_cmd(m: Message, pool) -> None:
    acc = await get_access(pool, m.from_user.id)
    if not acc.can_view:
        return
    groups = [("👁 Hamma uchun", VIEW)]
    if acc.can_upload:
        groups.append(("📥 Fayl yuklovchilar", UPLOAD))
    if acc.is_admin:
        groups.append(("🛠 Admin", ADMIN))
    out = ["📋 <b>Buyruqlar</b> — bosing yoki yozing:"]
    for title, cmds in groups:
        out += ["", f"<b>{title}</b>"] + [f"/{c} — {d}" for c, d in cmds]
    out += ["", "💡 Ro'yxat har doim xabar maydonida <b>/</b> yozganda ham chiqadi."]
    await m.answer("\n".join(out))
