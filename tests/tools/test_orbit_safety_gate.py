"""Orbit policy regressions exercise inert CDP and CUA transports only."""

import json
import stat
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

import pytest

from tests.tools.test_browser_snapshot_diff import _FakeCdpPage
from tools import orbit_safety_gate as orbit
from tools.browser_snapshot_cdp import CdpSnapshotSession
from tools.browser_use_cli import browser_exec
from tools.computer_use import cua_safety
from tools.computer_use.tool import handle_computer_use


@pytest.fixture
def page_session():
    page = _FakeCdpPage()
    session = CdpSnapshotSession(page.cdp, page.current_tab)
    session.snapshot()
    return page, session


def test_legacy_allow_sensitive_does_not_authorize(page_session):
    page, session = page_session
    blocked = session.click_ref("e3", allow_sensitive=True)
    assert blocked.get("requires_confirmation") is True
    assert blocked["ok"] is False
    assert blocked["target_fingerprint"] == orbit.fingerprint(f"{page.url}|button|Checkout|e3")
    denied = session.click_ref("e3", confirmation_id=blocked["confirmation_id"], allow_sensitive=True)
    assert denied["reason"] == "confirmation_not_approved"
    assert not any(method.startswith("Input.") or method == "DOM.scrollIntoViewIfNeeded" for method, _ in page.calls)
    assert not page.modal_open


def test_approved_click_is_single_use_and_not_a_key_or_different_tab(page_session):
    page, session = page_session
    receipt = session.click_ref("e3")["confirmation_id"]
    assert orbit.record_human_approval(receipt)
    assert session.press_ref("e3", confirmation_id=receipt)["reason"] == "confirmation_action_mismatch"
    other = CdpSnapshotSession(page.cdp, lambda: {"targetId": "different-tab"})
    other.snapshot()
    assert other.click_ref("e3", confirmation_id=receipt)["reason"] == "confirmation_action_mismatch"
    assert not page.modal_open
    assert session.click_ref("e3", confirmation_id=receipt)["action"] == "click"
    assert page.modal_open
    assert session.click_ref("e3", confirmation_id=receipt)["reason"] == "confirmation_already_used"


def test_expiration_and_target_mismatch(monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(orbit.time, "time", lambda: clock[0])
    ledger = orbit.ConfirmationLedger()
    challenge = ledger.issue_confirmation("click", "A", "Send", ttl_seconds=900)
    assert challenge.expires_at == 1060.0
    assert ledger.record_human_approval(challenge.confirmation_id)
    assert ledger.consume_human_approval(challenge.confirmation_id, "B") == (False, "confirmation_target_mismatch")
    clock[0] = 1060.0
    assert ledger.consume_human_approval(challenge.confirmation_id, "A") == (False, "confirmation_expired")
    assert not ledger.record_human_approval(challenge.confirmation_id)


def test_atomic_private_ledger_shared_by_threads(tmp_path):
    path = tmp_path / "orbit-approvals.json"
    ledger = orbit.ConfirmationLedger(path)
    challenge = ledger.issue_confirmation("click", "A", "Send")
    assert orbit.ConfirmationLedger(path).record_human_approval(challenge.confirmation_id)
    with ThreadPoolExecutor(max_workers=8) as pool:
        def consume(_):
            return orbit.ConfirmationLedger(path).consume_human_approval(challenge.confirmation_id, "A")
        results = list(pool.map(consume, range(16)))
    assert results.count((True, "confirmed")) == 1
    assert results.count((False, "confirmation_already_used")) == 15
    assert json.loads(path.read_text())[challenge.confirmation_id]["used"] is True
    assert not list(tmp_path.glob(".orbit-approvals-*"))


@pytest.mark.platforms("posix")
def test_disk_ledger_private(tmp_path):
    path = tmp_path / "orbit-approvals.json"
    orbit.ConfirmationLedger(path).issue_confirmation("click", "A", "Send")
    assert stat.S_IMODE(path.stat().st_mode) == 0o600


def test_atomic_replace_failure_cannot_grant_approval(tmp_path, monkeypatch):
    path = tmp_path / "orbit-approvals.json"
    ledger = orbit.ConfirmationLedger(path)
    receipt = ledger.issue_confirmation("click", "A", "Send").confirmation_id
    old = path.read_bytes()

    def fail(*args):
        raise PermissionError("fixture: destination is locked")

    monkeypatch.setattr(orbit.os, "replace", fail)
    assert not ledger.record_human_approval(receipt)
    assert path.read_bytes() == old
    assert ledger.consume_human_approval(receipt, "A") == (False, "confirmation_not_approved")
    assert not list(tmp_path.glob(".orbit-approvals-*"))


def test_host_and_workers_share_approval_across_processes(tmp_path):
    ledger = orbit.ConfirmationLedger(tmp_path / "orbit-approvals.json")
    receipt = ledger.issue_confirmation("click", "A", "Send").confirmation_id
    host = "from tools.orbit_safety_gate import ConfirmationLedger; from pathlib import Path; "
    host += "import sys; assert ConfirmationLedger(Path(sys.argv[1])).record_human_approval(sys.argv[2])"
    argv = [str(tmp_path / "orbit-approvals.json"), receipt]
    subprocess.run([sys.executable, "-c", host, *argv], check=True, timeout=15)
    worker = "from tools.orbit_safety_gate import ConfirmationLedger; from pathlib import Path; "
    worker += "import sys; print(ConfirmationLedger(Path(sys.argv[1])).consume_human_approval(sys.argv[2], 'A')[1])"
    with ThreadPoolExecutor(max_workers=2) as pool:
        def consume(_):
            return subprocess.check_output([sys.executable, "-c", worker, *argv], text=True, timeout=15).strip()
        results = sorted(pool.map(consume, range(2)))
    assert results == ["confirmation_already_used", "confirmed"]


@pytest.mark.parametrize("mode,state,expected", [
    ("ask", "active", "ask_mode_read_only"), ("act", "paused", "cua_paused"),
    ("act", "stopped", "cua_locked"),
])
def test_browser_mutations_share_stop_takeover_and_ask(page_session, mode, state, expected):
    page, session = page_session
    policy = orbit.profile_home() / "cua-safety.json"
    policy.write_text(json.dumps({"mode": mode, "state": state, "generation": "2", "reason": "keyboard_takeover"}))
    calls = len(page.calls)
    for result in (session.click_ref("e3"), session.type_ref("e1", "draft"), session.press_ref("e3"),
                   session.scroll_ref("e1"), session.select_ref("e2", "AT")):
        assert result["blocked_by"] == expected
    assert len(page.calls) == calls


def test_active_fence_after_resume_requires_capture(page_session):
    page, session = page_session
    fence = orbit.profile_home() / "cua-killswitch.json"
    fence.write_text(json.dumps({"state": "active", "generation": "resumed"}))
    assert session.type_ref("e1", "draft")["blocked_by"] == "fresh_capture_required"
    session.snapshot()
    assert session.type_ref("e1", "draft")["action"] == "type"
    assert page.email == "draft"


def test_stop_published_during_hover_prevents_mouse_press():
    page = _FakeCdpPage()
    fence = orbit.profile_home() / "cua-killswitch.json"

    def cdp(method, **params):
        result = page.cdp(method, **params)
        if method == "Input.dispatchMouseEvent" and params.get("type") == "mouseMoved":
            fence.write_text('{"state":"stopped","generation":"esc-2"}')
        return result

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    receipt = session.click_ref("e3")["confirmation_id"]
    assert orbit.record_human_approval(receipt)
    assert session.click_ref("e3", confirmation_id=receipt)["blocked_by"] == "cua_locked"
    assert [params["type"] for method, params in page.calls if method == "Input.dispatchMouseEvent"] == ["mouseMoved"]


@pytest.mark.parametrize("action,args", [("click", {"element": 1}), ("type", {"text": "draft"}),
                                         ("key", {"keys": "cmd+return"}), ("focus_app", {"app": "Mail"})])
def test_ask_refuses_desktop_at_tool_entry(action, args):
    with orbit.request_mode("ask"), orbit.request_mode("act"):
        assert json.loads(handle_computer_use({"action": action, **args})) == {
            "ok": False, "blocked_by": "ask_mode_read_only",
        }
    assert orbit.check_mutation_allowed() is None


@pytest.mark.parametrize("keys", ["cmd+return", "control-enter", "cmd+backspace", "shift+delete"])
def test_desktop_hotkey_is_action_and_window_bound(keys):
    blocked = cua_safety.check_sensitive_desktop_action("hotkey", keys, "", target="Mail:1")
    receipt = blocked["confirmation_id"]
    assert orbit.record_human_approval(receipt)
    invalid = cua_safety.check_sensitive_desktop_action("hotkey", keys, "", receipt, target="Mail:2")
    assert invalid["reason"] == "confirmation_target_mismatch"
    assert cua_safety.check_sensitive_desktop_action("hotkey", keys, "", receipt, target="Mail:1") is None


@pytest.mark.parametrize("retarget", [False, True])
def test_enter_checks_live_label_after_focus(retarget):
    page = _FakeCdpPage()
    sent_keys = []

    def cdp(method, **params):
        if method == "Input.dispatchKeyEvent":
            sent_keys.append(params["type"])
            return {}
        if method == "Runtime.callFunctionOn" and "aria-label" in params["functionDeclaration"]:
            return {"result": {"value": "Delete Account" if retarget and page.focused else "Send"}}
        return page.cdp(method, **params)

    session = CdpSnapshotSession(cdp, page.current_tab)
    session.snapshot()
    receipt = session.press_ref("e3")["confirmation_id"]
    assert orbit.record_human_approval(receipt)
    result = session.press_ref("e3", confirmation_id=receipt)
    if retarget:
        assert result["reason"] == "confirmation_action_mismatch"
        assert sent_keys == []
    else:
        assert result["action"] == "press"
        assert sent_keys == ["keyDown", "keyUp"]


def test_sensitive_type_requires_bound_payload(page_session, monkeypatch):
    page, session = page_session
    original_nodes = page._nodes

    def send_control():
        nodes = original_nodes()
        nodes[0]["name"]["value"] = "Send"
        return nodes

    monkeypatch.setattr(page, "_nodes", send_control)
    session.snapshot()
    receipt = session.type_ref("e1", "line one\nline two")["confirmation_id"]
    assert orbit.record_human_approval(receipt)
    different = session.type_ref("e1", "changed\nline two", confirmation_id=receipt)
    assert different["reason"] == "confirmation_action_mismatch"
    assert page.email == ""
    assert session.type_ref("e1", "line one\nline two", confirmation_id=receipt)["action"] == "type"


def test_ask_refuses_unrestricted_browser_exec():
    with orbit.request_mode("ask"):
        result = browser_exec("print('fixture')")
    assert json.loads(result) == {"ok": False, "blocked_by": "ask_mode_read_only"}
