"""Qismlarga bo'lingan savdo fayli (2026-12-27): «…_1-2.xlsx», «…_2-2.xlsx» — hammasi kelguncha saqlab turiladi,
keyin BITTA fayl sifatida yuklanadi. Aks holda har qism fayldagi sanalarni to'liq almashtirgani uchun 2-qism 1-qismni
o'chirib yuborardi (ikkala qismda ham bir xil sanalar bor).

Kalit — foydalanuvchi + qism raqamisiz fayl nomi. Qismlar 12 soat saqlanadi; bir qism qayta yuborilsa — almashtiriladi.
"""
from __future__ import annotations

import hashlib
import json
import re
import shutil
import tempfile
import time
from pathlib import Path

PART_RE = re.compile(r"^(?P<base>.+?)(?:_| \()(?P<k>\d{1,2})-(?P<n>\d{1,2})\)?\.(?:xlsx|xlsm)$", re.I)
DIR = Path(tempfile.gettempdir()) / "savdo_parts"
TTL = 12 * 3600


def match(name: str | None) -> tuple[str, int, int] | None:
    m = PART_RE.match((name or "").strip())
    if not m:
        return None
    k, n = int(m["k"]), int(m["n"])
    if not (2 <= n <= 20 and 1 <= k <= n):
        return None
    return m["base"], k, n


def _cleanup() -> None:
    if not DIR.exists():
        return
    now = time.time()
    for d in DIR.iterdir():
        try:
            if now - d.stat().st_mtime > TTL:
                shutil.rmtree(d, ignore_errors=True)
        except OSError:
            pass


def put(user_id: int, name: str, data: bytes) -> dict:
    """Qismni saqlaydi. Qaytaradi: {base, k, n, have, missing, paths (hammasi kelgan bo'lsa), dir}."""
    base, k, n = match(name)
    _cleanup()
    d = DIR / f"{user_id}_{hashlib.md5(base.encode()).hexdigest()[:12]}"
    d.mkdir(parents=True, exist_ok=True)
    meta_p = d / "meta.json"
    meta = json.loads(meta_p.read_text()) if meta_p.exists() else {}
    if meta.get("n") and meta["n"] != n:                 # qismlar soni o'zgargan — boshqatdan
        shutil.rmtree(d, ignore_errors=True)
        d.mkdir(parents=True, exist_ok=True)
    (d / f"{k}.xlsx").write_bytes(data)
    meta_p.write_text(json.dumps({"base": base, "n": n, "ts": time.time()}))
    have = sorted(int(p.stem) for p in d.glob("*.xlsx") if p.stem.isdigit() and 1 <= int(p.stem) <= n)
    missing = [i for i in range(1, n + 1) if i not in have]
    return {"base": base, "k": k, "n": n, "have": have, "missing": missing, "dir": str(d),
            "paths": [str(d / f"{i}.xlsx") for i in range(1, n + 1)] if not missing else None}


def clear(dir_: str | None) -> None:
    if dir_:
        shutil.rmtree(dir_, ignore_errors=True)
