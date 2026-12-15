"""Tests for compact interactive AX snapshot, virtual ref IDs, fail-closed ref resolution,
Action-plus-Diff, and browser_use_shot helper wiring (tools/browser_snapshot_diff.py).
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from tools.browser_snapshot_cdp import CdpSnapshotSession, install_snapshot_helpers
from tools.browser_snapshot_diff import (
    RefNotFoundError,
    SnapshotRegistry,
    StaleRefError,
    build_ax_snapshot,
    diff_snapshots,
)
from tools import browser_use_shot


def _ax_node(
    node_id: str,
    role: str,
    name: str = "",
    *,
    value: str = "",
    backend_id: int | None = None,
    ignored: bool = False,
    props: dict[str, Any] | None = None,
    frame_id: str | None = None,
    child_ids: list[str] | None = None,
) -> dict[str, Any]:
    node: dict[str, Any] = {
        "nodeId": node_id,
        "ignored": ignored,
        "role": {"type": "role", "value": role},
        "name": {"type": "computedString", "value": name},
    }
    if value:
        node["value"] = {"type": "string", "value": value}
    if backend_id is not None:
        node["backendDOMNodeId"] = backend_id
    if props:
        node["properties"] = [{"name": k, "value": {"type": "boolean", "value": v}} for k, v in props.items()]
    if frame_id is not None:
        node["frameId"] = frame_id
    if child_ids is not None:
        node["childIds"] = child_ids
    return node


def test_compact_snapshot_interactive_only_and_deterministic_refs():
    raw = [
        _ax_node("1", "RootWebArea", "Shop", child_ids=["2", "3", "4", "5"]),
        _ax_node("2", "heading", "Checkout", backend_id=10),
        _ax_node("3", "generic", "", backend_id=11),
        _ax_node("4", "textbox", "Email", value="a@b.com", backend_id=12, props={"required": True, "focused": True}),
        _ax_node("5", "button", "Pay Now", backend_id=13),
        _ax_node("6", "button", "Hidden", backend_id=14, ignored=True),
    ]

    snap_interactive = build_ax_snapshot(
        raw,
        target_id="T1",
        frame_id="F0",
        document_generation=1,
        url="https://shop.example/checkout",
        interactive_only=True,
    )
    assert [n.ref for n in snap_interactive.nodes] == ["e1", "e2"]
    assert snap_interactive.nodes[0].role == "textbox"
    assert snap_interactive.nodes[0].states == ("focused", "required")
    assert snap_interactive.focused_ref == "e1"
    assert snap_interactive.nodes[1].role == "button"
    assert snap_interactive.nodes[1].name == "Pay Now"

    text = snap_interactive.format_text()
    assert '[e1] textbox "Email" value="a@b.com" (focused, required)' in text
    assert '[e2] button "Pay Now"' in text
    assert "Checkout" not in text
    assert "Hidden" not in text

    snap_full = build_ax_snapshot(
        raw,
        target_id="T1",
        frame_id="F0",
        document_generation=1,
        url="https://shop.example/checkout",
        interactive_only=False,
    )
    assert [n.ref for n in snap_full.nodes] == ["e1", "e2", "e3"]
    assert snap_full.nodes[0].role == "heading"
    assert snap_full.nodes[0].name == "Checkout"


def test_iframe_scoped_virtual_refs_are_deterministic():
    main_nodes = [
        _ax_node("1", "button", "Main Submit", backend_id=100),
    ]
    iframe_a = [
        _ax_node("10", "textbox", "Card Number", backend_id=201),
        _ax_node("11", "button", "Confirm 3DS", backend_id=202),
    ]
    iframe_b = [
        _ax_node("20", "checkbox", "Accept Terms", backend_id=301, props={"checked": True}),
    ]

    snap = build_ax_snapshot(
        main_nodes,
        target_id="T1",
        frame_id="F_MAIN",
        document_generation=1,
        iframe_trees={"F_STRIPE": iframe_a, "F_TERMS": iframe_b},
    )
    assert [(n.ref, n.frame_id, n.name) for n in snap.nodes] == [
        ("e1", "F_MAIN", "Main Submit"),
        ("f1e1", "F_STRIPE", "Card Number"),
        ("f1e2", "F_STRIPE", "Confirm 3DS"),
        ("f2e1", "F_TERMS", "Accept Terms"),
    ]


def test_registry_fails_closed_on_fresh_snapshot_generation_and_navigation():
    reg = SnapshotRegistry()
    snap1 = build_ax_snapshot(
        [
            _ax_node("1", "button", "First", backend_id=10),
            _ax_node("2", "button", "Second", backend_id=11),
        ],
        target_id="T1",
        frame_id="F0",
        document_generation=1,
        url="https://example.com/step1",
        snapshot_id="s1",
    )
    reg.register(snap1)

    # Valid lookup succeeds
    resolved = reg.resolve_ref("e2", target_id="T1", frame_id="F0", document_generation=1, current_url="https://example.com/step1")
    assert resolved.backend_node_id == 11

    # Fresh snapshot with fewer elements invalidates e2
    snap2 = build_ax_snapshot(
        [_ax_node("1", "button", "Only One", backend_id=10)],
        target_id="T1",
        frame_id="F0",
        document_generation=1,
        url="https://example.com/step1",
        snapshot_id="s2",
    )
    reg.register(snap2)
    with pytest.raises(StaleRefError, match="invalidated by newer snapshot"):
        reg.resolve_ref("e2", target_id="T1", frame_id="F0", document_generation=1, current_url="https://example.com/step1")

    # Document generation mismatch fails closed
    with pytest.raises(StaleRefError, match="document generation changed"):
        reg.resolve_ref("e1", target_id="T1", frame_id="F0", document_generation=2, current_url="https://example.com/step1")

    # URL navigation mismatch fails closed
    with pytest.raises(StaleRefError, match="page navigated"):
        reg.resolve_ref("e1", target_id="T1", frame_id="F0", document_generation=1, current_url="https://example.com/step2")

    # Explicit invalidation fails closed
    assert reg.invalidate("T1", "F0", reason="frame navigated") == 1
    with pytest.raises(StaleRefError, match="frame navigated"):
        reg.resolve_ref("e1", target_id="T1", frame_id="F0", document_generation=1)

    # Unknown / malformed ref fails closed with RefNotFoundError
    reg.register(snap2)
    with pytest.raises(RefNotFoundError):
        reg.resolve_ref("e99", target_id="T1", frame_id="F0", document_generation=1)
    with pytest.raises(RefNotFoundError):
        reg.resolve_ref("not-a-ref", target_id="T1", frame_id="F0", document_generation=1)


def test_action_plus_diff_reports_only_added_removed_changed_and_focus():
    before = build_ax_snapshot(
        [
            _ax_node("1", "textbox", "Email", value="", backend_id=10, props={"focused": True}),
            _ax_node("2", "button", "Open Modal", backend_id=11),
            _ax_node("3", "link", "Unchanged Link", backend_id=12),
        ],
        target_id="T1",
        frame_id="F0",
        document_generation=1,
        url="https://example.com/form",
        snapshot_id="s1",
    )
    after = build_ax_snapshot(
        [
            _ax_node("1", "textbox", "Email", value="leon@phullcutz.de", backend_id=10),
            _ax_node("3", "link", "Unchanged Link", backend_id=12),
            _ax_node("4", "button", "Confirm", backend_id=13, props={"focused": True}),
        ],
        target_id="T1",
        frame_id="F0",
        document_generation=1,
        url="https://example.com/form",
        snapshot_id="s2",
    )

    diff = diff_snapshots(before, after)
    assert diff.has_changes() is True
    assert diff.navigated is False
    assert [n.name for n in diff.added] == ["Confirm"]
    assert [n.name for n in diff.removed] == ["Open Modal"]
    assert len(diff.changed) == 2
    assert diff.changed[0].after.name == "Email"

    rendered = diff.format_text()
    assert 'ref=e3->e2 backendDOMNodeId=12' in rendered
    assert '* focus: [e1] textbox "Email" (focused) -> [e3] button "Confirm" (focused)' in rendered
    assert '- [e2] button "Open Modal"' in rendered
    assert '+ [e3] button "Confirm" (focused)' in rendered
    assert '~ [e1] textbox "Email" value=""->"leon@phullcutz.de" -(focused)' in rendered

    # No-op diff renders compactly
    noop = diff_snapshots(after, after)
    assert noop.has_changes() is False
    assert noop.format_text() == "(no changes)"


class _FakeCdpPage:
    """Minimal in-memory CDP server simulating AX tree, DOM box/focus, input, and navigation."""

    def __init__(self) -> None:
        self.url = "https://shop.example/cart"
        self.loader = "loader-1"
        self.email = ""
        self.country = "DE"
        self.focused: int | None = None
        self.modal_open = False
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def current_tab(self) -> dict[str, Any]:
        return {"targetId": "TAB-1", "url": self.url}

    def _nodes(self) -> list[dict[str, Any]]:
        nodes = [
            _ax_node("1", "textbox", "Email", value=self.email, backend_id=101,
                     props={"focused": True} if self.focused == 101 else None),
            _ax_node("2", "combobox", "Country", value=self.country, backend_id=102,
                     props={"focused": True} if self.focused == 102 else None),
            _ax_node("3", "button", "Checkout", backend_id=103,
                     props={"focused": True} if self.focused == 103 else None),
        ]
        if self.modal_open:
            nodes.append(_ax_node("4", "button", "Confirm Order", backend_id=104, props={"focused": True}))
        return nodes

    def cdp(self, method: str, **params: Any) -> dict[str, Any]:
        self.calls.append((method, params))
        if method == "Page.getFrameTree":
            return {"frameTree": {"frame": {"id": "FRAME-MAIN", "url": self.url, "loaderId": self.loader}, "childFrames": []}}
        if method == "Accessibility.getFullAXTree":
            return {"nodes": self._nodes()}
        if method == "Target.getTargets":
            return {"targetInfos": []}
        if method == "DOM.describeNode":
            backend_id = params.get("backendNodeId")
            if backend_id is None:
                backend_id = int(params["objectId"].removeprefix("obj-"))
            return {"node": {"backendNodeId": backend_id}}
        if method == "DOM.getNodeForLocation":
            return {"backendNodeId": 103}
        if method == "Runtime.releaseObject":
            return {}
        if method == "DOM.scrollIntoViewIfNeeded":
            return {}
        if method == "DOM.getBoxModel":
            return {"model": {"content": [10, 20, 110, 20, 110, 60, 10, 60]}}
        if method == "Input.dispatchMouseEvent":
            if params.get("type") == "mouseReleased":
                self.modal_open = True
                self.focused = 104
            return {}
        if method == "DOM.focus":
            self.focused = params["backendNodeId"]
            return {}
        if method == "Input.insertText":
            if self.focused == 101:
                self.email += params["text"]
            return {}
        if method == "DOM.resolveNode":
            return {"object": {"objectId": f"obj-{params['backendNodeId']}"}}
        if method == "Runtime.callFunctionOn":
            if "root.activeElement" in params["functionDeclaration"]:
                return {"result": {"objectId": f"obj-{self.focused}"} if self.focused is not None else {}}
            args = params.get("arguments") or []
            if args and params.get("objectId") == "obj-102":
                self.country = str(args[0]["value"])
            elif params.get("objectId") == "obj-101":
                self.email = ""
            return {"result": {"type": "boolean", "value": True}}
        raise AssertionError(f"Unexpected CDP call: {method} {params}")


def test_cdp_snapshot_session_click_type_select_and_stale_ref_after_navigation():
    page = _FakeCdpPage()
    session = CdpSnapshotSession(page.cdp, page.current_tab)

    snap = session.snapshot()
    assert [n.ref for n in snap.nodes] == ["e1", "e2", "e3"]

    # Type into e1 -> compact diff shows only Email value + focus change (not Country or Checkout)
    typed = session.type_ref("e1", "buyer@example.com")
    assert typed["action"] == "type"
    assert typed["has_changes"] is True
    assert 'value=""->"buyer@example.com"' in typed["diff"]
    assert "Country" not in typed["diff"]

    # Select on e2 -> compact diff shows only Country change
    selected = session.select_ref("e2", "AT")
    assert selected["action"] == "select"
    assert 'value="DE"->"AT"' in selected["diff"]
    assert "Checkout" not in selected["diff"]

    # Click e3 -> modal opens, diff shows added Confirm Order button
    clicked = session.click_ref("e3", allow_sensitive=True)
    assert clicked["action"] == "click"
    assert clicked["coordinates"] == [60.0, 40.0]
    assert '+ [e4] button "Confirm Order" (focused)' in clicked["diff"]

    # Navigate page externally -> clicking e4 must FAIL CLOSED with StaleRefError (never click!)
    page.url = "https://shop.example/thank-you"
    calls_before = len(page.calls)
    with pytest.raises(StaleRefError, match="document generation changed|page navigated"):
        session.click_ref("e4")
    # Ensure no mouse event was dispatched after the stale check failed
    dispatched = [m for m, _ in page.calls[calls_before:] if m == "Input.dispatchMouseEvent"]
    assert dispatched == []


def test_browser_use_shot_install_wires_snapshot_helpers_without_clobbering_user_helpers():
    page = _FakeCdpPage()
    custom_fn = lambda: "user-override"
    helpers = SimpleNamespace(
        cdp=page.cdp,
        current_tab=page.current_tab,
        capture_screenshot=lambda: None,
        new_tab=lambda url="about:blank": None,
        click_ref=custom_fn,  # user-defined helper must be preserved
    )

    browser_use_shot.install(helpers, activate=browser_use_shot.ACTIVATE_NEVER)
    assert callable(helpers.ax_snapshot)
    assert callable(helpers.type_ref)
    assert callable(helpers.select_ref)
    assert helpers.click_ref is custom_fn

    snap_text = helpers.ax_snapshot()
    assert '[e1] textbox "Email"' in snap_text
    assert '[e3] button "Checkout"' in snap_text

    # Direct installer on a clean helpers namespace binds all 4 helpers
    clean_helpers = SimpleNamespace(cdp=page.cdp, current_tab=page.current_tab)
    install_snapshot_helpers(clean_helpers)
    clean_helpers.ax_snapshot()
    res = clean_helpers.click_ref("e3", allow_sensitive=True)
    assert res["action"] == "click"
    assert "Confirm Order" in res["diff"]

def test_reorder_reports_remapping_and_rejects_old_snapshot_refs():
    page = _FakeCdpPage()
    session = CdpSnapshotSession(page.cdp, page.current_tab)
    before = session.snapshot()
    original_nodes = page._nodes
    page._nodes = lambda: list(reversed(original_nodes()))
    after = session.snapshot()
    delta = diff_snapshots(before, after)
    assert delta.has_changes()
    assert "ref=e3->e1 backendDOMNodeId=103" in delta.format_text()
    assert "ref=e1->e3 backendDOMNodeId=101" in delta.format_text()
    for ref in (f"{before.snapshot_id}:e1", "e1"):
        with pytest.raises(StaleRefError, match="snapshot changed|ordinal remapped"):
            session.click_ref(ref)
    # Explicit current-snapshot resolution still permits the intended element.
    assert session.click_ref(f"{after.snapshot_id}:e1")["action"] == "click"


@pytest.mark.parametrize("frame,change", [
    ("FRAME-MAIN", "reload"), ("CHILD", "reload"),
    ("CHILD", "replace"), ("FRAME-MAIN", "missing"),
    ("CHILD", "missing"), ("FRAME-MAIN", "target"),
])
def test_real_loader_and_target_identity_fails_closed(frame, change):
    page = _FakeCdpPage()
    changed = False

    def cdp(method, **params):
        if method == "Page.getFrameTree":
            main = {"id": "FRAME-MAIN", "loaderId": "L-main", "url": page.url}
            child = {"id": "CHILD", "loaderId": "L-child", "url": page.url}
            selected = main if frame == "FRAME-MAIN" else child
            if changed:
                if change == "reload":
                    selected["loaderId"] += "-new"
                elif change == "replace":
                    selected["id"] = "REPLACED"
                elif change == "missing":
                    selected.pop("loaderId")
            return {"frameTree": {"frame": main, "childFrames": [{"frame": child}]}}
        if method == "Accessibility.getFullAXTree" and params.get("frameId"):
            return {"nodes": [_ax_node("child", "button", "Child", backend_id=201)]}
        return page.cdp(method, **params)

    def current_tab():
        return {"targetId": "NEW" if changed and change == "target" else "TAB-1"}

    session = CdpSnapshotSession(cdp, current_tab)
    session.snapshot()
    changed = True
    with pytest.raises(StaleRefError):
        session.click_ref("e1" if frame == "FRAME-MAIN" else "f1e1")
    assert not any(m == "Input.dispatchMouseEvent" for m, _ in page.calls)


@pytest.mark.parametrize("failure", ["missing-loader", "missing-target", "detached", "occluded"])
def test_missing_identity_detached_and_occluded_refs_never_click(failure):
    page = _FakeCdpPage()
    acting = False

    def cdp(method, **params):
        if failure == "missing-loader" and method == "Page.getFrameTree":
            return {"frameTree": {"frame": {"id": "FRAME-MAIN", "url": page.url}}}
        if acting and method == "DOM.describeNode" and failure == "detached":
            raise RuntimeError("Node detached")
        if acting and method == "DOM.getNodeForLocation" and failure == "occluded":
            return {"backendNodeId": 999}
        if method == "Runtime.callFunctionOn" and failure == "occluded":
            return {"result": {"value": False}}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, dict if failure == "missing-target" else page.current_tab)
    session.snapshot()
    acting = True
    with pytest.raises((StaleRefError, RuntimeError), match="identity|available|occluded"):
        session.click_ref("e3", allow_sensitive=True)
    assert not any(m == "Input.dispatchMouseEvent" for m, _ in page.calls)


@pytest.mark.parametrize("routed", [False, True])
def test_oopif_is_reported_or_queried_via_explicit_target_route(routed):
    page = _FakeCdpPage()

    def cdp(method, **params):
        if method == "Page.getFrameTree":
            tree = page.cdp(method, **params)
            tree["frameTree"]["childFrames"] = [{"frame": {"id": "OOPIF", "loaderId": "L-child"}}]
            return tree
        if method == "Accessibility.getFullAXTree" and params.get("frameId"):
            raise RuntimeError("cross-origin target unavailable on main session")
        return page.cdp(method, **params)

    route_calls = []

    def child_cdp(method, **params):
        route_calls.append(method)
        if method == "Target.getTargetInfo":
            return {"targetInfo": {"targetId": "OOPIF"}}
        if method == "Page.getFrameTree":
            return {"frameTree": {"frame": {"id": "OOPIF", "loaderId": "L-child"}}}
        if method == "Accessibility.getFullAXTree":
            return {"nodes": [_ax_node("child", "textbox", "Child", backend_id=201)]}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab,
                                 cdp_for_target=(lambda target: child_cdp) if routed else None)
    doc = session.snapshot()
    if routed:
        child = doc.get_ref("f1e1")
        assert child is not None
        assert child.backend_node_id == 201
        assert not doc.skipped_frames
        assert session.type_ref("f1e1", "hello")["action"] == "type"
        assert "DOM.describeNode" in route_calls
        assert "Input.insertText" in route_calls
    else:
        assert "OOPIF" in doc.to_dict()["skipped_frames"]
        assert "frame OOPIF unavailable: cross-origin" in doc.format_text()


@pytest.mark.parametrize("action,error", [
    ("clear", "exception"), ("clear", "not-cleared"),
    ("select", "unsupported-control"), ("select", "option-not-found"),
    ("select", "exception"), ("clear", "missing-object"),
])
def test_dom_function_failures_release_objects_and_abort_action(action, error):
    page = _FakeCdpPage()
    calls = []

    def cdp(method, **params):
        calls.append((method, params))
        if method == "DOM.resolveNode" and error == "missing-object":
            return {"object": {}}
        if method == "Runtime.callFunctionOn" and params.get("returnByValue"):
            if error == "not-cleared":
                return {"result": {"value": False}}
            return {"exceptionDetails": {"text": error}}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    with pytest.raises(RuntimeError):
        if action == "clear":
            session.type_ref("e1", "never inserted", clear=True)
        else:
            session.select_ref("e2", "AT")
    releases = [p for m, p in calls if m == "Runtime.releaseObject"]
    assert len(releases) == (0 if error == "missing-object" else 1)
    assert not any(m == "Input.insertText" for m, _ in calls)


def test_clear_success_is_verified_and_object_released():
    page = _FakeCdpPage()
    page.email = "old"
    session = CdpSnapshotSession(page.cdp, page.current_tab)
    session.snapshot()
    session.type_ref("e1", "new", clear=True)
    assert page.email == "new"
    assert [p for m, p in page.calls if m == "Runtime.releaseObject"] == [{"objectId": "obj-101"}] * 2

def test_two_ordinal_refs_swap_is_visible_and_snapshot_bound_resolution_is_strict():
    reg = SnapshotRegistry()
    raw = [_ax_node("a", "button", "A", backend_id=10), _ax_node("b", "button", "B", backend_id=11)]
    kw: dict[str, Any] = dict(target_id="T", frame_id="F", document_generation=1)
    before = reg.register(build_ax_snapshot(raw, snapshot_id="repeated-label", **kw))
    after = reg.register(build_ax_snapshot(list(reversed(raw)), snapshot_id="repeated-label", **kw))
    text = diff_snapshots(before, after).format_text()
    assert "ref=e2->e1 backendDOMNodeId=11" in text
    assert "ref=e1->e2 backendDOMNodeId=10" in text
    for ref in ("e1", "e2", f"{before.snapshot_id}:e1", f"{before.snapshot_id}:e2"):
        with pytest.raises(StaleRefError, match="Re-snapshot"):
            reg.resolve_ref(ref, **kw)
    assert reg.resolve_ref("e1", snapshot_id=after.snapshot_id, **kw).backend_node_id == 11


def test_click_descendant_hit_is_allowed_and_remote_handles_are_released():
    page = _FakeCdpPage()

    def cdp(method, **params):
        if method == "DOM.getNodeForLocation":
            return {"backendNodeId": 999}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    assert session.click_ref("e3", allow_sensitive=True)["action"] == "click"
    released = [p["objectId"] for m, p in page.calls if m == "Runtime.releaseObject"]
    assert released == ["obj-103", "obj-999"] * 2


def test_deleted_ordinal_is_retired_even_if_it_returns_after_a_gap():
    page = _FakeCdpPage()
    session = CdpSnapshotSession(page.cdp, page.current_tab)
    original_nodes = page._nodes
    before = session.snapshot()
    page._nodes = lambda: original_nodes()[:2]
    session.snapshot()
    page._nodes = original_nodes
    after = session.snapshot()

    for ref in ("e3", f"{before.snapshot_id}:e3"):
        with pytest.raises(StaleRefError):
            session.click_ref(ref)
    assert not any(m == "Input.dispatchMouseEvent" for m, _ in page.calls)
    assert session.click_ref(f"{after.snapshot_id}:e3")["action"] == "click"


def test_an_old_call_cannot_authorize_the_same_ordinal_in_a_new_call():
    page = _FakeCdpPage()
    old = CdpSnapshotSession(page.cdp, page.current_tab).snapshot()
    new_session = CdpSnapshotSession(page.cdp, page.current_tab)
    new = new_session.snapshot()
    assert old.snapshot_id != new.snapshot_id
    with pytest.raises(StaleRefError, match="issuing snapshot"):
        new_session.click_ref(f"{old.snapshot_id}:e3")
    assert not any(m == "Input.dispatchMouseEvent" for m, _ in page.calls)


def test_hover_retargeting_does_not_dispatch_a_mouse_press():
    page = _FakeCdpPage()
    moved = False

    def cdp(method, **params):
        nonlocal moved
        if method == "DOM.getNodeForLocation" and moved:
            return {"backendNodeId": 999}
        if method == "Input.dispatchMouseEvent" and params.get("type") == "mouseMoved":
            moved = True
        if method == "Runtime.callFunctionOn":
            return {"result": {"value": False}}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    with pytest.raises((RuntimeError, StaleRefError), match="intercepted|changed"):
        session.click_ref("e3", allow_sensitive=True)
    assert [p["type"] for m, p in page.calls if m == "Input.dispatchMouseEvent"] == ["mouseMoved"]


@pytest.mark.parametrize("redirect_on", ["focus", "clear"])
def test_focus_redirect_does_not_insert_text(redirect_on):
    page = _FakeCdpPage()
    page.email = "original"

    def cdp(method, **params):
        result = page.cdp(method, **params)
        if redirect_on == "focus" and method == "DOM.focus":
            page.focused = 102
        if redirect_on == "clear" and method == "Runtime.callFunctionOn" and "this.value = ''" in params["functionDeclaration"]:
            page.focused = 102
        return result

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    with pytest.raises(StaleRefError, match="focus"):
        session.type_ref("e1", "must not leave the intended field", clear=True)
    assert not any(m == "Input.insertText" for m, _ in page.calls)
    if redirect_on == "focus":
        assert page.email == "original"


def test_same_url_reload_with_identical_ax_tree_reports_document_change():
    page = _FakeCdpPage()

    def cdp(method, **params):
        if method == "Input.dispatchMouseEvent" and params.get("type") == "mouseReleased":
            page.loader = "loader-2"
            return {}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    before = session.snapshot()
    result = session.click_ref("e3", allow_sensitive=True)
    assert result["navigated"] and result["has_changes"]
    assert "document generation changed" in result["diff"]
    assert "(no changes)" not in result["diff"]
    with pytest.raises(StaleRefError):
        session.click_ref(f"{before.snapshot_id}:e3")


@pytest.mark.parametrize("omit_from_main", [False, True])
def test_oopif_route_must_prove_its_own_frame_even_if_main_has_the_old_loader(omit_from_main):
    page = _FakeCdpPage()
    route_alive = True

    def cdp(method, **params):
        if method == "Target.getTargets":
            return {"targetInfos": [{"type": "iframe", "targetId": "OOPIF"},
                                    {"type": "iframe", "targetId": "OTHER-TAB-FRAME"}]}
        if method == "DOM.getFrameOwner":
            if params["frameId"] != "OOPIF":
                raise RuntimeError("Frame belongs to another tab")
            return {"backendNodeId": 300}
        if method == "Page.getFrameTree" and not omit_from_main:
            tree = page.cdp(method, **params)
            tree["frameTree"]["childFrames"] = [{"frame": {"id": "OOPIF", "loaderId": "L-child"}}]
            return tree
        if method == "Accessibility.getFullAXTree" and params.get("frameId"):
            raise RuntimeError("Requires its own session")
        return page.cdp(method, **params)

    route_calls = []

    def child_cdp(method, **params):
        route_calls.append(method)
        if method == "Target.getTargetInfo":
            return {"targetInfo": {"targetId": "OOPIF"}}
        if method == "Page.getFrameTree":
            frame_id = "OOPIF" if route_alive else "FRAME-MAIN"
            return {"frameTree": {"frame": {"id": frame_id, "loaderId": "L-child"}}}
        if method == "Accessibility.getFullAXTree":
            return {"nodes": [_ax_node("child", "textbox", "Child", backend_id=201)]}
        return page.cdp(method, **params)

    def for_target(target):
        assert target == "OOPIF"
        return child_cdp

    session = CdpSnapshotSession(cdp, page.current_tab, cdp_for_target=for_target)
    doc = session.snapshot()
    assert doc.get_ref("f1e1") is not None
    assert not doc.skipped_frames
    route_alive = False
    with pytest.raises(StaleRefError, match="identity"):
        session.type_ref("f1e1", "do not insert")
    assert "DOM.focus" not in route_calls
    assert "Input.insertText" not in route_calls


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
        session.click_ref("e3", allow_sensitive=True)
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

    confirmed = session.click_ref("e1", allow_sensitive=True)
    assert confirmed.get("blocked") is not True
    assert confirmed["action"] == "click"
    assert any(m == "Input.dispatchMouseEvent" for m, _ in page.calls)


def test_advisory_sensitive_guard_rechecks_live_dom_label_after_hover():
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
    assert blocked["advisory"] is True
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
