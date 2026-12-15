"""Behaviour-contract tests for CuaDriver pause/resume/lock and unknown-outcome fresh-capture guards."""

from __future__ import annotations

import asyncio
import concurrent.futures
import json
import threading
from types import SimpleNamespace

import pytest

from tools.computer_use.cua_backend import CuaDriverBackend
from tools.computer_use.cua_backend_session import _AsyncBridge, _CuaDriverSession, _McpWriter


class _FakeBridge:
    def __init__(self, effects=None) -> None:
        self.calls: list[tuple[str, dict]] = []
        self.effects = list(effects or [])

    def run(self, coro, timeout=None):
        self.calls.append(coro)
        if self.effects:
            effect = self.effects.pop(0)
            if isinstance(effect, BaseException):
                raise effect
            return effect
        return {"isError": False, "data": "[1] AXWindow", "images": [], "structuredContent": {"ok": True}}


def _make_session(bridge: _FakeBridge) -> _CuaDriverSession:
    session = _CuaDriverSession(bridge)  # type: ignore[arg-type]
    session._started = True
    session._call_tool_async = lambda name, args, started=None: (name, dict(args))  # type: ignore[assignment]
    session._stop_lifecycle_locked = lambda: None  # type: ignore[assignment]
    session._start_lifecycle_locked = lambda: None  # type: ignore[assignment]
    return session


class TestCuaSessionFreshCaptureGuard:
    @pytest.mark.parametrize("tool_name", [
        "click", "double_click", "drag", "scroll", "type_text", "press_key", "hotkey", "set_value",
    ])
    def test_pause_blocks_input_actions_without_hitting_driver(self, tool_name: str):
        bridge = _FakeBridge()
        session = _make_session(bridge)

        session.pause("mouse_takeover")
        result = session.call_tool(tool_name, {"x": 100, "y": 200})

        assert result["isError"] is True
        assert result["structuredContent"]["code"] == "cua_paused"
        assert result["structuredContent"]["next_step"] == "resume_and_capture"
        assert bridge.calls == []

    def test_pause_then_resume_requires_fresh_capture_before_input(self):
        bridge = _FakeBridge()
        session = _make_session(bridge)

        session.pause("user")
        session.resume()
        assert session.is_paused is False
        assert session.capture_required is True

        refused = session.call_tool("click", {"x": 50, "y": 60})
        assert refused["isError"] is True
        assert refused["structuredContent"]["code"] == "fresh_capture_required"
        assert refused["structuredContent"]["next_step"] == "fresh_state"
        assert bridge.calls == []

        # Fresh capture clears the guard.
        cap = session.call_tool("get_window_state", {"pid": 1, "window_id": 2})
        assert cap["isError"] is False
        assert session.capture_required is False

        allowed = session.call_tool("click", {"x": 50, "y": 60})
        assert allowed["isError"] is False
        assert [name for name, _ in bridge.calls] == ["get_window_state", "click"]

    def test_failed_capture_does_not_clear_fresh_capture_requirement(self):
        bridge = _FakeBridge(effects=[{"isError": True, "data": "capture failed", "images": [], "structuredContent": {}}])
        session = _make_session(bridge)

        session.pause()
        session.resume()

        failed_cap = session.call_tool("get_window_state", {"pid": 1, "window_id": 2})
        assert failed_cap["isError"] is True
        assert session.capture_required is True

        refused = session.call_tool("click", {"x": 10, "y": 20})
        assert refused["isError"] is True
        assert refused["structuredContent"]["code"] == "fresh_capture_required"
        assert len(bridge.calls) == 1

    def test_timeout_unknown_outcome_refuses_next_input_until_fresh_capture(self):
        bridge = _FakeBridge(effects=[
            concurrent.futures.TimeoutError(),
            {"isError": False, "data": "[1] AXWindow", "images": [], "structuredContent": {"ok": True}},
            {"isError": False, "data": "[1] AXWindow", "images": [], "structuredContent": {"ok": True}},
        ])
        session = _make_session(bridge)

        timed_out = session.call_tool("click", {"x": 10, "y": 20})
        assert timed_out["isError"] is True
        assert timed_out["structuredContent"]["code"] == "timeout_outcome_unknown"
        assert session.capture_required is True

        # Attempting to click again blindly is refused before touching the driver.
        refused = session.call_tool("click", {"x": 10, "y": 20})
        assert refused["isError"] is True
        assert refused["structuredContent"]["code"] == "fresh_capture_required"
        assert len(bridge.calls) == 1

        # Fresh capture succeeds and re-enables input.
        cap = session.call_tool("screenshot", {"window_id": 2})
        assert cap["isError"] is False
        assert session.capture_required is False

        retried = session.call_tool("click", {"x": 10, "y": 20})
        assert retried["isError"] is False
        assert [name for name, _ in bridge.calls] == ["click", "screenshot", "click"]

    def test_in_band_unknown_outcome_arms_fresh_capture_guard(self):
        bridge = _FakeBridge(effects=[
            {"isError": True, "data": "uncertain", "images": [], "structuredContent": {"code": "unknown"}},
            {"isError": False, "data": "[1] AXWindow", "images": [], "structuredContent": {"ok": True}},
        ])
        session = _make_session(bridge)

        res = session.call_tool("drag", {"from_x": 1, "from_y": 2, "to_x": 3, "to_y": 4})
        assert res["isError"] is True
        assert session.capture_required is True

        refused = session.call_tool("click", {"x": 3, "y": 4})
        assert refused["isError"] is True
        assert refused["structuredContent"]["code"] == "fresh_capture_required"
        assert len(bridge.calls) == 1

        cap = session.call_tool("get_desktop_state", {})
        assert cap["isError"] is False
        assert session.capture_required is False

    def test_lock_and_unlock_require_fresh_capture(self):
        bridge = _FakeBridge()
        session = _make_session(bridge)

        session.lock("double_esc")
        locked = session.call_tool("click", {"x": 1, "y": 1})
        assert locked["isError"] is True
        assert locked["structuredContent"]["code"] == "cua_locked"
        assert bridge.calls == []

        session.unlock()
        assert session.is_locked is False
        assert session.capture_required is True

        refused = session.call_tool("click", {"x": 1, "y": 1})
        assert refused["isError"] is True
        assert refused["structuredContent"]["code"] == "fresh_capture_required"
        assert bridge.calls == []


class TestCuaDriverBackendCaptureGuard:
    def test_backend_click_refused_after_resume_until_capture(self):
        bridge = _FakeBridge()
        backend = CuaDriverBackend()
        backend._session = _make_session(bridge)
        backend._active_pid = 42
        backend._active_window_id = 99

        backend.pause("mouse_takeover")
        backend.resume()

        refused = backend.click(x=100, y=120)
        assert refused.ok is False
        assert refused.code == "fresh_capture_required"
        assert bridge.calls == []

        backend._session.call_tool("get_window_state", {"pid": 42, "window_id": 99})
        ok = backend.click(x=100, y=120)
        assert ok.ok is True
        assert [name for name, _ in bridge.calls] == ["get_window_state", "click"]

@pytest.mark.parametrize("effect", ["unknown", "ambiguous", "unverifiable"])
def test_unknown_effect_requires_capture(effect):
    bridge = _FakeBridge([{"isError": False, "structuredContent": {"effect": effect}}])
    session = _make_session(bridge)
    session.call_tool("click", {})
    assert session.call_tool("click", {})["structuredContent"]["code"] == "fresh_capture_required"
    assert len(bridge.calls) == 1


@pytest.mark.parametrize("capture", [
    {"isError": False, "data": "", "images": [], "structuredContent": {"ok": True}},
    {"isError": False, "data": "Screen recording permission denied"},
    {"isError": False, "structuredContent": {"tree_markdown": "No accessibility data"}},
    {"isError": False, "structuredContent": {"elements": [{"error": "no data"}]}},
    {"isError": False, "structuredContent": {"windows": [{"id": 7}]}},
    {"isError": False, "images": ["not a screenshot"]},
    {"isError": False, "structuredContent": {"screenshot_file_path": "/missing/frame.png"}},
    {"isError": False, "data": {"error": "failed"}},
    {"isError": False, "data": "frame", "structuredContent": {"ok": False}},
])
def test_empty_or_error_capture_keeps_guard(capture):
    session = _make_session(_FakeBridge([capture]))
    session.pause()
    session.resume()
    session.call_tool("screenshot", {})
    assert session.capture_required


@pytest.mark.parametrize("capture", [
    {"structuredContent": {"elements": [{"element_index": 0, "role": "button"}]}},
    {"images": ["iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf2sAAAAASUVORK5CYII="]},
])
def test_image_or_structured_ax_capture_reenables_input(capture):
    bridge = _FakeBridge([capture])
    session = _make_session(bridge)
    session.pause()
    session.resume()
    session.call_tool("get_window_state", {})
    assert not session.call_tool("click", {})["isError"]


def test_stale_capture_cannot_clear_new_pause():
    bridge = _FakeBridge()
    session = _make_session(bridge)
    def capture(coro, timeout=None):
        session.pause()
        session.resume()
        return {"data": "[1] AXWindow", "isError": False}
    bridge.run = capture
    session.call_tool("screenshot", {})
    assert session.capture_required


@pytest.mark.parametrize("state,code", [("paused", "cua_paused"), ("stopped", "cua_locked")])
def test_local_electron_fence_blocks_direct_driver(tmp_path, monkeypatch, state, code):
    import json
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    fence = tmp_path / "cua-killswitch.json"
    fence.write_text(json.dumps({"state": state, "generation": "pause-1"}))
    bridge = _FakeBridge()
    session = _make_session(bridge)
    assert session.call_tool("click", {})["structuredContent"]["code"] == code
    assert not bridge.calls
    fence.write_text(json.dumps({"state": "active", "generation": "resume-2"}))
    assert session.call_tool("click", {})["structuredContent"]["code"] == "fresh_capture_required"
    session.call_tool("screenshot", {})
    assert not session.call_tool("click", {})["isError"]


@pytest.mark.parametrize("transition", ["paused", "stopped", "resumed", "pause_method", "lock_method"])
def test_interrupts_in_flight_local_mcp_input(tmp_path, monkeypatch, transition):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    fence = tmp_path / "cua-killswitch.json"
    entered, cancelled = threading.Event(), threading.Event()
    bridge = _AsyncBridge()
    bridge.start()
    session = _CuaDriverSession(bridge)
    session._started = True
    release = asyncio.Event()

    async def blocked_input(name, args):
        entered.set()
        try:
            await release.wait()
        except asyncio.CancelledError:
            cancelled.set()
            raise
        return SimpleNamespace(content=[])

    session._session = SimpleNamespace(call_tool=blocked_input)
    try:
        with concurrent.futures.ThreadPoolExecutor(1) as pool:
            operation = pool.submit(session.call_tool, "press_key", {}, 10.0)
            try:
                assert entered.wait(5)
                if transition == "pause_method":
                    session.pause()
                elif transition == "lock_method":
                    session.lock()
                else:
                    state = "active" if transition == "resumed" else transition
                    fence.write_text(json.dumps({"state": state, "generation": "new-generation"}))
                assert cancelled.wait(2), "MCP input did not cancel"
                outcome = operation.result(timeout=5)
                assert outcome["isError"]
                assert outcome["structuredContent"]["code"] == "safety_outcome_unknown"
                assert session.capture_required
            finally:
                bridge._loop.call_soon_threadsafe(release.set)
    finally:
        bridge.stop()


def test_local_stop_sends_mcp_cancellation_for_the_dispatched_request(tmp_path, monkeypatch):
    import anyio
    from mcp import ClientSession

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    bridge = _AsyncBridge()
    bridge.start()
    session = _CuaDriverSession(bridge)
    observed = concurrent.futures.Future()
    ready = threading.Event()
    assert bridge._loop is not None

    async def driver():
        client_send, server_receive = anyio.create_memory_object_stream(0)
        server_send, client_receive = anyio.create_memory_object_stream(0)
        async with server_receive, server_send, ClientSession(client_receive, _McpWriter(client_send)) as client:
            session._shutdown_event = asyncio.Event()
            session._session, session._started = client, True
            ready.set()
            with anyio.fail_after(10):
                request = (await server_receive.receive()).message
                observed.set_result(getattr(request, "root", request))
                cancel = (await server_receive.receive()).message
                await session._shutdown_event.wait()
                return getattr(cancel, "root", cancel)

    driver_future = asyncio.run_coroutine_threadsafe(driver(), bridge._loop)
    try:
        assert ready.wait(5)
        with concurrent.futures.ThreadPoolExecutor(1) as pool:
            operation = pool.submit(session.call_tool, "press_key", {}, 10.0)
            request = observed.result(timeout=5)
            assert request.method == "tools/call"
            (tmp_path / "cua-killswitch.json").write_text(json.dumps({"state": "stopped", "generation": "stop"}))
            cancel = driver_future.result(timeout=5)
            assert cancel.method == "notifications/cancelled"
            assert cancel.params["requestId"] == request.id
            assert operation.result(timeout=5)["structuredContent"]["code"] == "safety_outcome_unknown"
    finally:
        if not driver_future.done():
            driver_future.cancel()
        bridge.stop()


def test_local_fence_change_during_capture_keeps_guard(tmp_path, monkeypatch):
    import json
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    fence = tmp_path / "cua-killswitch.json"
    bridge = _FakeBridge()
    session = _make_session(bridge)
    def capture(coro, timeout=None):
        fence.write_text(json.dumps({"state": "active", "generation": "new-resume"}))
        return {"data": "[1] AXWindow", "isError": False}
    bridge.run = capture
    session.call_tool("screenshot", {})
    assert session.call_tool("click", {})["structuredContent"]["code"] == "fresh_capture_required"


def test_malformed_local_fence_fails_closed(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    (tmp_path / "cua-killswitch.json").write_text("invalid")
    bridge = _FakeBridge()
    assert _make_session(bridge).call_tool("click", {})["structuredContent"]["code"] == "cua_locked"
    assert not bridge.calls

def test_local_pointer_receipt_is_atomic_and_brief(tmp_path, monkeypatch):
    import json
    import time
    from tools.computer_use.cua_safety import record_pointer_motion
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    before = time.time() * 1000
    record_pointer_motion()
    expires = json.loads((tmp_path / "cua-pointer.json").read_text())["expiresAt"]
    assert before <= expires <= time.time() * 1000 + 250
    assert list(tmp_path.glob("*.tmp")) == []


def test_record_pointer_motion_writes_coords(tmp_path, monkeypatch):
    import json
    from tools.computer_use import cua_safety

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    cua_safety.record_pointer_motion(x=420, y=310, clicking=True)
    data = json.loads((tmp_path / "cua-pointer.json").read_text(encoding="utf-8"))
    assert data["x"] == 420.0
    assert data["y"] == 310.0
    assert data["clicking"] is True
    assert isinstance(data["seq"], str) and data["seq"]


def test_cua_backend_session_records_drag_to_xy_and_omits_window_scoped_coords(tmp_path, monkeypatch):
    from unittest.mock import AsyncMock
    from tools.computer_use import cua_safety

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    sess = _CuaDriverSession(_FakeBridge())  # type: ignore[arg-type]
    sess._uses_local_fence = True
    sess._session = SimpleNamespace(call_tool=AsyncMock(return_value={"ok": True}))
    sess._run_guarded_input = AsyncMock(return_value={"ok": True})  # type: ignore[method-assign]

    # Screen-global drag with to_x/to_y writes exact screen coords
    asyncio.run(sess._call_tool_async("drag", {"x": 10, "y": 20, "to_x": 500, "to_y": 320}, sess._safety_stamp()))
    d1 = json.loads((tmp_path / "cua-pointer.json").read_text(encoding="utf-8"))
    assert (d1["x"], d1["y"], d1["clicking"]) == (500.0, 320.0, False)

    # Window-scoped click omits window-relative x/y so Electron uses live global cursor coordinates
    asyncio.run(sess._call_tool_async("click", {"x": 40, "y": 50, "window_id": 1234}, sess._safety_stamp()))
    d2 = json.loads((tmp_path / "cua-pointer.json").read_text(encoding="utf-8"))
    assert "x" not in d2 and "y" not in d2 and d2["clicking"] is True
    assert d2["action_label"] == "clicking"
