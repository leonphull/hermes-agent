"""Regression tests for gateway housekeeping orphan-process reaper and session process-group cleanup."""

from __future__ import annotations

import os
import subprocess
import sys
import time
from types import SimpleNamespace

import pytest

from gateway.orphan_process_reaper import (
    detect_worktree_root,
    is_protected_process,
    reap_orphaned_processes,
)
from terminal_backends.process_registry import ProcessRegistry

pytestmark = pytest.mark.platforms("posix")


def _pid_exists(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _wait_gone(pid: int, timeout: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not _pid_exists(pid):
            return True
        time.sleep(0.05)
    return not _pid_exists(pid)


def test_ended_session_reaps_entire_process_group_including_grandchild(tmp_path):
    """When a session ends, tracked non-persistent processes and their process-group children are reaped."""
    wt = tmp_path / "wt-hermes-b1"
    wt.mkdir()
    child_pid_file = tmp_path / "grandchild.pid"

    reg = ProcessRegistry()
    # Spawn a parent shell that forks a sleeping worker inside the same process group.
    cmd = (
        f"{sys.executable} -c \"import os, subprocess, sys, time; "
        f"p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)']); "
        f"open({str(child_pid_file)!r}, 'w').write(str(p.pid)); "
        f"time.sleep(120)\""
    )
    sess = reg.spawn_local(
        cmd,
        cwd=str(wt),
        task_id="sess-ended-1",
        session_key="agent:main:local:dm:sess-ended-1",
        persist_on_release=False,
    )
    assert sess.pid is not None
    assert sess.worktree == str(wt.resolve())
    assert sess.pgid is not None and sess.pgid > 1

    deadline = time.monotonic() + 10.0
    while not child_pid_file.exists() and time.monotonic() < deadline:
        time.sleep(0.05)
    assert child_pid_file.exists(), "grandchild worker did not start"
    grandchild_pid = int(child_pid_file.read_text(encoding="utf-8").strip())
    assert _pid_exists(grandchild_pid)

    # Runner reports no active sessions -> sess-ended-1 has ended.
    fake_runner = SimpleNamespace(_running_agents={}, _session_agents={}, _session_authority=None)
    try:
        report = reap_orphaned_processes(
            fake_runner,
            registry=reg,
            ended_session_grace_seconds=0.0,
            orphan_grace_seconds=99999.0,
            term_grace_seconds=1.0,
            process_iter_fn=list,
        )
        assert len(report.tracked_reaped) == 1
        assert report.tracked_reaped[0].reason == "ended_session_child"
        assert _wait_gone(sess.pid, timeout=5.0)
        assert _wait_gone(grandchild_pid, timeout=5.0)
    finally:
        for pid in (sess.pid, grandchild_pid):
            if pid and _pid_exists(pid):
                try:
                    os.kill(pid, 9)
                except OSError:
                    pass


def test_persist_on_release_process_survives_ended_session_reap(tmp_path):
    """Explicitly persisted background jobs are never killed by ended-session housekeeping."""
    reg = ProcessRegistry()
    sess = reg.spawn_local(
        f"{sys.executable} -c 'import time; time.sleep(60)'",
        cwd=str(tmp_path),
        task_id="sess-persisted",
        session_key="agent:main:local:dm:sess-persisted",
        persist_on_release=True,
    )
    fake_runner = SimpleNamespace(_running_agents={}, _session_agents={}, _session_authority=None)
    try:
        report = reap_orphaned_processes(
            fake_runner,
            registry=reg,
            ended_session_grace_seconds=0.0,
            orphan_grace_seconds=99999.0,
            process_iter_fn=list,
        )
        assert report.tracked_reaped == []
        assert sess.pid is not None and _pid_exists(sess.pid)
    finally:
        reg.kill_process(sess.id, source="test.cleanup")


def test_untracked_orphaned_vitest_worktree_worker_is_reaped(tmp_path):
    """An untracked PPID=1 process with cwd in wt-hermes-* past grace is terminated and logged."""
    wt = tmp_path / "wt-hermes-b2"
    wt.mkdir()
    orphan = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(120)"],
        cwd=str(wt),
        start_new_session=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        pgid = os.getpgid(orphan.pid)
        fake_now = time.time()
        fake_procs = [
            {
                "pid": orphan.pid,
                "ppid": 1,
                "uids": SimpleNamespace(real=os.getuid()),
                "create_time": fake_now - 700.0,  # > 600s orphan grace
                "cwd": str(wt),
                "cmdline": ["node", "/usr/local/bin/vitest", "--maxWorkers=6"],
                "status": "running",
                "pgid": pgid,
            }
        ]
        reg = ProcessRegistry()
        report = reap_orphaned_processes(
            runner=None,
            registry=reg,
            orphan_grace_seconds=600.0,
            term_grace_seconds=1.0,
            process_iter_fn=lambda: fake_procs,
            now=fake_now,
        )
        assert len(report.untracked_reaped) == 1
        assert report.untracked_reaped[0].pid == orphan.pid
        assert report.untracked_reaped[0].reason == "orphaned_worktree_process"
        rc = orphan.wait(timeout=5.0)
        assert rc != 0
        assert _wait_gone(orphan.pid, timeout=2.0)
    finally:
        if orphan.poll() is None:
            orphan.kill()
            orphan.wait(timeout=3.0)


@pytest.mark.parametrize(
    "cmdline",
    [
        ["python3", "-m", "hermes_cli.main", "gateway", "run"],
        ["/Users/u/.local/bin/hermes", "--profile", "paid-ads", "gateway", "run"],
        ["/Users/u/.local/bin/hermes", "dashboard", "--no-open", "--port", "9119"],
        ["/Users/u/.local/bin/hermes", "serve", "--port", "9119"],
        ["/Users/u/.hermes/plugins/hermes-mobile/.venv/bin/python", "/Users/u/.hermes/plugins/hermes-mobile/dashboard/service.py"],
    ],
)
def test_protected_core_processes_are_tabu(cmdline):
    """Gateway, profile gateways, dashboard/serve, and mobile-push are strictly protected."""
    assert is_protected_process(999999, cmdline, protected_pids=set(), protected_pgids=set()) is True


def test_detect_worktree_root_matches_hermes_worktrees(tmp_path):
    home = tmp_path / "hermes-home"
    wt1 = home / "worktrees" / "fix-x" / "sub"
    wt1.mkdir(parents=True)
    wt2 = tmp_path / "workspace" / "wt-hermes-b3" / "apps"
    wt2.mkdir(parents=True)
    regular = tmp_path / "other"
    regular.mkdir()

    assert detect_worktree_root(str(wt1), hermes_home=home) == str((home / "worktrees" / "fix-x").resolve())
    assert detect_worktree_root(str(wt2), hermes_home=home) == str((tmp_path / "workspace" / "wt-hermes-b3").resolve())
    assert detect_worktree_root(str(regular), hermes_home=home) == ""
