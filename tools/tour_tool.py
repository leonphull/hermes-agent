"""Guided tour (highlight + narrate UI elements) in the Hermes desktop GUI: ``start`` with no
steps runs the app's own built-in tour (``preset`` quick or full); for a custom one the agent
discovers targets (``action="targets"``), then highlights one step at a time (``show``) or hands
over a step list the user pages (``start`` + ``steps``). Round-trips through the gateway
blocking-prompt bridge (``tour.request``/``tour.respond``) so the agent learns whether the
selector matched. Registered in ``desktop_ui`` and hidden from the model when tours are off: a
tour covers the whole screen, so "off" must mean the model is never told the tool exists rather
than offered a call that fails."""

import math
import re
from typing import Callable, Optional

from tools import desktop_ui
from tools.registry import registry, tool_error
from tools.tour_presets import TourPreset

ACTIONS = ("targets", "show", "start", "next", "prev", "stop", "card")
SURFACES = ("app", "preview")
SIDES = ("top", "right", "bottom", "left")
CARD_VARIANTS = ("say", "checklist", "dashboard")
METRIC_TONES = ("neutral", "positive", "warning")
MAX_CARD_METRICS = 6
MAX_METRIC_TEXT = 80


PRESETS = tuple(TourPreset)


def _valid_metrics(metrics: object) -> bool:
    if not isinstance(metrics, list) or len(metrics) > MAX_CARD_METRICS:
        return False
    for item in metrics:
        if not isinstance(item, dict) or item.keys() - {"label", "value", "tone"}:
            return False
        for key in ("label", "value"):
            text = item.get(key)
            if not isinstance(text, str) or not text.strip() or len(text) > MAX_METRIC_TEXT:
                return False
        if "tone" in item and item["tone"] not in METRIC_TONES:
            return False
    return True


def _valid_bars(bars: object) -> bool:
    if not isinstance(bars, list) or len(bars) > MAX_CARD_METRICS:
        return False
    for item in bars:
        if not isinstance(item, dict) or item.keys() - {"label", "value", "max", "display", "tone"}:
            return False
        label = item.get("label")
        if not isinstance(label, str) or not label.strip() or len(label) > MAX_METRIC_TEXT:
            return False
        val, max_v = item.get("value"), item.get("max")
        if type(val) not in (int, float) or type(max_v) not in (int, float):
            return False
        if not math.isfinite(val) or not math.isfinite(max_v) or val < 0 or max_v <= 0 or max_v > 1e9 or val > max_v:
            return False
        if "display" in item:
            disp = item["display"]
            if not isinstance(disp, str) or not disp.strip() or len(disp) > 40:
                return False
        if "tone" in item and item["tone"] not in METRIC_TONES:
            return False
    return True


def _valid_card(card: object) -> bool:
    if not isinstance(card, dict) or card.get("type") != "card":
        return False
    if card.keys() - {"type", "x", "y", "title", "body", "color", "variant", "checklist", "metrics", "bars"}:
        return False
    if "variant" in card and card["variant"] not in CARD_VARIANTS:
        return False
    if "bars" in card and not _valid_bars(card["bars"]):
        return False
    if "metrics" in card and not _valid_metrics(card["metrics"]):
        return False
    for axis in ("x", "y"):
        value = card.get(axis)
        if type(value) not in (int, float) or not -100_000 <= value <= 100_000:
            return False
    for key, limit in (("title", 80), ("body", 360)):
        value = card.get(key)
        if not isinstance(value, str) or not value.strip() or len(value) > limit:
            return False
    if "checklist" in card:
        checklist = card["checklist"]
        if not isinstance(checklist, list) or len(checklist) > 12:
            return False
        for item in checklist:
            if not isinstance(item, dict) or item.keys() != {"text", "checked"}:
                return False
            if type(item["checked"]) is not bool:
                return False
            text = item["text"]
            if not isinstance(text, str) or not text.strip() or len(text) > 160:
                return False
    color = card.get("color", "#000000")
    return isinstance(color, str) and bool(re.fullmatch(r"#[a-fA-F0-9]{6}", color))


def tour_tool(action: str = "", surface: Optional[str] = None, selector: Optional[str] = None,
              title: Optional[str] = None, text: Optional[str] = None, side: Optional[str] = None,
              steps: Optional[list] = None, step_index: Optional[int] = None,
              preset: Optional[str] = None, callback: Optional[Callable] = None,
              card: Optional[dict] = None) -> str:
    """Dispatch one tour action to the desktop renderer and return its outcome."""
    if callback is None:
        return tool_error("tour is only available in the Hermes desktop app.")
    verb = (action or "").strip().lower()
    if verb not in ACTIONS:
        return tool_error(f"action must be one of: {', '.join(ACTIONS)}.")
    where = (surface or "app").strip().lower()
    if where not in SURFACES:
        return tool_error(f"surface must be one of: {', '.join(SURFACES)}.")
    if side is not None and side not in SIDES:
        return tool_error(f"side must be one of: {', '.join(SIDES)}.")
    if preset is not None and preset not in PRESETS:
        return tool_error(f"preset must be one of: {', '.join(PRESETS)}.")
    if preset is not None and steps is not None:
        return tool_error("preset picks a built-in tour; pass steps or preset, not both.")
    # Every highlighted moment needs something to point at or something to say.
    if verb == "show" and not (selector or title or text):
        return tool_error("show needs a selector (and/or title/text for the popover).")
    # start without steps is the app's built-in tour, which only exists on the app surface.
    if verb == "start" and steps is None and where != "app":
        return tool_error("The built-in tour runs on surface='app'; pass steps for a preview tour.")
    if verb == "start" and steps is not None:
        if not isinstance(steps, list) or not steps:
            return tool_error("start needs a non-empty steps array, or no steps for the built-in tour.")
        for i, step in enumerate(steps):
            if not isinstance(step, dict):
                return tool_error(f"steps[{i}] must be an object.")
            if not (step.get("selector") or step.get("title") or step.get("text")):
                return tool_error(f"steps[{i}] needs a selector and/or title/text.")
    fields = {"action": verb, "surface": where, "selector": selector, "title": title,
              "text": text, "side": side, "steps": steps, "step_index": step_index, "preset": preset}
    if verb == "card":
        if where != "app" or not _valid_card(card):
            return tool_error("Provide a plain-text card with a global screen point on the app surface.")
        # TourStep admits surface-specific fields. Keep this one ephemeral step on the
        # session-owned request rail, separate from the DOM selector tour.
        fields = {"action": verb, "surface": where, "steps": [card]}
    try:
        raw = callback({key: val for key, val in fields.items() if val is not None})
    except Exception as exc:
        return tool_error(f"Tour action failed: {exc}")
    if not raw:
        return tool_error("The tour request timed out, or no GUI window answered. "
                          "For surface='preview' open a page in the preview pane first.")
    return desktop_ui.passthrough_json(raw)


_STEP_SCHEMA = {
    "type": "object",
    "properties": {
        "selector": {
            "type": "string",
            "description": "Element to highlight; omit = centered narration.",
        },
        "title": {"type": "string", "description": "Popover title."},
        "text": {"type": "string", "description": "Popover body."},
        "side": {
            "type": "string",
            "enum": list(SIDES),
            "description": "Popover side; omit to auto-place.",
        },
    },
}

TOUR_SCHEMA = {
    "name": "gui_tour",
    # Description keeps the targets-first flow + stable-selector preference:
    # without them the model guesses selectors on re-rendering UI.
    # See #95681.
    "description": (
        "Run a guided desktop GUI tour: dim the screen, highlight elements, add popovers. Surfaces: 'app' (Hermes itself) "
        "or 'preview' (the page in the preview pane). A general look around "
        "the app is ONE call: action='start' with no steps runs the app's "
        "built-in tour (preset 'quick' or 'full', default full). For a "
        "custom tour, call action='targets' first — prefer targets marked "
        "stable:true (their selectors survive re-renders); re-scan if one "
        "stops matching. Then narrate with action='show' (one highlight per "
        "call, replaces the last — pair each with a chat message) or hand "
        "over with action='start' + steps (user gets Next/Prev; "
        "'next'/'prev' also page it). 'stop' clears. Use for "
        "how-does-X-work / where-is-Y walkthroughs."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": list(ACTIONS),
                "description": "start alone runs the built-in tour; targets first for custom steps.",
            },
            "card": {
                "type": "object",
                "description": "action=card: show a temporary, click-through text card at known global desktop coordinates in logical points. No markup.",
                "additionalProperties": False,
                "required": ["type", "x", "y", "title", "body"],
                "properties": {
                    "type": {"type": "string", "enum": ["card"]},
                    "x": {"type": "number", "minimum": -100000, "maximum": 100000},
                    "y": {"type": "number", "minimum": -100000, "maximum": 100000},
                    "title": {"type": "string", "maxLength": 80},
                    "body": {"type": "string", "maxLength": 360},
                    "color": {"type": "string", "pattern": "^#[a-fA-F0-9]{6}$"},
                    "variant": {
                        "type": "string", "enum": list(CARD_VARIANTS),
                        "description": "say animates narration; checklist shows progress; dashboard makes room for metrics.",
                    },
                    "metrics": {
                        "type": "array", "maxItems": MAX_CARD_METRICS,
                        "description": "Read-only values displayed in a flat grid. All text is literal.",
                        "items": {
                            "type": "object", "additionalProperties": False,
                            "required": ["label", "value"],
                            "properties": {
                                "label": {"type": "string", "minLength": 1, "maxLength": MAX_METRIC_TEXT},
                                "value": {"type": "string", "minLength": 1, "maxLength": MAX_METRIC_TEXT},
                                "tone": {"type": "string", "enum": list(METRIC_TONES)},
                            },
                        },
                    },
                    "checklist": {
                        "type": "array", "maxItems": 12,
                        "description": "Read-only progress; replace the card to update checked states.",
                        "items": {
                            "type": "object", "additionalProperties": False,
                            "required": ["text", "checked"],
                            "properties": {
                                "text": {"type": "string", "minLength": 1, "maxLength": 160},
                                "checked": {"type": "boolean"},
                            },
                        },
                    },
                },
            },
            "surface": {
                "type": "string",
                "enum": list(SURFACES),
                "description": "'app' or 'preview'.",
                "default": "app",
            },
            "selector": {
                "type": "string",
                "description": "show: selector from targets (prefer stable). Omit = centered narration.",
            },
            "title": {"type": "string", "description": "show: popover title."},
            "text": {"type": "string", "description": "show: popover body."},
            "side": {
                "type": "string",
                "enum": list(SIDES),
                "description": "show: popover side; omit to auto-place.",
            },
            "steps": {
                "type": "array",
                "items": _STEP_SCHEMA,
                "description": "start: ordered steps; omit for the built-in tour.",
            },
            "preset": {
                "type": "string",
                "enum": list(PRESETS),
                "description": "start without steps: 'quick' (four essentials) or 'full'.",
            },
            "step_index": {
                "type": "integer",
                "description": "start: 0-indexed first step.",
            },
        },
        "required": ["action"],
    },
}


def check_tours_enabled() -> bool:
    """The user's Settings → Appearance switch. On unless they turned it off."""
    return desktop_ui.user_enabled("in_app_tours", default=True)


registry.register(
    name="gui_tour", toolset="desktop_ui", schema=TOUR_SCHEMA, check_fn=check_tours_enabled,
    handler=lambda args, **kw: tour_tool(
        action=args.get("action", ""), callback=kw.get("callback"),
        **{k: args.get(k) for k in ("surface", "selector", "title", "text", "side", "steps",
                                    "step_index", "preset", "card")}),
    emoji="🧭")
