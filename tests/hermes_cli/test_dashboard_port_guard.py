"""Regression tests for pre-load dashboard port guard, launchd plist hygiene, and host-identity auth/backoff."""

from __future__ import annotations

import json
import os
import plistlib
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

from gateway import host_rendezvous as hr
from hermes_cli.dashboard_port_guard import (
    audit_launchd_plist_secrets,
    generate_dashboard_launchd_plist,
    preflight_dashboard_port,
)
from hermes_cli.web_server_lifecycle import PORT_IN_USE_EXIT_CODE


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _spawn_fake_hermes_dashboard(port: int) -> subprocess.Popen:
    """Spawn a real child process listening on *port* and answering GET /api/health like Hermes."""
    code = (
        "import json, sys\n"
        "from http.server import BaseHTTPRequestHandler, HTTPServer\n"
        "class H(BaseHTTPRequestHandler):\n"
        "    def do_GET(self):\n"
        "        if self.path == '/api/health':\n"
        "            body = json.dumps({'ok': True, 'version': '0.99.0'}).encode()\n"
        "            self.send_response(200)\n"
        "            self.send_header('Content-Type', 'application/json')\n"
        "            self.send_header('Content-Length', str(len(body)))\n"
        "            self.end_headers()\n"
        "            self.wfile.write(body)\n"
        "        else:\n"
        "            self.send_error(401)\n"
        "    def log_message(self, *a): pass\n"
        f"HTTPServer(('127.0.0.1', {port}), H).serve_forever()\n"
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", code],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    deadline = time.monotonic() + 10.0
    while time.monotonic() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                return proc
        except OSError:
            assert proc.poll() is None
            time.sleep(0.05)
    proc.kill()
    raise AssertionError("fake dashboard did not bind in time")


def test_preflight_terminates_stale_hermes_dashboard_and_takes_over_port(tmp_path, monkeypatch):
    """Port held by an older Hermes dashboard is cleanly reclaimed before heavy startup."""
    monkeypatch.setenv("HERMES_GATEWAY_LOCK_DIR", str(tmp_path / "locks"))
    port = _free_port()
    old = _spawn_fake_hermes_dashboard(port)
    try:
        ct = hr.process_create_time(old.pid)
        rec = hr.HostRecord(
            role=hr.ROLE_SERVE,
            pid=old.pid,
            create_time=ct,
            host="127.0.0.1",
            port=port,
            protocol_version=hr.HOST_PROTOCOL_VERSION,
            token_fingerprint="old",
            profiles=("default",),
            updated_at="2026-12-15T00:00:00+00:00",
        )
        p = hr.record_path(hr.ROLE_SERVE)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(rec.to_json()), encoding="utf-8")

        preflight_dashboard_port("127.0.0.1", port, replace=True, term_grace_s=3.0)

        assert old.wait(timeout=5.0) is not None
        # Port must now be bindable by the new dashboard process.
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            probe.bind(("127.0.0.1", port))
    finally:
        if old.poll() is None:
            old.kill()
            old.wait(timeout=3.0)


def test_preflight_refuses_foreign_listener_without_killing_it(tmp_path, monkeypatch, capsys):
    """A foreign process holding the port fails fast with exit 75 and sentinel, leaving it untouched."""
    monkeypatch.setenv("HERMES_GATEWAY_LOCK_DIR", str(tmp_path / "locks"))
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as foreign:
        foreign.bind(("127.0.0.1", 0))
        foreign.listen(1)
        port = int(foreign.getsockname()[1])

        with pytest.raises(SystemExit) as exc:
            preflight_dashboard_port("127.0.0.1", port, replace=True)

        assert exc.value.code == PORT_IN_USE_EXIT_CODE
        out = capsys.readouterr().out
        assert f"Port {port} on 127.0.0.1 is already in use" in out


def test_dashboard_launchd_plist_enforces_throttle_and_blocks_secrets(tmp_path):
    """Generated dashboard plist enforces ThrottleInterval >= 30, SuccessfulExit=false, and no secrets."""
    xml_text = generate_dashboard_launchd_plist(
        program_arguments=["/usr/local/bin/hermes", "dashboard", "--no-open", "--port", "9119"],
        working_directory=tmp_path,
        stdout_log=tmp_path / "out.log",
        stderr_log=tmp_path / "err.log",
        throttle_interval=10,  # below minimum -> clamped to 30
    )
    parsed = plistlib.loads(xml_text.encode("utf-8"))
    assert parsed["ThrottleInterval"] == 30
    assert parsed["KeepAlive"] == {"SuccessfulExit": False}
    assert parsed["EnvironmentVariables"]["HERMES_SUPERVISED_CHILD"] == "1"
    assert audit_launchd_plist_secrets(xml_text.encode("utf-8")) == []

    with pytest.raises(ValueError, match="Refusing to embed secret"):
        generate_dashboard_launchd_plist(
            program_arguments=["/usr/local/bin/hermes", "dashboard"],
            working_directory=tmp_path,
            stdout_log=tmp_path / "out.log",
            stderr_log=tmp_path / "err.log",
            extra_env={"DASHBOARD_SECRET": "plaintext-oops"},
        )

    bad_plist = plistlib.dumps({"EnvironmentVariables": {"PATH": "/usr/bin", "PROXY_SECRET": "x"}})
    assert audit_launchd_plist_secrets(bad_plist) == ["PROXY_SECRET"]


def test_probe_owner_refreshes_rotated_token_and_backs_off_on_repeated_401(tmp_path, monkeypatch):
    """Item E: 401 on /api/host/identity refreshes token once, then backs off and stops polling."""
    monkeypatch.setenv("HERMES_GATEWAY_LOCK_DIR", str(tmp_path / "locks"))
    hr.reset_identity_probe_backoff()

    expected_token = {"value": "fresh-token-2"}
    hits: list[str] = []

    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            tok = self.headers.get("X-Hermes-Token", "")
            hits.append(tok)
            if self.path == hr.HOST_IDENTITY_PATH and tok == expected_token["value"]:
                body = json.dumps({"ok": True, "pid": os.getpid(), "role": hr.ROLE_SERVE, "servesSpa": True}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            body = json.dumps({"error": "session_expired", "reason": "invalid_or_expired_session"}).encode()
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *a):
            pass

    server = HTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        rec = hr.HostRecord(
            role=hr.ROLE_SERVE,
            pid=os.getpid(),
            create_time=hr.process_create_time(),
            host="127.0.0.1",
            port=server.server_port,
            protocol_version=hr.HOST_PROTOCOL_VERSION,
            token_fingerprint="",
            profiles=("default",),
            updated_at="2026-12-15T00:00:00+00:00",
        )
        hr.token_path(hr.ROLE_SERVE).parent.mkdir(parents=True, exist_ok=True)
        hr.token_path(hr.ROLE_SERVE).write_text("stale-token-1", encoding="utf-8")

        # 1) Immediate second probe with unchanged stale token is skipped due to backoff.
        assert hr.probe_owner(rec, timeout=2.0) is None
        hits_after_first = len(hits)
        assert hits_after_first == 1
        assert hr.probe_owner(rec, timeout=2.0) is None
        assert len(hits) == hits_after_first, "backoff should suppress immediate repeat 401 poll"

        # 2) Once the token file rotates to the live owner's token, probe succeeds immediately.
        hr.token_path(hr.ROLE_SERVE).write_text("fresh-token-2", encoding="utf-8")
        identity = hr.probe_owner(rec, timeout=2.0)
        assert identity is not None
        assert identity["pid"] == os.getpid()
    finally:
        hr.reset_identity_probe_backoff()
        server.shutdown()
        server.server_close()


def test_gated_auth_middleware_allows_host_identity_only_with_live_session_token(monkeypatch):
    """Item E server-side: auth-gated dashboard accepts host-serve token ONLY on /api/host/identity."""
    from fastapi.testclient import TestClient
    from hermes_cli import web_server

    monkeypatch.setattr(web_server.app.state, "auth_required", True, raising=False)
    monkeypatch.setattr(web_server.app.state, "bound_host", "127.0.0.1", raising=False)
    monkeypatch.setattr(web_server.app.state, "trusted_public_hosts", frozenset(), raising=False)
    monkeypatch.setattr(web_server, "_SESSION_TOKEN", "live-host-token-xyz")

    client = TestClient(web_server.app, base_url="http://127.0.0.1", raise_server_exceptions=False)

    # Valid host-rendezvous token opens /api/host/identity with 200.
    ok_resp = client.get("/api/host/identity", headers={"X-Hermes-Token": "live-host-token-xyz"})
    assert ok_resp.status_code == 200
    assert ok_resp.json()["pid"] == os.getpid()

    # Wrong token is rejected with 401.
    bad_resp = client.get("/api/host/identity", headers={"Authorization": "Bearer wrong-token"})
    assert bad_resp.status_code == 401

    # Same host-rendezvous token MUST NOT bypass auth on unrelated gated endpoints.
    other_resp = client.get("/api/sessions?limit=1", headers={"X-Hermes-Token": "live-host-token-xyz"})
    assert other_resp.status_code == 401
