"""Profile-scoped Electron/local CuaDriver safety fence. Malformed state fails closed."""
from __future__ import annotations

import base64
import json
from typing import Any

from agent.image_eviction_policy import image_dimensions_from_bytes
from hermes_constants import get_hermes_home
from tools.computer_use.cua_backend_parse import _parse_elements_from_tree
from tools.cua_pointer_receipt import record_pointer_motion as _write_pointer_receipt


def read_local_fence() -> tuple[str, str]:
    try:
        raw = json.loads((get_hermes_home() / "cua-killswitch.json").read_text(encoding="utf-8-sig"))
        if (isinstance(raw, dict) and raw.get("state") in ("active", "paused", "stopped")
                and isinstance(raw.get("generation"), str) and raw["generation"]):
            return raw["state"], raw["generation"]
    except FileNotFoundError:
        return "active", ""
    except (OSError, ValueError):
        pass
    return "stopped", "invalid_fence"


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

def record_pointer_motion(
    x: float | None = None,
    y: float | None = None,
    *,
    clicking: bool = False,
) -> None:
    """Publish a short driver-motion grace receipt + optional target coords for Desktop's cursor overlay."""
    _write_pointer_receipt(get_hermes_home(), x, y, clicking=clicking)
