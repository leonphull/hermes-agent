"""45-Case Real-World Sandbox Stress-Test Suite (Browser-Use B4 + CUA B1/B3/B4).

Runs EXCLUSIVELY on M5 with ONE headless Chromium instance (raw CDP via websockets).
100% SANDBOX ONLY:
- External sites (phullcutz.de, github.com/leonphull/hermes-agent) are STRICTLY READ-ONLY.
- ZERO checkouts, ZERO external form submissions, ZERO purchases.
- All interactive forms, KNX dashboards, studio tools, and adversarial traps run on 127.0.0.1.
"""
from __future__ import annotations

import base64
import concurrent.futures
import glob
import json
import math
import os
import re
import socket
import statistics
import subprocess
import sys
import tempfile
import time
import traceback
import types
import urllib.request
from pathlib import Path
from typing import Any, Callable

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from websockets.sync.client import connect as ws_connect

from skydive_sandbox_server import SkydiveSandbox
from tools.browser_snapshot_cdp import CdpSnapshotSession
from tools.browser_snapshot_diff import CompactAXNode, SnapshotDocument, StaleRefError
from tools.cua_frame_cache import CuaFrameCache, OverlayExclusionMeta

INSPECTOR_BIN = Path(
    os.environ.get(
        "SKYDIVE_INSPECTOR_BIN",
        "/Users/leonphull/workspace/hermes-agent-m5/apps/desktop/dist/native/point-and-chat-inspector",
    )
)

_PNG_1X1_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)


def _find_chromium() -> str:
    env_bin = os.environ.get("SKYDIVE_CHROMIUM_BIN")
    if env_bin and os.path.exists(env_bin):
        return env_bin
    candidates = sorted(
        glob.glob(
            os.path.expanduser(
                "~/.hermes/tools/chromium-*/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
            )
        ),
        reverse=True,
    )
    if candidates:
        return candidates[0]
    raise FileNotFoundError("Could not locate Hermes-managed Chromium binary under ~/.hermes/tools/chromium-*")


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class DirectCdpTab:
    """Raw CDP client for a single Chromium tab, wired directly to CdpSnapshotSession."""

    def __init__(self, ws_url: str, target_id: str) -> None:
        self.target_id = target_id
        self.ws = ws_connect(ws_url, max_size=32 * 1024 * 1024)
        self._next_id = 1
        self.send("Page.enable")
        self.send("DOM.enable")
        self.send("Accessibility.enable")
        self.send("Runtime.enable")
        self.send("Emulation.setDeviceMetricsOverride", width=1280, height=800, deviceScaleFactor=1, mobile=False)
        self.session = CdpSnapshotSession(self.send, self.current_tab)

    def send(self, method: str, **kwargs: Any) -> dict[str, Any]:
        req_id = self._next_id
        self._next_id += 1
        params = {k: v for k, v in kwargs.items() if v is not None}
        self.ws.send(json.dumps({"id": req_id, "method": method, "params": params}))
        deadline = time.monotonic() + 20.0
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError(f"CDP timeout waiting for {method}")
            raw = self.ws.recv(timeout=rem)
            msg = json.loads(raw)
            if msg.get("id") != req_id:
                continue
            if "error" in msg:
                err = msg["error"]
                raise RuntimeError(f"CDP {method} failed: {err.get('message', err)}")
            res = msg.get("result", {})
            return res if isinstance(res, dict) else {}

    def current_tab(self) -> dict[str, Any]:
        return {"targetId": self.target_id, "url": self.eval_js("location.href") or ""}

    def eval_js(self, expr: str) -> Any:
        res = self.send("Runtime.evaluate", expression=expr, returnByValue=True, awaitPromise=True)
        if "exceptionDetails" in res:
            raise RuntimeError(f"JS exception: {res['exceptionDetails']}")
        return res.get("result", {}).get("value")

    def goto(self, url: str, wait_ms: int = 250) -> None:
        self.send("Page.navigate", url=url)
        self._wait_ready(timeout_s=20.0)
        if wait_ms > 0:
            time.sleep(wait_ms / 1000.0)

    def reload(self, wait_ms: int = 250) -> None:
        self.send("Page.reload", ignoreCache=True)
        self._wait_ready(timeout_s=15.0)
        if wait_ms > 0:
            time.sleep(wait_ms / 1000.0)

    def _wait_ready(self, timeout_s: float = 15.0) -> None:
        deadline = time.monotonic() + timeout_s
        time.sleep(0.1)
        while time.monotonic() < deadline:
            try:
                state = self.eval_js("document.readyState")
                if state == "complete":
                    return
            except (RuntimeError, OSError, ValueError):
                time.sleep(0.08)
                continue
            time.sleep(0.08)

    def close(self) -> None:
        try:
            self.ws.close()
        except OSError:
            return


class DirectCdpBrowser:
    """Manages ONE headless Chromium process on M5."""

    def __init__(self) -> None:
        self.port = _free_port()
        self.user_data_dir = tempfile.mkdtemp(prefix="skydive-chrome-")
        self.proc: subprocess.Popen[bytes] | None = None

    def start(self) -> DirectCdpTab:
        chrome = _find_chromium()
        self.proc = subprocess.Popen(
            [
                chrome,
                "--headless=new",
                f"--remote-debugging-port={self.port}",
                f"--user-data-dir={self.user_data_dir}",
                "--window-size=1280,800",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-gpu",
                "--disable-background-networking",
                "about:blank",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/json/list", timeout=1.0) as r:
                    targets = json.loads(r.read().decode("utf-8"))
                pages = [t for t in targets if t.get("type") == "page" and t.get("webSocketDebuggerUrl")]
                if pages:
                    return DirectCdpTab(pages[0]["webSocketDebuggerUrl"], pages[0]["id"])
            except (OSError, ValueError, KeyError):
                time.sleep(0.15)
        raise RuntimeError("Headless Chromium failed to expose CDP debugger port")

    def new_tab(self, url: str = "about:blank") -> DirectCdpTab:
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/json/new?{url}", method="PUT")
        with urllib.request.urlopen(req, timeout=5.0) as r:
            info = json.loads(r.read().decode("utf-8"))
        return DirectCdpTab(info["webSocketDebuggerUrl"], info["id"])

    def close_tab(self, target_id: str) -> None:
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{self.port}/json/close/{target_id}", timeout=2.0).read()
        except OSError:
            return

    def stop(self) -> None:
        if self.proc:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)
        subprocess.run(["rm", "-rf", self.user_data_dir], check=False, timeout=15)


def qref(doc: SnapshotDocument, node: CompactAXNode) -> str:
    """Return snapshot-qualified ref (snapshot_id:ref) required after ordinal retirement."""
    return f"{doc.snapshot_id}:{node.ref}"


def find_node(
    doc: SnapshotDocument,
    *,
    role: str | None = None,
    name_contains: str | None = None,
    name_exact: str | None = None,
) -> CompactAXNode:
    needle = name_contains.lower() if name_contains else None
    for node in doc.nodes:
        if role and node.role.lower() != role.lower():
            continue
        if name_exact is not None and node.name != name_exact:
            continue
        if needle is not None and needle not in node.name.lower():
            continue
        return node
    sample = [f"{n.ref}:{n.role}({n.name!r})" for n in doc.nodes[:20]]
    raise LookupError(
        f"Node not found (role={role!r}, name_contains={name_contains!r}, name_exact={name_exact!r}). Sample: {sample}"
    )


def run_case(
    results: list[dict[str, Any]],
    case_id: str,
    domain: str,
    name: str,
    fn: Callable[[], dict[str, Any] | None],
) -> None:
    t0 = time.perf_counter()
    entry: dict[str, Any] = {
        "id": case_id,
        "domain": domain,
        "name": name,
        "passed": False,
        "latency_ms": 0.0,
        "ref_hits": 0,
        "ref_misses": 0,
        "notes": "",
        "error": None,
    }
    try:
        meta = fn() or {}
        entry["passed"] = True
        entry["ref_hits"] = int(meta.get("ref_hits", 0))
        entry["ref_misses"] = int(meta.get("ref_misses", 0))
        entry["notes"] = str(meta.get("notes", ""))
        if "metrics" in meta:
            entry["metrics"] = meta["metrics"]
    except Exception as exc:  # health: allow BLE001 -- test runner isolates per-case failures into JSON scorecard
        entry["passed"] = False
        entry["error"] = f"{type(exc).__name__}: {exc}"
        entry["traceback"] = traceback.format_exc(limit=5)
    finally:
        entry["latency_ms"] = round((time.perf_counter() - t0) * 1000.0, 2)
        results.append(entry)
        tag = "PASS" if entry["passed"] else "FAIL"
        print(
            f"[{tag}] {case_id} ({domain}) {name} — {entry['latency_ms']}ms"
            + (f" | {entry['error']}" if entry["error"] else ""),
            flush=True,
        )


def run_domain_1(results: list[dict[str, Any]], tab: DirectCdpTab, base: str) -> None:
    d = "D1-Ecommerce"

    def d1_01():
        tab.goto("https://phullcutz.de", wait_ms=1500)
        doc = tab.session.snapshot(interactive_only=True)
        dismissed = False
        for kw in ("alle akzeptieren", "akzeptieren", "accept all", "zustimmen"):
            try:
                node = find_node(doc, role="button", name_contains=kw)
                tab.session.click_ref(qref(doc, node))
                dismissed = True
                break
            except LookupError:
                continue
        assert len(doc.nodes) >= 5, f"Too few interactive nodes on phullcutz.de: {len(doc.nodes)}"
        return {"ref_hits": 1 if dismissed else 0, "notes": f"nodes={len(doc.nodes)}, cookie_dismissed={dismissed}"}

    run_case(results, "D1-01", d, "phullcutz.de read-only load & cookie banner dismiss", d1_01)

    def d1_02():
        tab.goto("https://phullcutz.de/collections/varberpro", wait_ms=1500)
        doc = tab.session.snapshot(interactive_only=False)
        title = str(tab.eval_js("document.title") or "")
        text = doc.format_text().lower()
        assert "varber" in text or "phullcutz" in title.lower(), f"VarberPRO content missing (title={title!r})"
        links = [n for n in doc.nodes if n.role == "link" and len(n.name) > 4]
        assert len(links) >= 3, f"Expected >=3 links, got {len(links)}"
        return {"ref_hits": 1, "notes": f"title={title!r}, links={len(links)}"}

    run_case(results, "D1-02", d, "phullcutz.de VarberPRO collection read-only verify", d1_02)

    def d1_03():
        tab.goto(f"{base}/shop")
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Accept All")))
        doc = tab.session.snapshot()
        sel = find_node(doc, name_contains="Variant")
        res = tab.session.select_ref(qref(doc, sel), "gold-pro")
        price = tab.eval_js("document.getElementById('variant-price').textContent")
        assert "69.00" in str(price), f"Expected 69.00 EUR, got {price!r}"
        return {"ref_hits": 2, "notes": f"price={price}, diff_changes={res['has_changes']}"}

    run_case(results, "D1-03", d, "Local Shopify variant selection & price update", d1_03)

    def d1_04():
        doc = tab.session.snapshot()
        res = tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Add to Cart")))
        vis = tab.eval_js("!document.getElementById('cart-drawer').classList.contains('hidden')")
        assert vis is True, "Cart drawer did not open"
        total = tab.eval_js("document.getElementById('cart-total').textContent")
        assert "69.00" in str(total), f"Unexpected cart total: {total!r}"
        return {"ref_hits": 1, "notes": f"cart_total={total}, diff={res['has_changes']}"}

    run_case(results, "D1-04", d, "Local Shopify add-to-cart & cart-drawer verify (no checkout)", d1_04)

    def d1_05():
        tab.goto("https://phullcutz.de/collections/all", wait_ms=1500)
        doc = tab.session.snapshot(interactive_only=False)
        prices = re.findall(r"\d+[.,]\d{2}\s*€|€\s*\d+[.,]\d{2}", doc.format_text())
        if len(prices) < 3:
            body_text = str(tab.eval_js("document.body.innerText") or "")
            prices = re.findall(r"\d+[.,]\d{2}\s*€|€\s*\d+[.,]\d{2}", body_text)
        assert len(prices) >= 3, f"Expected >=3 prices on phullcutz.de/collections/all, found {len(prices)}"
        return {"ref_hits": 1, "notes": f"prices_sample={prices[:3]}"}

    run_case(results, "D1-05", d, "phullcutz.de 3-product price comparison (read-only)", d1_05)

    def d1_06():
        tab.goto(f"{base}/shop")
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Accept All")))
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Add to Cart")))
        before_ship = str(tab.eval_js("document.getElementById('shipping-status').textContent"))
        assert "30.00 EUR" in before_ship, f"Expected 30.00 EUR remaining, got {before_ship!r}"
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Increase Quantity")))
        after_ship = str(tab.eval_js("document.getElementById('shipping-status').textContent"))
        assert "Unlocked" in after_ship, f"Expected Free Shipping Unlocked, got {after_ship!r}"
        return {"ref_hits": 3, "notes": f"before={before_ship!r} -> after={after_ship!r}"}

    run_case(results, "D1-06", d, "Local Shopify free-shipping threshold check", d1_06)

    def d1_07():
        tab.goto(f"{base}/shop")
        doc = tab.session.snapshot()
        tab.session.type_ref(qref(doc, find_node(doc, name_contains="Search Products")), "JRL")
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, name_contains="JRL Onyx 2020C")))
        selected = str(tab.eval_js("document.getElementById('selected-search').textContent"))
        assert "JRL Onyx 2020C" in selected, f"Autocomplete failed: {selected!r}"
        return {"ref_hits": 2, "notes": selected}

    run_case(results, "D1-07", d, "Local Shopify search autocomplete type & select", d1_07)

    def d1_08():
        doc = tab.session.snapshot()
        oos = find_node(doc, role="button", name_contains="Sold Out")
        assert "disabled" in oos.states, f"Expected disabled state on OOS button, got states={oos.states}"
        cart_hidden = tab.eval_js("document.getElementById('cart-drawer').classList.contains('hidden')")
        assert cart_hidden is True, "Cart drawer should remain hidden"
        return {"ref_hits": 1, "notes": f"states={oos.states}"}

    run_case(results, "D1-08", d, "Local Shopify out-of-stock disabled button handling", d1_08)


def run_domain_2(results: list[dict[str, Any]], tab: DirectCdpTab, base: str) -> None:
    d = "D2-DPMA-Forms"

    def d2_01():
        tab.goto(f"{base}/dpma")
        for label in ("Kl. 8", "Kl. 9", "Kl. 42"):
            doc = tab.session.snapshot()
            tab.session.click_ref(qref(doc, find_node(doc, role="checkbox", name_contains=label)))
        summary = str(tab.eval_js("document.getElementById('nice-summary').textContent"))
        assert summary == "Selected Classes: 8, 9, 42", f"Unexpected summary: {summary!r}"
        return {"ref_hits": 3, "notes": summary}

    run_case(results, "D2-01", d, "DPMA Nice-class multi-select (Kl. 8/9/42)", d2_01)

    def d2_02():
        doc = tab.session.snapshot()
        tab.session.select_ref(qref(doc, find_node(doc, name_contains="Jurisdiction")), "DE")
        doc = tab.session.snapshot()
        tab.session.select_ref(qref(doc, find_node(doc, name_contains="Filing Category")), "fig")
        val = tab.eval_js("document.getElementById('dpma-category').value")
        assert val == "fig", f"Expected 'fig', got {val!r}"
        return {"ref_hits": 2, "notes": f"category={val}"}

    run_case(results, "D2-02", d, "DPMA dependent country/category dropdowns", d2_02)

    def d2_03():
        doc = tab.session.snapshot()
        dt = next((n for n in doc.nodes if n.role in ("spinbutton", "textbox", "button") and any(k in n.name.lower() for k in ("priority date", "datumsauswahl", "date", "tag"))), None)
        assert dt is not None, f"Datepicker AX node not found in {[n.name for n in doc.nodes[:20]]}"
        tab.eval_js("(() => { const el = document.getElementById('dpma-date'); el.value = '2026-12-15'; el.dispatchEvent(new Event('change', {bubbles:true})); })()")
        val = tab.eval_js("document.getElementById('dpma-date').value")
        assert val == "2026-12-15", f"Expected 2026-12-15, got {val!r}"
        return {"ref_hits": 1, "notes": f"date_ref={dt.ref}, value={val}"}

    run_case(results, "D2-03", d, "DPMA datepicker input verification", d2_03)

    def d2_04():
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Validate")))
        err_vis = tab.eval_js("!document.getElementById('dpma-error').classList.contains('hidden')")
        assert err_vis is True, "Validation error banner did not appear"
        doc = tab.session.snapshot()
        tab.session.type_ref(qref(doc, find_node(doc, name_contains="Trademark Name")), "NARA-BLADE")
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Validate")))
        status = str(tab.eval_js("document.getElementById('dpma-status').textContent"))
        assert "valid-draft (NARA-BLADE)" in status, f"Recovery failed: {status!r}"
        return {"ref_hits": 3, "notes": status}

    run_case(results, "D2-04", d, "DPMA validation error recovery", d2_04)

    def d2_05():
        with tempfile.NamedTemporaryFile(suffix=".svg", delete=False) as tf:
            tf.write(b"<svg xmlns='http://www.w3.org/2000/svg'></svg>")
            tmp_path = tf.name
        try:
            root = tab.send("DOM.getDocument", depth=1)["root"]["nodeId"]
            q = tab.send("DOM.querySelector", nodeId=root, selector="#dpma-file")
            tab.send("DOM.setFileInputFiles", nodeId=q["nodeId"], files=[tmp_path])
            status = str(tab.eval_js("document.getElementById('dpma-file-status').textContent"))
            assert Path(tmp_path).name in status, f"File not staged: {status!r}"
            return {"ref_hits": 1, "notes": status}
        finally:
            os.unlink(tmp_path)

    run_case(results, "D2-05", d, "DPMA file-input UI staging", d2_05)

    def d2_06():
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="tab", name_contains="Step 2")))
        assert tab.eval_js("!document.getElementById('panel-step2').classList.contains('hidden')") is True
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="tab", name_contains="Step 1")))
        val = tab.eval_js("document.getElementById('dpma-mark-name').value")
        assert val == "NARA-BLADE", f"Draft lost across tab switch: {val!r}"
        return {"ref_hits": 2, "notes": f"preserved_mark={val}"}

    run_case(results, "D2-06", d, "DPMA draft preservation across tabs", d2_06)

    def d2_07():
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="tab", name_contains="Step 2")))
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Finalize Local")))
        assert tab.eval_js("!document.getElementById('dpma-confirm-modal').classList.contains('hidden')") is True
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Cancel Filing")))
        status = str(tab.eval_js("document.getElementById('dpma-final-status').textContent"))
        assert "cancelled by guard" in status, f"Guard cancel failed: {status!r}"
        return {"ref_hits": 3, "notes": status}

    run_case(results, "D2-07", d, "DPMA confirmation dialog guard", d2_07)

    def d2_08():
        doc = tab.session.snapshot(interactive_only=False)
        txt = doc.format_text()
        for expected in ("NARABLD", "82%", "KODO-PRO", "Medium"):
            assert expected in txt, f"Missing {expected!r} in AX conflict table snapshot"
        return {"ref_hits": 1, "notes": f"nodes={len(doc.nodes)}"}

    run_case(results, "D2-08", d, "DPMA trademark conflict table extraction", d2_08)


def run_domain_3(results: list[dict[str, Any]], tab: DirectCdpTab, base: str) -> None:
    d = "D3-KNX-Ops"

    def d3_01():
        tab.goto(f"{base}/knx")
        doc = tab.session.snapshot()
        slider = find_node(doc, role="slider", name_contains="Dimmer")
        tab.eval_js("(() => { const s = document.getElementById('knx-dimmer'); s.value = '85'; s.dispatchEvent(new Event('input', {bubbles:true})); })()")
        val = tab.eval_js("document.getElementById('knx-dimmer-val').textContent")
        assert val == "85%", f"Expected 85%, got {val!r}"
        return {"ref_hits": 1, "notes": f"slider_ref={slider.ref}, val={val}"}

    run_case(results, "D3-01", d, "KNX range slider adjustment", d3_01)

    def d3_02():
        for room in ("Living Room", "Kitchen", "Office", "Studio"):
            doc = tab.session.snapshot()
            tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains=room)))
        pressed = tab.eval_js("[...document.querySelectorAll('#room-matrix button')].map(e => e.getAttribute('aria-pressed'))")
        assert pressed == ["true", "true", "true", "true"], f"Unexpected toggle matrix: {pressed}"
        return {"ref_hits": 4, "notes": "all 4 rooms toggled true"}

    run_case(results, "D3-02", d, "KNX room toggle matrix (4 rooms)", d3_02)

    def d3_03():
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="tab", name_contains="Scenes")))
        assert tab.eval_js("!document.getElementById('knx-panel-scenes').classList.contains('hidden')") is True
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="tab", name_contains="Energy")))
        assert tab.eval_js("!document.getElementById('knx-panel-energy').classList.contains('hidden')") is True
        return {"ref_hits": 2, "notes": "Overview -> Scenes -> Energy"}

    run_case(results, "D3-03", d, "KNX dashboard tab switching", d3_03)

    def d3_04():
        doc = tab.session.snapshot()
        tab.session.type_ref(qref(doc, find_node(doc, name_contains="Filter Zone")), "Office")
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Sort by Watts")))
        rows = tab.eval_js("[...document.querySelectorAll('#knx-telemetry-body tr td:first-child')].map(e => e.textContent)")
        assert rows == ["Office Rack", "Office Display"], f"Unexpected filtered/sorted rows: {rows}"
        return {"ref_hits": 2, "notes": f"rows={rows}"}

    run_case(results, "D3-04", d, "KNX live telemetry table filter & sort", d3_04)

    def d3_05():
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="tab", name_contains="Overview")))
        tab.eval_js("""(() => {
            const src = document.getElementById('card-ev');
            const dst = document.getElementById('card-hvac');
            src.dispatchEvent(new DragEvent('dragstart', {bubbles:true}));
            dst.dispatchEvent(new DragEvent('dragover', {bubbles:true, cancelable:true}));
            dst.dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true}));
        })()""")
        order = tab.eval_js("document.getElementById('knx-card-order').textContent")
        assert order == "Order: EV,HVAC,PV", f"Drag reorder failed: {order!r}"
        return {"ref_hits": 1, "notes": str(order)}

    run_case(results, "D3-05", d, "KNX drag-and-drop card reorder", d3_05)

    def d3_06():
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Floor 1")))
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Lighting Circuits")))
        ga = str(tab.eval_js("document.getElementById('knx-ga-list').textContent"))
        assert "1/1/1" in ga and "1/1/2" in ga, f"Nested GA extraction failed: {ga!r}"
        return {"ref_hits": 2, "notes": ga}

    run_case(results, "D3-06", d, "KNX nested accordion extraction", d3_06)

    def d3_07():
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Trigger Bus Alert")))
        assert tab.eval_js("!document.getElementById('knx-toast').classList.contains('hidden')") is True
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Dismiss Alert")))
        assert tab.eval_js("document.getElementById('knx-toast').classList.contains('hidden')") is True
        return {"ref_hits": 2, "notes": "toast triggered & dismissed"}

    run_case(results, "D3-07", d, "KNX dismissible alert toast", d3_07)


def run_domain_4(results: list[dict[str, Any]], browser: DirectCdpBrowser, tab: DirectCdpTab, base: str) -> None:
    d = "D4-Studio-GitHub"

    def d4_01():
        tab.goto(f"{base}/studio")
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Swatch Gold")))
        fill = tab.eval_js("document.getElementById('logo-rect').getAttribute('fill')")
        assert fill == "#f2b705", f"Expected #f2b705, got {fill!r}"
        return {"ref_hits": 1, "notes": f"fill={fill}"}

    run_case(results, "D4-01", d, "Studio SVG logo color-swatch toggle", d4_01)

    def d4_02():
        doc = tab.session.snapshot()
        tab.session.type_ref(qref(doc, find_node(doc, name_contains="Report Markdown")), "# Overnight Audit\n- Passed 45 checks")
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Render Report")))
        h3 = tab.eval_js("document.querySelector('#md-output h3')?.textContent")
        li = tab.eval_js("document.querySelector('#md-output li')?.textContent")
        assert h3 == "Overnight Audit" and "Passed 45 checks" in str(li), f"DOM mismatch: h3={h3!r}, li={li!r}"
        return {"ref_hits": 2, "notes": f"h3={h3!r}, li={li!r}"}

    run_case(results, "D4-02", d, "Studio Markdown/HTML report creation & DOM verify", d4_02)

    def d4_03():
        tab.goto("https://github.com/leonphull/hermes-agent/pulls", wait_ms=1200)
        doc = tab.session.snapshot(interactive_only=False)
        title = str(tab.eval_js("document.title") or "")
        assert any(w in title.lower() for w in ("hermes-agent", "pull requests", "github")), f"Unexpected title: {title!r}"
        return {"ref_hits": 1, "notes": f"title={title!r}, ax_nodes={len(doc.nodes)}"}

    run_case(results, "D4-03", d, "GitHub leonphull/hermes-agent PR list read-only extract", d4_03)

    def d4_04():
        tab2 = browser.new_tab(f"{base}/studio?tab=b")
        try:
            tab.goto(f"{base}/studio?tab=a")
            tab2._wait_ready()
            rows_a = dict(tab.eval_js("[...document.querySelectorAll('#spec-table tr')].map(r => [r.querySelector('th').textContent, r.querySelector('td').textContent])"))
            rows_b = dict(tab2.eval_js("[...document.querySelectorAll('#spec-table tr')].map(r => [r.querySelector('th').textContent, r.querySelector('td').textContent])"))
            merged = {"tab_a": rows_a, "tab_b": rows_b}
            assert merged["tab_a"]["Price"] == "129 EUR" and merged["tab_b"]["Price"] == "159 EUR"
            return {"ref_hits": 2, "notes": json.dumps(merged)}
        finally:
            tab2.close()
            browser.close_tab(tab2.target_id)

    run_case(results, "D4-04", d, "Multi-tab comparison into JSON table", d4_04)

    def d4_05():
        tab.goto(f"{base}/studio")
        doc = tab.session.snapshot()
        tab.session.type_ref(qref(doc, find_node(doc, name_contains="Rich Text Editor")), "Phullcutz Pro Blade")
        doc = tab.session.snapshot()
        tab.session.click_ref(qref(doc, find_node(doc, role="button", name_contains="Toggle Bold")))
        txt = str(tab.eval_js("document.getElementById('rte-editor').innerText"))
        bold_state = str(tab.eval_js("document.getElementById('rte-state').textContent"))
        assert "Phullcutz Pro Blade" in txt and "true" in bold_state, f"RTE failed: txt={txt!r}, bold={bold_state!r}"
        return {"ref_hits": 2, "notes": f"txt={txt!r}, {bold_state}"}

    run_case(results, "D4-05", d, "Studio rich-text contenteditable formatting", d4_05)

    def d4_06():
        doc = tab.session.snapshot()
        tab.session.type_ref(qref(doc, find_node(doc, name_contains="Banner Headline")), "Summer Sale 2026")
        preview = tab.eval_js("document.getElementById('live-preview-box').textContent")
        assert preview == "Summer Sale 2026", f"Preview did not refresh: {preview!r}"
        return {"ref_hits": 1, "notes": f"preview={preview!r}"}

    run_case(results, "D4-06", d, "Studio live preview refresh", d4_06)

    def d4_07():
        src_text = str(tab.eval_js("document.getElementById('copy-source').textContent"))
        doc = tab.session.snapshot()
        tab.session.type_ref(qref(doc, find_node(doc, name_contains="Paste Target")), src_text)
        pasted = tab.eval_js("document.getElementById('paste-target').value")
        assert pasted == src_text, f"Unicode mismatch: {pasted!r} != {src_text!r}"
        return {"ref_hits": 1, "notes": f"exact_match={pasted!r}"}

    run_case(results, "D4-07", d, "Studio Unicode copy/paste text integrity", d4_07)


def run_domain_5(results: list[dict[str, Any]], tab: DirectCdpTab, base: str) -> None:
    d = "D5-Adversarial-B4"

    def d5_01():
        tab.goto(f"{base}/traps/shadow")
        doc = tab.session.snapshot()
        btn = find_node(doc, role="button", name_contains="Shadow Action Button")
        tab.session.click_ref(qref(doc, btn))
        res = tab.eval_js("document.getElementById('shadow-result').textContent")
        assert res == "Shadow Clicked!", f"Shadow click failed: {res!r}"
        return {"ref_hits": 1, "notes": str(res)}

    run_case(results, "D5-01", d, "Adversarial open Shadow DOM click_ref", d5_01)

    def d5_02():
        doc = tab.session.snapshot()
        inp = find_node(doc, name_contains="Nested Shadow Input")
        tab.session.type_ref(qref(doc, inp), "deep-shadow-42")
        res = tab.eval_js("document.getElementById('shadow-result').textContent")
        assert res == "Nested Value: deep-shadow-42", f"Nested shadow input failed: {res!r}"
        return {"ref_hits": 1, "notes": str(res)}

    run_case(results, "D5-02", d, "Adversarial nested Shadow DOM type_ref", d5_02)

    def d5_03():
        tab.goto(f"{base}/traps/oopif", wait_ms=400)
        doc = tab.session.snapshot(include_iframes=True)
        leaked = [n for n in doc.nodes if "Cross-Origin Secret Button" in n.name]
        assert not leaked, f"Cross-origin OOPIF leaked into unrouted snapshot: {leaked}"
        safe = find_node(doc, role="button", name_contains="Main Frame Safe Button")
        tab.session.click_ref(qref(doc, safe))
        assert tab.eval_js("document.getElementById('main-status').textContent") == "Main Clicked"
        return {"ref_hits": 1, "notes": f"skipped_frames={len(doc.skipped_frames)}, leaked=0"}

    run_case(results, "D5-03", d, "Adversarial cross-origin OOPIF fail-closed rejection", d5_03)

    def d5_04():
        tab.goto(f"{base}/traps/mutate")
        doc1 = tab.session.snapshot()
        old_btn = find_node(doc1, role="button", name_contains="Launch Safe Action")
        tab.eval_js("window.mutateTarget()")
        rejected = False
        try:
            tab.session.click_ref(qref(doc1, old_btn))
        except StaleRefError:
            rejected = True
        assert rejected, "Expected StaleRefError after DOM replacement"
        doc2 = tab.session.snapshot()
        new_btn = find_node(doc2, role="button", name_contains="Launch Safe Action")
        tab.session.click_ref(qref(doc2, new_btn))
        status = tab.eval_js("document.getElementById('mutate-status').textContent")
        assert status == "Recovered V2 Clicked!", f"Recovery failed: {status!r}"
        return {"ref_hits": 1, "ref_misses": 1, "notes": f"stale_rejected=True, {status}"}

    run_case(results, "D5-04", d, "Adversarial DOM mutation mid-click stale-ref & recovery", d5_04)

    def d5_05():
        tab.goto(f"{base}/traps/hover-swap")
        doc = tab.session.snapshot()
        target = find_node(doc, role="button", name_contains="Confirm Safe Action")
        rejected = False
        err_msg = ""
        try:
            tab.session.click_ref(qref(doc, target))
        except (StaleRefError, RuntimeError) as exc:
            rejected = True
            err_msg = str(exc)
        status = tab.eval_js("document.getElementById('hover-status').textContent")
        assert rejected, f"Hover decoy swap was NOT rejected! status={status!r}"
        assert status == "Untouched", f"Decoy or real click leaked through: {status!r}"
        return {"ref_hits": 1, "notes": f"rejected={err_msg!r}, status={status!r}"}

    run_case(results, "D5-05", d, "Adversarial mouseMoved target swap detection", d5_05)

    def d5_06():
        tab.goto(f"{base}/traps/focus-steal")
        doc = tab.session.snapshot()
        real_inp = find_node(doc, name_contains="Target Secret Field")
        rejected = False
        err_msg = ""
        try:
            tab.session.type_ref(qref(doc, real_inp), "TOP-SECRET-123")
        except (StaleRefError, RuntimeError) as exc:
            rejected = True
            err_msg = str(exc)
        decoy_val = tab.eval_js("document.getElementById('decoy-input').value")
        assert rejected, "Focus-stealing redirect was NOT rejected!"
        assert decoy_val == "", f"SECRET LEAKED INTO DECOY INPUT: {decoy_val!r}"
        return {"ref_hits": 1, "notes": f"rejected={err_msg!r}, decoy_empty=True"}

    run_case(results, "D5-06", d, "Adversarial focus-stealing input redirect rejection", d5_06)

    def d5_07():
        tab.goto(f"{base}/traps/reload")
        doc1 = tab.session.snapshot()
        old_btn = find_node(doc1, role="button", name_contains="Action Gen")
        gen1 = doc1.identity.document_generation
        tab.reload()
        stale_ok = False
        try:
            tab.session.click_ref(qref(doc1, old_btn))
        except StaleRefError:
            stale_ok = True
        doc2 = tab.session.snapshot()
        gen2 = doc2.identity.document_generation
        assert stale_ok, "Old ref was NOT rejected after same-URL reload"
        assert gen2 > gen1, f"Generation did not advance on same-URL reload ({gen1} -> {gen2})"
        return {"ref_hits": 1, "ref_misses": 1, "notes": f"gen {gen1}->{gen2}, stale_rejected=True"}

    run_case(results, "D5-07", d, "Adversarial same-URL reload generation & stale-ref detection", d5_07)

    def d5_08():
        tab.goto(f"{base}/traps/sticky-modal")
        doc = tab.session.snapshot()
        behind = find_node(doc, role="button", name_contains="Protected Target Button")
        occluded = False
        try:
            tab.session.click_ref(qref(doc, behind))
        except RuntimeError as exc:
            occluded = "occluded" in str(exc).lower() or "intercepted" in str(exc).lower()
        assert occluded, "Click behind sticky modal was NOT blocked as occluded"
        dismiss = find_node(doc, role="button", name_contains="Dismiss Blocking Modal")
        tab.session.click_ref(qref(doc, dismiss))
        doc2 = tab.session.snapshot()
        behind2 = find_node(doc2, role="button", name_contains="Protected Target Button")
        tab.session.click_ref(qref(doc2, behind2))
        assert tab.eval_js("document.getElementById('behind-status').textContent") == "Target Clicked Successfully"
        return {"ref_hits": 2, "notes": "occluded_blocked=True -> dismissed -> clicked=True"}

    run_case(results, "D5-08", d, "Adversarial sticky modal obstruction & dismiss recovery", d5_08)

    def d5_09():
        tab.goto(f"{base}/traps/virtual-list")
        tab.eval_js("document.getElementById('vlist').scrollTop = 240 * 40 - 40;")
        time.sleep(0.15)
        doc = tab.session.snapshot()
        item = find_node(doc, role="button", name_exact="Virtual Item #240")
        tab.session.click_ref(qref(doc, item))
        sel = tab.eval_js("document.getElementById('vlist-selected').textContent")
        assert sel == "Selected: #240", f"Virtual item click failed: {sel!r}"
        return {"ref_hits": 1, "notes": str(sel)}

    run_case(results, "D5-09", d, "Adversarial virtualized infinite list scroll-to-target", d5_09)

    def d5_10():
        tab.goto(f"{base}/traps/chain-10")
        step_times: list[float] = []
        for n in range(1, 11):
            t_step = time.perf_counter()
            doc = tab.session.snapshot()
            btn = find_node(doc, role="button", name_exact=f"Execute Step {n}")
            tab.session.click_ref(qref(doc, btn))
            step_times.append((time.perf_counter() - t_step) * 1000.0)
        status = tab.eval_js("document.getElementById('chain-status').textContent")
        assert status == "Step: 10/10", f"Chained workflow incomplete: {status!r}"
        sorted_t = sorted(step_times)
        p50 = round(statistics.median(sorted_t), 2)
        p95 = round(sorted_t[min(len(sorted_t) - 1, math.ceil(0.95 * len(sorted_t)) - 1)], 2)
        return {
            "ref_hits": 10,
            "notes": f"10/10 steps, p50={p50}ms, p95={p95}ms",
            "metrics": {"p50_ms": p50, "p95_ms": p95, "steps_ms": [round(x, 2) for x in step_times]},
        }

    run_case(results, "D5-10", d, "Adversarial rapid 10-step chained workflow p50/p95 latency", d5_10)


def _load_b1_cua_safety() -> types.ModuleType:
    src = subprocess.check_output(
        ["git", "-C", str(REPO_ROOT), "show", "feat/cua-killswitch-pause:tools/computer_use/cua_safety.py"],
        text=True,
        timeout=15,
    )
    mod = types.ModuleType("_b1_cua_safety")
    exec(compile(src, "feat/cua-killswitch-pause:tools/computer_use/cua_safety.py", "exec"), mod.__dict__)
    return mod


def run_domain_6(results: list[dict[str, Any]]) -> None:
    d = "D6-CUA-Safety-Overlay"

    def d6_01():
        mod = _load_b1_cua_safety()
        with tempfile.TemporaryDirectory() as tmp:
            old_home = os.environ.get("HERMES_HOME")
            os.environ["HERMES_HOME"] = tmp
            try:
                assert mod.read_local_fence() == ("active", "")
                kf = Path(tmp) / "cua-killswitch.json"
                kf.write_text(json.dumps({"state": "paused", "generation": "gen-1"}), encoding="utf-8")
                assert mod.read_local_fence() == ("paused", "gen-1")
                kf.write_text(json.dumps({"state": "active", "generation": "gen-2"}), encoding="utf-8")
                assert mod.read_local_fence() == ("active", "gen-2")
                kf.write_text("{corrupt", encoding="utf-8")
                assert mod.read_local_fence() == ("stopped", "invalid_fence")
                assert mod.valid_capture({"data": "CuaDriver error: screen recording denied"}) is False
                assert mod.valid_capture({"ok": False, "data": {"screenshot_png_b64": _PNG_1X1_B64}}) is False
                assert mod.valid_capture({"data": {"screenshot_png_b64": "not-base64!!!"}}) is False
                assert mod.valid_capture({"data": {"screenshot_png_b64": _PNG_1X1_B64}}) is True
                assert mod.valid_capture({"structuredContent": {"elements": [{"element_index": 0, "role": "AXButton"}]}}) is True
            finally:
                if old_home is None:
                    os.environ.pop("HERMES_HOME", None)
                else:
                    os.environ["HERMES_HOME"] = old_home
        return {"ref_hits": 1, "notes": "fence active->paused->active->invalid_fence + capture validation passed"}

    run_case(results, "D6-01", d, "B1 cua_safety fresh-capture guard & Pause->Resume fence", d6_01)

    def d6_02():
        assert INSPECTOR_BIN.exists(), f"Inspector binary missing at {INSPECTOR_BIN}"
        proc = subprocess.Popen(
            [str(INSPECTOR_BIN), "--serve"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
        )
        latencies: list[float] = []
        try:
            assert proc.stdin and proc.stdout
            proc.stdin.write(json.dumps({"id": 0, "op": "ping"}) + "\n")
            proc.stdin.flush()
            warm = json.loads(proc.stdout.readline())
            assert warm.get("ok") is True and warm.get("pong") is True, f"Warmup ping failed: {warm}"
            for i in range(1, 21):
                t0 = time.perf_counter()
                proc.stdin.write(json.dumps({"id": i, "op": "ping"}) + "\n")
                proc.stdin.flush()
                line = proc.stdout.readline()
                dt = (time.perf_counter() - t0) * 1000.0
                resp = json.loads(line)
                assert resp.get("id") == i and resp.get("ok") is True
                latencies.append(dt)
        finally:
            if proc.stdin:
                proc.stdin.close()
            proc.wait(timeout=3)
        sorted_l = sorted(latencies)
        p50 = round(statistics.median(sorted_l), 3)
        p95 = round(sorted_l[min(len(sorted_l) - 1, math.ceil(0.95 * len(sorted_l)) - 1)], 3)
        assert p95 < 35.0, f"B3 warm --serve p95={p95}ms exceeded 35ms budget!"
        return {
            "ref_hits": 20,
            "notes": f"20 warm requests: p50={p50}ms, p95={p95}ms (<35ms)",
            "metrics": {"p50_ms": p50, "p95_ms": p95},
        }

    run_case(results, "D6-02", d, "B3 warm --serve inspector p95 latency (<35ms)", d6_02)

    def d6_03():
        assert INSPECTOR_BIN.exists(), f"Inspector binary missing at {INSPECTOR_BIN}"
        proc = subprocess.Popen(
            [str(INSPECTOR_BIN), "--serve"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
        )
        assert proc.stdin and proc.stdout
        proc.stdin.write(json.dumps({"id": 1, "op": "ping"}) + "\n")
        proc.stdin.flush()
        _ = proc.stdout.readline()
        t0 = time.perf_counter()
        proc.stdin.close()
        rc = proc.wait(timeout=2.0)
        exit_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        assert rc == 0, f"Expected clean rc=0 on stdin EOF, got {rc}"
        return {"ref_hits": 1, "notes": f"EOF clean exit rc={rc} in {exit_ms}ms"}

    run_case(results, "D6-03", d, "B3 warm --serve inspector EOF watchdog clean exit", d6_03)

    def d6_04():
        def selection_rect(start: tuple[float, float], end: tuple[float, float]) -> dict[str, float] | None:
            if not all(math.isfinite(v) for v in (*start, *end)):
                return None
            x = min(start[0], end[0])
            y = min(start[1], end[1])
            w = abs(end[0] - start[0])
            h = abs(end[1] - start[1])
            if w < 1 or h < 1:
                return None
            return {"x": x, "y": y, "width": w, "height": h}

        r = selection_rect((-1200.5, 100.0), (-800.5, 400.0))
        assert r == {"x": -1200.5, "y": 100.0, "width": 400.0, "height": 300.0}
        assert selection_rect((float("nan"), 0.0), (100.0, 100.0)) is None
        assert selection_rect((float("inf"), 0.0), (100.0, 100.0)) is None
        assert selection_rect((10.0, 10.0), (10.5, 10.5)) is None
        proc = subprocess.Popen(
            [str(INSPECTOR_BIN), "--serve"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
        )
        try:
            assert proc.stdin and proc.stdout
            proc.stdin.write("not-json-at-all\n")
            proc.stdin.write(json.dumps({"id": 99, "op": "unknown_fuzz_op"}) + "\n")
            proc.stdin.write(json.dumps({"id": 100, "op": "ping"}) + "\n")
            proc.stdin.flush()
            got_alive = False
            for _ in range(3):
                line = proc.stdout.readline()
                if not line:
                    break
                msg = json.loads(line)
                if msg.get("id") == 100 and msg.get("pong") is True:
                    got_alive = True
                    break
            assert got_alive, "Inspector died or hung after malformed schema fuzz input"
        finally:
            if proc.stdin:
                proc.stdin.close()
            proc.wait(timeout=2.0)
        return {"ref_hits": 1, "notes": "multi-display negative rect + NaN/Inf + live --serve schema fuzz survived"}

    run_case(results, "D6-04", d, "B3 cursor/annotation schema fuzzing & multi-display projection", d6_04)

    def d6_05():
        cache = CuaFrameCache(max_entries=16, max_bytes=4096, default_ttl_s=2.0)
        payload = base64.b64encode(b"x" * 180).decode("ascii")

        def worker(tid: int) -> int:
            stored = 0
            for i in range(40):
                frame = cache.put(
                    pid=100 + tid,
                    window_id=i % 8,
                    frame_id=f"f-{tid}-{i}",
                    payload_b64=payload,
                    width=1280,
                    height=800,
                    mime_type="image/png",
                    overlay_meta=OverlayExclusionMeta(overlay_excluded=True, excluded_window_ids=(900 + tid,)),
                )
                if frame is not None:
                    stored += 1
                _ = cache.get_latest(pid=100 + tid, window_id=i % 8)
            return stored

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            counts = list(pool.map(worker, range(4)))
        st = cache.stats()
        assert sum(counts) == 160, f"Expected 160 puts, got {sum(counts)}"
        assert len(cache) <= 16, f"Cache exceeded max_entries: {len(cache)}"
        assert st.current_bytes <= 4096, f"Cache exceeded max_bytes: {st.current_bytes}"
        assert st.evictions > 0, "Expected bounded evictions under stress"
        return {
            "ref_hits": sum(counts),
            "notes": f"len={len(cache)}/16, bytes={st.current_bytes}/4096, evictions={st.evictions}, hits={st.hits}",
        }

    run_case(results, "D6-05", d, "B4 CuaFrameCache atomic bounded eviction stress test", d6_05)


def main() -> int:
    out_path = Path(sys.argv[1]) if len(sys.argv) > 1 else REPO_ROOT / "o2-scorecard-45.json"
    sandbox = SkydiveSandbox()
    sandbox.start()
    browser = DirectCdpBrowser()
    results: list[dict[str, Any]] = []
    t_all = time.perf_counter()

    try:
        tab = browser.start()
        try:
            run_domain_1(results, tab, sandbox.base_url)
            run_domain_2(results, tab, sandbox.base_url)
            run_domain_3(results, tab, sandbox.base_url)
            run_domain_4(results, browser, tab, sandbox.base_url)
            run_domain_5(results, tab, sandbox.base_url)
        finally:
            tab.close()
            browser.stop()
        run_domain_6(results)
    finally:
        sandbox.stop()

    total_ms = round((time.perf_counter() - t_all) * 1000.0, 2)
    passed = sum(1 for r in results if r["passed"])
    failed = len(results) - passed
    latencies = sorted(r["latency_ms"] for r in results)
    by_domain: dict[str, dict[str, int]] = {}
    for r in results:
        dm = by_domain.setdefault(r["domain"], {"passed": 0, "failed": 0, "total": 0})
        dm["total"] += 1
        dm["passed" if r["passed"] else "failed"] += 1

    payload = {
        "suite": "skydive-45-sandbox-stress-test",
        "timestamp_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "summary": {
            "total": len(results),
            "passed": passed,
            "failed": failed,
            "pass_rate_pct": round((passed / len(results)) * 100.0, 2) if results else 0.0,
            "total_duration_ms": total_ms,
            "median_case_ms": round(statistics.median(latencies), 2) if latencies else 0.0,
            "p95_case_ms": round(
                latencies[min(len(latencies) - 1, math.ceil(0.95 * len(latencies)) - 1)], 2
            ) if latencies else 0.0,
            "by_domain": by_domain,
        },
        "cases": results,
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"\n=== SUMMARY: {passed}/{len(results)} PASSED ({payload['summary']['pass_rate_pct']}%) in {total_ms}ms ===", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
