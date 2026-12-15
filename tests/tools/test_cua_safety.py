"""Exercise the CUA safety fence at the driver dispatch boundary."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

from tools import orbit_safety_gate as orbit
from tools.computer_use import cua_safety
from tools.computer_use.cua_backend_session import _CuaDriverSession


def _session():
    session = _CuaDriverSession(None)
    session._session = SimpleNamespace(call_tool=AsyncMock(return_value=SimpleNamespace(content=[], isError=False)))
    return session


def _input(session, name, args):
    return asyncio.run(session._call_tool_async(name, args, session._safety_stamp()))


def test_send_button_uses_captured_label_and_requires_human(monkeypatch):
    monkeypatch.setattr("tools.computer_use.cua_backend_session.record_pointer_motion", lambda **kw: None)
    session = _session()
    target = {"pid": 1, "window_id": 2, "session": "orbit-test"}
    captured = {"structuredContent": {"elements": [{"element_index": 1, "role": "AXButton", "label": "Send",
                                                     "element_token": "s1:1"}]}}
    session._remember_desktop_targets("get_window_state", target, captured, session._safety_stamp())
    assert session._desktop_capture is not None
    assert session._desktop_capture.elements[0].label == "Send"
    args = {**target, "element_token": "s1:1"}
    blocked = _input(session, "click", args)["structuredContent"]
    assert blocked["requires_confirmation"] is True
    session._session.call_tool.assert_not_awaited()
    receipt = blocked["confirmation_id"]
    with orbit.desktop_confirmation(receipt):
        assert _input(session, "click", args)["structuredContent"]["reason"] == "confirmation_not_approved"
        assert orbit.record_human_approval(receipt)
        assert _input(session, "click", args)["isError"] is False
        assert _input(session, "click", args)["structuredContent"]["reason"] == "confirmation_already_used"
    session._session.call_tool.assert_awaited_once_with("click", args)


def test_ask_refuses_direct_desktop_transport():
    session = _session()
    with orbit.request_mode("ask"):
        for action in ("click", "double_click", "drag", "scroll", "type_text", "press_key", "hotkey", "set_value", "bring_to_front"):
            blocked = _input(session, action, {})
            assert blocked["structuredContent"]["blocked_by"] == "ask_mode_read_only"
    session._session.call_tool.assert_not_awaited()


def test_keyboard_takeover_requires_resume_and_valid_fresh_capture():
    session = _session()
    path = orbit.profile_home() / "cua-safety.json"
    path.write_text(json.dumps({"state": "paused", "generation": "keyboard", "reason": "user_input"}))
    blocked = cua_safety.check_execution_allowed()
    assert blocked["reason"] == "keyboard_takeover"
    assert _input(session, "type_text", {})["structuredContent"]["code"] == "cua_paused"
    path.write_text(json.dumps({"state": "active", "generation": "resumed"}))
    assert _input(session, "type_text", {})["structuredContent"]["code"] == "fresh_capture_required"
    capture = {"structuredContent": {"elements": [{"element_index": 1, "role": "AXButton"}]}}
    session._update_capture_guard_from_result("get_window_state", capture, session._safety_stamp())
    assert _input(session, "type_text", {})["isError"] is False
    session._session.call_tool.assert_awaited_once_with("type_text", {})


def test_invalid_desktop_fence_fails_closed():
    (orbit.profile_home() / "cua-killswitch.json").write_text("null")
    blocked = cua_safety.check_execution_allowed()
    assert blocked["blocked_by"] == "cua_locked"
    assert blocked["reason"] == "invalid_fence"
