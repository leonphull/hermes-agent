"""Low-latency bounded in-memory latest-frame ring buffer for ``computer_use`` observations.

Keyed by ``FrameCacheKey(pid, window_id, frame_id, captured_at)`` with explicit TTL/staleness
checks and ``OverlayExclusionMeta`` so repeated ``computer_use`` observations avoid redundant
cold captures when a fresh, overlay-clean frame is already cached.
"""

from __future__ import annotations

import hashlib
import json
import threading
import time
from collections import deque
from dataclasses import asdict, dataclass, field, replace
from typing import Any, Callable, Optional

DEFAULT_MAX_ENTRIES = 16
DEFAULT_MAX_BYTES = 64 * 1024 * 1024  # 64 MiB
DEFAULT_TTL_S = 0.75


@dataclass(frozen=True)
class FrameCacheKey:
    """Unique identity of a captured window frame."""

    pid: int
    window_id: int
    frame_id: str
    captured_at: float

    def target_key(self) -> tuple[int, int]:
        return (self.pid, self.window_id)

    def lookup_key(self) -> tuple[int, int, str]:
        return (self.pid, self.window_id, self.frame_id)


@dataclass(frozen=True)
class OverlayExclusionMeta:
    """Provenance metadata describing whether agent/HUD overlays were excluded from the frame."""

    overlay_excluded: Optional[bool] = None
    excluded_window_ids: tuple[int, ...] = ()
    excluded_app_names: tuple[str, ...] = ()
    capture_scope: str = "window"
    reason: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "overlay_excluded": self.overlay_excluded,
            "excluded_window_ids": list(self.excluded_window_ids),
            "excluded_app_names": list(self.excluded_app_names),
            "capture_scope": self.capture_scope,
            "reason": self.reason,
        }


@dataclass(frozen=True)
class CachedFrame:
    """Immutable cached observation frame."""

    key: FrameCacheKey
    width: int
    height: int
    mime_type: str
    payload_b64: str
    payload_bytes_len: int
    sha256: str
    window_title: str = ""
    app: str = ""
    mode: str = "som"
    overlay_meta: OverlayExclusionMeta = field(default_factory=OverlayExclusionMeta)
    elements: tuple[Any, ...] = ()
    retained_bytes: int = 0

    def is_stale(self, now: float, ttl_s: float) -> bool:
        age = now - self.key.captured_at
        return age < 0.0 or age > ttl_s


@dataclass(frozen=True)
class FrameLookupResult:
    """Outcome of a latest-frame or keyed cache lookup."""

    hit: bool
    frame: Optional[CachedFrame]
    reason: str
    age_s: Optional[float] = None


@dataclass(frozen=True)
class FrameCacheStats:
    """Observability counters for a ``CuaFrameCache`` instance."""

    hits: int
    misses: int
    stale_misses: int
    overlay_misses: int
    evictions: int
    invalidations: int
    current_entries: int
    current_bytes: int


def _compute_digest(mime_type: str, payload_b64: str) -> str:
    return hashlib.sha256(f"{mime_type}:{payload_b64}".encode()).hexdigest()


def _estimate_bytes_len(payload_b64: str) -> int:
    return len(payload_b64.encode("utf-8"))


def _metadata_keys(value: Any) -> int:
    if isinstance(value, dict):
        return len(value) + sum(_metadata_keys(v) for v in value.values())
    if isinstance(value, (tuple, list)):
        return sum(_metadata_keys(v) for v in value)
    return 0


def _bounded_frame(frame: CachedFrame) -> Optional[CachedFrame]:
    # Account for and retain the same detached data. Do not read caller-owned
    # elements or overlay collections again after copying them.
    try:
        metadata = asdict(frame)
        metadata.pop("payload_b64")
        metadata.pop("retained_bytes")
        encoded = json.dumps(metadata, ensure_ascii=False, allow_nan=False).encode("utf-8")
    except (RuntimeError, TypeError, ValueError):
        return None  # Malformed metadata or mutation during the copy.
    if len(encoded) > 65536 or len(metadata["elements"]) > 256 or _metadata_keys(metadata) > 512:
        return None
    owned = json.loads(encoded)
    overlay = owned["overlay_meta"]
    overlay["excluded_window_ids"] = tuple(overlay["excluded_window_ids"])
    overlay["excluded_app_names"] = tuple(overlay["excluded_app_names"])
    size = _estimate_bytes_len(frame.payload_b64) + len(encoded)
    return replace(frame, elements=tuple(owned["elements"]), overlay_meta=OverlayExclusionMeta(**overlay),
                   retained_bytes=size)


class CuaFrameCache:
    """Thread-safe bounded in-memory ring buffer for latest ``computer_use`` window frames."""

    def __init__(
        self,
        *,
        max_entries: int = DEFAULT_MAX_ENTRIES,
        max_bytes: int = DEFAULT_MAX_BYTES,
        default_ttl_s: float = DEFAULT_TTL_S,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if max_entries < 1:
            raise ValueError(f"max_entries must be >= 1, got {max_entries}")
        if max_bytes < 1:
            raise ValueError(f"max_bytes must be >= 1, got {max_bytes}")
        if default_ttl_s <= 0:
            raise ValueError(f"default_ttl_s must be > 0, got {default_ttl_s}")
        self._max_entries = int(max_entries)
        self._max_bytes = int(max_bytes)
        self._default_ttl_s = float(default_ttl_s)
        self._clock = clock
        self._lock = threading.Lock()
        self._ring: deque[CachedFrame] = deque()
        self._by_lookup_key: dict[tuple[int, int, str], CachedFrame] = {}
        self._current_bytes: int = 0
        self._hits: int = 0
        self._misses: int = 0
        self._stale_misses: int = 0
        self._overlay_misses: int = 0
        self._evictions: int = 0
        self._invalidations: int = 0

    def _evict_oldest_locked(self) -> None:
        oldest = self._ring.popleft()
        self._current_bytes = max(0, self._current_bytes - oldest.retained_bytes)
        lkey = oldest.key.lookup_key()
        if self._by_lookup_key.get(lkey) is oldest:
            del self._by_lookup_key[lkey]
        self._evictions += 1

    def _remove_frame_locked(self, target: CachedFrame) -> None:
        self._ring.remove(target)
        self._current_bytes = max(0, self._current_bytes - target.retained_bytes)
        lkey = target.key.lookup_key()
        if self._by_lookup_key.get(lkey) is target:
            del self._by_lookup_key[lkey]

    def store(self, frame: CachedFrame) -> bool:
        """Insert a ``CachedFrame`` into the ring buffer. Returns False if it exceeds ``max_bytes``."""
        if frame.payload_bytes_len < 0:
            raise ValueError("payload_bytes_len must be >= 0")
        bounded = _bounded_frame(frame)
        if bounded is None:
            return False
        frame = bounded
        with self._lock:
            if frame.retained_bytes > self._max_bytes:
                self._evictions += 1
                return False

            lkey = frame.key.lookup_key()
            existing = self._by_lookup_key.get(lkey)
            if existing is not None:
                if existing.key.captured_at > frame.key.captured_at:
                    return False
                self._remove_frame_locked(existing)

            while self._ring and (
                len(self._ring) >= self._max_entries
                or self._current_bytes + frame.retained_bytes > self._max_bytes
            ):
                self._evict_oldest_locked()

            self._ring.append(frame)
            self._by_lookup_key[lkey] = frame
            self._current_bytes += frame.retained_bytes
            return True

    def put(
        self,
        *,
        pid: int,
        window_id: int,
        frame_id: str,
        payload_b64: str,
        width: int,
        height: int,
        mime_type: str = "image/png",
        payload_bytes_len: Optional[int] = None,
        captured_at: Optional[float] = None,
        window_title: str = "",
        app: str = "",
        mode: str = "som",
        overlay_meta: Optional[OverlayExclusionMeta] = None,
        elements: tuple[Any, ...] = (),
    ) -> CachedFrame:
        """Build a ``CachedFrame`` and store it in the bounded ring buffer."""
        ts = self._clock() if captured_at is None else float(captured_at)
        size = _estimate_bytes_len(payload_b64) if payload_bytes_len is None else int(payload_bytes_len)
        frame = CachedFrame(
            key=FrameCacheKey(pid=int(pid), window_id=int(window_id), frame_id=str(frame_id), captured_at=ts),
            width=int(width),
            height=int(height),
            mime_type=str(mime_type),
            payload_b64=payload_b64,
            payload_bytes_len=size,
            sha256=_compute_digest(mime_type, payload_b64),
            window_title=window_title,
            app=app,
            mode=mode,
            overlay_meta=overlay_meta or OverlayExclusionMeta(),
            elements=tuple(elements),
        )
        self.store(frame)
        return frame

    def _evaluate_candidate_locked(
        self,
        frame: CachedFrame,
        *,
        ttl_s: float,
        require_overlay_excluded: bool,
        mode: Optional[str],
    ) -> FrameLookupResult:
        now = self._clock()
        age_s = now - frame.key.captured_at
        if age_s < 0.0 or age_s > ttl_s:
            self._misses += 1
            self._stale_misses += 1
            return FrameLookupResult(hit=False, frame=None, reason="stale", age_s=age_s)
        if mode is not None and frame.mode != mode:
            self._misses += 1
            return FrameLookupResult(hit=False, frame=None, reason="mode_mismatch", age_s=age_s)
        if require_overlay_excluded and frame.overlay_meta.overlay_excluded is not True:
            self._misses += 1
            self._overlay_misses += 1
            return FrameLookupResult(hit=False, frame=None, reason="overlay_not_excluded", age_s=age_s)
        self._hits += 1
        detached = replace(frame, elements=tuple(json.loads(json.dumps(frame.elements))))
        return FrameLookupResult(hit=True, frame=detached, reason="hit", age_s=age_s)

    def get_latest(
        self,
        pid: int,
        window_id: int,
        *,
        max_age_s: Optional[float] = None,
        require_overlay_excluded: bool = False,
        mode: Optional[str] = None,
    ) -> FrameLookupResult:
        """Return the newest cached frame for ``(pid, window_id)`` if fresh and policy-compliant."""
        ttl_s = self._default_ttl_s if max_age_s is None else float(max_age_s)
        target = (int(pid), int(window_id))
        with self._lock:
            if not self._ring:
                self._misses += 1
                return FrameLookupResult(hit=False, frame=None, reason="empty")
            # Ring position preserves insertion sequence when capture timestamps tie.
            ordered = sorted(enumerate(self._ring),
                             key=lambda item: (item[1].key.captured_at, item[0]), reverse=True)
            for _, frame in ordered:
                if frame.key.target_key() == target:
                    return self._evaluate_candidate_locked(
                        frame,
                        ttl_s=ttl_s,
                        require_overlay_excluded=require_overlay_excluded,
                        mode=mode,
                    )
            self._misses += 1
            return FrameLookupResult(hit=False, frame=None, reason="window_mismatch")

    def get_by_key(
        self,
        pid: int,
        window_id: int,
        frame_id: str,
        *,
        max_age_s: Optional[float] = None,
        require_overlay_excluded: bool = False,
    ) -> FrameLookupResult:
        """Look up a specific ``(pid, window_id, frame_id)`` frame with TTL and overlay checks."""
        ttl_s = self._default_ttl_s if max_age_s is None else float(max_age_s)
        lkey = (int(pid), int(window_id), str(frame_id))
        with self._lock:
            frame = self._by_lookup_key.get(lkey)
            if frame is None:
                self._misses += 1
                return FrameLookupResult(hit=False, frame=None, reason="not_found")
            return self._evaluate_candidate_locked(
                frame,
                ttl_s=ttl_s,
                require_overlay_excluded=require_overlay_excluded,
                mode=None,
            )

    def invalidate(self, pid: Optional[int] = None, window_id: Optional[int] = None) -> int:
        """Invalidate cached frames matching *pid* and/or *window_id* (or all frames when both are None)."""
        with self._lock:
            if pid is None and window_id is None:
                removed = len(self._ring)
                self._ring.clear()
                self._by_lookup_key.clear()
                self._current_bytes = 0
                self._invalidations += removed
                return removed

            kept: deque[CachedFrame] = deque()
            removed = 0
            for frame in self._ring:
                pid_match = pid is None or frame.key.pid == int(pid)
                win_match = window_id is None or frame.key.window_id == int(window_id)
                if pid_match and win_match:
                    self._current_bytes = max(0, self._current_bytes - frame.retained_bytes)
                    lkey = frame.key.lookup_key()
                    if self._by_lookup_key.get(lkey) is frame:
                        del self._by_lookup_key[lkey]
                    removed += 1
                else:
                    kept.append(frame)
            self._ring = kept
            self._invalidations += removed
            return removed

    def stats(self) -> FrameCacheStats:
        with self._lock:
            return FrameCacheStats(
                hits=self._hits,
                misses=self._misses,
                stale_misses=self._stale_misses,
                overlay_misses=self._overlay_misses,
                evictions=self._evictions,
                invalidations=self._invalidations,
                current_entries=len(self._ring),
                current_bytes=self._current_bytes,
            )

    def __len__(self) -> int:
        with self._lock:
            return len(self._ring)