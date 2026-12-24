"""Yangi filial va noma'lum ombor bo'limi — bot tugmalar bilan so'raydi (faqat admin).

* Savdo yoki qoldiq faylida spravochnikda yo'q filial chiqsa → «🆕 Yangi filial» xabari:
  ombor → klaster → hudud (hudud faylda bo'lsa va bazada bor bo'lsa — so'ralmaydi). Saqlangach
  kutayotgan savdo va qoldiq avtomatik ulanadi.
* Ombor qoldig'ida tanilmagan bo'lim (masalan «Termiz Logist ombor») → qaysi omborga ekanini so'raydi va
  nomning birinchi so'zini eslab qoladi (keyingi fayllarda Logist/Artel/citystar — hammasi o'zi taniladi).
* Yangi ombor yoki klaster — filial spravochnigi orqali (Омбор / Кластер ustunlari) qo'shiladi.

/yangi — ochiq so'rovlarni qayta ko'rsatadi.
"""
from __future__ import annotations

import difflib
import html
import logging
import re

import asyncpg
from aiogram import Bot, F, Router
from aiogram.client.default import DefaultBotProperties
from aiogram.enums import ParseMode
from aiogram.exceptions import TelegramBadRequest
from aiogram.filters import Command
from aiogram.types import CallbackQuery, InlineKeyboardButton as Btn, InlineKeyboardMarkup, Message, WebAppInfo

import config
from access import get_access
from fact import ensure_fact
from loaders_common import name_key
from matrix_sync import rebind_branches, unbound_branches
from pending import format_resolved, resolve_pending, resolve_stock

log = logging.getLogger(__name__)


async def safe_edit(c: CallbackQuery, text: str, reply_markup=None) -> None:
    """edit_text: «message is not modified» kabi Telegram xatolarida yiqilmaydi."""
    try:
        await c.message.edit_text(text, reply_markup=reply_markup)
    except TelegramBadRequest as e:
        if "not modified" not in str(e):
            log.warning("Xabarni tahrirlab bo'lmadi: %s", e)
router = Router()
esc = lambda s: html.escape(str(s or ""), quote=False)  # noqa: E731


def _n(v: float, d: int = 0) -> str:
    return f"{v:,.{d}f}".replace(",", " ").replace(".", ",")


def _kb(rows: list[list[Btn]]) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(inline_keyboard=rows)


def _grid(btns: list[Btn], n: int) -> list[list[Btn]]:
    return [btns[i:i + n] for i in range(0, len(btns), n)]


# ---------------------------------------------------------------------------
# So'rovlarni kutayotgan jadvallardan yig'ish
async def sync_requests(con: asyncpg.Connection) -> None:
    await con.execute(
        """WITH u AS (
               SELECT branch_key k, max(branch_name) n, NULL::text reg FROM sales_pending GROUP BY 1
               UNION ALL SELECT branch_key, max(branch_name), NULL FROM company_pending GROUP BY 1
               UNION ALL SELECT loc_key, max(loc_name), max(region) FROM stock_pending WHERE kind = 'b' GROUP BY 1)
           INSERT INTO branch_requests (name_key, name, region_hint)
           SELECT k, max(n), max(reg) FROM u
           WHERE k IS NOT NULL AND NOT EXISTS (SELECT 1 FROM branches b WHERE b.name_key = u.k)
           GROUP BY k
           ON CONFLICT (name_key) DO UPDATE
           SET region_hint = COALESCE(branch_requests.region_hint, EXCLUDED.region_hint)""")
    # matritsadagi bog'lanmagan filiallar (avval yangi qo'shilgan filiallar bo'yicha qayta ulanadi)
    try:
        await rebind_branches(con)
        ub = await unbound_branches(con)
        if ub:
            await con.executemany(
                """INSERT INTO branch_requests (name_key, name, region_hint, cluster_hint, src)
                   VALUES ($1, $2, $3, $4, 'mx')
                   ON CONFLICT (name_key) DO UPDATE
                   SET region_hint = COALESCE(branch_requests.region_hint, EXCLUDED.region_hint),
                       cluster_hint = COALESCE(branch_requests.cluster_hint, EXCLUDED.cluster_hint),
                       src = COALESCE(branch_requests.src, 'mx'),
                       notified_at = CASE WHEN branch_requests.done_at IS NULL THEN branch_requests.notified_at END,
                       done_at = NULL""",
                [(k, x["name"], x["region"], x["cluster"]) for k, x in ub.items()])
    except Exception:  # noqa: BLE001
        log.exception("Matritsa filial so'rovlari yig'ilmadi")
    await con.execute("UPDATE branch_requests r SET done_at = now() WHERE done_at IS NULL "
                      "AND (EXISTS (SELECT 1 FROM branches b WHERE b.name_key = r.name_key) "
                      "OR EXISTS (SELECT 1 FROM branch_aliases a WHERE a.alias_key = r.name_key))")
    await con.execute(
        """INSERT INTO warehouse_requests (alias_key, sample_name)
           SELECT loc_key, max(loc_name) FROM (
               SELECT loc_key, loc_name FROM stock_pending WHERE kind = 'w'
               UNION ALL SELECT loc_key, loc_name FROM receipt_pending WHERE product_id IS NOT NULL) sp
           WHERE NOT EXISTS (SELECT 1 FROM warehouse_aliases a WHERE a.alias_key = sp.loc_key)
           GROUP BY loc_key
           ON CONFLICT (alias_key) DO NOTHING""")
    await con.execute("UPDATE warehouse_requests r SET done_at = now() WHERE done_at IS NULL "
                      "AND EXISTS (SELECT 1 FROM warehouse_aliases a WHERE a.alias_key = r.alias_key)")


async def _branch_stats(con, key: str) -> str:
    r = await con.fetchrow(
        """SELECT (SELECT count(*) FROM sales_pending WHERE branch_key = $1) s_rows,
                  (SELECT coalesce(sum(amount), 0) FROM sales_pending WHERE branch_key = $1) s_amt,
                  (SELECT coalesce(sum(amount), 0) FROM company_pending WHERE branch_key = $1) c_amt,
                  (SELECT count(*) FROM stock_pending WHERE kind = 'b' AND loc_key = $1) q_rows,
                  (SELECT coalesce(sum(qty), 0) FROM stock_pending WHERE kind = 'b' AND loc_key = $1) q_qty""", key)
    parts = []
    if r["s_rows"]:
        parts.append(f"savdo {r['s_rows']} qator · {_n(float(r['s_amt']) / 1e6, 1)} mln")
    elif r["c_amt"]:
        parts.append(f"set jamida {_n(float(r['c_amt']) / 1e6, 1)} mln")
    if r["q_rows"]:
        parts.append(f"qoldiq {r['q_rows']} qator · {_n(float(r['q_qty']))} dona")
    return "; ".join(parts) or "—"


def _similar(key: str, brs, n: int = 2) -> list[tuple[int, str, float]]:
    sq = lambda v: re.sub(r"[\W_]+", "", v or "")  # noqa: E731 — tire/bo'shliq farqi hisobga olinmaydi
    k = sq(key)
    sc = [(difflib.SequenceMatcher(None, k, sq(b["name_key"])).ratio(), b["id"], b["name"]) for b in brs]
    sc.sort(reverse=True)
    return [(i, nm, r) for r, i, nm in sc[:n] if r >= 0.75]


async def _mx_intro(con, req, mx: dict, stats: str) -> tuple[str, InlineKeyboardMarkup]:
    rid = req["id"]
    det = [f"<b>{mx['skus']} SKU</b>"] + [f"{lb}: {esc(v)}" for lb, v in
                                          (("Hudud", mx["region"]), ("Klaster", mx["cluster"]), ("Format", mx["format"])) if v]
    text = (f"🆕 <b>Matritsadagi filial botda yo'q:</b> «{esc(req['name'])}»\n"
            f"Matritsada: {' · '.join(det)}")
    rows = []
    link = stats == "—"          # savdo/qoldiq faylida ham kutayotgan bo'lsa — faqat yangi filial
    if not link:
        text += f"\nSavdo/qoldiqda ham kutmoqda: {stats}"
    else:
        sim = _similar(req["name_key"], await con.fetch("SELECT id, name, name_key FROM branches"))
        if sim:
            text += "\n\n<i>Ehtimol, botdagi filial nomi biroz boshqacha yozilgan:</i>\n" + "\n".join(
                f"{i}) {esc(nm)} · {round(r * 100)}% o'xshash" for i, (_, nm, r) in enumerate(sim, 1))
            rows += [[Btn(text=f"🔗 {i}) {nm[:40]}", callback_data=f"nb:l:{rid}:{bid}")]
                     for i, (bid, nm, _) in enumerate(sim, 1)]
        text += "\n\nMavjud filialga bog'laysizmi yoki yangi filial sifatida qo'shasizmi?"
    rows.append(([Btn(text="🔗 Boshqa filial…", callback_data=f"nb:o:{rid}")] if link else [])
                + [Btn(text="📝 Yangi filial", callback_data=f"nb:s:{rid}")])
    rows.append([Btn(text="Keyinroq", callback_data=f"nb:x:{rid}")])
    return text, _kb(rows)


async def _branch_intro(con, req) -> tuple[str, InlineKeyboardMarkup]:
    stats = await _branch_stats(con, req["name_key"])
    mx = (await unbound_branches(con)).get(req["name_key"])
    if mx:
        return await _mx_intro(con, req, mx, stats)
    hint = f"\nFayldagi hudud: {esc(req['region_hint'])}" if req["region_hint"] else ""
    text = (f"🆕 <b>Yangi filial:</b> «{esc(req['name'])}»\n"
            f"Spravochnikda yo'q — kutmoqda: {stats}{hint}\n\n"
            "Ombor, klaster va hududni tanlang — shundan keyin ma'lumoti avtomatik ulanadi.")
    return text, _kb([[Btn(text="📝 Hozir to'ldirish", callback_data=f"nb:s:{req['id']}"),
                       Btn(text="Keyinroq", callback_data=f"nb:x:{req['id']}")]])


async def _wh_intro(con, req) -> tuple[str, InlineKeyboardMarkup]:
    r = await con.fetchrow("SELECT count(*) n, coalesce(sum(qty), 0) q FROM stock_pending WHERE kind = 'w' AND loc_key = $1",
                           req["alias_key"])
    whs = await con.fetch("SELECT id, name FROM warehouses ORDER BY name")
    text = (f"❓ <b>Noma'lum ombor bo'limi:</b> «{esc(req['sample_name'])}»\n"
            f"Kutmoqda: {r['n']} qator · {_n(float(r['q']))} dona\n\n"
            + f"Qaysi omborga qo'shilsin? (nomi «{esc(req['alias_key'])}…» bilan boshlanadigan barcha bo'limlar shu omborga)")
    btns = [Btn(text=w["name"], callback_data=f"wa:{req['id']}:{w['id']}") for w in whs]
    rows = _grid(btns, 2) + [[Btn(text="➕ Yangi ombor", callback_data=f"wa:{req['id']}:new")]]
    return text, _kb(rows)


async def prompt_new(pool: asyncpg.Pool, bot: Bot | None = None, only_new: bool = True,
                     chat_ids: list[int] | None = None, mx_only: bool = False) -> int:
    """Ochiq so'rovlarni adminlarga yuboradi (only_new — faqat hali yuborilmaganlarini). Xatolar yutiladi."""
    if not config.BOT_TOKEN:
        return 0
    own = bot is None
    sent = 0
    try:
        async with pool.acquire() as con:
            await sync_requests(con)
            cond = "done_at IS NULL" + (" AND notified_at IS NULL" if only_new else "")
            breqs = await con.fetch(f"SELECT * FROM branch_requests WHERE {cond} ORDER BY id LIMIT 20")
            if mx_only:
                breqs = [r for r in breqs if r["src"] == "mx"]
            wreqs = [] if mx_only else await con.fetch(
                f"SELECT * FROM warehouse_requests WHERE {cond} ORDER BY id LIMIT 20")
            msgs = [await _wh_intro(con, r) for r in wreqs] + [await _branch_intro(con, r) for r in breqs]
            if not msgs:
                return 0
            if own:
                bot = Bot(config.BOT_TOKEN, default=DefaultBotProperties(parse_mode=ParseMode.HTML))
            for cid in (chat_ids or sorted(config.ADMIN_IDS)):
                for text, kb in msgs:
                    try:
                        await bot.send_message(cid, text, reply_markup=kb)
                        sent += 1
                    except Exception as e:  # noqa: BLE001
                        log.warning("So'rov (%s) ga yuborilmadi: %s", cid, e)
            if breqs:
                await con.execute("UPDATE branch_requests SET notified_at = now() WHERE id = ANY($1::int[])",
                                  [r["id"] for r in breqs])
            if wreqs:
                await con.execute("UPDATE warehouse_requests SET notified_at = now() WHERE id = ANY($1::int[])",
                                  [r["id"] for r in wreqs])
    except Exception:  # noqa: BLE001
        log.exception("Yangi filial/ombor so'rovlarini yuborib bo'lmadi")
    finally:
        if own and bot is not None:
            await bot.session.close()
    return sent


@router.message(Command("yangi"))
async def yangi_cmd(m: Message, pool: asyncpg.Pool, bot: Bot) -> None:
    if not (await get_access(pool, m.from_user.id)).is_admin:
        await m.answer("⛔ Faqat admin uchun.")
        return
    n = await prompt_new(pool, bot, only_new=False, chat_ids=[m.from_user.id])
    if not n:
        await m.answer("✅ To'ldirilmagan yangi filial yoki ombor bo'limi yo'q.")


# ---------------------------------------------------------------------------
# Yangi filial: nb:s|x|w|c|r|ra|rn
async def _req(con, rid: int):
    return await con.fetchrow("SELECT * FROM branch_requests WHERE id = $1", rid)


async def _step_wh(con, req) -> tuple[str, InlineKeyboardMarkup]:
    whs = await con.fetch("SELECT id, name FROM warehouses ORDER BY name")
    btns = [Btn(text=("✓ " if w["id"] == req["warehouse_id"] else "") + w["name"],
                callback_data=f"nb:w:{req['id']}:{w['id']}") for w in whs]
    return (f"<b>{esc(req['name'])} · 1/3</b>\nQaysi <b>ombordan</b> tovar oladi?",
            _kb(_grid(btns, 2)))


async def _step_cl(con, req) -> tuple[str, InlineKeyboardMarkup]:
    cls = await con.fetch("SELECT id, name FROM clusters ORDER BY name")
    hk = name_key(req["cluster_hint"]) if req["cluster_hint"] else None
    btns = [Btn(text=("✓ " if hk and name_key(c["name"]) == hk else "") + c["name"],
                callback_data=f"nb:c:{req['id']}:{c['id']}") for c in cls]
    return (f"<b>{esc(req['name'])} · 2/3</b>\nQaysi <b>klaster</b>?",
            _kb(_grid(btns, 3) + [[Btn(text="‹ Orqaga", callback_data=f"nb:s:{req['id']}")]]))


async def _step_rg(con, req, all_: bool = False) -> tuple[str, InlineKeyboardMarkup]:
    rows = await con.fetch(
        """SELECT r.id, r.name, count(b.id) FILTER (WHERE b.warehouse_id = $1) n
           FROM regions r LEFT JOIN branches b ON b.region_id = r.id GROUP BY r.id ORDER BY n DESC, r.name""",
        req["warehouse_id"])
    near = [r for r in rows if r["n"]]
    shown = rows if all_ or not near else near[:8]
    btns = [Btn(text=r["name"], callback_data=f"nb:r:{req['id']}:{r['id']}") for r in shown]
    kb = _grid(btns, 2)
    if len(shown) < len(rows):
        kb.append([Btn(text="Boshqa hudud ▾", callback_data=f"nb:ra:{req['id']}")])
    hint = req["region_hint"]
    if hint and not any(name_key(r["name"]) == name_key(hint) for r in rows):
        kb.append([Btn(text=f"➕ «{hint[:30]}» — yangi hudud", callback_data=f"nb:rn:{req['id']}")])
    kb.append([Btn(text="‹ Orqaga", callback_data=f"nb:w:{req['id']}:{req['warehouse_id']}")])
    wh = await con.fetchval("SELECT name FROM warehouses WHERE id = $1", req["warehouse_id"])
    note = f"\n<i>{esc(wh)} hududlari birinchi</i>" if near and not all_ else ""
    src = "Faylda hudud yo'q" if not hint else f"Fayldagi «{esc(hint)}» bazada yo'q"
    return f"<b>{esc(req['name'])} · 3/3</b>\n{src} — qaysi <b>hudud</b>?{note}", _kb(kb)


async def _finish(pool, con, req, by: int) -> str:
    async with con.transaction():
        await con.execute(
            """INSERT INTO branches (name, name_key, region_id, cluster_id, warehouse_id)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (name_key) DO UPDATE SET region_id = EXCLUDED.region_id, cluster_id = EXCLUDED.cluster_id,
                 warehouse_id = EXCLUDED.warehouse_id, updated_at = now()""",
            req["name"], req["name_key"], req["region_id"], req["cluster_id"], req["warehouse_id"])
        res = await resolve_pending(con)
        await con.execute("UPDATE branch_requests SET done_at = now(), done_by = $2 WHERE id = $1", req["id"], by)
    try:
        await ensure_fact(pool)
    except Exception:  # noqa: BLE001
        log.exception("sales_fact qayta qurilmadi — API keyingi so'rovda quradi")
    mx = await _mx_rebind_line(con)
    r = await con.fetchrow(
        """SELECT rg.name rg, cl.name cl, w.name wh FROM regions rg, clusters cl, warehouses w
           WHERE rg.id = $1 AND cl.id = $2 AND w.id = $3""", req["region_id"], req["cluster_id"], req["warehouse_id"])
    return (f"✅ <b>Saqlandi:</b> {esc(req['name'])}\n{esc(r['rg'])} · {esc(r['cl'])} · {esc(r['wh'])}"
            + (format_resolved(res) or ("" if mx else "\nKutayotgan ma'lumot yo'q edi.")) + mx)


async def _mx_rebind_line(con) -> str:
    try:
        n = await rebind_branches(con)
    except Exception:  # noqa: BLE001
        log.exception("Matritsa qayta bog'lanmadi — 06:00 da bog'lanadi")
        return ""
    if not n:
        return ""
    left = len(await unbound_branches(con))
    return f"\nMatritsa qayta bog'landi: {n} qator · endi bog'lanmagan filial: <b>{left}</b>"


def _app_kb() -> InlineKeyboardMarkup | None:
    if not config.WEBAPP_URL:
        return None
    return _kb([[Btn(text="📱 Mini App'da ochish", web_app=WebAppInfo(url=config.WEBAPP_URL))]])


async def _link(con, req, bid: int, by: int) -> str:
    async with con.transaction():
        await con.execute("""INSERT INTO branch_aliases (alias_key, branch_id, created_by) VALUES ($1, $2, $3)
                             ON CONFLICT (alias_key) DO UPDATE SET branch_id = EXCLUDED.branch_id,
                               created_by = EXCLUDED.created_by, created_at = now()""",
                          req["name_key"], bid, by)
        await con.execute("UPDATE branch_requests SET done_at = now(), done_by = $2 WHERE id = $1", req["id"], by)
    bname = await con.fetchval("SELECT name FROM branches WHERE id = $1", bid)
    return (f"✅ <b>Bog'landi:</b> «{esc(req['name'])}» → <b>{esc(bname)}</b>" + await _mx_rebind_line(con)
            + "\n<i>Keyingi sinxronlarda ham shu nom avtomatik shu filialga ulanadi.</i>")


async def _step_other(con, req, rg: int | None = None, regions: bool = False) -> tuple[str, InlineKeyboardMarkup]:
    rid = req["id"]
    rgs = await con.fetch("SELECT r.id, r.name, count(b.id) n FROM regions r JOIN branches b ON b.region_id = r.id "
                          "GROUP BY r.id ORDER BY r.name")
    if rg is None and not regions and req["region_hint"]:
        hk = name_key(req["region_hint"])
        rg = next((r["id"] for r in rgs if name_key(r["name"]) == hk), None)
    if rg is None:
        btns = [Btn(text=f"{r['name']} ({r['n']})", callback_data=f"nb:og:{rid}:{r['id']}") for r in rgs]
        return (f"<b>{esc(req['name'])}</b>\nQaysi <b>hudud</b> filialiga bog'lansin?",
                _kb(_grid(btns, 2) + [[Btn(text="‹ Orqaga", callback_data=f"nb:i:{rid}")]]))
    brs = await con.fetch("SELECT id, name FROM branches WHERE region_id = $1 ORDER BY name LIMIT 90", rg)
    rname = next((r["name"] for r in rgs if r["id"] == rg), "")
    btns = [Btn(text=b["name"][:32], callback_data=f"nb:l:{rid}:{b['id']}") for b in brs]
    return (f"<b>{esc(req['name'])}</b>\nQaysi filialga bog'lansin? <i>{esc(rname)} filiallari:</i>",
            _kb(_grid(btns, 2) + [[Btn(text="Boshqa hudud ▾", callback_data=f"nb:or:{rid}")],
                                  [Btn(text="‹ Orqaga", callback_data=f"nb:i:{rid}")]]))


@router.callback_query(F.data.startswith("nb:"))
async def nb_cb(c: CallbackQuery, pool: asyncpg.Pool) -> None:
    if not (await get_access(pool, c.from_user.id)).is_admin:
        await c.answer("Faqat admin uchun", show_alert=True)
        return
    p = c.data.split(":")
    act, rid = p[1], int(p[2])
    async with pool.acquire() as con:
        req = await _req(con, rid)
        if req is None:
            await c.answer("So'rov topilmadi", show_alert=True)
            return
        if req["done_at"] or await con.fetchval(
                "SELECT 1 FROM branches WHERE name_key = $1 UNION ALL SELECT 1 FROM branch_aliases WHERE alias_key = $1",
                req["name_key"]):
            await c.answer("Bu filial allaqachon saqlangan", show_alert=True)
            try:
                await c.message.edit_reply_markup(reply_markup=None)
            except Exception:  # noqa: BLE001
                pass
            return
        if act == "x":
            await c.message.edit_reply_markup(reply_markup=None)
            await c.answer("Keyinroq — /yangi buyrug'i bilan qaytasiz")
            return
        if act == "l":
            text = await _link(con, req, int(p[3]), c.from_user.id)
            await safe_edit(c, text, reply_markup=_app_kb())
            await c.answer("Bog'landi")
            return
        if act == "i":
            text, kb = await _branch_intro(con, req)
        elif act == "o":
            text, kb = await _step_other(con, req)
        elif act == "or":
            text, kb = await _step_other(con, req, regions=True)
        elif act == "og":
            text, kb = await _step_other(con, req, rg=int(p[3]))
        elif act == "s":
            text, kb = await _step_wh(con, req)
        elif act == "w":
            await con.execute("UPDATE branch_requests SET warehouse_id = $2 WHERE id = $1", rid, int(p[3]))
            text, kb = await _step_cl(con, await _req(con, rid))
        elif act in ("c", "ra", "rn", "r"):
            if act == "c":
                await con.execute("UPDATE branch_requests SET cluster_id = $2 WHERE id = $1", rid, int(p[3]))
                req = await _req(con, rid)
                if req["region_hint"]:   # fayldagi hudud bazada bo'lsa — so'ralmaydi
                    hk = name_key(req["region_hint"])
                    rg = next((r["id"] for r in await con.fetch("SELECT id, name FROM regions")
                               if name_key(r["name"]) == hk), None)
                    if rg:
                        await con.execute("UPDATE branch_requests SET region_id = $2 WHERE id = $1", rid, rg)
                        text = await _finish(pool, con, await _req(con, rid), c.from_user.id)
                        await safe_edit(c, text, reply_markup=_app_kb())
                        await c.answer("Saqlandi")
                        return
                text, kb = await _step_rg(con, req)
            elif act == "ra":
                text, kb = await _step_rg(con, req, all_=True)
            else:
                if act == "rn":
                    rg = await con.fetchval(
                        "INSERT INTO regions(name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name "
                        "RETURNING id", req["region_hint"])
                else:
                    rg = int(p[3])
                await con.execute("UPDATE branch_requests SET region_id = $2 WHERE id = $1", rid, rg)
                req = await _req(con, rid)
                if not (req["warehouse_id"] and req["cluster_id"]):
                    text, kb = await _step_wh(con, req)
                else:
                    text = await _finish(pool, con, req, c.from_user.id)
                    await safe_edit(c, text, reply_markup=_app_kb())
                    await c.answer("Saqlandi")
                    return
        else:
            await c.answer()
            return
    await safe_edit(c, text, reply_markup=kb)
    await c.answer()


# ---------------------------------------------------------------------------
# Ombor bo'limi: wa:<id>:<warehouse_id|new>
@router.callback_query(F.data.startswith("wa:"))
async def wa_cb(c: CallbackQuery, pool: asyncpg.Pool) -> None:
    if not (await get_access(pool, c.from_user.id)).is_admin:
        await c.answer("Faqat admin uchun", show_alert=True)
        return
    _, rid, wid = c.data.split(":")
    async with pool.acquire() as con:
        req = await con.fetchrow("SELECT * FROM warehouse_requests WHERE id = $1", int(rid))
        if req is None:
            await c.answer("So'rov topilmadi", show_alert=True)
            return
        if req["done_at"]:
            await c.answer("Allaqachon tanlangan", show_alert=True)
            return
        if wid == "new":
            await c.answer("Yangi omborni filial spravochnigidagi «Омбор» ustuniga yozib yuklang — "
                           "keyin /yangi bosib shu bo'limni tanlaysiz.", show_alert=True)
            return
        async with con.transaction():
            await con.execute("INSERT INTO warehouse_aliases (alias_key, warehouse_id, created_by) VALUES ($1, $2, $3) "
                              "ON CONFLICT (alias_key) DO UPDATE SET warehouse_id = EXCLUDED.warehouse_id",
                              req["alias_key"], int(wid), c.from_user.id)
            st = await resolve_stock(con)
            await con.execute("UPDATE warehouse_requests SET done_at = now(), done_by = $2 WHERE id = $1",
                              req["id"], c.from_user.id)
        wname = await con.fetchval("SELECT name FROM warehouses WHERE id = $1", int(wid))
    await safe_edit(c, 
        f"✅ «{esc(req['sample_name'])}» → <b>{esc(wname)}</b>. Keyingi fayllarda o'zi taniydi."
        + (f"\n📦 Kutayotgan qoldiq ulandi: {st['stock_rows']} qator · {_n(st['stock_qty'])} dona"
           if st["stock_rows"] else "")
        + (f"\n📥 Kutayotgan kirim ulandi: {st['rec_rows']} qator · {_n(st['rec_qty'])} dona"
           if st.get("rec_rows") else ""))
    await c.answer("Saqlandi")


# ---------------------------------------------------------------------------
# /qoldiq <model yoki ID> — tovar qayerda qancha bor
async def sku_card(pool: asyncpg.Pool, pid: int) -> str:
    async with pool.acquire() as con:
        p = await con.fetchrow("SELECT p.product_id, p.name, p.brand, c.name cat FROM products p "
                               "JOIN categories c ON c.id = p.category_id WHERE p.product_id = $1", pid)
        if p is None:
            return "Tovar topilmadi."
        db = await con.fetchval("SELECT max(snap_date) FROM stock_branch")
        dw = await con.fetchval("SELECT max(snap_date) FROM stock_wh")
        last = await con.fetchval("SELECT max(sale_date) FROM sales_fact")
        snap = db or dw
        end = min(snap, last) if snap and last else (last or snap)
        br = await con.fetch(
            """WITH st AS (SELECT branch_id, qty FROM stock_branch WHERE snap_date = $2 AND product_id = $1),
                    sl AS (SELECT branch_id, sum(qty) q, sum(qty) FILTER (WHERE sale_date > $3::date - 7) q7
                           FROM sales_fact WHERE product_id = $1
                           AND sale_date BETWEEN $3::date - 29 AND $3 GROUP BY 1),
                    cov AS (SELECT DISTINCT branch_id FROM stock_branch WHERE snap_date = $2)
               SELECT b.name, COALESCE(st.qty, 0)::float8 sq, COALESCE(sl.q, 0)::float8 q, COALESCE(sl.q7, 0)::float8 q7,
                      (b.id IN (SELECT branch_id FROM cov)) cov
               FROM branches b LEFT JOIN st ON st.branch_id = b.id LEFT JOIN sl ON sl.branch_id = b.id
               WHERE st.qty IS NOT NULL OR sl.q IS NOT NULL""", pid, db, end) if end else []
        wh = await con.fetch("SELECT w.name, sum(s.qty)::float8 q FROM stock_wh s JOIN warehouses w ON w.id = s.warehouse_id "
                             "WHERE s.snap_date = $2 AND s.product_id = $1 AND s.qty > 0 GROUP BY 1 ORDER BY 2 DESC",
                             pid, dw) if dw else []
    bq = sum(r["sq"] for r in br)
    q30 = sum(r["q"] for r in br)                       # hammasi (pastdagi izoh uchun)
    qc = sum(r["q"] for r in br if r["cov"])            # kunga yetadi — faqat qoldiq fayliga kirgan filiallar
    q7c = sum(r["q7"] for r in br if r["cov"])
    nb = sum(1 for r in br if r["sq"] > 0)
    wq = sum(r["q"] for r in wh)
    from api_stock import _days_eff
    dd = _days_eff(bq, qc, q7c)
    days = f" · {_n(dd)} kunga" if dd is not None else ""
    out = [f"<b>{esc(p['name'])}</b>", f"{esc(p['cat'])} · {esc(p['brand'])} · ID <code>{p['product_id']}</code>"]
    if db:
        out.append(f"Filiallarda: <b>{_n(bq)}</b> dona · {nb} filial{days}")
    if dw:
        out.append(f"Omborlarda: <b>{_n(wq)}</b>" + (" (" + ", ".join(f"{esc(r['name'].replace(' омбори', ''))} {_n(r['q'])}"
                                                                       for r in wh[:5]) + ")" if wh else ""))
    gone = [r["name"] for r in sorted(br, key=lambda r: -r["q"]) if r["cov"] and r["sq"] <= 0 and r["q"] > 0]
    if gone:
        out.append("Tugagan: " + ", ".join(esc(x.replace(" filiali", "")) for x in gone[:5])
                   + (f" … +{len(gone) - 5}" if len(gone) > 5 else ""))
    most = sorted((r for r in br if r["sq"] > 0), key=lambda r: -r["sq"])[:4]
    if most:
        out.append("Eng ko'p: " + ", ".join(f"{esc(r['name'].replace(' filiali', ''))} — {_n(r['sq'])}" for r in most))
    if not db and not dw:
        out.append("Qoldiq hali yuklanmagan.")
    st = []
    if db:
        st.append(f"filial {db.strftime('%d.%m')}")
    if dw:
        st.append(f"ombor {dw.strftime('%d.%m')}")
    out.append(f"<i>{' · '.join(st)} holati · savdo 30 kun: {_n(q30)} dona · {_n(q30 / 30, 1)} dona/kun</i>")
    return "\n".join(out)


@router.message(Command("qoldiq"))
async def qoldiq_cmd(m: Message, pool: asyncpg.Pool) -> None:
    if not (await get_access(pool, m.from_user.id)).can_view:
        return
    q = (m.text or "").split(maxsplit=1)[1:] or [""]
    q = q[0].strip()
    if not q:
        await m.answer("Masalan: <code>/qoldiq ART-12</code>, <code>/qoldiq inverter 12</code> yoki <code>/qoldiq 457268</code> (Tovar ID)")
        return
    if q.isdigit():
        rows = await pool.fetch("SELECT product_id, name FROM products WHERE product_id = $1", int(q))
    else:
        words = [w for w in q.split() if w][:6]
        rows = await pool.fetch(
            """SELECT p.product_id, p.name FROM products p
               LEFT JOIN (SELECT product_id, sum(qty) q FROM sales_fact
                          WHERE sale_date > (SELECT max(sale_date) FROM sales_fact) - 30 GROUP BY 1) s USING (product_id)
               WHERE p.name ILIKE ALL ($1::text[])
               ORDER BY s.q DESC NULLS LAST, p.name LIMIT 9""", [f"%{w}%" for w in words])
    if not rows:
        await m.answer(f"«{esc(q)}» bo'yicha tovar topilmadi.")
        return
    if len(rows) == 1:
        await m.answer(await sku_card(pool, rows[0]["product_id"]))
        return
    kb = _kb([[Btn(text=r["name"][:60], callback_data=f"qs:{r['product_id']}")] for r in rows[:8]])
    more = " (birinchi 8 tasi — aniqroq yozing)" if len(rows) > 8 else ""
    await m.answer(f"{len(rows) if len(rows) <= 8 else '8+'} ta topildi{more} — tanlang:", reply_markup=kb)


@router.callback_query(F.data.startswith("qs:"))
async def qoldiq_pick(c: CallbackQuery, pool: asyncpg.Pool) -> None:
    if not (await get_access(pool, c.from_user.id)).can_view:
        await c.answer("Ruxsat yo'q", show_alert=True)
        return
    await c.message.answer(await sku_card(pool, int(c.data.split(":")[1])))
    await c.answer()


@router.callback_query(F.data == "stk:xl")
async def stock_excel_cb(c: CallbackQuery, pool: asyncpg.Pool, bot: Bot) -> None:
    if not (await get_access(pool, c.from_user.id)).can_view:
        await c.answer("Ruxsat yo'q", show_alert=True)
        return
    await c.answer("Tayyorlanmoqda…")
    from stock_notify import send_excel
    try:
        if not await send_excel(pool, bot, c.from_user.id):
            await c.message.answer("Qoldiq hali yuklanmagan.")
    except Exception:  # noqa: BLE001
        log.exception("Qoldiq Excel'i yuborilmadi")
        await c.message.answer("❌ Excel'ni tayyorlab bo'lmadi.")


# ---------------------------------------------------------------------------
# /shablon — kategoriya bo'yicha qoldiq shabloni (export_shablon.py): kategoriya tugmadan tanlanadi
@router.message(Command("shablon"))
async def shablon_cmd(m: Message, pool: asyncpg.Pool) -> None:
    if not (await get_access(pool, m.from_user.id)).can_view:
        return
    cats = await pool.fetch("""SELECT c.id, c.name, c.grp FROM categories c
                               WHERE EXISTS (SELECT 1 FROM products p WHERE p.category_id = c.id) ORDER BY c.grp, c.name""")
    if not cats:
        await m.answer("Kategoriya yo'q.")
        return
    rows, line = [], []
    for c in cats:
        line.append(Btn(text=c["name"][:30], callback_data=f"shb:c:{c['id']}"))
        if len(line) == 2:
            rows.append(line)
            line = []
    if line:
        rows.append(line)
    for g in sorted({c["grp"] for c in cats if c["grp"]}):
        rows.append([Btn(text=f"📦 Butun {g}"[:30], callback_data=f"shb:g:{g}"[:64])])
    await m.answer("📋 <b>Qoldiq shabloni</b> — kategoriyani tanlang:", reply_markup=_kb(rows))


@router.callback_query(F.data.startswith("shb:"))
async def shablon_pick(c: CallbackQuery, pool: asyncpg.Pool) -> None:
    if not (await get_access(pool, c.from_user.id)).can_view:
        await c.answer("Ruxsat yo'q", show_alert=True)
        return
    from aiogram.types import BufferedInputFile
    from export_shablon import build_shablon, caption, file_name, shablon_data
    _p, kind, val = c.data.split(":", 2)
    if kind == "c":
        r = await pool.fetch("SELECT id, name FROM categories WHERE id = $1", int(val))
    else:
        r = await pool.fetch("SELECT id, name FROM categories WHERE grp = $1", val)
    if not r:
        await c.answer("Kategoriya topilmadi", show_alert=True)
        return
    await c.answer("Tayyorlanmoqda…")
    cats = [x["id"] for x in r]
    label = r[0]["name"] if kind == "c" else f"Butun {val}"
    async with pool.acquire() as con:
        data = await shablon_data(con, cats)
    if not data["rows"]:
        await c.message.answer(f"«{esc(label)}» — qoldig'i bor yoki matritsadagi tovar yo'q.")
        return
    import asyncio
    xlsx = await asyncio.to_thread(build_shablon, data, cats)
    await c.message.answer_document(BufferedInputFile(xlsx, filename=file_name(label)), caption=caption(data, label))
