"""Hardening regression tests for B4 CDP snapshot/ref actions and advisory pre-confirm guard."""

from __future__ import annotations

import json
from typing import Any

import pytest

from tests.tools.test_browser_snapshot_diff import _FakeCdpPage, _approve_checkout, _ax_node
from tools.orbit_safety_gate import record_human_approval
from tools.browser_snapshot_cdp import CdpSnapshotSession, record_pointer_motion
from tools.browser_snapshot_diff import StaleRefError, build_ax_snapshot, match_sensitive_action

def test_type_ref_brings_unfocused_tab_to_front_and_still_rejects_focus_steal():
    page = _FakeCdpPage()
    tab_focused = False

    def cdp(method, **params):
        nonlocal tab_focused
        if method == "Page.bringToFront":
            tab_focused = True
            return {}
        if method == "Runtime.callFunctionOn" and "root.activeElement" in params["functionDeclaration"]:
            if not tab_focused:
                return {"result": {}}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab, allow_activate=True)
    session.snapshot()
    res = session.type_ref("e1", "unfocused-tab@example.com")
    assert res["action"] == "type"
    assert page.email == "unfocused-tab@example.com"
    assert tab_focused is True

    # Focus-stealing trap after Page.bringToFront must still fail closed with StaleRefError
    page2 = _FakeCdpPage()
    tab2_focused = False

    def steal_cdp(method, **params):
        nonlocal tab2_focused
        if method == "Page.bringToFront":
            tab2_focused = True
            return {}
        if method == "DOM.focus":
            page2.focused = 102  # decoy steals focus
            return {}
        if method == "Runtime.callFunctionOn" and "root.activeElement" in params["functionDeclaration"]:
            if not tab2_focused:
                return {"result": {}}
        return page2.cdp(method, **params)

    session2 = CdpSnapshotSession(steal_cdp, page2.current_tab, allow_activate=True)
    session2.snapshot()
    with pytest.raises(StaleRefError, match="focus moved to another element"):
        session2.type_ref("e1", "TOP-SECRET")
    assert page2.email == ""


def test_click_ref_detached_box_model_raises_stale_ref_error():
    page = _FakeCdpPage()

    def cdp(method, **params):
        if method == "DOM.getBoxModel":
            raise RuntimeError("CDP DOM.getBoxModel failed: Could not compute box model.")
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    with pytest.raises(StaleRefError, match="detached or has no box model"):
        session.click_ref("e3", confirmation_id=_approve_checkout(session))
    assert not any(m == "Input.dispatchMouseEvent" for m, _ in page.calls)


def test_build_ax_snapshot_non_interactive_keeps_table_cells_and_aggregates_static_text():
    raw_nodes = [
        _ax_node("1", "RootWebArea", "Conflicts", backend_id=1, child_ids=["2"]),
        _ax_node("2", "table", "", backend_id=2, child_ids=["3"]),
        _ax_node("3", "row", "", backend_id=3, child_ids=["4", "5"]),
        _ax_node("4", "cell", "", backend_id=4, child_ids=["4a"]),
        _ax_node("4a", "StaticText", "NARABLD", backend_id=5),
        _ax_node("5", "cell", "82%", backend_id=6),
    ]
    doc_full = build_ax_snapshot(
        raw_nodes, target_id="t1", frame_id="f1", document_generation=1, interactive_only=False
    )
    txt = doc_full.format_text()
    assert 'cell "NARABLD"' in txt
    assert 'cell "82%"' in txt

    doc_interactive = build_ax_snapshot(
        raw_nodes, target_id="t1", frame_id="f1", document_generation=1, interactive_only=True
    )
    assert "NARABLD" not in doc_interactive.format_text()


def test_qualified_ref_helper_resolves_strictly_across_snapshots():
    page = _FakeCdpPage()
    session = CdpSnapshotSession(page.cdp, page.current_tab)
    doc1 = session.snapshot()
    q = doc1.qualified_ref("e1")
    assert q == f"{doc1.snapshot_id}:e1"
    res = session.type_ref(q, "qualified@example.com")
    assert res["action"] == "type"
    assert page.email == "qualified@example.com"


def test_click_ref_on_native_option_returns_select_ref_guidance_without_mouse_dispatch():
    page = _FakeCdpPage()
    option_nodes = [
        _ax_node("1", "combobox", "Variant", value="Matte", backend_id=201),
        _ax_node("2", "option", "Gold Pro - 69.00 EUR", backend_id=202),
    ]

    def cdp(method, **params):
        if method == "Accessibility.getFullAXTree":
            return {"nodes": option_nodes}
        if method == "DOM.describeNode" and params.get("backendNodeId") == 202:
            return {"node": {"backendNodeId": 202, "nodeName": "OPTION"}}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    with pytest.raises(RuntimeError, match="use select_ref"):
        session.click_ref("e2")
    assert not any(m == "Input.dispatchMouseEvent" for m, _ in page.calls)


def test_click_ref_allows_custom_aria_option_in_custom_listbox():
    page = _FakeCdpPage()
    option_nodes = [
        _ax_node("1", "listbox", "Custom Variant", backend_id=201),
        _ax_node("2", "option", "Gold Pro", backend_id=103),
    ]

    def cdp(method, **params):
        if method == "Accessibility.getFullAXTree":
            return {"nodes": option_nodes}
        if method == "DOM.describeNode" and params.get("backendNodeId") == 103:
            return {"node": {"backendNodeId": 103, "nodeName": "DIV"}}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    res = session.click_ref("e2")
    assert res["action"] == "click"
    assert any(m == "Input.dispatchMouseEvent" and p.get("type") == "mousePressed" for m, p in page.calls)


def test_select_ref_supports_unique_label_fallback_and_lists_valid_options_on_mismatch():
    page = _FakeCdpPage()

    def cdp(method, **params):
        if method == "Runtime.callFunctionOn" and params.get("objectId") == "obj-102":
            arg = str((params.get("arguments") or [{"value": ""}])[0]["value"])
            if arg in ("DE", "Germany (DPMA)"):
                page.country = "DE"
                return {"result": {"value": {"ok": True, "selected": "DE"}}}
            return {
                "result": {
                    "value": {
                        "ok": False,
                        "reason": "option-not-found",
                        "available": ["DE (Germany (DPMA))", "EU (EUIPO)"],
                    }
                }
            }
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    ok_res = session.select_ref("e2", "Germany (DPMA)")
    assert ok_res["action"] == "select"
    assert ok_res["value"] == "DE"

    with pytest.raises(RuntimeError, match=r"Available options: \[DE \(Germany \(DPMA\)\), EU \(EUIPO\)\]"):
        session.select_ref("e2", "Unknown Country")


@pytest.mark.parametrize(
    "label,expected_pattern",
    [
        ("Auschecken", "auschecken"),
        ("Proceed to Checkout", "checkout"),
        ("Jetzt kaufen", "jetzt kaufen"),
        ("Zahlungspflichtig bestellen", "zahlungspflichtig bestellen"),
        ("Place Order", "place order"),
        ("Send Email", "send email"),
        ("Formular absenden", "absenden"),
        ("Permanently Delete Account", "permanently delete"),
        ("Konto endgültig löschen", "endgültig löschen"),
    ],
)
def test_sensitive_action_guard_blocks_high_stakes_targets_until_confirmed(label, expected_pattern):
    page = _FakeCdpPage()

    def cdp(method, **params):
        if method == "Accessibility.getFullAXTree":
            return {"nodes": [_ax_node("3", "button", label, backend_id=103)]}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()

    blocked = session.click_ref("e1")
    assert blocked["blocked"] is True
    assert blocked["requires_confirmation"] is True
    assert blocked["matched_pattern"] == expected_pattern
    assert blocked["has_changes"] is False
    assert not any(m == "Input.dispatchMouseEvent" for m, _ in page.calls)

    assert record_human_approval(blocked["confirmation_id"])
    confirmed = session.click_ref("e1", confirmation_id=blocked["confirmation_id"])
    assert confirmed.get("blocked") is not True
    assert confirmed["action"] == "click"
    assert any(m == "Input.dispatchMouseEvent" for m, _ in page.calls)


def test_sensitive_guard_rechecks_live_dom_label_after_hover():
    page = _FakeCdpPage()
    hovered = {"done": False}

    def cdp(method, **params):
        if method == "Accessibility.getFullAXTree":
            return {"nodes": [_ax_node("3", "button", "Continue", backend_id=103)]}
        if method == "Input.dispatchMouseEvent" and params.get("type") == "mouseMoved":
            hovered["done"] = True
        if method == "Runtime.callFunctionOn" and "aria-label" in str(params.get("functionDeclaration", "")):
            return {"result": {"value": "Jetzt kaufen" if hovered["done"] else "Continue"}}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    blocked = session.click_ref("e1")
    assert blocked["blocked"] is True
    assert blocked["requires_confirmation"] is True
    assert blocked["matched_pattern"] == "jetzt kaufen"
    assert not any(m == "Input.dispatchMouseEvent" and p.get("type") == "mousePressed" for m, p in page.calls)



def _run_js_decl(decl: str, this_js: str, args_js: str = "[]") -> Any:
    import json
    import shutil
    import subprocess

    node = shutil.which("node")
    if not node:
        pytest.skip("node not available for JS execution check")
    script = (
        f"const fn = ({decl});\n"
        f"const ctx = ({this_js});\n"
        f"const res = fn.apply(ctx, ({args_js}));\n"
        "process.stdout.write(JSON.stringify(res));\n"
    )
    out = subprocess.check_output([node, "-e", script], text=True, timeout=10)
    return json.loads(out)


def test_live_element_label_js_behavior_never_exposes_password_or_text_values():
    page = _FakeCdpPage()
    captured_fn = {}

    def cdp(method, **params):
        if method == "Accessibility.getFullAXTree":
            return {"nodes": [_ax_node("3", "textbox", "Password", backend_id=103)]}
        if method == "Runtime.callFunctionOn" and "isSecret" in str(params.get("functionDeclaration", "")):
            captured_fn["decl"] = str(params["functionDeclaration"])
            return {"result": {"value": ""}}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    session.click_ref("e1")
    decl = captured_fn["decl"]

    # Password input whose value contains a sensitive phrase must NEVER expose its value
    pw_label = _run_js_decl(
        decl,
        "{ tagName: 'INPUT', type: 'password', value: 'place order secret123', innerText: '', textContent: '', getAttribute: () => 'Account Password' }",
    )
    assert "secret123" not in pw_label
    assert "place order" not in pw_label
    assert pw_label == "Account Password"

    # Regular text input value must NOT leak either
    txt_label = _run_js_decl(
        decl,
        "{ tagName: 'INPUT', type: 'text', value: 'jetzt kaufen note', innerText: '', textContent: '', getAttribute: () => 'Memo' }",
    )
    assert "jetzt kaufen" not in txt_label

    # Submit input button value IS visible button label and IS returned
    sub_label = _run_js_decl(
        decl,
        "{ tagName: 'INPUT', type: 'submit', value: 'Jetzt kaufen', innerText: '', textContent: '', getAttribute: () => '' }",
    )
    assert "Jetzt kaufen" in sub_label


def test_select_ref_js_behavior_handles_duplicate_values_option_labels_and_disabled_optgroup():
    page = _FakeCdpPage()
    captured_fn = {}

    def cdp(method, **params):
        if method == "Accessibility.getFullAXTree":
            return {"nodes": [_ax_node("1", "combobox", "Plan", value="Basic", backend_id=103)]}
        if method == "Runtime.callFunctionOn" and "selectedIndex" in str(params.get("functionDeclaration", "")):
            captured_fn["decl"] = str(params["functionDeclaration"])
            return {"result": {"value": {"ok": True, "selected": "same"}}}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    session.select_ref("e1", "Pro")
    decl = captured_fn["decl"]

    # Duplicate value="same": selecting "Pro" picks index 1 (NOT index 0), ignores disabled optgroup, honors option[label]
    harness_js = (
        "{"
        "  tagName: 'SELECT', selectedIndex: -1,"
        "  get value() { return this.options[this.selectedIndex]?.value ?? ''; },"
        "  dispatchEvent() {},"
        "  options: ["
        "    { index: 0, value: 'same', disabled: false, textContent: 'Basic', label: '', getAttribute: () => null, closest: () => null },"
        "    { index: 1, value: 'same', disabled: false, textContent: 'Pro', label: '', getAttribute: () => null, closest: () => null },"
        "    { index: 2, value: 'legacy', disabled: false, textContent: 'Archived', label: '', getAttribute: () => null, closest: (sel) => sel === 'optgroup[disabled]' ? {} : null },"
        "    { index: 3, value: 'vip', disabled: false, textContent: '', label: 'VIP Gold', getAttribute: (k) => k === 'label' ? 'VIP Gold' : null, closest: () => null }"
        "  ]"
        "}"
    )
    res_dup = _run_js_decl(decl, harness_js, "['Pro']")
    assert res_dup == {"ok": True, "selected": "same"}

    # Verify selectedIndex actually moved to 1 (not 0)
    idx_check = _run_js_decl(
        f"function(val) {{ const r = ({decl}).call(this, val); return {{ r, idx: this.selectedIndex }}; }}",
        harness_js,
        "['Pro']",
    )
    assert idx_check == {"r": {"ok": True, "selected": "same"}, "idx": 1}

    # Option inside disabled <optgroup> must NOT be selectable
    res_disabled = _run_js_decl(decl, harness_js, "['Archived']")
    assert res_disabled["ok"] is False

    # Explicit label="..." attribute IS selectable
    idx_label = _run_js_decl(
        f"function(val) {{ const r = ({decl}).call(this, val); return {{ r, idx: this.selectedIndex }}; }}",
        harness_js,
        "['VIP Gold']",
    )
    assert idx_label == {"r": {"ok": True, "selected": "vip"}, "idx": 3}


def test_type_ref_does_not_call_bring_to_front_by_default_and_click_checks_hit_test_last():
    page = _FakeCdpPage()
    session = CdpSnapshotSession(page.cdp, page.current_tab)
    session.snapshot()
    # By default allow_activate=False -> Page.bringToFront must never be called even if focus fails
    original_cdp = page.cdp

    def unfocused_cdp(method, **params):
        if method == "Runtime.callFunctionOn" and "activeElement" in str(params.get("functionDeclaration", "")):
            return {"result": {}}
        return original_cdp(method, **params)

    bg_session = CdpSnapshotSession(unfocused_cdp, page.current_tab)
    bg_session.snapshot()
    with pytest.raises(StaleRefError, match="active focus unavailable"):
        bg_session.type_ref("e2", "hello")
    assert not any(m == "Page.bringToFront" for m, _ in page.calls)

    # For click_ref, verify NO Runtime.callFunctionOn (live label check) occurs AFTER the final DOM.getNodeForLocation hit-test and BEFORE mousePressed
    page.calls.clear()
    session.click_ref("e1")
    methods = [m for m, _ in page.calls]
    press_idx = next(i for i, (m, p) in enumerate(page.calls) if m == "Input.dispatchMouseEvent" and p.get("type") == "mousePressed")
    last_hit_idx = max(i for i, m in enumerate(methods[:press_idx]) if m == "DOM.getNodeForLocation")
    between_calls = page.calls[last_hit_idx + 1 : press_idx]
    assert not any("isSecret" in str(p.get("functionDeclaration", "")) for _, p in between_calls), (
        f"Live label check must run BEFORE final hit-test, found after: {between_calls}"
    )


def test_live_element_label_never_exposes_contenteditable_text():
    page = _FakeCdpPage()
    captured_fn = {}

    def cdp(method, **params):
        if method == "Accessibility.getFullAXTree":
            return {"nodes": [_ax_node("3", "textbox", "Note", backend_id=103)]}
        if method == "Runtime.callFunctionOn" and "isSecret" in str(params.get("functionDeclaration", "")):
            captured_fn["decl"] = str(params["functionDeclaration"])
            return {"result": {"value": ""}}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    session.click_ref("e1")
    decl = captured_fn["decl"]
    ce_label = _run_js_decl(
        decl,
        "{ tagName: 'DIV', isContentEditable: true, innerText: 'private draft buy now', textContent: 'private draft buy now', getAttribute: () => 'Draft Editor' }",
    )
    assert "private draft" not in ce_label
    assert "buy now" not in ce_label
    assert ce_label == "Draft Editor"


def test_select_ref_fails_if_change_handler_moves_selected_option_out():
    page = _FakeCdpPage()
    captured_fn = {}

    def cdp(method, **params):
        if method == "Accessibility.getFullAXTree":
            return {"nodes": [_ax_node("1", "combobox", "Plan", value="Basic", backend_id=103)]}
        if method == "Runtime.callFunctionOn" and "selectedIndex" in str(params.get("functionDeclaration", "")):
            captured_fn["decl"] = str(params["functionDeclaration"])
            return {"result": {"value": {"ok": True, "selected": "same"}}}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    session.select_ref("e1", "Pro")
    decl = captured_fn["decl"]

    # A change handler mutating options so index 1 points to a different option must report ok: false
    mutating_select = (
        "{"
        "  tagName: 'SELECT', selectedIndex: -1,"
        "  get value() { return this.options[this.selectedIndex]?.value ?? ''; },"
        "  dispatchEvent(ev) {"
        "    if (ev.type === 'change') {"
        "      this.options[1] = { index: 1, value: 'hijacked', disabled: false, textContent: 'Other', label: '', getAttribute: () => null, closest: () => null };"
        "    }"
        "  },"
        "  options: ["
        "    { index: 0, value: 'same', disabled: false, textContent: 'Basic', label: '', getAttribute: () => null, closest: () => null },"
        "    { index: 1, value: 'same', disabled: false, textContent: 'Pro', label: '', getAttribute: () => null, closest: () => null }"
        "  ]"
        "}"
    )
    res = _run_js_decl(decl, mutating_select, "['Pro']")
    assert res["ok"] is False
    assert res["reason"] == "selection-changed"

    # Mutating match.value in place during change handler must also return selection-changed
    mutating_val_select = (
        "{"
        "  tagName: 'SELECT', selectedIndex: -1,"
        "  get value() { return this.options[this.selectedIndex]?.value ?? ''; },"
        "  dispatchEvent(ev) { if (ev.type === 'change') { this.options[1].value = 'basic'; } },"
        "  options: ["
        "    { index: 0, value: 'basic', disabled: false, textContent: 'Basic', label: '', getAttribute: () => null, closest: () => null },"
        "    { index: 1, value: 'pro', disabled: false, textContent: 'Pro', label: '', getAttribute: () => null, closest: () => null }"
        "  ]"
        "}"
    )
    res_val = _run_js_decl(decl, mutating_val_select, "['pro']")
    assert res_val == {"ok": False, "reason": "selection-changed", "selected": "basic"}

    # Python wrapper must raise the distinct overridden-by-handler message (not option-not-found)
    def override_cdp(method, **params):
        if method == "Accessibility.getFullAXTree":
            return {"nodes": [_ax_node("1", "combobox", "Plan", value="Basic", backend_id=103)]}
        if method == "Runtime.callFunctionOn" and "selectedIndex" in str(params.get("functionDeclaration", "")):
            return {"result": {"value": {"ok": False, "reason": "selection-changed", "selected": "basic"}}}
        return page.cdp(method, **params)

    override_session = CdpSnapshotSession(override_cdp, page.current_tab)
    override_session.snapshot()
    with pytest.raises(RuntimeError, match="overridden by a page handler"):
        override_session.select_ref("e1", "pro")


def test_allow_activate_callable_respects_local_daemon_check():
    page = _FakeCdpPage()
    original_cdp = page.cdp

    def unfocused_cdp(method, **params):
        if method == "Runtime.callFunctionOn" and "activeElement" in str(params.get("functionDeclaration", "")):
            return {"result": {}}
        return original_cdp(method, **params)

    # Callable returning False (e.g. ACTIVATE_IF_CLOUD on a local Chrome daemon) must NEVER call Page.bringToFront
    called_with = []
    session = CdpSnapshotSession(
        unfocused_cdp,
        page.current_tab,
        allow_activate=lambda: (called_with.append(True), False)[1],
    )
    session.snapshot()
    with pytest.raises(StaleRefError, match="active focus unavailable"):
        session.type_ref("e2", "hello")
    assert len(called_with) == 1
    assert not any(m == "Page.bringToFront" for m, _ in page.calls)


def test_type_ref_clear_true_respects_allow_activate_callable():
    page = _FakeCdpPage()
    original_cdp = page.cdp

    def unfocused_cdp(method, **params):
        if method == "Runtime.callFunctionOn" and "activeElement" in str(params.get("functionDeclaration", "")):
            return {"result": {}}
        return original_cdp(method, **params)

    session = CdpSnapshotSession(unfocused_cdp, page.current_tab, allow_activate=lambda: False)
    session.snapshot()
    with pytest.raises(StaleRefError, match="active focus unavailable"):
        session.type_ref("e2", "hello", clear=True)
    assert not any(m == "Page.bringToFront" for m, _ in page.calls)


def test_live_element_label_skips_parent_containing_contenteditable_descendant():
    page = _FakeCdpPage()
    captured_fn = {}

    def cdp(method, **params):
        if method == "Accessibility.getFullAXTree":
            return {"nodes": [_ax_node("3", "button", "Wrapper", backend_id=103)]}
        if method == "Runtime.callFunctionOn" and "isSecret" in str(params.get("functionDeclaration", "")):
            captured_fn["decl"] = str(params["functionDeclaration"])
            return {"result": {"value": ""}}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    session.click_ref("e1")
    decl = captured_fn["decl"]
    wrapper_label = _run_js_decl(
        decl,
        "{ tagName: 'DIV', isContentEditable: false, innerText: 'secret draft buy now', textContent: 'secret draft buy now', querySelector: (s) => s.includes('contenteditable') ? {} : null, getAttribute: () => 'Wrapper Aria' }",
    )
    assert "secret draft" not in wrapper_label
    assert "buy now" not in wrapper_label
    assert wrapper_label == "Wrapper Aria"


def test_live_element_label_never_exposes_textarea_or_ancestor_textarea_text():
    page = _FakeCdpPage()
    captured_fn = {}

    def cdp(method, **params):
        if method == "Accessibility.getFullAXTree":
            return {"nodes": [_ax_node("3", "textbox", "Comment", backend_id=103)]}
        if method == "Runtime.callFunctionOn" and "isSecret" in str(params.get("functionDeclaration", "")):
            captured_fn["decl"] = str(params["functionDeclaration"])
            return {"result": {"value": ""}}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    session.click_ref("e1")
    decl = captured_fn["decl"]

    ta_label = _run_js_decl(
        decl,
        "{ tagName: 'TEXTAREA', value: 'place order note', innerText: 'place order note', textContent: 'place order note', getAttribute: () => 'Order Note' }",
    )
    assert "place order" not in ta_label
    assert ta_label == "Order Note"

    parent_ta_label = _run_js_decl(
        decl,
        "{ tagName: 'DIV', isContentEditable: false, innerText: 'secret textarea buy now', textContent: 'secret textarea buy now', querySelector: (s) => s.includes('textarea') ? {} : null, getAttribute: () => 'Form Section' }",
    )
    assert "secret textarea" not in parent_ta_label
    assert "buy now" not in parent_ta_label
    assert parent_ta_label == "Form Section"


@pytest.mark.parametrize("action", ["click", "type"])
@pytest.mark.parametrize("availability", [
    "ok", "zoomed", "pinched", "missing", "zero", "hidden", "probe-failed", "write-failed", "disabled",
])
def test_ref_actions_publish_best_effort_screen_cursor(monkeypatch, tmp_path, action, availability):
    page = _FakeCdpPage()
    events = []

    def cdp(method, **params):
        events.append((method, params))
        if method == "Runtime.evaluate":
            if availability == "probe-failed":
                raise TimeoutError("metrics unavailable")
            metrics = {"screenX": -800, "screenY": 0, "outerWidth": 1020, "innerWidth": 1000,
                       "outerHeight": 870, "innerHeight": 800}
            if availability == "hidden":
                return {"result": {"value": None}}
            if availability == "missing":
                del metrics["screenX"]
            if availability == "zero":
                metrics["innerHeight"] = 0
            if availability == "zoomed":
                metrics.update(innerWidth=800, innerHeight=640)
            return {"result": {"value": metrics}}
        if method == "Page.getLayoutMetrics":
            assert params == {"_response_timeout": 0.35}
            return {"cssVisualViewport": {"scale": 2 if availability == "pinched" else 1,
                                          "zoom": 1.25 if availability == "zoomed" else 1}}
        return page.cdp(method, **params)

    def pointer(home, **coords):
        events.append(("pointer", coords))
        assert home == tmp_path
        if availability == "write-failed":
            raise OSError("read-only directory")
        record_pointer_motion(home, **coords)

    monkeypatch.setattr("tools.browser_snapshot_cdp.record_pointer_motion", pointer)
    home = None if availability == "disabled" else tmp_path
    session = CdpSnapshotSession(cdp, page.current_tab, pointer_home=home)
    session.snapshot()
    if action == "click":
        assert session.click_ref("e3", confirmation_id=_approve_checkout(session))["coordinates"] == [60, 40]
        press, release = [i for i, (method, p) in enumerate(events)
                          if method == "Input.dispatchMouseEvent" and p["type"] != "mouseMoved"]
        assert events[press - 1][0] == "DOM.getNodeForLocation"
        dispatched = release
        assert page.modal_open
    else:
        assert session.type_ref("e1", "typed")["action"] == "type"
        dispatched = next(i for i, (method, _) in enumerate(events) if method == "Input.insertText")
        assert page.email == "typed"
    probes = [i for i, (method, _) in enumerate(events) if method == "Runtime.evaluate"]
    if availability == "disabled":
        assert not probes
    else:
        assert len(probes) == 1 and probes[0] > dispatched
    assert not any(method == "Page.bringToFront" for method, _ in events)
    pointers = [coords for method, coords in events if method == "pointer"]
    x, y = (-715, 110) if availability == "zoomed" else (-730, 100)
    expected = {"x": x, "y": y, "clicking": action == "click"}
    published = {"visual_only": True, "action_label": None if action == "click" else "typing"}
    assert pointers == ([expected | published]
                        if availability in {"ok", "zoomed", "write-failed"} else [])
    receipt_path = tmp_path / "browser-pointer.json"
    assert not (tmp_path / "cua-pointer.json").exists()
    if availability in {"ok", "zoomed"}:
        receipt = json.loads(receipt_path.read_text())
        assert {k: receipt[k] for k in expected} == expected
        assert receipt.keys() == {*expected, "seq", "expiresAt", "visual_expires_at", "action_label"}
        assert receipt["action_label"] == ("clicking" if action == "click" else "typing")
        assert receipt["visual_expires_at"] - receipt["expiresAt"] == pytest.approx(2250)
    else:
        assert not receipt_path.exists()


def test_hit_test_adds_scroll_offset_for_scrolled_pages_while_clicking_viewport_coords():
    """Scrolled pages: DOM.getNodeForLocation needs document coords (x+pageX, y+pageY),
    while Input.dispatchMouseEvent keeps viewport coords (x, y)."""
    calls = []
    nodes = [
        {"nodeId": "1", "role": {"value": "RootWebArea"}, "name": {"value": "Docs"}, "backendDOMNodeId": 1, "childIds": ["2"]},
        {"nodeId": "2", "role": {"value": "link"}, "name": {"value": "Splitting up"}, "backendDOMNodeId": 962, "childIds": []},
    ]

    def cdp(method, **params):
        calls.append((method, params))
        if method == "Page.getFrameTree":
            return {"frameTree": {"frame": {"id": "main", "url": "https://example.test/docs", "loaderId": "L1"}}}
        if method == "Target.getTargets":
            return {"targetInfos": []}
        if method == "Accessibility.getFullAXTree":
            return {"nodes": nodes}
        if method == "DOM.describeNode":
            return {"node": {"backendNodeId": params["backendNodeId"], "nodeName": "A"}}
        if method == "DOM.scrollIntoViewIfNeeded":
            return {}
        if method == "DOM.getBoxModel":
            # Viewport box centered at (505, 399) after scrolling down 6467px
            return {"model": {"content": [385, 389, 625, 389, 625, 409, 385, 409]}}
        if method == "Page.getLayoutMetrics":
            return {"cssLayoutViewport": {"pageX": 0, "pageY": 6467}}
        if method == "DOM.getNodeForLocation":
            if params["x"] == 505 and params["y"] == 6866:
                return {"backendNodeId": 962, "frameId": "main"}
            raise RuntimeError("CDP DOM.getNodeForLocation: No node found at given location")
        if method == "DOM.resolveNode":
            return {"object": {"objectId": "obj-962"}}
        if method == "Runtime.callFunctionOn":
            return {"result": {"value": "Splitting up"}}
        if method in ("Runtime.releaseObject", "Input.dispatchMouseEvent"):
            return {}
        raise AssertionError(f"Unexpected CDP call: {method} {params}")

    # Also verify /json/list 'id' key fallback (without 'targetId')
    session = CdpSnapshotSession(cdp, current_tab=lambda: {"id": "tab-json-list"})
    doc = session.snapshot()
    res = session.click_ref(f"{doc.snapshot_id}:e1")
    assert res["coordinates"] == [505, 399]
    presses = [p for m, p in calls if m == "Input.dispatchMouseEvent" and p.get("type") == "mousePressed"]
    assert presses and presses[0]["x"] == 505 and presses[0]["y"] == 399
    hits = [p for m, p in calls if m == "DOM.getNodeForLocation"]
    assert all(h["x"] == 505 and h["y"] == 6866 for h in hits)


def test_sticky_header_occlusion_retries_centered_scroll_before_failing():
    """If scrollIntoViewIfNeeded leaves target under a sticky header, center once and succeed."""
    centered = {"done": False}
    nodes = [
        {"nodeId": "1", "role": {"value": "RootWebArea"}, "name": {"value": "Shop"}, "backendDOMNodeId": 1, "childIds": ["2"]},
        {"nodeId": "2", "role": {"value": "button"}, "name": {"value": "Filter"}, "backendDOMNodeId": 42, "childIds": []},
    ]

    def cdp(method, **params):
        if method == "Page.getFrameTree":
            return {"frameTree": {"frame": {"id": "main", "url": "https://shop.test", "loaderId": "L1"}}}
        if method == "Target.getTargets":
            return {"targetInfos": []}
        if method == "Accessibility.getFullAXTree":
            return {"nodes": nodes}
        if method == "DOM.describeNode":
            return {"node": {"backendNodeId": params["backendNodeId"], "nodeName": "BUTTON"}}
        if method == "DOM.scrollIntoViewIfNeeded":
            return {}
        if method == "DOM.getBoxModel":
            y = 400 if centered["done"] else 20
            return {"model": {"content": [100, y - 10, 200, y - 10, 200, y + 10, 100, y + 10]}}
        if method == "Page.getLayoutMetrics":
            return {"cssLayoutViewport": {"pageX": 0, "pageY": 500}}
        if method == "DOM.getNodeForLocation":
            if not centered["done"]:
                return {"backendNodeId": 999, "frameId": "main"}  # sticky header at y=20!
            return {"backendNodeId": 42, "frameId": "main"}
        if method == "DOM.resolveNode":
            return {"object": {"objectId": f"obj-{params['backendNodeId']}"}}
        if method == "Runtime.callFunctionOn":
            decl = params.get("functionDeclaration", "")
            if "scrollIntoView" in decl:
                centered["done"] = True
                return {"result": {"value": None}}
            if "contains" in decl:
                return {"result": {"value": False}}
            return {"result": {"value": "Filter"}}
        if method in ("Runtime.releaseObject", "Input.dispatchMouseEvent"):
            return {}
        raise AssertionError(f"Unexpected CDP call: {method} {params}")

    session = CdpSnapshotSession(cdp, current_tab=lambda: {"targetId": "t1"})
    doc = session.snapshot()
    res = session.click_ref(f"{doc.snapshot_id}:e1")
    assert centered["done"] is True
    assert res["coordinates"] == [150, 400]


def test_snapshot_registry_thread_safety_across_parallel_tabs():
    """Concurrent threads sharing one SnapshotRegistry across 4 tabs issue unique IDs with zero cross-tab leaks."""
    import concurrent.futures
    import threading
    from tools.browser_snapshot_diff import SnapshotRegistry, build_ax_snapshot

    reg = SnapshotRegistry()
    barrier = threading.Barrier(4)

    def worker(tab_idx: int) -> list[str]:
        barrier.wait(timeout=5)
        issued = []
        tid = f"tab-{tab_idx}"
        fid = f"frame-{tab_idx}"
        for step in range(25):
            raw = [
                {"nodeId": "1", "role": {"value": "RootWebArea"}, "name": {"value": tid}, "backendDOMNodeId": 1, "childIds": ["2"]},
                {"nodeId": "2", "role": {"value": "button"}, "name": {"value": f"Btn-{tab_idx}-{step}"}, "backendDOMNodeId": 100 + tab_idx, "childIds": []},
            ]
            doc = build_ax_snapshot(raw, target_id=tid, frame_id=fid, document_generation=step + 1, url=f"https://tab{tab_idx}.test/{step}")
            saved = reg.register(doc)
            issued.append(saved.snapshot_id)
            resolved = reg.resolve_ref(f"{saved.snapshot_id}:e1", target_id=tid, frame_id=fid, document_generation=step + 1, current_url=f"https://tab{tab_idx}.test/{step}")
            assert resolved.backend_node_id == 100 + tab_idx
        return issued

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        all_ids = [sid for res in [f.result() for f in [pool.submit(worker, i) for i in range(4)]] for sid in res]
    assert len(all_ids) == 100
    assert len(set(all_ids)) == 100
