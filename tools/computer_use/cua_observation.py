"""Desktop capture validation and trusted accessibility labels used for approval."""
from __future__ import annotations

import base64
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from agent.image_eviction_policy import image_dimensions_from_bytes
from .backend import UIElement
from .cua_backend_parse import _parse_elements_from_structured, _parse_elements_from_tree
from .cua_safety import SENSITIVE_CONTROL, check_sensitive_desktop_action
from ..orbit_safety_gate import desktop_confirmation_id


def _capture_error(value: Any) -> bool:
    return isinstance(value, dict) and bool(
        value.get("ok") is False or value.get("error") or value.get("isError") or value.get("is_error"))


def _image_payload(value: Any) -> bool:
    if not isinstance(value, str) or not value:
        return False
    try:
        raw = base64.b64decode(value, validate=True)
    except ValueError:
        return False
    dimensions = image_dimensions_from_bytes(raw)
    return dimensions is not None and min(dimensions) > 0


def _ax_payload(value: Any) -> bool:
    if isinstance(value, str):
        # Older macOS drivers return an indexed AX tree as MCP text.
        return any(node.role.startswith("AX") for node in _parse_elements_from_tree(value))
    return isinstance(value, list) and any(
        isinstance(node, dict) and type(node.get("element_index")) is int
        and isinstance(node.get("role"), str) and node["role"].strip() for node in value)


def _capture_payload(value: Any) -> bool:
    if not isinstance(value, dict):
        return _ax_payload(value)
    return (any(_image_payload(value.get(key)) for key in ("screenshot_png_b64", "png_b64", "image", "screenshot"))
            or any(_ax_payload(value.get(key)) for key in ("elements", "tree_markdown", "tree")))


def valid_capture(result: Any) -> bool:
    if not isinstance(result, dict):
        return False
    structured, data, images = (result.get(key) for key in ("structuredContent", "data", "images"))
    if any(_capture_error(value) for value in (result, structured, data)):
        return False
    return (_capture_payload(data) or _capture_payload(structured)
            or (isinstance(images, list) and any(_image_payload(image) for image in images)))

@dataclass(frozen=True)
class DesktopCapture:
    scope: tuple[Any, Any, Any]
    elements: tuple[UIElement, ...]
    capture_id: str


def _desktop_scope(args: dict[str, Any]) -> tuple[Any, Any, Any]:
    return args.get("session"), args.get("pid"), args.get("window_id")


def capture_desktop_targets(args: dict[str, Any], result: dict[str, Any]) -> DesktopCapture:
    structured = result.get("structuredContent") or {}
    structured = structured if isinstance(structured, dict) else {}
    raw = structured.get("elements")
    tree = structured.get("tree_markdown") or result.get("data")
    if isinstance(raw, list):
        elements = _parse_elements_from_structured(raw)
    else:
        elements = _parse_elements_from_tree(tree) if isinstance(tree, str) else []
    return DesktopCapture(_desktop_scope(args), tuple(elements), uuid4().hex)


def _labelled_targets(capture: DesktopCapture | None, args: dict[str, Any]) -> list[UIElement]:
    if capture is None or capture.scope != _desktop_scope(args):
        return []
    if token := args.get("element_token"):
        return [node for node in capture.elements if node.element_token == token]
    if (index := args.get("element_index")) is not None:
        return [node for node in capture.elements if node.index == index]
    x, y = args.get("x"), args.get("y")
    if not isinstance(x, (int, float)) or not isinstance(y, (int, float)):
        return []
    return [node for node in capture.elements if _inside_bounds(node.bounds, x, y)]


def _inside_bounds(bounds: tuple[int, int, int, int], x: float, y: float) -> bool:
    left, top, width, height = bounds
    return left <= x < left + width and top <= y < top + height


def authorize_desktop_input(action: str, args: dict[str, Any], capture: DesktopCapture | None,
                            fence: Any) -> dict[str, Any] | None:
    keys = args.get("keys") or args.get("key") or ""
    candidates = _labelled_targets(capture, args) if action in {"click", "double_click"} else []
    sensitive = [node for node in candidates if SENSITIVE_CONTROL.search(node.label)]
    label = "; ".join(node.label for node in sensitive)
    target = (args, fence, capture.capture_id if capture and sensitive else None,
              [(node.index, node.element_token, node.role) for node in sensitive])
    return check_sensitive_desktop_action(action, keys, label, desktop_confirmation_id(), target=target)
