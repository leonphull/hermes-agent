"""Profile-scoped Electron/local CuaDriver safety fence. Malformed state fails closed."""
from __future__ import annotations

import json
import re
from typing import Any

from .. import orbit_safety_gate as orbit
from ..cua_pointer_receipt import record_pointer_motion as _write_pointer_receipt


def _fence_fields(raw: dict[str, Any]) -> tuple[str, str, str]:
    state, generation = raw.get("state"), raw.get("generation")
    if state not in ("active", "paused", "stopped") or not isinstance(generation, str) or not generation:
        return "stopped", "invalid_fence", "invalid_fence"
    reason = raw.get("reason", "")
    if reason in ("keyboard_takeover", "user_input"):
        return state, generation, "keyboard_takeover"
    return state, generation, reason if isinstance(reason, str) else ""


def _desktop_fence() -> tuple[str, str, str]:
    try:
        raw = json.loads((orbit.profile_home() / "cua-killswitch.json").read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return "active", "", ""
    return _fence_fields(raw) if isinstance(raw, dict) else ("stopped", "invalid_fence", "invalid_fence")


def _read_fence() -> tuple[str, str, str]:
    try:
        desktop = _desktop_fence()
        policy = orbit.read_host_policy()
        host = _fence_fields(policy) if "state" in policy else ("active", "", "")
    except (OSError, ValueError):
        return "stopped", "invalid_fence", "invalid_fence"
    # The strongest state wins; neither writer can resume the other one's stop.
    severity = {"active": 0, "paused": 1, "stopped": 2}
    state, _, reason = max((desktop, host), key=lambda fence: severity[fence[0]])
    generation = json.dumps([desktop[1], host[1]]) if host[1] else desktop[1]
    return state, generation, reason


def read_local_fence() -> tuple[str, str]:
    state, generation, _ = _read_fence()
    return state, generation


def check_execution_allowed(fresh_generation: str = "", *, local: bool = True) -> dict[str, Any] | None:
    if blocked := orbit.check_mutation_allowed():
        return blocked
    if not local:
        return None
    state, generation, reason = _read_fence()
    if state != "active":
        code = "cua_paused" if state == "paused" else "cua_locked"
        return {"ok": False, "blocked_by": code, "reason": reason or state, "next_step": "resume_and_capture"}
    if generation != fresh_generation:
        return {"ok": False, "blocked_by": "fresh_capture_required", "next_step": "fresh_state"}
    return None


SENSITIVE_CONTROL = re.compile(r"\b(send|submit|pay|buy|delete|purchase|bestellen|zahlen|bezahlen|absenden|löschen)\b", re.IGNORECASE)
_KEY_ALIASES = {"command": "cmd", "meta": "cmd", "control": "ctrl", "enter": "return"}
_SENSITIVE_KEYS = ({"cmd", "return"}, {"ctrl", "return"}, {"cmd", "backspace"}, {"shift", "delete"})


def _key_parts(keys: str | list[str]) -> set[str]:
    parts = re.split(r"[+\-]", keys) if isinstance(keys, str) else keys if isinstance(keys, (list, tuple)) else ()
    return {_KEY_ALIASES.get(part.strip().lower(), part.strip().lower()) for part in parts if isinstance(part, str)}


def check_sensitive_desktop_action(action: str, keys: str | list[str], label: str,
                                   confirmation_id: str | None = None, *,
                                   target: Any = None) -> dict[str, Any] | None:
    if blocked := orbit.check_mutation_allowed():
        return blocked
    chord = _key_parts(keys)
    sensitive_key = action in {"key", "hotkey", "press_key"} and any(s <= chord for s in _SENSITIVE_KEYS)
    sensitive_control = action in {"click", "double_click", "right_click", "middle_click", "press_key"} and SENSITIVE_CONTROL.search(label)
    if not (sensitive_key or sensitive_control):
        return ({"ok": False, "blocked_by": "confirmation_target_changed"}
                if confirmation_id is not None and action in {"click", "double_click", "hotkey", "press_key"}
                else None)
    binding = orbit.action_binding("desktop", action, sorted(chord), label, target)
    summary = f"Desktop {action}: {label[:120] if sensitive_control else '+'.join(sorted(chord))}"
    return orbit.require_confirmation(binding, binding[:16], summary, confirmation_id)


def record_pointer_motion(
    x: float | None = None,
    y: float | None = None,
    *,
    clicking: bool = False,
    action_label: str | None = None,
) -> None:
    """Publish a short driver-motion grace receipt + optional target coords for Desktop's cursor overlay."""
    _write_pointer_receipt(orbit.profile_home(), x, y, clicking=clicking, action_label=action_label)
