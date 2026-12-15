"""Orbit policy and host-only approval ledger, shared with the standalone CDP runner."""
from __future__ import annotations

import contextlib
import json
import math
import os
import secrets
import tempfile
import threading
import time
from contextvars import ContextVar
from dataclasses import asdict, dataclass
from enum import StrEnum
from hashlib import sha256
from pathlib import Path
from typing import Any, Iterator

if os.name == "nt":
    import msvcrt
else:
    import fcntl


class OrbitExecutionMode(StrEnum):
    ASK = "ask"
    ACT = "act"


_request_mode: ContextVar[OrbitExecutionMode] = ContextVar("orbit_mode", default=OrbitExecutionMode.ACT)
_host_home: ContextVar[Path | None] = ContextVar("orbit_host_home", default=None)
_confirmation_id: ContextVar[str | None] = ContextVar("orbit_confirmation_id", default=None)


@contextlib.contextmanager
def request_mode(mode: OrbitExecutionMode | str) -> Iterator[None]:
    """Set trusted request policy. A nested request cannot lift an existing Ask fence."""
    mode = OrbitExecutionMode(mode)
    token = _request_mode.set(mode if _request_mode.get() != OrbitExecutionMode.ASK else OrbitExecutionMode.ASK)
    try:
        yield
    finally:
        _request_mode.reset(token)


@contextlib.contextmanager
def host_home(home: Path) -> Iterator[None]:
    """Pin the authenticated profile before crossing a process boundary."""
    token = _host_home.set(home)
    try:
        yield
    finally:
        _host_home.reset(token)


def profile_home() -> Path:
    if (home := _host_home.get()) is not None:
        return home
    # The standalone harness explicitly pins its profile; only Hermes resolves scope here.
    # health: allow PLC0415 -- standalone browser launcher has no Hermes package on sys.path
    from hermes_constants import get_hermes_home
    return get_hermes_home()


@contextlib.contextmanager
def desktop_confirmation(confirmation_id: str | None) -> Iterator[None]:
    """Carry an untrusted ID, not an approval, across the desktop dispatch layer."""
    token = _confirmation_id.set(confirmation_id)
    try:
        yield
    finally:
        _confirmation_id.reset(token)


def desktop_confirmation_id() -> str | None:
    return _confirmation_id.get()


def read_host_policy() -> dict[str, Any]:
    """Optional profile-local host policy. Absence preserves non-Orbit compatibility."""
    try:
        raw = json.loads((profile_home() / "cua-safety.json").read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return {}
    return raw if isinstance(raw, dict) else {"mode": "invalid"}


def check_mutation_allowed() -> dict[str, Any] | None:
    try:
        mode = OrbitExecutionMode(read_host_policy().get("mode", "act"))
    except (OSError, ValueError):
        mode = OrbitExecutionMode.ASK
    if _request_mode.get() == OrbitExecutionMode.ASK or mode == OrbitExecutionMode.ASK:
        return {"ok": False, "blocked_by": "ask_mode_read_only"}
    return None


@dataclass(frozen=True)
class ConfirmationChallenge:
    confirmation_id: str
    target_fingerprint: str
    summary: str
    expires_at: float  # Unix seconds; checked by the worker, not by the model.


def fingerprint(value: str) -> str:
    return sha256(value.encode("utf-8", errors="surrogatepass")).hexdigest()[:16]


def action_binding(*parts: Any) -> str:
    """Hash typed action parameters separately from the visible target fingerprint."""
    payload = json.dumps(parts, sort_keys=True, ensure_ascii=True).encode("ascii")
    return sha256(payload).hexdigest()


@contextlib.contextmanager
def _process_lock(path: Path) -> Iterator[None]:
    # Lock a stable sidecar inode, not the JSON file that gets atomically replaced.
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        if os.name == "nt":
            msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
        else:
            fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)  # Closing releases either OS lock, even on failure.


def _replace_private(source: Path, target: Path) -> None:
    for attempt in range(5):
        try:
            os.replace(source, target)
            return
        except PermissionError:
            # Windows readers may briefly open without FILE_SHARE_DELETE. Never rewrite in-place.
            if os.name != "nt" or attempt == 4:
                raise
            time.sleep(0.01 * (attempt + 1))


def _write_ledger(path: Path, records: dict[str, Any]) -> None:
    fd, filename = tempfile.mkstemp(prefix=".orbit-approvals-", dir=path.parent)
    temp = Path(filename)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(records, stream, ensure_ascii=True, allow_nan=False)
            stream.flush()
            os.fsync(stream.fileno())
        _replace_private(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def _load_ledger(path: Path) -> dict[str, Any]:
    try:
        with path.open(encoding="utf-8") as stream:
            if os.name == "posix" and os.fstat(stream.fileno()).st_mode & 0o077:
                raise ValueError("Orbit approval ledger is not private")
            records = json.load(stream)
    except FileNotFoundError:
        return {}
    if not isinstance(records, dict) or not all(isinstance(v, dict) for v in records.values()):
        raise ValueError("Invalid Orbit approval ledger")
    return records


def _expired(row: dict[str, Any], now: float) -> bool:
    issued, expires = row.get("issued_at"), row.get("expires_at")
    return not (type(issued) in (float, int) and type(expires) in (float, int)
                and issued <= now < expires <= issued + 60)


def _denial(row: dict[str, Any] | None, target: str, action_kind: str | None) -> str | None:
    if row is None:
        return "confirmation_not_found"
    if row.get("used") is True:
        return "confirmation_already_used"
    if _expired(row, time.time()):
        return "confirmation_expired"
    if row.get("target_fingerprint") != target:
        return "confirmation_target_mismatch"
    if action_kind is not None and row.get("action_kind") != action_kind:
        return "confirmation_action_mismatch"
    approver = row.get("approved_by")
    if row.get("used") is not False or not isinstance(approver, str) or not approver.strip():
        return "confirmation_not_approved"
    return None


class ConfirmationLedger:
    """One transaction per approval transition, including across Python workers."""

    def __init__(self, path: Path | None = None):
        self._path = path
        self._records: dict[str, Any] = {}
        self._lock = threading.RLock()

    @contextlib.contextmanager
    def _transaction(self) -> Iterator[dict[str, Any]]:
        with self._lock:
            if self._path is None:
                yield self._records
                return
            with _process_lock(self._path.with_suffix(".lock")):
                records = _load_ledger(self._path)
                before = records.copy()
                yield records
                if records != before:
                    _write_ledger(self._path, records)

    def issue_confirmation(self, action_kind: str, target_fingerprint: str, summary: str,
                           ttl_seconds: float = 60.0) -> ConfirmationChallenge:
        if not math.isfinite(ttl_seconds) or ttl_seconds <= 0:
            raise ValueError("Confirmation TTL must be positive and finite")
        with self._transaction() as records:
            now = time.time()
            challenge = ConfirmationChallenge(secrets.token_urlsafe(24), target_fingerprint,
                                              summary, now + min(ttl_seconds, 60.0))
            for key, row in tuple(records.items()):
                if _expired(row, now):
                    del records[key]
            records[challenge.confirmation_id] = {**asdict(challenge), "action_kind": action_kind,
                                                  "issued_at": now, "approved_by": None, "used": False}
        return challenge

    def record_human_approval(self, confirmation_id: str, approver: str = "user") -> bool:
        """Trusted host entry only. Do not register this as a model tool or auto-approve it."""
        if not isinstance(approver, str) or not approver.strip():
            return False
        try:
            with self._transaction() as records:
                row = records.get(confirmation_id)
                if row is None or row.get("used") is not False or _expired(row, time.time()):
                    return False
                records[confirmation_id] = {**row, "approved_by": approver}
            return True
        except (OSError, ValueError):
            return False

    def consume_human_approval(self, confirmation_id: str, target_fingerprint: str, *,
                               action_kind: str | None = None) -> tuple[bool, str]:
        return self._check_approval(confirmation_id, target_fingerprint, action_kind, consume=True)

    def _check_approval(self, confirmation_id: str, target: str, action_kind: str | None,
                        *, consume: bool) -> tuple[bool, str]:
        if not isinstance(confirmation_id, str):
            return False, "confirmation_not_found"
        try:
            with self._transaction() as records:
                row = records.get(confirmation_id)
                if reason := _denial(row, target, action_kind):
                    return False, reason
                if consume:
                    records[confirmation_id] = {**row, "used": True}
            return True, "confirmed"
        except (OSError, ValueError):
            return False, "confirmation_store_unavailable"


def _profile_ledger() -> ConfirmationLedger:
    return ConfirmationLedger(profile_home() / "state" / "orbit-approvals.json")


def issue_confirmation(action_kind: str, target_fingerprint: str, summary: str,
                       ttl_seconds: float = 60.0) -> ConfirmationChallenge:
    return _profile_ledger().issue_confirmation(action_kind, target_fingerprint, summary, ttl_seconds)


def record_human_approval(confirmation_id: str, approver: str = "user") -> bool:
    return _profile_ledger().record_human_approval(confirmation_id, approver)


def consume_human_approval(confirmation_id: str, target_fingerprint: str, *,
                           action_kind: str | None = None) -> tuple[bool, str]:
    return _profile_ledger().consume_human_approval(confirmation_id, target_fingerprint, action_kind=action_kind)


def require_confirmation(action_kind: str, target: str, summary: str,
                         confirmation_id: str | None, *, consume: bool = True) -> dict[str, Any] | None:
    blocked = {"ok": False, "blocked": True, "requires_confirmation": True}
    if confirmation_id is not None:
        allowed, reason = _profile_ledger()._check_approval(confirmation_id, target, action_kind, consume=consume)
        return None if allowed else {**blocked, "reason": reason}
    try:
        return {**blocked, **asdict(issue_confirmation(action_kind, target, summary))}
    except (OSError, ValueError):
        return {**blocked, "reason": "confirmation_store_unavailable"}
