"""Tests for the GUI-surface ``tour`` tool."""

import json

from tools import tour_tool as tt
from tools.registry import registry


def _run(**kwargs):
    kwargs.setdefault("callback", lambda _payload: json.dumps({"success": True}))
    return json.loads(tt.tour_tool(**kwargs))






def test_requires_callback():
    """Outside the desktop GUI there is no bridge — a clear error, no crash."""
    assert "desktop" in json.loads(tt.tour_tool(action="targets", callback=None))["error"]


def test_rejects_unknown_action_and_surface():
    assert "action must be one of" in _run(action="dance")["error"]
    assert "surface must be one of" in _run(action="targets", surface="hologram")["error"]
    assert "side must be one of" in _run(action="show", selector="#a", side="diagonal")["error"]


def test_show_needs_something_to_point_at_or_say():
    assert "show needs" in _run(action="show")["error"]
    assert "error" not in _run(action="show", text="just narration")


def test_start_validates_its_steps():
    # No steps is the app's built-in tour; it exists only on the app surface.
    assert "error" not in _run(action="start")
    assert "surface='app'" in _run(action="start", surface="preview")["error"]
    assert "non-empty steps" in _run(action="start", steps=[])["error"]
    assert "steps[1] must be an object" in _run(action="start", steps=[{"selector": "#a"}, "nope"])["error"]
    assert "steps[1] needs" in _run(action="start", steps=[{"selector": "#a"}, {}])["error"]


def test_preset_is_validated_and_reaches_the_request_through_the_handler():
    seen = {}

    def cb(payload):
        seen.update(payload)
        return json.dumps({"success": True})

    entry = registry.get_entry("gui_tour")
    assert entry is not None
    handler = entry.handler
    assert "preset must be one of" in json.loads(handler({"action": "start", "preset": "medium"}, callback=cb))["error"]
    assert not seen
    assert "not both" in json.loads(
        handler({"action": "start", "preset": "quick", "steps": [{"text": "hi"}]}, callback=cb))["error"]
    assert not seen
    assert "error" not in json.loads(handler({"action": "start", "preset": "quick"}, callback=cb))
    assert seen == {"action": "start", "surface": "app", "preset": "quick"}


def test_payload_omits_unset_fields_and_defaults_the_surface():
    seen = {}

    def cb(payload):
        seen.update(payload)
        return json.dumps({"success": True})

    tt.tour_tool(action="show", selector="#composer", title="Composer", callback=cb)
    assert seen == {
        "action": "show",
        "surface": "app",
        "selector": "#composer",
        "title": "Composer",
    }


def test_unanswered_bridge_is_reported_rather_than_faked_as_success():
    assert "error" in _run(action="targets", callback=lambda _p: "")


def test_passes_renderer_json_through():
    payload = {"success": True, "matched": True, "step": 2}
    assert _run(action="next", callback=lambda _p: json.dumps(payload)) == payload


def test_wraps_non_json_text():
    assert _run(action="stop", callback=lambda _p: "stopped") == {"text": "stopped"}


def test_callback_failure_is_reported():
    def _boom(_payload):
        raise RuntimeError("renderer went away")

    assert "renderer went away" in _run(action="stop", callback=_boom)["error"]


def test_card_reaches_foreground_tour_bridge_only_with_valid_geometry_and_text():
    calls = []
    card = {"type": "card", "title": "<b>Literal</b>", "body": "Details", "x": -10, "y": 2}
    handler = registry.get_entry("gui_tour").handler

    def send(item):
        return json.loads(handler({"action": "card", "card": item},
                                  callback=lambda p: calls.append(p) or '{"success":true}'))

    for patch in ({"type": "html"}, {"x": True}, {"y": float("inf")}, {"color": "red"},
                  {"body": " "}, {"title": "a" * 81}, {"url": "bad"}):
        assert "error" in send(card | patch)
    assert send(card)["success"]
    assert calls == [{"action": "card", "surface": "app", "steps": [card]}]



def test_card_checklist_is_strict_bounded_and_preserved_on_the_bridge():
    calls = []
    handler = registry.get_entry("gui_tour").handler
    card = {"type": "card", "x": -10, "y": 20, "title": "Steps", "body": "Progress"}
    checklist = [{"text": f"<b>Step {i}</b>", "checked": i == 0} for i in range(12)]

    def send(value):
        return json.loads(handler({"action": "card", "card": card | {"checklist": value}},
                                  callback=lambda p: calls.append(p) or '{"success":true}'))

    for invalid in (None, {}, checklist + [checklist[0]], [{"text": "a", "checked": 1}],
                    [{"text": "a", "checked": "false"}], [{"text": "a"}],
                    [{"text": " ", "checked": False}], [{"text": 42, "checked": False}],
                    [{"text": "x" * 161, "checked": False}],
                    [{"text": "a", "checked": False, "html": "bad"}]):
        assert "error" in send(invalid)
    assert calls == []
    assert send(checklist)["success"]
    assert calls[-1]["steps"] == [card | {"checklist": checklist}]
    updated = [{"text": "Done", "checked": True}]
    assert send(updated)["success"]
    assert calls[-1]["steps"] == [card | {"checklist": updated}]
    assert send([])["success"]



def test_card_variants_and_metrics_are_validated_before_the_tour_bridge():
    calls = []
    card = {"type": "card", "x": -10, "y": 20, "title": "Result", "body": "Ready"}
    metric = {"label": "<img src=x>", "value": "48", "tone": "positive"}

    def send(**patch):
        return _run(action="card", card=card | patch, callback=lambda p: calls.append(p) or '{"success":true}')

    for patch in ({"variant": "unknown"}, {"variant": None}, {"metrics": [metric] * 7},
                  {"metrics": [metric | {"href": "bad"}]}, {"metrics": [metric | {"tone": "danger"}]},
                  {"metrics": [metric | {"value": 48}]}, {"metrics": [metric | {"label": " ", "value": "x" * 81}]}):
        assert "error" in send(**patch)
    assert calls == []
    assert send(variant="say")["success"]
    assert send(variant="checklist")["success"]
    assert send(variant="dashboard", metrics=[metric] * 6)["success"]
    assert calls[-1]["steps"] == [card | {"variant": "dashboard", "metrics": [metric] * 6}]


def test_tour_card_validates_structured_bars_graphics():
    from tools.tour_tool import tour_tool

    captured = {}

    def cb(payload):
        captured.update(payload)
        return "ok"

    valid = {
        "type": "card",
        "x": 120,
        "y": 140,
        "title": "JRL Preisvergleich",
        "body": "Phullcutz liegt unter dem EU-Schnitt.",
        "variant": "dashboard",
        "bars": [
            {"label": "Phullcutz", "value": 144.99, "max": 170, "display": "144,99 €", "tone": "positive"},
            {"label": "EU-Schnitt", "value": 169.0, "max": 170, "display": "169,00 €", "tone": "neutral"},
        ],
    }
    res = tour_tool(action="card", surface="app", card=valid, callback=cb)
    assert "ok" in res
    assert len(captured["steps"][0]["bars"]) == 2

    # Value > max or unknown field must be rejected
    bad = {**valid, "bars": [{"label": "Bad", "value": 200, "max": 100}]}
    assert "error" in tour_tool(action="card", surface="app", card=bad, callback=cb).lower()
