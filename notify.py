"""Yuklashdan keyingi xabarlar.

  * Adminlarga (ADMIN_IDS) — HAR QANDAY muvaffaqiyatli yuklashdan keyin to'liq hisobot: kim, qayerdan
    (bot / Mini App), qaysi fayl, fayl turi va loaderning to'liq izohlari (spravochnikda yo'qlar, xatolar…).
    Savdo yuklanib, spravochnikda yo'q SKU/filiallar bo'lsa — Excel shablon ham ilova qilinadi.
  * Savdo yuklanganda barcha tasdiqlangan foydalanuvchilarga — qisqa "Savdo ma'lumoti yangilandi" xabari
    va Mini App'ni ochish tugmasi.
  * Yuklagan odamning o'ziga hisobot avvalgidek alohida boradi — unga bu xabarlar takror yuborilmaydi.
"""
from __future__ import annotations

import asyncio
import html
import logging
import re

import asyncpg
from aiogram import Bot
from aiogram.client.default import DefaultBotProperties
from aiogram.enums import ParseMode
from aiogram.types import BufferedInputFile, InlineKeyboardButton, InlineKeyboardMarkup, WebAppInfo

import config
from export_missing import has_missing, report_of
from loaders_dispatch import KIND_NAMES

log = logging.getLogger(__name__)
TG_LIMIT = 3900


def period_text(dates: list[str] | None) -> str:
    if not dates:
        return ""
    f = lambda d: f"{d[8:10]}.{d[5:7]}.{d[0:4]}"  # noqa: E731
    return f(dates[0]) if len(dates) == 1 else f"{f(dates[0])} — {f(dates[-1])}"


async def _who(pool: asyncpg.Pool, tg_id: int, fallback: str = "") -> str:
    r = await pool.fetchrow("SELECT first_name, last_name, username FROM users WHERE tg_id = $1", tg_id)
    name = " ".join(x for x in ((r["first_name"], r["last_name"]) if r else ()) if x) or fallback or "—"
    un = f" @{r['username']}" if r and r["username"] else ""
    return f"{html.escape(name)}{html.escape(un)} (ID <code>{tg_id}</code>)"


def split_text(text: str, limit: int = TG_LIMIT) -> list[str]:
    """Matnni qatorlar bo'yicha bo'laklarga bo'ladi; juda uzun qator bo'lsa — qattiq kesadi (cheksiz sikl bo'lmaydi)."""
    parts = []
    while text:
        if len(text) <= limit:
            parts.append(text)
            break
        i = text.rfind("\n", 0, limit)
        cut = text[:i] if i > 0 else text[:limit]
        parts.append(cut)
        text = text[len(cut):].lstrip("\n")
    return parts


_QO, _QC = "<blockquote expandable>", "</blockquote>"


# ochiq turadigan qatorlar: sarlavha (1-qator) + sana va qiymat qatorlari; qolgani — yig'ilgan
_KEEP_RE = re.compile(r"^(sana|sanalar|davr)\b|qiymati|tannarxda|^jami:|^📦|hisob oyi", re.I)
_TAG_RE = re.compile(r"<[^>]+>")


def _split_keep(t: str) -> tuple[list[str], list[str]]:
    lines = t.split("\n")
    head, rest = [lines[0]], []
    for ln in lines[1:]:
        (head if _KEEP_RE.search(_TAG_RE.sub("", ln).strip()) else rest).append(ln)
    while rest and not rest[0].strip():
        rest.pop(0)
    while rest and not rest[-1].strip():
        rest.pop()
    return head, rest


def fold_parts(text: str, limit: int = TG_LIMIT, prefix: str = "") -> list[str]:
    """Bot xabari: sarlavha, sana va qiymat qatorlari ko'rinadi, qolgani yig'ilgan holda — Telegram'ning
    «expandable blockquote»i (bosilsa ochiladi). Yig'iladigan qism 2 qatordan kam bo'lsa — o'zgarishsiz.
    Uzun bo'lsa bo'laklarga bo'linadi, har bo'lak o'z yig'ilgan blokida (teglar yopiq qoladi)."""
    t = (text or "").strip("\n")
    if "<blockquote" in t:
        return split_text(prefix + t, limit)
    head_l, rest_l = _split_keep(t)
    if sum(1 for x in rest_l if x.strip()) < 2:
        return split_text(prefix + t, limit)
    head, rest = prefix + "\n".join(head_l), "\n".join(rest_l)
    room = limit - len(head) - len(_QO) - len(_QC) - 2
    if room < 800:                               # sarlavhaning o'zi juda uzun — oddiy bo'lish
        return split_text(prefix + t, limit)
    chunks = split_text(rest, room)
    out = [f"{head}\n{_QO}{chunks[0]}{_QC}"]
    for c in split_text("\n".join(chunks[1:]), limit - len(_QO) - len(_QC)) if len(chunks) > 1 else []:
        out.append(f"{_QO}{c}{_QC}")
    return out


async def send_folded(bot: Bot, chat_id: int, text: str, kb=None, prefix: str = "") -> None:
    parts = fold_parts(text, prefix=prefix)
    for i, p in enumerate(parts):
        await bot.send_message(chat_id, p, reply_markup=kb if i == len(parts) - 1 else None)


async def _chunks(bot: Bot, chat_id: int, text: str, kb=None, prefix: str = "") -> None:
    await send_folded(bot, chat_id, text, kb, prefix)


async def get_setting(pool, key: str) -> str | None:
    return await pool.fetchval("SELECT value FROM app_settings WHERE key = $1", key)


async def set_setting(pool, key: str, value: str | None, by: int | None = None) -> None:
    await pool.execute("""INSERT INTO app_settings(key, value, updated_by) VALUES ($1, $2, $3)
                          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by,
                                                          updated_at = now()""", key, value, by)


async def is_muted(pool) -> bool:
    return (await get_setting(pool, "notify_muted")) == "1"


async def send_users_update(pool, bot: Bot, period: str, skip: set[int]) -> int:
    """Tasdiqlangan foydalanuvchilarga qisqa "Savdo ma'lumoti yangilandi" xabari. Yuborilganlar sonini qaytaradi."""
    users = [r["tg_id"] for r in await pool.fetch("SELECT tg_id FROM users WHERE status = 'approved'")]
    kb = (InlineKeyboardMarkup(inline_keyboard=[[InlineKeyboardButton(
        text="📊 Savdoni ochish", web_app=WebAppInfo(url=config.WEBAPP_URL))]]) if config.WEBAPP_URL else None)
    msg = f"📊 <b>Savdo ma'lumoti yangilandi</b>" + (f": {period}" if period else "")
    n = 0
    for u in users:
        if u in skip:
            continue
        try:
            await bot.send_message(u, msg, reply_markup=kb)
            n += 1
        except Exception as e:  # noqa: BLE001
            log.warning("Foydalanuvchiga (%s) xabar yuborilmadi: %s", u, e)
        await asyncio.sleep(0.05)
    return n


async def broadcast_upload(pool: asyncpg.Pool, kind: str, report_text: str, upload_id: int | None,
                           uploader_id: int, uploader_name: str = "", source: str = "bot",
                           file_name_: str | None = None, bot: Bot | None = None) -> None:
    """Xatolar yutiladi — xabar yuborilmasa ham yuklash natijasi o'zgarmaydi."""
    if not config.BOT_TOKEN:
        return
    # admin /xabar bilan o'chirgan bo'lsa — foydalanuvchilarga «yangilandi» xabari bormaydi, adminlarga to'liq
    # hisobot boradi; savdo sanalari eslab qolinadi — yoqilganda bitta umumiy xabar yuborish mumkin
    muted = False
    try:
        if await is_muted(pool):
            muted = True
            if kind == "sales" and upload_id:
                async with pool.acquire() as con:
                    rep = await report_of(con, upload_id)
                d = (rep or {}).get("dates") or []
                if d:
                    a, b = await get_setting(pool, "muted_from"), await get_setting(pool, "muted_to")
                    await set_setting(pool, "muted_from", min(filter(None, [a, d[0]])))
                    await set_setting(pool, "muted_to", max(filter(None, [b, d[-1]])))
    except Exception:  # noqa: BLE001
        log.exception("Xabar sozlamasini o'qib bo'lmadi — xabarlar odatdagidek yuboriladi")
    own = bot is None
    if own:
        bot = Bot(config.BOT_TOKEN, default=DefaultBotProperties(parse_mode=ParseMode.HTML))
    try:
        rep = None
        if kind == "sales" and upload_id:
            async with pool.acquire() as con:
                rep = await report_of(con, upload_id)
        period = period_text(rep.get("dates") if rep else None)
        who = await _who(pool, uploader_id, uploader_name)

        # --- 1. Adminlarga: qisqa xabar (natija + kim), tafsilot yig'ilgan; 15 daqiqa ichidagilar — bitta xabarda ---
        miss = len((rep or {}).get("unknown_skus") or []) if has_missing(rep) else 0
        item = make_item(kind, report_text, upload_id, file_name_, who, miss)
        short = await _who_short(pool, uploader_id, uploader_name)
        src = "Mini App" if source == "miniapp" else "bot"
        kb = None
        if miss or "spravochnikda yo'q" in item["h"]:
            from export_missing import all_pending_kb
            kb = all_pending_kb()
        admins = [a for a in config.ADMIN_IDS if a != uploader_id]
        for a in admins:
            try:
                await deliver(pool, bot, a, uploader_id, item, short, src, kb)
            except Exception as e:  # noqa: BLE001
                log.warning("Adminga (%s) xabar yuborilmadi: %s", a, e)
            await asyncio.sleep(0.05)

        # --- 2. Savdo yangilansa — hammaga qisqa xabar ---
        if kind != "sales" or muted:
            return
        await send_users_update(pool, bot, period, {uploader_id, *config.ADMIN_IDS})
    except Exception:  # noqa: BLE001
        log.exception("Yuklashdan keyingi xabarlarni yuborib bo'lmadi")
    finally:
        if own:
            await bot.session.close()


# =====================================================================
# Qisqa xabar: 1-qator — natija (tur, sana, asosiy qiymat), 2-qator — kim / qayerdan, qolgani yig'ilgan.
# Bir odamning 15 daqiqa ichidagi yuklashlari — bitta xabar (yangisi yuborilmaydi, eskisi tahrirlanadi).
import json as _json
import time as _time

GROUP_SEC = 15 * 60
GROUP_MAX = 8
_ISO = re.compile(r"(\d{4})-(\d{2})-(\d{2})")
_DMY = re.compile(r"(\d{2})\.(\d{2})\.(\d{4})")
_glock = asyncio.Lock()


def _plain(s: str) -> str:
    return html.unescape(_TAG_RE.sub("", s or "")).strip()


def _short_dates(s: str) -> str:
    ds = [(d, m) for _y, m, d in _ISO.findall(s)] or [(d, m) for d, m, _y in _DMY.findall(s)]
    if not ds:
        return ""
    (d1, m1), (d2, m2) = ds[0], ds[-1]
    if (d1, m1) == (d2, m2):
        return f"{d1}.{m1}"
    return f"{d1}–{d2}.{m2}" if m1 == m2 else f"{d1}.{m1}–{d2}.{m2}"


def _num(s: str) -> float | None:
    try:
        return float(s.replace(" ", "").replace("\u00a0", "").replace(",", "."))
    except ValueError:
        return None


def _money_mln(v: float) -> str:
    """mln qiymat → «147,6 mlrd» / «812,4 mln»."""
    t = f"{v / 1000:,.1f} mlrd" if abs(v) >= 1000 else f"{v:,.1f} mln"
    return t.replace(",", " ").replace(".", ",")


def headline(kind: str, text: str, missing: int = 0) -> tuple[str, str]:
    """Hisobot matnidan qisqa natija qatori va yuklash raqami: («✅ <b>Savdo</b> 01–23.12 · 147,6 mlrd · GM 10,6%», "511")."""
    lines = (text or "").split("\n")
    l0 = _plain(lines[0])
    no = (re.search(r"#(\d+)", l0) or [None, ""])[1]
    title = re.sub(r"\(#\d+\)", "", l0)
    title = re.sub(r"\s*\byuklandi\b", "", title).replace("✅", "").strip(" ·")
    tail = ""
    if " · " in title:                                   # «Artel jo'natmalari · 01.12–21.12»
        title, tail = title.split(" · ", 1)
    if kind == "sales":
        title = "Savdo"
    parts = [tail] if tail else []
    plain = [_plain(x) for x in lines[1:]]
    if not tail:
        d = next((x for x in plain if re.match(r"(sana|sanalar|davr|yil)\b", x, re.I)), "")
        d = _short_dates(d.split("(")[0]) or (d.split(":", 1)[1].strip() if ":" in d and len(d) < 40 else "")
        if d:
            parts.append(d)
    val = ""
    if kind == "sales":
        j = next((x for x in plain if x.lower().startswith("jami:")), "")
        a = re.search(r"([\d \u00a0]+[.,]?\d*)\s*mln", j)
        g = re.search(r"gross marja\s*([\d.,]+)%", j)
        if a and _num(a.group(1)) is not None:
            val = f"<b>{_money_mln(_num(a.group(1)))}</b>" + (f" · GM <b>{g.group(1).replace('.', ',')}%</b>" if g else "")
    elif kind in ("stock_branch", "stock_wh"):
        key = "tannarxda" if kind == "stock_branch" else "qiymati"
        ln = next((x for x in lines[1:] if _plain(x).lower().startswith(key)), "")
        b = re.search(r"<b>([^<]+)</b>", ln)
        q = next((re.search(r"jami\s*([\d \u00a0]+)\s*dona", _plain(x)) for x in lines[1:]
                  if re.search(r"jami\s*[\d \u00a0]+\s*dona", _plain(x))), None)
        val = " · ".join(filter(None, [f"<b>{b.group(1)}</b>" if b else "",
                                       f"{q.group(1).strip()} dona" if q else ""]))
    else:
        ln = next((x for x in plain if x.startswith("📦") or x.lower().startswith("jami:")), "")
        if ln:
            val = html.escape(ln.lstrip("📦 ").split(":", 1)[-1].strip() if ln.lower().startswith("jami:") else ln.lstrip("📦 "),
                              quote=False)
    if val:
        parts.append(val)
    m = missing or next((int(x) for x in re.findall(r"yo'q SKU:\s*(\d+)", "\n".join(plain))), 0)
    out = f"✅ <b>{html.escape(title.strip(), quote=False)}</b>" + (" " + " · ".join(parts) if parts else "")
    if m:
        out += f"\n⏳ <b>{m} ta SKU</b> spravochnikda yo'q"
    return out, no


def _fit(details: list[str], room: int) -> list[str]:
    """Yig'ilgan qism Telegram chegarasiga sig'sin: har biriga teng ulush, ortig'i «…» bilan kesiladi."""
    if sum(len(d) for d in details) + 2 * len(details) <= room:
        return details
    each = max(200, room // max(1, len(details)) - 4)
    out = []
    for d in details:
        if len(d) > each:
            cut = d.rfind("\n", 0, each - 30)
            d = d[:cut if cut > 0 else each - 30] + "\n… (qisqartirildi)"
        out.append(d)
    return out


def _close_tags(s: str) -> str:
    """Kesilgan joyda yopilmay qolgan <b>/<i>/<code> — yopiladi, yarim teg olib tashlanadi."""
    s = re.sub(r"<[^>]*$", "", s)
    s = re.sub(r"&[#\w]*$", "", s)
    for t in ("b", "i", "code", "u", "s"):
        n = len(re.findall(fr"<{t}>", s)) - len(re.findall(fr"</{t}>", s))
        s += f"</{t}>" * max(0, n)
    return s


def render_group(items: list[dict], who: str | None, src: str) -> str:
    heads = [i["h"] for i in items]
    if len(items) == 1:
        top = heads[0] + (f"\n<i>👤 {who} · {src} · #{items[0]['no']}</i>" if who else f"\n<i>{src} · #{items[0]['no']}</i>")
    else:
        top = (f"🔔 <b>{who}</b> — {len(items)} ta fayl · {src}\n" if who else f"📥 <b>{len(items)} ta fayl yuklandi</b> · {src}\n") \
            + "\n".join(heads)
    room = TG_LIMIT - len(top) - len(_QO) - len(_QC) - 10
    dets = [_close_tags(d) for d in _fit([i["d"] for i in items], room)]
    body = "\n\n".join(dets)
    if len(body) > room:
        body = _close_tags(body[:room])
    return f"{top}\n{_QO}{body}{_QC}"


def make_item(kind: str, text: str, upload_id, file_name_: str | None, who_full: str | None, missing: int = 0) -> dict:
    h, no = headline(kind, text, missing)
    rest = "\n".join((text or "").split("\n")[1:]).strip("\n")
    rest = re.sub(r"</?blockquote[^>]*>", "", rest)          # ichma-ich blockquote bo'lmaydi
    det = "\n".join(filter(None, [f"<b>#{no or upload_id} · {html.escape(KIND_NAMES.get(kind, kind), quote=False)}</b>",
                                   f"📄 {html.escape(file_name_, quote=False)}" if file_name_ else "",
                                   f"👤 {who_full}" if who_full else "", rest]))
    return {"h": h, "d": det, "no": no or str(upload_id or "")}


async def deliver(pool, bot: Bot, chat_id: int, uploader_id: int, item: dict, who: str | None, src: str,
                  kb=None, group: bool = True) -> None:
    """Qisqa xabar; shu odamning 15 daqiqa ichidagi oldingi xabari bo'lsa — o'sha tahrirlanadi."""
    key = f"ngrp:{chat_id}:{uploader_id}"
    async with _glock:
        st = None
        if group:
            try:
                raw = await get_setting(pool, key)
                st = _json.loads(raw) if raw else None
            except Exception:  # noqa: BLE001
                st = None
            if st and (_time.time() - st.get("ts", 0) > GROUP_SEC or len(st.get("items", [])) >= GROUP_MAX):
                st = None
        if st:
            items = st["items"] + [item]
            try:
                await bot.edit_message_text(render_group(items, who, src), chat_id=chat_id, message_id=st["mid"],
                                            reply_markup=kb)
                await set_setting(pool, key, _json.dumps({"mid": st["mid"], "ts": _time.time(), "items": items},
                                                         ensure_ascii=False))
                return
            except Exception as e:  # noqa: BLE001  (xabar o'chirilgan / juda eski) — yangisi yuboriladi
                log.info("Guruh xabarini tahrirlab bo'lmadi (%s) — yangi xabar", e)
        msg = await bot.send_message(chat_id, render_group([item], who, src), reply_markup=kb)
        if group:
            await set_setting(pool, key, _json.dumps({"mid": msg.message_id, "ts": _time.time(), "items": [item]},
                                                     ensure_ascii=False))


async def _who_short(pool: asyncpg.Pool, tg_id: int, fallback: str = "") -> str:
    r = await pool.fetchrow("SELECT first_name, last_name FROM users WHERE tg_id = $1", tg_id)
    name = (r and (r["first_name"] or r["last_name"])) or (fallback or "").split(" ")[0] or "—"
    return html.escape(name, quote=False)
