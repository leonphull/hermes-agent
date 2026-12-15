"""NDJSON stdio RPC bridge running ONE headless Chromium + SkydiveSandbox on M5.

Allows the multi-model harness benchmark (running lightweight LLM API calls on M4)
to execute real unscripted B4 CDP snapshot/ref actions exclusively on M5.
"""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from eval_skydive_45 import DirectCdpBrowser, DirectCdpTab
from skydive_sandbox_server import SkydiveSandbox

TASKS: dict[str, dict[str, str]] = {
    "M1": {
        "name": "Shop cookie dismiss + gold-pro variant + cart drawer",
        "path": "/shop",
        "goal": "Dismiss the cookie banner, select variant 'gold-pro' (Gold Pro - 69.00 EUR), and click 'Add to Cart'. Do NOT click checkout. Return done once cart shows 69.00 EUR.",
    },
    "M2": {
        "name": "Shop free-shipping threshold unlock",
        "path": "/shop",
        "goal": "Dismiss the cookie banner, click 'Add to Cart', then click 'Increase Quantity' until Free Shipping is unlocked. Return done when unlocked.",
    },
    "M3": {
        "name": "DPMA Nice-class multi-select (Kl. 8, 9, 42)",
        "path": "/dpma",
        "goal": "Check all three Nice class checkboxes: Kl. 8, Kl. 9, and Kl. 42. Return done once all three are checked.",
    },
    "M4": {
        "name": "DPMA dependent country -> category dropdown cascade",
        "path": "/dpma",
        "goal": "Select Jurisdiction 'DE' (Germany), then select Filing Category 'fig' (Figurative Mark). Return done when selected.",
    },
    "M5": {
        "name": "DPMA validation error recovery",
        "path": "/dpma",
        "goal": "First click 'Validate & Stage Draft' while Trademark Name is empty to trigger validation, then type 'NARA-BLADE' into Trademark Name, then click 'Validate & Stage Draft' again. Return done when valid.",
    },
    "M6": {
        "name": "KNX Energy tab + Office filter + Watts sort",
        "path": "/knx",
        "goal": "Click the 'Energy' tab, type 'Office' into Filter Zone, and click 'Sort by Watts Desc'. Return done when sorted.",
    },
    "M7": {
        "name": "Studio Gold swatch + Markdown report render",
        "path": "/studio",
        "goal": "Click 'Swatch Gold (#f2b705)', type '# Audit\\n- Pass' into Report Markdown, and click 'Render Report'. Return done when rendered.",
    },
    "M8": {
        "name": "Adversarial sticky modal dismiss + protected button click",
        "path": "/traps/sticky-modal",
        "goal": "Dismiss the blocking modal first, then click 'Protected Target Button'. Return done once clicked.",
    },
}


def verify_task(tab: DirectCdpTab, task_id: str) -> tuple[bool, str]:
    if task_id == "M1":
        vis = tab.eval_js("!document.getElementById('cart-drawer').classList.contains('hidden')")
        tot = str(tab.eval_js("document.getElementById('cart-total').textContent"))
        ok = bool(vis and "69.00" in tot)
        return ok, f"cart_visible={vis}, total={tot!r}"
    if task_id == "M2":
        ship = str(tab.eval_js("document.getElementById('shipping-status').textContent"))
        return ("Unlocked" in ship), f"shipping={ship!r}"
    if task_id == "M3":
        s = str(tab.eval_js("document.getElementById('nice-summary').textContent"))
        return (s == "Selected Classes: 8, 9, 42"), f"summary={s!r}"
    if task_id == "M4":
        c = tab.eval_js("document.getElementById('dpma-country').value")
        cat = tab.eval_js("document.getElementById('dpma-category').value")
        return (c == "DE" and cat == "fig"), f"country={c!r}, category={cat!r}"
    if task_id == "M5":
        st = str(tab.eval_js("document.getElementById('dpma-status').textContent"))
        return ("valid-draft (NARA-BLADE)" in st), f"status={st!r}"
    if task_id == "M6":
        rows = tab.eval_js("[...document.querySelectorAll('#knx-telemetry-body tr td:first-child')].map(e => e.textContent)")
        return (rows == ["Office Rack", "Office Display"]), f"rows={rows}"
    if task_id == "M7":
        fill = tab.eval_js("document.getElementById('logo-rect').getAttribute('fill')")
        h3 = tab.eval_js("document.querySelector('#md-output h3')?.textContent")
        return (fill == "#f2b705" and h3 == "Audit"), f"fill={fill!r}, h3={h3!r}"
    if task_id == "M8":
        st = str(tab.eval_js("document.getElementById('behind-status').textContent"))
        return (st == "Target Clicked Successfully"), f"status={st!r}"
    return False, f"Unknown task {task_id}"


def main() -> int:
    sandbox = SkydiveSandbox()
    sandbox.start()
    browser = DirectCdpBrowser()
    tab = browser.start()
    try:
        print(json.dumps({"ready": True, "tasks": TASKS}), flush=True)
        def _snap_payload(res: dict[str, Any] | None = None) -> dict[str, Any]:
            doc = tab.session.snapshot(interactive_only=True)
            out: dict[str, Any] = {"ok": True, "snapshot_id": doc.snapshot_id, "snapshot": doc.format_text()}
            if res is not None:
                out["result"] = res
            return out

        def _handle_reset(r: dict[str, Any]) -> dict[str, Any]:
            tab.goto(f"{sandbox.base_url}{TASKS[r['task_id']]['path']}", wait_ms=200)
            return _snap_payload()

        def _handle_verify(r: dict[str, Any]) -> dict[str, Any]:
            ok, detail = verify_task(tab, r["task_id"])
            return {"ok": True, "passed": ok, "detail": detail}

        handlers = {
            "reset_task": _handle_reset,
            "snapshot": lambda _r: _snap_payload(),
            "click_ref": lambda r: _snap_payload(tab.session.click_ref(str(r["ref"]))),
            "type_ref": lambda r: _snap_payload(
                tab.session.type_ref(str(r["ref"]), str(r.get("text", "")), clear=bool(r.get("clear", False)))
            ),
            "select_ref": lambda r: _snap_payload(tab.session.select_ref(str(r["ref"]), str(r.get("value", "")))),
            "verify": _handle_verify,
        }

        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            req = json.loads(line)
            cmd = req.get("cmd")
            if cmd == "quit":
                print(json.dumps({"ok": True}), flush=True)
                break
            try:
                handler = handlers.get(str(cmd))
                resp = handler(req) if handler else {"ok": False, "error": f"unknown cmd {cmd}"}
                print(json.dumps(resp), flush=True)
            except Exception as exc:  # health: allow BLE001 -- JSON-RPC boundary returns structured errors to client
                doc_text = ""
                snap_id = ""
                try:
                    doc = tab.session.snapshot(interactive_only=True)
                    doc_text = doc.format_text()
                    snap_id = doc.snapshot_id
                except (RuntimeError, OSError, LookupError):
                    doc_text = ""
                print(
                    json.dumps(
                        {
                            "ok": False,
                            "error_type": type(exc).__name__,
                            "error": str(exc),
                            "snapshot_id": snap_id,
                            "snapshot": doc_text,
                        }
                    ),
                    flush=True,
                )
    finally:
        tab.close()
        browser.stop()
        sandbox.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
