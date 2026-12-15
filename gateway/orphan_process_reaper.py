"""Periodic orphan-process and ended-session process-group reaper for gateway housekeeping.

Runs inside the 60-second gateway housekeeping loop (``gateway/run.py``) with two passes:
  1. **Tracked process pass**: non-persistent processes in ``process_registry`` whose owning
     session has ended/aborted have their entire process group terminated (SIGTERM -> grace -> SIGKILL).
  2. **Untracked worktree orphan pass**: current-OS-user processes reparented to init/launchd
     (``ppid == 1`` or dead parent) whose ``cwd`` is inside a Hermes worktree with no active
     session and age >= ``orphan_grace_seconds`` (default 600s) are terminated by process group.

Hard protection allowlist (never touched): gateway, profile gateways, dashboard/serve,
mobile-push, live host-rendezvous owners, ``persist_on_release`` jobs, and the current
process's ancestor chain / process group.
"""

from __future__ import annotations

import contextlib
import logging
import os
import signal
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable, Optional

from hermes_constants import get_hermes_home

logger = logging.getLogger(__name__)

DEFAULT_ORPHAN_GRACE_SECONDS = 600.0
DEFAULT_TERM_GRACE_SECONDS = 5.0
DEFAULT_ENDED_SESSION_GRACE_SECONDS = 30.0


@dataclass(frozen=True)
class ReapedProcess:
    """Audit record for one reaped process/process-group."""

    pid: int
    pgid: Optional[int]
    reason: str
    cwd: str
    age_seconds: float
    escalated_sigkill: bool
    session_key: str = ""


@dataclass
class ReapReport:
    """Summary returned by :func:`reap_orphaned_processes`."""

    tracked_reaped: list[ReapedProcess] = field(default_factory=list)
    untracked_reaped: list[ReapedProcess] = field(default_factory=list)
    skipped_protected: int = 0

    @property
    def total_reaped(self) -> int:
        return len(self.tracked_reaped) + len(self.untracked_reaped)


def detect_worktree_root(cwd: str, *, hermes_home: Optional[Path] = None) -> str:
    """Return the enclosing Hermes worktree root for *cwd*, or ``""`` when not inside one.

    Recognizes:
      * ``<hermes_home>/worktrees/<name>`` (and any subdirectory inside it).
      * Any directory segment named ``wt-hermes-*`` (or ``hermes-agent-*`` with a ``.git`` file
        pointing to a git worktree).
    """
    if not cwd:
        return ""
    try:
        resolved = Path(cwd).resolve()
    except OSError:
        return ""

    home = (hermes_home or get_hermes_home()).resolve()
    worktrees_dir = home / "worktrees"
    try:
        rel = resolved.relative_to(worktrees_dir)
        if rel.parts:
            return str(worktrees_dir / rel.parts[0])
    except ValueError:
        pass

    for candidate in (resolved, *resolved.parents):
        name = candidate.name
        if name.startswith("wt-hermes-"):
            return str(candidate)
        if name.startswith("hermes-agent-") and (candidate / ".git").is_file():
            return str(candidate)
    return ""


def _ancestor_pids(pid: int) -> set[int]:
    """PIDs from *pid* up to PID 1, so we never kill our own supervision chain."""
    ancestors: set[int] = {pid}
    try:
        import psutil
    except ImportError:
        return ancestors
    cur = pid
    for _ in range(32):
        try:
            parent_pid = psutil.Process(cur).ppid()
        except (psutil.Error, OSError):
            break
        if parent_pid <= 1 or parent_pid in ancestors:
            break
        ancestors.add(parent_pid)
        cur = parent_pid
    return ancestors


def _host_rendezvous_pids() -> set[int]:
    """Live PIDs published in host rendezvous records (gateway, serve, desktop-serve)."""
    pids: set[int] = set()
    try:
        from gateway import host_rendezvous as hr
    except ImportError:
        return pids
    for role in (hr.ROLE_GATEWAY, hr.ROLE_SERVE, hr.ROLE_DESKTOP_SERVE):
        with contextlib.suppress(OSError, ValueError, TypeError):
            rec = hr.read_record(role)
            if rec is not None and rec.pid > 0:
                pids.add(rec.pid)
    return pids


def _is_protected_cmdline(cmdline: Iterable[str]) -> bool:
    """True for Hermes core/infrastructure processes that must NEVER be reaped.

    Uses canonical codebase identity helpers (HX003) for gateways and dashboard/serve, plus
    exact service script path check for ``hermes-mobile`` push daemon.
    """
    if not cmdline:
        return False
    args = [str(a) for a in cmdline if a]
    if not args:
        return False
    joined = " ".join(args)
    try:
        from gateway.status import looks_like_gateway_command_line

        if looks_like_gateway_command_line(joined):
            return True
    except (ImportError, OSError, ValueError):
        logger.debug("looks_like_gateway_command_line unavailable during orphan check", exc_info=True)
    try:
        from hermes_cli.update_cmd import _hermes_holder_subcommand

        sub = _hermes_holder_subcommand(joined)
        if sub in ("gateway", "dashboard", "serve", "update"):
            return True
    except (ImportError, OSError, ValueError):
        logger.debug("_hermes_holder_subcommand unavailable during orphan check", exc_info=True)
    # Mobile push daemon (ai.hermes.mobile-push): exact plugin entrypoint script path.
    for token in args:
        norm = token.replace("\\", "/")
        if norm.endswith("/hermes-mobile/dashboard/service.py") or norm.endswith("ai.hermes.mobile-push"):
            return True
    return False


def is_protected_process(
    pid: int,
    cmdline: list[str] | tuple[str, ...],
    *,
    protected_pids: set[int],
    protected_pgids: set[int],
    pgid: Optional[int] = None,
) -> bool:
    """True when *pid* is tabu (gateway, dashboard, mobile-push, profile gateway, ancestor)."""
    if pid <= 1 or pid in protected_pids:
        return True
    if pgid is not None and pgid in protected_pgids:
        return True
    return _is_protected_cmdline(cmdline)


def _safe_pgid(pid: int) -> Optional[int]:
    if sys.platform == "win32":
        return None
    try:
        return os.getpgid(pid)  # windows-footgun: ok — guarded above
    except OSError:
        return None


def _process_alive(pid: int) -> bool:
    try:
        import psutil
    except ImportError:
        return False
    try:
        proc = psutil.Process(pid)
        return proc.is_running() and proc.status() != psutil.STATUS_ZOMBIE
    except (psutil.Error, OSError):
        return False


def _pgid_has_live_members(pgid: int) -> bool:
    if sys.platform == "win32" or pgid <= 1:
        return False
    try:
        os.killpg(pgid, 0)  # windows-footgun: ok — guarded above
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _terminate_pid_or_pgid(
    pid: int,
    pgid: Optional[int],
    *,
    protected_pgids: set[int],
    term_grace_seconds: float = DEFAULT_TERM_GRACE_SECONDS,
) -> bool:
    """Send SIGTERM then escalate to SIGKILL after *term_grace_seconds*.

    Signals the full process group when ``pgid`` is safe (not in ``protected_pgids`` and > 1);
    otherwise signals only ``pid``. Returns ``True`` if SIGKILL escalation was needed.
    """
    use_pgid = (
        sys.platform != "win32"
        and pgid is not None
        and pgid > 1
        and pgid not in protected_pgids
    )
    if use_pgid and pgid is not None:
        with contextlib.suppress(ProcessLookupError, PermissionError, OSError):
            os.killpg(pgid, signal.SIGTERM)  # windows-footgun: ok — guarded above
    else:
        with contextlib.suppress(ProcessLookupError, PermissionError, OSError):
            os.kill(pid, signal.SIGTERM)

    deadline = time.monotonic() + max(0.0, term_grace_seconds)
    while time.monotonic() < deadline:
        still_alive = _pgid_has_live_members(pgid) if (use_pgid and pgid is not None) else _process_alive(pid)
        if not still_alive:
            return False
        time.sleep(0.1)

    still_alive = _pgid_has_live_members(pgid) if (use_pgid and pgid is not None) else _process_alive(pid)
    if not still_alive:
        return False

    if sys.platform != "win32":
        if use_pgid and pgid is not None:
            with contextlib.suppress(ProcessLookupError, PermissionError, OSError):
                os.killpg(pgid, signal.SIGKILL)  # windows-footgun: ok — guarded above
        else:
            with contextlib.suppress(ProcessLookupError, PermissionError, OSError):
                os.kill(pid, signal.SIGKILL)  # windows-footgun: ok — guarded above
    return True


def _active_session_identifiers(runner: Any) -> tuple[set[str], set[str]]:
    """Return ``(active_session_keys, active_worktrees)`` currently owned by *runner*."""
    active_keys: set[str] = set()
    active_worktrees: set[str] = set()
    if runner is None:
        return active_keys, active_worktrees

    with contextlib.suppress(Exception):
        running_agents = getattr(runner, "_running_agents", None)
        if isinstance(running_agents, dict):
            active_keys.update(str(k) for k in running_agents.keys() if k)

    with contextlib.suppress(Exception):
        session_agents = getattr(runner, "_session_agents", None)
        if isinstance(session_agents, dict):
            active_keys.update(str(k) for k in session_agents.keys() if k)

    with contextlib.suppress(Exception):
        authority = getattr(runner, "_session_authority", None)
        sessions = getattr(authority, "sessions", None) if authority is not None else None
        if isinstance(sessions, dict):
            for sid, live in sessions.items():
                if getattr(live, "subscribers", None):
                    active_keys.add(str(sid))
                    route = getattr(live, "route", None)
                    if route:
                        active_keys.add(str(route))
                    cwd = getattr(live, "cwd", "") or getattr(live, "workspace", "")
                    wt = detect_worktree_root(str(cwd)) if cwd else ""
                    if wt:
                        active_worktrees.add(wt)
    return active_keys, active_worktrees


def _reap_tracked_ended_sessions(
    runner: Any,
    *,
    registry: Any,
    active_keys: set[str],
    now: float,
    ended_grace_seconds: float,
    report: ReapReport,
) -> set[int]:
    """Reap tracked non-persistent processes whose owning session ended. Returns live persistent PIDs."""
    protected_from_registry: set[int] = set()
    with registry._lock:
        running_snapshot = list(registry._running.values())

    for session in running_snapshot:
        if session.exited:
            continue
        if session.persist_on_release:
            if session.pid:
                protected_from_registry.add(session.pid)
            continue
        owner_keys = {k for k in (session.session_key, session.owner_task_id, session.task_id) if k}
        if not owner_keys:
            continue
        if owner_keys & active_keys:
            continue
        age_s = max(0.0, now - float(session.started_at or now))
        if age_s < ended_grace_seconds:
            continue
        # Only reap tracked processes when a runner explicitly reports active sessions, so
        # standalone callers without a runner do not kill unrelated in-flight registry jobs.
        if runner is None:
            continue
        pgid = getattr(session, "pgid", None) or (_safe_pgid(session.pid) if session.pid else None)
        res = registry.kill_process(session.id, source="gateway_orphan_reaper", consume_output=True)
        if res.get("status") in {"killed", "already_exited"}:
            entry = ReapedProcess(
                pid=int(session.pid or 0),
                pgid=pgid,
                reason="ended_session_child",
                cwd=str(session.cwd or ""),
                age_seconds=age_s,
                escalated_sigkill=False,
                session_key=str(session.session_key or session.owner_task_id or ""),
            )
            report.tracked_reaped.append(entry)
            logger.warning(
                "Orphan reaper: terminated tracked process pid=%s pgid=%s session=%s cwd=%s age=%.0fs",
                entry.pid, entry.pgid, entry.session_key, entry.cwd, entry.age_seconds,
            )
    return protected_from_registry


def _reap_untracked_worktree_orphans(
    *,
    active_worktrees: set[str],
    protected_pids: set[int],
    protected_pgids: set[int],
    now: float,
    orphan_grace_seconds: float,
    term_grace_seconds: float,
    hermes_home: Optional[Path],
    report: ReapReport,
    process_iter_fn: Optional[Any] = None,
) -> None:
    """Scan current-user processes for PPID=1 (or dead parent) worktree orphans past grace."""
    if sys.platform == "win32":
        return
    try:
        import psutil
    except ImportError:
        return

    my_uid = os.getuid()  # windows-footgun: ok — guarded above
    iterator = (
        process_iter_fn()
        if process_iter_fn is not None
        else psutil.process_iter(["pid", "ppid", "uids", "create_time", "cwd", "cmdline", "status"])
    )

    candidates: list[tuple[int, Optional[int], str, float]] = []
    # Track PGIDs that contain any protected process so killpg never harms a protected sibling.
    pgids_with_protected = set(protected_pgids)

    for proc in iterator:
        try:
            info = proc.info if hasattr(proc, "info") else proc
            pid = int(info.get("pid") or 0)
            if pid <= 1:
                continue
            uids = info.get("uids")
            if uids is not None and getattr(uids, "real", my_uid) != my_uid:
                continue
            status = info.get("status")
            if status == psutil.STATUS_ZOMBIE:
                continue
            cmdline = info.get("cmdline") or []
            pgid = info.get("pgid") if "pgid" in info else _safe_pgid(pid)
            if is_protected_process(
                pid, cmdline, protected_pids=protected_pids, protected_pgids=protected_pgids, pgid=pgid
            ):
                report.skipped_protected += 1
                if pgid is not None and pgid > 1:
                    pgids_with_protected.add(pgid)
                continue

            ppid = int(info.get("ppid") or 0)
            parent_dead = ppid <= 1 or not _process_alive(ppid)
            if not parent_dead:
                continue

            cwd = str(info.get("cwd") or "")
            worktree = detect_worktree_root(cwd, hermes_home=hermes_home)
            if not worktree or worktree in active_worktrees:
                continue

            create_time = float(info.get("create_time") or now)
            age_s = max(0.0, now - create_time)
            if age_s < orphan_grace_seconds:
                continue
            candidates.append((pid, pgid, cwd, age_s))
        except (psutil.NoSuchProcess, psutil.AccessDenied, OSError, ValueError):
            continue

    reaped_pgids: set[int] = set()
    for pid, pgid, cwd, age_s in candidates:
        if pgid is not None and pgid in reaped_pgids:
            continue
        escalated = _terminate_pid_or_pgid(
            pid, pgid, protected_pgids=pgids_with_protected, term_grace_seconds=term_grace_seconds
        )
        if pgid is not None and pgid > 1 and pgid not in pgids_with_protected:
            reaped_pgids.add(pgid)
        entry = ReapedProcess(
            pid=pid,
            pgid=pgid,
            reason="orphaned_worktree_process",
            cwd=cwd,
            age_seconds=age_s,
            escalated_sigkill=escalated,
        )
        report.untracked_reaped.append(entry)
        logger.warning(
            "Orphan reaper: terminated untracked worktree orphan pid=%d pgid=%s cwd=%s age=%.0fs sigkill=%s",
            pid, pgid, cwd, age_s, escalated,
        )


def reap_orphaned_processes(
    runner: Any = None,
    *,
    orphan_grace_seconds: float = DEFAULT_ORPHAN_GRACE_SECONDS,
    ended_session_grace_seconds: float = DEFAULT_ENDED_SESSION_GRACE_SECONDS,
    term_grace_seconds: float = DEFAULT_TERM_GRACE_SECONDS,
    registry: Any = None,
    hermes_home: Optional[Path] = None,
    process_iter_fn: Optional[Any] = None,
    now: Optional[float] = None,
) -> ReapReport:
    """Run one gateway housekeeping orphan-reap pass (tracked ended sessions + untracked worktree orphans)."""
    report = ReapReport()
    ts = time.time() if now is None else now
    active_keys, active_worktrees = _active_session_identifiers(runner)

    if registry is None:
        from terminal_backends.process_registry import process_registry as default_registry

        registry = default_registry

    persistent_pids = _reap_tracked_ended_sessions(
        runner,
        registry=registry,
        active_keys=active_keys,
        now=ts,
        ended_grace_seconds=ended_session_grace_seconds,
        report=report,
    )

    # Also treat worktrees of any active tracked process in process_registry as occupied.
    with registry._lock:
        for session in registry._running.values():
            if not session.exited:
                wt = getattr(session, "worktree", "") or detect_worktree_root(
                    str(session.cwd or ""), hermes_home=hermes_home
                )
                if wt:
                    active_worktrees.add(wt)
                if session.pid:
                    persistent_pids.add(session.pid)

    my_pid = os.getpid()
    protected_pids = _ancestor_pids(my_pid) | _host_rendezvous_pids() | persistent_pids
    protected_pgids: set[int] = set()
    if sys.platform != "win32":
        with contextlib.suppress(OSError):
            protected_pgids.add(os.getpgrp())  # windows-footgun: ok — guarded above
        for p in protected_pids:
            pg = _safe_pgid(p)
            if pg is not None and pg > 1:
                protected_pgids.add(pg)

    _reap_untracked_worktree_orphans(
        active_worktrees=active_worktrees,
        protected_pids=protected_pids,
        protected_pgids=protected_pgids,
        now=ts,
        orphan_grace_seconds=orphan_grace_seconds,
        term_grace_seconds=term_grace_seconds,
        hermes_home=hermes_home,
        report=report,
        process_iter_fn=process_iter_fn,
    )
    return report
