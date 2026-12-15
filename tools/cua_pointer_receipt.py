"""Atomic pointer receipts, including the standalone browser-harness process."""
from __future__ import annotations

import json
import time
import uuid
from pathlib import Path
from typing import Any


def record_pointer_motion(
    home: Path,
    x: float | None = None,
    y: float | None = None,
    *,
    clicking: bool = False,
    visual_only: bool = False,
    action_label: str | None = None,
) -> None:
    """Browser CDP events never move the OS pointer, so never issue a takeover grace receipt."""
    home.mkdir(parents=True, exist_ok=True)
    now = time.time() * 1000
    payload: dict[str, Any] = {
        "expiresAt": now + 250,
        "visual_expires_at": now + 2500,
        "seq": uuid.uuid4().hex,
        "clicking": bool(clicking),
    }
    label = action_label or ("clicking" if clicking else None)
    if label in {"clicking", "typing", "scrolling"}:
        payload["action_label"] = label
    if isinstance(x, (int, float)) and isinstance(y, (int, float)):
        payload["x"] = float(x)
        payload["y"] = float(y)
    stem = "browser-pointer" if visual_only else "cua-pointer"
    target = home / f"{stem}.json"
    temp = home / f"{stem}.{uuid.uuid4().hex}.tmp"
    try:
        temp.write_text(json.dumps(payload), encoding="utf-8")
        _replace_pointer_receipt(temp, target)
    finally:
        temp.unlink(missing_ok=True)


def _replace_pointer_receipt(temp: Path, target: Path) -> None:
    # Windows readers can briefly hold the destination without delete sharing.
    for attempt in range(3):
        try:
            temp.replace(target)
            return
        except PermissionError:
            if attempt == 2:
                raise
            time.sleep(0.005)
