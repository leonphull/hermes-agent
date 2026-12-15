"""Regression tests for Item D: default profile becomes ready immediately while secondary MCP loads in background."""

from __future__ import annotations

import asyncio
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

import pytest

from gateway.mcp_background_discovery import (
    discover_primary_mcp_tools,
    partition_multiplex_profiles,
    start_secondary_mcp_discovery_background,
)
from gateway.run_bootstrap import _start_gateway_run_runner


def test_partition_multiplex_profiles_puts_default_first(tmp_path):
    profiles = [
        ("alpha", tmp_path / "alpha"),
        ("default", tmp_path / "default"),
        ("beta", tmp_path / "beta"),
    ]
    primary, secondary = partition_multiplex_profiles(profiles)
    assert [p[0] for p in primary] == ["default"]
    assert [p[0] for p in secondary] == ["alpha", "beta"]


@pytest.mark.asyncio
async def test_gateway_ready_before_secondary_profiles_finish_mcp_discovery(tmp_path, monkeypatch):
    """Default profile discovers MCP & runner.start() completes immediately while 5 slow secondary profiles run in background."""
    profiles = [("default", tmp_path / "default")] + [
        (f"sec-{i}", tmp_path / f"sec-{i}") for i in range(5)
    ]
    for _, p in profiles:
        p.mkdir(parents=True, exist_ok=True)

    from contextvars import ContextVar

    timeline: list[str] = []
    release_secondary = threading.Event()
    active_secondary = {"cur": 0, "max": 0}
    lock = threading.Lock()
    current_profile: ContextVar[str] = ContextVar("test_current_profile", default="default")

    @contextmanager
    def fake_scope(profile_home: Path):
        token = current_profile.set(profile_home.name)
        try:
            yield
        finally:
            current_profile.reset(token)

    def fake_discover():
        name = current_profile.get()
        timeline.append(f"mcp_start:{name}")
        if name != "default":
            with lock:
                active_secondary["cur"] += 1
                active_secondary["max"] = max(active_secondary["max"], active_secondary["cur"])
            try:
                assert release_secondary.wait(timeout=5.0), f"secondary {name} timed out"
            finally:
                with lock:
                    active_secondary["cur"] -= 1
        timeline.append(f"mcp_done:{name}")

    import gateway.run as gw_run
    import tools.mcp.manager as mcp_mgr
    import tools.mcp.runtime as mcp_rt
    import hermes_startup_watchdog as sw

    monkeypatch.setattr(gw_run, "_multiplex_profile_homes", lambda cfg: profiles)
    monkeypatch.setattr(gw_run, "_profile_runtime_scope", fake_scope)
    monkeypatch.setattr(mcp_mgr, "discover_mcp_tools", fake_discover)
    monkeypatch.setattr(mcp_rt, "discovery_pass_lease_seconds", lambda: 60.0)
    monkeypatch.setattr(sw, "report_startup_progress", lambda *a, **kw: None)

    bg_tasks: set[asyncio.Task] = set()

    class _FakeRunner:
        config = SimpleNamespace(multiplex_profiles=True)
        should_exit_cleanly = False
        exit_reason = None
        exit_code = None
        _running = False
        _profile_mcp_ready: dict[str, asyncio.Event] = {}
        _secondary_mcp_discovery_task: asyncio.Task | None = None

        def _retain_background_task(self, task: asyncio.Task) -> asyncio.Task:
            bg_tasks.add(task)
            task.add_done_callback(bg_tasks.discard)
            return task

        async def start(self) -> bool:
            timeline.append("runner_started")
            self._running = True
            return True

    runner = _FakeRunner()
    verdict = await _start_gateway_run_runner(runner, [False])

    # Runner MUST be started right after default profile, BEFORE any secondary profile finishes!
    assert verdict is None
    assert "mcp_done:default" in timeline
    assert "runner_started" in timeline
    assert timeline.index("mcp_done:default") < timeline.index("runner_started")
    assert not any(ev.startswith("mcp_done:sec-") for ev in timeline)

    # Background task exists and is tracked for shutdown.
    bg_task = getattr(runner, "_secondary_mcp_discovery_task", None)
    assert bg_task is not None and not bg_task.done()

    # Release the slow secondary profiles and verify bounded concurrency (<= 2) + full completion.
    release_secondary.set()
    await asyncio.wait_for(bg_task, timeout=5.0)
    assert active_secondary["max"] <= 2
    for i in range(5):
        assert f"mcp_done:sec-{i}" in timeline
        assert runner._profile_mcp_ready[f"sec-{i}"].is_set()


@pytest.mark.asyncio
async def test_secondary_mcp_background_discovery_cancels_cleanly(tmp_path, monkeypatch):
    """Gateway shutdown cancels pending secondary MCP discovery without hanging."""
    profiles = [("sec-slow", tmp_path / "sec-slow")]
    profiles[0][1].mkdir(parents=True, exist_ok=True)
    started = asyncio.Event()

    async def fake_discover_one(profile_name, profile_home, *, report_progress, lease_s):
        started.set()
        await asyncio.Event().wait()

    import gateway.mcp_background_discovery as mod

    monkeypatch.setattr(mod, "_discover_one_profile", fake_discover_one)
    runner = SimpleNamespace()
    task = start_secondary_mcp_discovery_background(runner, profiles)
    assert task is not None
    await asyncio.wait_for(started.wait(), timeout=2.0)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, timeout=2.0)
