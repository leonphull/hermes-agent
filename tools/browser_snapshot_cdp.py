"""CDP capture, live ref checks, and browser-harness action bindings."""

from __future__ import annotations

import contextlib
import math
from collections.abc import Iterator
from contextvars import ContextVar
from dataclasses import replace
from functools import wraps
from pathlib import Path
from typing import Any, Callable, Mapping, Optional, Sequence

from . import orbit_safety_gate as orbit
from .computer_use import cua_safety
from .browser_snapshot_diff import (
    CompactAXNode,
    SnapshotDocument,
    SnapshotRegistry,
    StaleRefError,
    build_ax_snapshot,
    diff_snapshots,
    match_sensitive_text,
)
from .cua_pointer_receipt import record_pointer_motion


def _quad_center(quad: Sequence[float]) -> tuple[float, float]:
    xs = quad[0::2]
    ys = quad[1::2]
    return (sum(xs) / len(xs), sum(ys) / len(ys))


_Cdp = Callable[..., dict[str, Any]]
_FrameIdentity = tuple[str, str, str]  # CDP target, frame and loader IDs
_CDP_ERRORS = (RuntimeError, OSError, KeyError, TimeoutError)
_ACTIVE_ELEMENT = """function() {
    const doc = this.ownerDocument;
    if (!doc.hasFocus()) return null;
    let root = this.getRootNode();
    let active = root.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    // Walk outward from this node so even a closed shadow root can be checked.
    while (root !== doc) {
        if (!root.host) return null;
        const host = root.host;
        root = host.getRootNode();
        if (root.activeElement !== host) return null;
    }
    return active;
}"""


_WINDOW_FIELDS = ("screenX", "screenY", "outerWidth", "innerWidth", "outerHeight", "innerHeight")
_WINDOW_METRICS = (
    "document.visibilityState === 'visible' && document.hasFocus() ? ({"
    + ", ".join(f"{key}: window.{key}" for key in _WINDOW_FIELDS)
    + "}) : null"
)


def _screen_point(cdp: _Cdp, x: float, y: float) -> tuple[float, float] | None:
    response = cdp("Runtime.evaluate", expression=_WINDOW_METRICS, returnByValue=True,
                   silent=True, timeout=150, _response_timeout=0.35)
    metrics = response.get("result", {}).get("value")
    if not isinstance(metrics, dict) or response.get("exceptionDetails"):
        return None
    values = tuple(metrics.get(key) for key in _WINDOW_FIELDS)
    if any(type(value) not in (int, float) or not math.isfinite(value) for value in values):
        return None
    origin_x, origin_y, outer_w, inner_w, outer_h, inner_h = values
    if not (0 <= x < inner_w and 0 <= y < inner_h):
        return None
    viewport = cdp("Page.getLayoutMetrics", _response_timeout=0.35).get("cssVisualViewport")
    if not isinstance(viewport, dict) or viewport.get("scale") != 1:
        return None  # Pinch zoom changes the visual origin; do not guess.
    zoom = viewport.get("zoom", 1)
    if type(zoom) not in (int, float) or not math.isfinite(zoom) or zoom <= 0:
        return None
    chrome_w, chrome_h = outer_w - inner_w * zoom, outer_h - inner_h * zoom
    if chrome_w < -1 or chrome_h < -1:
        return None
    # Approximate symmetric window chrome; most of the vertical delta is above the viewport.
    side = max(0, chrome_w / 2)
    top = max(0, chrome_h - side)
    return origin_x + side + x * zoom, origin_y + top + y * zoom


def _publish_pointer(
    cdp: _Cdp, home: Path, *, clicking: bool, point: tuple[int, int] | None = None, backend_id: int | None = None,
) -> None:
    # Cosmetic only: transport, geometry and receipt failures must never fail an input action.
    with contextlib.suppress(Exception):
        if point is None:
            model = cdp("DOM.getBoxModel", backendNodeId=backend_id, _response_timeout=0.35).get("model", {})
            point = _quad_center(model.get("content") or model["border"])
        if coords := _screen_point(cdp, *point):
            record_pointer_motion(
                home, x=coords[0], y=coords[1], clicking=clicking, visual_only=True,
                action_label=None if clicking else "typing",
            )


def _collect_loaders(tree: Mapping[str, Any], out: dict[str, str]) -> None:
    frame = tree.get("frame", {})
    if frame.get("id"):
        out[str(frame["id"])] = str(frame.get("loaderId") or "")
    for child in tree.get("childFrames", ()):
        _collect_loaders(child, out)


def _routed_identity(route: _Cdp, frame_id: str) -> _FrameIdentity:
    """Only a dedicated session's own root frame can prove an OOPIF's loader."""
    info = route("Target.getTargetInfo", targetId=frame_id).get("targetInfo", {})
    root = route("Page.getFrameTree").get("frameTree", {}).get("frame", {})
    if info.get("targetId") != frame_id or root.get("id") != frame_id or not root.get("loaderId"):
        raise RuntimeError("routed target/frame/loader identity unavailable")
    return frame_id, frame_id, str(root["loaderId"])


def _run_on_object(cdp: _Cdp, object_id: str, function: str, *, arguments: Optional[list] = None,
                   return_by_value: bool = True) -> dict[str, Any]:
    result = cdp("Runtime.callFunctionOn", objectId=object_id, functionDeclaration=function,
                 arguments=arguments or [], returnByValue=return_by_value)
    if result.get("exceptionDetails"):
        raise RuntimeError(f"DOM function failed: {result['exceptionDetails']}")
    return result.get("result", {})


def _require_backend_node_id(node: CompactAXNode) -> int:
    if node.backend_node_id is None:
        raise RuntimeError(f"Ref {node.ref!r} ({node.role} {node.name!r}) has no backendDOMNodeId and cannot be targeted.")
    return node.backend_node_id


@contextlib.contextmanager
def _resolved_node(cdp: _Cdp, node: CompactAXNode) -> Iterator[str]:
    result = cdp("DOM.resolveNode", backendNodeId=_require_backend_node_id(node))
    if not (object_id := result.get("object", {}).get("objectId")):
        raise RuntimeError(f"Could not resolve DOM object for ref {node.ref!r}")
    try:
        yield object_id
    finally:
        cdp("Runtime.releaseObject", objectId=object_id)


@contextlib.contextmanager
def _focused_node(cdp: _Cdp, node: CompactAXNode, *, allow_bring_to_front: bool = False) -> Iterator[str]:
    with _resolved_node(cdp, node) as object_id:
        active = _run_on_object(cdp, object_id, _ACTIVE_ELEMENT, return_by_value=False).get("objectId")
        if not active:
            with contextlib.suppress(*_CDP_ERRORS):
                _run_on_object(cdp, object_id, "function() { if (typeof this.focus === 'function') this.focus(); }")
                cdp("DOM.focus", backendNodeId=_require_backend_node_id(node))
            active = _run_on_object(cdp, object_id, _ACTIVE_ELEMENT, return_by_value=False).get("objectId")
        if not active and allow_bring_to_front:
            # Only when explicitly permitted (never under ACTIVATE_NEVER): bring freshly navigated tab to front.
            with contextlib.suppress(*_CDP_ERRORS):
                cdp("Page.bringToFront")
                cdp("DOM.focus", backendNodeId=_require_backend_node_id(node))
            active = _run_on_object(cdp, object_id, _ACTIVE_ELEMENT, return_by_value=False).get("objectId")
        if not active:
            raise StaleRefError(node.ref, "active focus unavailable")
        try:
            described = cdp("DOM.describeNode", objectId=active).get("node", {})
            if described.get("backendNodeId") != node.backend_node_id:
                raise StaleRefError(node.ref, "focus moved to another element")
            if any(root.get("shadowRootType") == "closed" for root in described.get("shadowRoots", ())):
                raise StaleRefError(node.ref, "focus inside a closed shadow host cannot be proven")
            # Keep handles until after the action, so no cleanup CDP call intervenes.
            yield object_id
        finally:
            if active != object_id:
                cdp("Runtime.releaseObject", objectId=active)


class _ActionBlocked(Exception):
    def __init__(self, result: dict[str, Any]):
        self.result = result


_action_fence: ContextVar[str] = ContextVar("cdp_action_fence", default="")
_GUARDED_CDP = frozenset({"DOM.focus", "DOM.scrollIntoViewIfNeeded", "Runtime.callFunctionOn",
                          "Input.insertText", "Input.dispatchKeyEvent", "Input.dispatchMouseEvent",
                          "Page.bringToFront", "Target.activateTarget"})


def _guarded_action(fn: Callable[..., dict[str, Any]]) -> Callable[..., dict[str, Any]]:
    @wraps(fn)
    def run(self: CdpSnapshotSession, *args: Any, **kwargs: Any) -> dict[str, Any]:
        generation = self._fresh_fence_generation
        if blocked := cua_safety.check_execution_allowed(generation):
            return blocked
        token = _action_fence.set(generation)
        try:
            return fn(self, *args, **kwargs)
        except _ActionBlocked as exc:
            return exc.result
        finally:
            _action_fence.reset(token)
    return run


def _guarded_cdp(cdp: _Cdp) -> _Cdp:
    def call(method: str, *args: Any, **kwargs: Any) -> Any:
        if method in _GUARDED_CDP and (blocked := cua_safety.check_execution_allowed(_action_fence.get())):
            raise _ActionBlocked(blocked)
        return cdp(method, *args, **kwargs)
    return call


def _sensitive_label(text: str) -> str | None:
    pattern = match_sensitive_text(text)
    word = cua_safety.SENSITIVE_CONTROL.search(text)
    return pattern or (word.group(0).lower() if word else None)


class CdpSnapshotSession:
    """CDP driver with call-local refs, optional per-OOPIF routes, and Action-plus-Diff."""

    def __init__(
        self,
        cdp: _Cdp,
        current_tab: Optional[Callable[[], Mapping[str, Any]]] = None,
        *,
        registry: Optional[SnapshotRegistry] = None,
        cdp_for_target: Optional[Callable[[str], _Cdp]] = None,
        allow_activate: bool | Callable[[], bool] = False,
        pointer_home: Path | None = None,
    ) -> None:
        self._cdp = cdp
        self._cdp_for_target = cdp_for_target
        self._current_tab = current_tab
        self.registry = registry or SnapshotRegistry()
        self._allow_activate = allow_activate
        self._pointer_home = pointer_home
        self._fresh_fence_generation = ""
        self._frame_routes: dict[tuple[str, str], dict[str, _Cdp]] = {}
        self._generations: dict[tuple[str, str], int] = {}
        self._last_document: dict[tuple[str, str], tuple[str, str]] = {}

    def _can_activate(self) -> bool:
        if callable(self._allow_activate):
            return bool(self._allow_activate())
        return bool(self._allow_activate)

    def _probe_identity(self) -> tuple[str, str, str, dict[str, str]]:
        tab = self._current_tab() if self._current_tab else {}
        target_id = str((tab or {}).get("targetId") or (tab or {}).get("target_id") or (tab or {}).get("id") or "")
        tree = self._cdp("Page.getFrameTree").get("frameTree", {})
        frame = tree.get("frame", {})
        loaders: dict[str, str] = {}
        _collect_loaders(tree, loaders)
        return target_id, str(frame.get("id") or ""), str(frame.get("url") or ""), loaders

    def _current_generation(self, scope: tuple[str, str], url: str, loader: str) -> int:
        document = (url, loader)
        gen = self._generations.get(scope, 1)
        if self._last_document.get(scope, document) != document:
            gen += 1
        self._generations[scope] = gen
        self._last_document[scope] = document
        return gen

    def notify_navigation(self, target_id: str, frame_id: str = "main", *, new_url: str = "") -> int:
        """Explicitly bump document generation and invalidate refs on navigation."""
        scope = (str(target_id), str(frame_id))
        gen = self._generations.get(scope, 1) + 1
        self._generations[scope] = gen
        # The next probe establishes the document for this already-advanced generation.
        self._last_document.pop(scope, None)
        self._frame_routes.pop(scope, None)
        self.registry.invalidate(*scope, reason="navigation")
        return gen

    def _omitted_frames(self, loaders: Mapping[str, str]) -> tuple[str, ...]:
        # Chromium's main Page domain excludes OOPIFs. Target discovery is browser-wide,
        # so only accept candidates with an owner in this tab, never other tabs' frames.
        try:
            infos = self._cdp("Target.getTargets", filter=[{"type": "iframe"}]).get("targetInfos", ())
        except _CDP_ERRORS:
            return ()
        found = []
        for info in infos:
            frame_id = info.get("targetId")
            if info.get("type") != "iframe" or not frame_id or frame_id in loaders:
                continue
            with contextlib.suppress(*_CDP_ERRORS):
                if self._cdp("DOM.getFrameOwner", frameId=frame_id).get("backendNodeId"):
                    found.append(frame_id)
        return tuple(found)

    def _child_tree(self, target_id: str, frame_id: str, loader: str) -> tuple[
        Sequence[Mapping[str, Any]], _FrameIdentity, Optional[_Cdp]
    ]:
        if loader:
            try:
                nodes = self._cdp("Accessibility.getFullAXTree", frameId=frame_id)["nodes"]
                return nodes, (target_id, frame_id, loader), None
            except _CDP_ERRORS:
                if self._cdp_for_target is None:
                    raise
        if self._cdp_for_target is None:
            raise RuntimeError("no dedicated CDP route for frame")
        route = self._cdp_for_target(frame_id)
        identity = _routed_identity(route, frame_id)
        return route("Accessibility.getFullAXTree")["nodes"], identity, route

    def snapshot(self, *, interactive_only: bool = True, include_iframes: bool = True) -> SnapshotDocument:
        """Capture a fresh compact AX snapshot and register its refs (invalidating older refs)."""
        fence = cua_safety.read_local_fence()
        target_id, main_frame_id, url, loaders = self._probe_identity()
        scope = (target_id, main_frame_id)
        main_loader = loaders.get(main_frame_id, "")
        gen = self._current_generation(scope, url, main_loader)
        raw_nodes = self._cdp("Accessibility.getFullAXTree").get("nodes", ())
        iframe_trees: dict[str, Sequence[Mapping[str, Any]]] = {}
        skipped: list[tuple[str, str]] = []
        identities = [(target_id, main_frame_id, main_loader)]
        routes: dict[str, _Cdp] = {}
        if include_iframes:
            frames = [fid for fid in loaders if fid != main_frame_id] + list(self._omitted_frames(loaders))
            for cid in frames:
                try:
                    nodes, identity, route = self._child_tree(target_id, cid, loaders.get(cid, ""))
                except _CDP_ERRORS as exc:
                    skipped.append((cid, str(exc)))
                    continue
                if route is not None:
                    routes[cid] = route
                identities.append(identity)
                iframe_trees[cid] = nodes
        doc = build_ax_snapshot(
            raw_nodes if isinstance(raw_nodes, Sequence) else (), target_id=target_id, frame_id=main_frame_id,
            document_generation=gen, url=url, interactive_only=interactive_only, iframe_trees=iframe_trees,
        )
        self._frame_routes[scope] = routes
        registered = self.registry.register(replace(doc, frame_identities=tuple(identities), skipped_frames=tuple(skipped)))
        if fence[0] == "active" and fence == cua_safety.read_local_fence() and raw_nodes and main_loader:
            self._fresh_fence_generation = fence[1]
        return registered

    def _validate_frame(self, node: CompactAXNode, active: SnapshotDocument, loaders: dict[str, str]) -> _Cdp:
        scope = active.identity.scope_key()
        expected = next((i for i in active.frame_identities if i[1] == node.frame_id), None)
        route = self._frame_routes.get(scope, {}).get(node.frame_id)
        if route is not None and node.frame_id not in loaders:
            if not self._cdp("DOM.getFrameOwner", frameId=node.frame_id).get("backendNodeId"):
                raise RuntimeError("routed frame is no longer owned by the active tab")
        live = (_routed_identity(route, node.frame_id) if route is not None
                else (scope[0], node.frame_id, loaders.get(node.frame_id, "")))
        if not all(live) or expected != live:
            raise RuntimeError("target/frame/loader identity missing or changed")
        return route if route is not None else self._cdp

    def _resolve_live_ref(self, ref_id: str) -> tuple[CompactAXNode, SnapshotDocument, _Cdp]:
        try:
            target_id, main_frame_id, url, loaders = self._probe_identity()
        except _CDP_ERRORS as exc:
            raise StaleRefError(ref_id, "live frame identity unavailable") from exc
        scope = (target_id, main_frame_id)
        gen = self._current_generation(scope, url, loaders.get(main_frame_id, ""))
        node = self.registry.resolve_ref(ref_id, target_id=target_id, frame_id=main_frame_id,
                                         document_generation=gen, current_url=url)
        active = self.registry.active(*scope)
        if active is None:
            raise StaleRefError(ref_id, "no active snapshot")
        try:
            if not all((*scope, loaders.get(main_frame_id))):
                raise RuntimeError("main target/frame/loader identity unavailable")
            cdp = self._validate_frame(node, active, loaders)
        except _CDP_ERRORS as exc:
            self.registry.invalidate(*scope, reason="target/frame/loader identity changed")
            raise StaleRefError(ref_id, "target/frame/loader identity missing or changed") from exc
        try:
            result = cdp("DOM.describeNode", backendNodeId=_require_backend_node_id(node))
        except _CDP_ERRORS as exc:
            raise StaleRefError(ref_id, "backend DOM node no longer available") from exc
        if result.get("node", {}).get("backendNodeId") != node.backend_node_id:
            raise StaleRefError(ref_id, "backend DOM node missing or changed")
        return node, active, cdp

    def _confirm_live_ref(self, node: CompactAXNode, before: SnapshotDocument, cdp: _Cdp) -> None:
        current, snapshot, route = self._resolve_live_ref(f"{before.snapshot_id}:{node.ref}")
        if snapshot is not before or current is not node or route is not cdp:
            raise StaleRefError(node.ref, "action target changed")

    @staticmethod
    def _scroll_offset(cdp: _Cdp) -> tuple[int, int]:
        # DOM.getBoxModel and Input.dispatchMouseEvent use viewport coordinates,
        # whereas DOM.getNodeForLocation expects document (page) coordinates.
        with contextlib.suppress(*_CDP_ERRORS):
            metrics = cdp("Page.getLayoutMetrics", _response_timeout=0.35)
            vp = metrics.get("cssLayoutViewport") or metrics.get("cssVisualViewport") or {}
            if isinstance(vp, Mapping):
                px, py = vp.get("pageX", 0), vp.get("pageY", 0)
                if (
                    isinstance(px, (int, float))
                    and isinstance(py, (int, float))
                    and math.isfinite(px)
                    and math.isfinite(py)
                ):
                    return round(px), round(py)
        return 0, 0

    def _hit_test(self, cdp: _Cdp, node: CompactAXNode, x: int, y: int) -> int:
        sx, sy = self._scroll_offset(cdp)
        hit = cdp("DOM.getNodeForLocation", x=x + sx, y=y + sy, includeUserAgentShadowDOM=True)
        if not (hit_id := hit.get("backendNodeId")) or hit.get("frameId", node.frame_id) != node.frame_id:
            raise RuntimeError("Click intercepted: hit target unavailable in the expected frame")
        if hit_id != node.backend_node_id and not self._hit_is_descendant(cdp, node, hit_id):
            raise RuntimeError(f"Ref {node.ref!r} occluded/intercepted; no click dispatched")
        return hit_id

    @staticmethod
    def _hit_is_descendant(cdp: _Cdp, node: CompactAXNode, hit_id: int) -> bool:
        hit = cdp("DOM.resolveNode", backendNodeId=hit_id).get("object", {}).get("objectId")
        if not hit:
            return False
        try:
            with _resolved_node(cdp, node) as target:
                result = _run_on_object(cdp, target, "function(hit) { return this.contains(hit); }",
                                        arguments=[{"objectId": hit}])
                return result.get("value") is True
        finally:
            cdp("Runtime.releaseObject", objectId=hit)

    @staticmethod
    def _is_native_option(cdp: _Cdp, backend_id: int) -> bool:
        try:
            described = cdp("DOM.describeNode", backendNodeId=backend_id).get("node", {})
        except _CDP_ERRORS:
            return False
        return str(described.get("nodeName") or "").upper() == "OPTION"

    @staticmethod
    def _live_element_label(cdp: _Cdp, node: CompactAXNode) -> str:
        try:
            with _resolved_node(cdp, node) as target:
                res = _run_on_object(
                    cdp,
                    target,
                    "function() {"
                    " var tag = String(this.tagName || '').toUpperCase();"
                    " var type = String(this.type || '').toLowerCase();"
                    " var allowVal = tag === 'INPUT' && (type === 'submit' || type === 'button' || type === 'reset');"
                    " var isSecret = (tag === 'INPUT' && type === 'password') || tag === 'TEXTAREA' || Boolean(this.isContentEditable) || Boolean(this.querySelector && this.querySelector('textarea, [contenteditable]:not([contenteditable=\"false\"])'));"
                    " if (isSecret) return String((this.getAttribute && this.getAttribute('aria-label')) || '');"
                    " return [this.getAttribute && this.getAttribute('aria-label'),"
                    " allowVal ? this.value : '',"
                    " this.innerText, this.textContent].filter(Boolean).join(' ');"
                    " }",
                )
                return value if isinstance(value := res.get("value"), str) else ""
        except _CDP_ERRORS:
            return ""

    def _confirmation(
        self, action: str, cdp: _Cdp, node: CompactAXNode, before: SnapshotDocument,
        confirmation_id: str | None, *, detail: tuple[Any, ...] = (), submit_key: bool = False, consume: bool = True,
    ) -> dict[str, Any] | None:
        live_label = self._live_element_label(cdp, node)
        live_match = _sensitive_label(live_label)
        snapshot_match = _sensitive_label(node.name)
        matched = snapshot_match or live_match
        if not (matched or submit_key or confirmation_id is not None):
            return None
        label = node.name if snapshot_match or not live_match else live_label
        target = orbit.fingerprint(f"{before.identity.url}|{node.role}|{label}|{node.ref}")
        kind = orbit.action_binding("browser", action, detail, before.frame_identities, node.frame_id,
                                    node.backend_node_id, live_label, _action_fence.get())
        summary = f"Browser {action}: {node.role} {label[:120]}"
        if live_match and live_label != label:
            summary += f" (live: {live_label[:120]})"
        blocked = orbit.require_confirmation(kind, target, summary, confirmation_id, consume=consume)
        return ({**blocked, "action": action, "ref": node.ref, "matched_pattern": matched,
                 "snapshot_id": before.snapshot_id, "has_changes": False, "navigated": False} if blocked else None)

    def _click_node(
        self, cdp: _Cdp, node: CompactAXNode, before: SnapshotDocument,
        confirmation_id: str | None,
    ) -> tuple[int, int] | dict[str, Any]:
        raw_cdp, cdp = cdp, _guarded_cdp(cdp)
        backend_id = _require_backend_node_id(node)
        if node.role == "option" and self._is_native_option(cdp, backend_id):
            raise RuntimeError(
                f"Cannot click_ref on native <option> {node.ref!r} ({node.name!r}); "
                "use select_ref() on its parent <select> instead."
            )
        def _box_center() -> tuple[int, int]:
            try:
                model = cdp("DOM.getBoxModel", backendNodeId=backend_id).get("model", {})
            except _CDP_ERRORS as exc:
                msg = str(exc).lower()
                if (
                    "could not compute box model" in msg
                    or "no node with given id" in msg
                    or "node is detached" in msg
                ):
                    raise StaleRefError(node.ref, "DOM node detached or has no box model") from exc
                raise
            quad = model.get("content") or model.get("border")
            if not isinstance(quad, Sequence) or len(quad) < 8:
                raise RuntimeError(f"Could not compute bounding box for ref {node.ref!r}.")
            cx, cy = _quad_center(quad)
            return int(cx), int(cy)

        with contextlib.suppress(*_CDP_ERRORS):
            cdp("DOM.scrollIntoViewIfNeeded", backendNodeId=backend_id)
        x, y = _box_center()
        try:
            original_hit = self._hit_test(cdp, node, x, y)
        except RuntimeError:
            # Sticky headers/footers often occlude elements scrolled to the viewport edge;
            # center once and re-verify before failing closed.
            with contextlib.suppress(*_CDP_ERRORS):
                with _resolved_node(cdp, node) as target_obj:
                    _run_on_object(
                        cdp,
                        target_obj,
                        "function() { if (typeof this.scrollIntoView === 'function') "
                        "this.scrollIntoView({block: 'center', inline: 'center', behavior: 'instant'}); }",
                    )
            x, y = _box_center()
            original_hit = self._hit_test(cdp, node, x, y)
        cdp("Input.dispatchMouseEvent", type="mouseMoved", x=x, y=y)
        # Hover handlers can change the label or click destination. Bind approval to the final label.
        blocked = self._confirmation("click", cdp, node, before, confirmation_id)
        if blocked:
            return blocked
        self._confirm_live_ref(node, before, raw_cdp)
        if self._hit_test(cdp, node, x, y) != original_hit:
            raise StaleRefError(node.ref, "click hit target changed after hover")
        cdp("Input.dispatchMouseEvent", type="mousePressed", x=x, y=y, button="left", clickCount=1)
        cdp("Input.dispatchMouseEvent", type="mouseReleased", x=x, y=y, button="left", clickCount=1)
        return x, y

    @_guarded_action
    def click_ref(
        self, ref_id: str, *, interactive_only: bool = True,
        confirmation_id: str | None = None, allow_sensitive: bool = False,
    ) -> dict[str, Any]:
        """Click a ref; the legacy allow_sensitive flag never grants permission."""
        node, before, cdp = self._resolve_live_ref(ref_id)
        if confirmation_id is not None or _sensitive_label(node.name):
            blocked = self._confirmation("click", _guarded_cdp(cdp), node, before, confirmation_id, consume=False)
            if blocked:
                return blocked
        coords = self._click_node(cdp, node, before, confirmation_id)
        if isinstance(coords, dict):
            return coords
        x, y = coords
        # A routed OOPIF's action point need not be relative to the top-level viewport.
        if self._pointer_home is not None and cdp is self._cdp:
            _publish_pointer(cdp, self._pointer_home, point=coords, clicking=True)
        after = self.snapshot(interactive_only=interactive_only)
        diff = diff_snapshots(before, after)
        return {
            "action": "click",
            "ref": ref_id,
            "coordinates": [round(x, 1), round(y, 1)],
            "snapshot_id": after.snapshot_id,
            "diff": diff.format_text(),
            "has_changes": diff.has_changes(),
            "navigated": diff.navigated,
        }

    @_guarded_action
    def type_ref(
        self,
        ref_id: str,
        text: str,
        *,
        clear: bool = False,
        interactive_only: bool = True,
        confirmation_id: str | None = None,
    ) -> dict[str, Any]:
        """Focus an element by virtual ref, type text, and return compact Action-plus-Diff."""
        node, before, raw_cdp = self._resolve_live_ref(ref_id)
        cdp = _guarded_cdp(raw_cdp)
        # Re-read live labels only for activation controls, not ordinary drafts.
        needs_gate = (node.role in {"button", "link", "menuitem"} or bool(_sensitive_label(node.name))
                      or confirmation_id is not None)

        def authorize(*, consume: bool) -> dict[str, Any] | None:
            if needs_gate:
                return self._confirmation("type", cdp, node, before, confirmation_id,
                                          detail=(str(text), clear), consume=consume)
            return None

        if blocked := authorize(consume=False):
            return blocked
        cdp("DOM.focus", backendNodeId=_require_backend_node_id(node))
        self._confirm_live_ref(node, before, raw_cdp)
        if clear:
            with _focused_node(cdp, node, allow_bring_to_front=self._can_activate()) as target:
                if blocked := authorize(consume=True):
                    return blocked
                cleared = _run_on_object(cdp, target,
                    "function() { if (!('value' in this)) throw Error('unsupported-control'); "
                    "this.value = ''; this.dispatchEvent(new Event('input', {bubbles:true})); "
                    "return this.value === ''; }").get("value")
                if cleared is not True:
                    raise RuntimeError("Input clear failed; no text inserted")
            self._confirm_live_ref(node, before, raw_cdp)
        with _focused_node(cdp, node, allow_bring_to_front=self._can_activate()):
            if not clear and (blocked := authorize(consume=True)):
                return blocked
            cdp("Input.insertText", text=str(text))
        if self._pointer_home is not None and raw_cdp is self._cdp:
            _publish_pointer(cdp, self._pointer_home, backend_id=node.backend_node_id, clicking=False)
        after = self.snapshot(interactive_only=interactive_only)
        diff = diff_snapshots(before, after)
        return {
            "action": "type",
            "ref": ref_id,
            "snapshot_id": after.snapshot_id,
            "diff": diff.format_text(),
            "has_changes": diff.has_changes(),
            "navigated": diff.navigated,
        }

    @_guarded_action
    def press_ref(self, ref_id: str, key: str = "Enter", *, confirmation_id: str | None = None,
                  interactive_only: bool = True) -> dict[str, Any]:
        """Press Enter on a live ref. Implicit form submission also requires approval."""
        if key.casefold() not in {"enter", "return"}:
            return {"ok": False, "blocked_by": "unsupported_ref_key"}
        node, before, raw_cdp = self._resolve_live_ref(ref_id)
        cdp = _guarded_cdp(raw_cdp)
        binding = {"detail": ("Enter",), "submit_key": True}
        if blocked := self._confirmation("press", cdp, node, before, confirmation_id, consume=False, **binding):
            return blocked
        cdp("DOM.focus", backendNodeId=_require_backend_node_id(node))
        self._confirm_live_ref(node, before, raw_cdp)
        with _focused_node(cdp, node, allow_bring_to_front=self._can_activate()):
            if blocked := self._confirmation("press", cdp, node, before, confirmation_id, **binding):
                return blocked
            for event in ("keyDown", "keyUp"):
                cdp("Input.dispatchKeyEvent", type=event, key="Enter", code="Enter", windowsVirtualKeyCode=13,
                    **({"text": "\r"} if event == "keyDown" else {}))
        return self._action_diff("press", ref_id, before, interactive_only)

    @_guarded_action
    def scroll_ref(self, ref_id: str, *, interactive_only: bool = True) -> dict[str, Any]:
        """Scroll a live ref into view, subject to the same input fence."""
        node, before, cdp = self._resolve_live_ref(ref_id)
        _guarded_cdp(cdp)("DOM.scrollIntoViewIfNeeded", backendNodeId=_require_backend_node_id(node))
        return self._action_diff("scroll", ref_id, before, interactive_only)

    def _action_diff(self, action: str, ref_id: str, before: SnapshotDocument,
                     interactive_only: bool) -> dict[str, Any]:
        after = self.snapshot(interactive_only=interactive_only)
        diff = diff_snapshots(before, after)
        return {"action": action, "ref": ref_id, "snapshot_id": after.snapshot_id, "diff": diff.format_text(),
                "has_changes": diff.has_changes(), "navigated": diff.navigated}

    @_guarded_action
    def select_ref(self, ref_id: str, value: str, *, interactive_only: bool = True) -> dict[str, Any]:
        """Select an option on a native ``<select>`` by value or unique label and return compact Action-plus-Diff."""
        node, before, cdp = self._resolve_live_ref(ref_id)
        cdp = _guarded_cdp(cdp)
        selected_value = str(value)
        with _resolved_node(cdp, node) as target:
            result = _run_on_object(
                cdp,
                target,
                "function(val) { "
                "if (this.tagName !== 'SELECT') throw Error('unsupported-control: native select required'); "
                "const enabled = [...this.options].filter("
                "  o => !o.disabled && !(o.closest && o.closest('optgroup[disabled]'))"
                "); "
                "const optLabel = o => String((o.getAttribute && o.getAttribute('label')) || o.label || o.textContent || '').trim(); "
                "let match = enabled.find(o => o.value === val); "
                "if (!match) { "
                "  const trimmed = String(val).trim(); "
                "  const byLabel = enabled.filter(o => optLabel(o) === trimmed || (o.textContent || '').trim() === trimmed); "
                "  if (byLabel.length === 1) match = byLabel[0]; "
                "} "
                "if (!match) { "
                "  return {ok: false, reason: 'option-not-found', "
                "    available: enabled.map(o => o.value + ' (' + optLabel(o) + ')')}; "
                "} "
                "const wantedValue = match.value; "
                "this.selectedIndex = match.index; "
                "this.dispatchEvent(new Event('input', {bubbles:true})); "
                "this.dispatchEvent(new Event('change', {bubbles:true})); "
                "const kept = this.options[this.selectedIndex] === match && this.value === wantedValue; "
                "return kept ? {ok: true, selected: this.value} : {ok: false, reason: 'selection-changed', selected: this.value}; }",
                arguments=[{"value": str(value)}],
            )
            payload = result.get("value")
            if isinstance(payload, dict):
                if payload.get("ok") is not True:
                    if payload.get("reason") == "selection-changed":
                        raise RuntimeError(
                            f"Selection for {node.ref!r} ({value!r}) was overridden by a page handler "
                            f"(current value: {payload.get('selected')!r})."
                        )
                    avail = ", ".join(str(x) for x in payload.get("available") or ())
                    hint = f" Available options: [{avail}]" if avail else ""
                    raise RuntimeError(f"Option {value!r} not found for {node.ref!r}.{hint}")
                selected_value = str(payload.get("selected", selected_value))
            elif payload is not True:
                raise RuntimeError("Selection failed")
        after = self.snapshot(interactive_only=interactive_only)
        diff = diff_snapshots(before, after)
        return {
            "action": "select",
            "ref": ref_id,
            "value": selected_value,
            "snapshot_id": after.snapshot_id,
            "diff": diff.format_text(),
            "has_changes": diff.has_changes(),
            "navigated": diff.navigated,
        }


def install_snapshot_helpers(
    helpers: Any,
    *,
    cdp_for_target: Optional[Callable[[str], _Cdp]] = None,
    allow_activate: bool | Callable[[], bool] = False,
    pointer_home: Path | None = None,
) -> Optional[CdpSnapshotSession]:
    """Bind compact AX snapshot / ref-action helpers onto a ``browser_harness.helpers``-like object.

    Existing user-defined helpers (from ``agent_helpers.py``) are never clobbered.
    """
    cdp = getattr(helpers, "cdp", None)
    if not callable(cdp):
        return None
    current_tab = getattr(helpers, "current_tab", None)
    session = CdpSnapshotSession(
        cdp,
        current_tab if callable(current_tab) else None,
        cdp_for_target=getattr(helpers, "cdp_for_target", cdp_for_target),
        allow_activate=allow_activate,
        pointer_home=pointer_home,
    )

    def ax_snapshot(interactive_only: bool = True, include_iframes: bool = True) -> str:
        """Capture a compact interactive AX snapshot with virtual refs (e1, e2, f1e1...)."""
        return session.snapshot(interactive_only=interactive_only, include_iframes=include_iframes).format_text()

    # Keep positional compatibility for scripts generated before host confirmation.
    def click_ref(ref_id: str, interactive_only: bool = True, allow_sensitive: bool = False,
                  confirmation_id: str | None = None) -> dict[str, Any]:
        return session.click_ref(ref_id, interactive_only=interactive_only, confirmation_id=confirmation_id)

    def type_ref(ref_id: str, text: str, clear: bool = False, interactive_only: bool = True,
                 confirmation_id: str | None = None) -> dict[str, Any]:
        return session.type_ref(ref_id, text, clear=clear, interactive_only=interactive_only,
                                confirmation_id=confirmation_id)

    def select_ref(ref_id: str, value: str, interactive_only: bool = True) -> dict[str, Any]:
        return session.select_ref(ref_id, value, interactive_only=interactive_only)

    bindings = {
        "ax_snapshot": ax_snapshot,
        "click_ref": click_ref,
        "type_ref": type_ref,
        "select_ref": select_ref,
        "press_ref": session.press_ref,
        "scroll_ref": session.scroll_ref,
        "snapshot_session": session,
    }
    for name, fn in bindings.items():
        if not hasattr(helpers, name):
            setattr(helpers, name, fn)
    return session