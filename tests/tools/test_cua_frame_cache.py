"""Unit tests for the bounded in-memory latest-frame ring buffer (tools/cua_frame_cache.py)."""

from __future__ import annotations

import threading

import pytest

from tools.cua_frame_cache import (
    CuaFrameCache,
    OverlayExclusionMeta,
)


class _ManualClock:
    def __init__(self, start: float = 1000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, delta: float) -> None:
        self.now += delta


def test_latest_frame_hit_miss_and_ttl_staleness():
    clock = _ManualClock(100.0)
    cache = CuaFrameCache(max_entries=4, max_bytes=1024 * 1024, default_ttl_s=0.5, clock=clock)

    assert cache.get_latest(10, 20).reason == "empty"

    cache.put(
        pid=10,
        window_id=20,
        frame_id="f-1",
        payload_b64="AAAA",
        width=800,
        height=600,
        app="Safari",
        mode="som",
    )

    # Fresh hit within TTL
    clock.advance(0.25)
    res = cache.get_latest(10, 20, mode="som")
    assert res.hit is True
    assert res.frame is not None
    assert res.frame.key.frame_id == "f-1"
    assert res.age_s == pytest.approx(0.25)

    # Different window misses with window_mismatch
    miss_win = cache.get_latest(10, 99)
    assert miss_win.hit is False
    assert miss_win.reason == "window_mismatch"

    # Mode mismatch misses
    miss_mode = cache.get_latest(10, 20, mode="vision")
    assert miss_mode.hit is False
    assert miss_mode.reason == "mode_mismatch"

    # Past TTL -> stale miss
    clock.advance(0.30)  # total age 0.55 > 0.50
    stale = cache.get_latest(10, 20)
    assert stale.hit is False
    assert stale.reason == "stale"
    assert stale.frame is None

    # Caller with relaxed max_age_s can still accept the frame
    relaxed = cache.get_latest(10, 20, max_age_s=1.0)
    assert relaxed.hit is True
    assert relaxed.frame is not None
    assert relaxed.frame.key.frame_id == "f-1"

    stats = cache.stats()
    assert stats.hits == 2
    assert stats.stale_misses == 1


def test_ring_buffer_bounds_by_entries_and_bytes():
    clock = _ManualClock(50.0)
    cache = CuaFrameCache(max_entries=3, max_bytes=2400, default_ttl_s=5.0, clock=clock)

    # Entry count eviction (FIFO)
    for idx in range(5):
        clock.advance(0.01)
        cache.put(
            pid=1,
            window_id=idx,
            frame_id=f"frame-{idx}",
            payload_b64="AA" * 10,
            payload_bytes_len=20,
            width=100,
            height=100,
        )

    assert len(cache) == 3
    assert cache.get_by_key(1, 0, "frame-0").hit is False
    assert cache.get_by_key(1, 1, "frame-1").hit is False
    assert cache.get_by_key(1, 4, "frame-4").hit is True
    assert cache.stats().evictions == 2

    # Byte-budget eviction includes the retained base64 and serialized metadata.
    clock.advance(0.01)
    cache.put(
        pid=2,
        window_id=1,
        frame_id="big",
        payload_b64="BB" * 800,
        payload_bytes_len=80,
        width=200,
        height=200,
    )
    assert cache.stats().current_bytes <= 2400
    assert cache.get_by_key(2, 1, "big").hit is True

    # Single frame larger than max_bytes is rejected cleanly without corrupting cache
    clock.advance(0.01)
    cache.put(
        pid=3,
        window_id=1,
        frame_id="too-large",
        payload_b64="CC" * 1500,
        payload_bytes_len=150,
        width=400,
        height=400,
    )
    assert cache.get_by_key(3, 1, "too-large").hit is False
    assert cache.get_by_key(2, 1, "big").hit is True


def test_overlay_exclusion_metadata_enforced_when_required():
    clock = _ManualClock(200.0)
    cache = CuaFrameCache(max_entries=4, default_ttl_s=2.0, clock=clock)

    dirty_meta = OverlayExclusionMeta(
        overlay_excluded=False,
        excluded_window_ids=(),
        excluded_app_names=(),
        capture_scope="desktop",
        reason="hud_visible_in_composited_capture",
    )
    cache.put(
        pid=42,
        window_id=7,
        frame_id="dirty-1",
        payload_b64="DDDD",
        width=1280,
        height=720,
        overlay_meta=dirty_meta,
    )

    # Permissive lookup hits
    assert cache.get_latest(42, 7, require_overlay_excluded=False).hit is True

    # Strict overlay-clean lookup fails closed
    strict = cache.get_latest(42, 7, require_overlay_excluded=True)
    assert strict.hit is False
    assert strict.reason == "overlay_not_excluded"
    assert cache.stats().overlay_misses == 1

    # Newer overlay-clean frame for same window satisfies strict lookup
    clean_meta = OverlayExclusionMeta(
        overlay_excluded=True,
        excluded_window_ids=(9001,),
        excluded_app_names=("Hermes",),
        capture_scope="window",
    )
    clock.advance(0.05)
    cache.put(
        pid=42,
        window_id=7,
        frame_id="clean-2",
        payload_b64="EEEE",
        width=1280,
        height=720,
        overlay_meta=clean_meta,
    )
    strict_hit = cache.get_latest(42, 7, require_overlay_excluded=True)
    assert strict_hit.hit is True
    assert strict_hit.frame is not None
    assert strict_hit.frame.key.frame_id == "clean-2"
    assert strict_hit.frame.overlay_meta.excluded_window_ids == (9001,)


def test_invalidation_and_thread_safety():
    clock = _ManualClock(300.0)
    cache = CuaFrameCache(max_entries=16, default_ttl_s=10.0, clock=clock)

    cache.put(pid=1, window_id=10, frame_id="a", payload_b64="AAAA", payload_bytes_len=10, width=10, height=10)
    cache.put(pid=1, window_id=11, frame_id="b", payload_b64="BBBB", payload_bytes_len=10, width=10, height=10)
    cache.put(pid=2, window_id=20, frame_id="c", payload_b64="CCCC", payload_bytes_len=10, width=10, height=10)

    # Targeted invalidation removes only (pid=1, window_id=10)
    assert cache.invalidate(pid=1, window_id=10) == 1
    assert cache.get_latest(1, 10).hit is False
    assert cache.get_latest(1, 11).hit is True
    assert cache.get_latest(2, 20).hit is True

    # Global invalidation clears everything
    assert cache.invalidate() == 2
    assert len(cache) == 0
    assert cache.stats().current_bytes == 0

    # Concurrent puts and lookups do not race or violate bounds
    errors: list[BaseException] = []

    def worker(worker_id: int) -> None:
        try:
            for i in range(40):
                cache.put(
                    pid=worker_id,
                    window_id=i % 4,
                    frame_id=f"w{worker_id}-{i}",
                    payload_b64="XXXX",
                    payload_bytes_len=16,
                    width=100,
                    height=100,
                )
                cache.get_latest(worker_id, i % 4)
        except BaseException as exc:  # pragma: no cover - test assertion catches this
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(wid,)) for wid in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert errors == []
    assert len(cache) <= 16


def test_constructor_validation():
    with pytest.raises(ValueError, match="max_entries"):
        CuaFrameCache(max_entries=0)
    with pytest.raises(ValueError, match="max_bytes"):
        CuaFrameCache(max_bytes=0)
    with pytest.raises(ValueError, match="default_ttl_s"):
        CuaFrameCache(default_ttl_s=0.0)

def test_retained_payload_and_metadata_cannot_bypass_byte_cap():
    from tools.cua_frame_cache import CachedFrame, FrameCacheKey

    cache = CuaFrameCache(max_bytes=8)
    frame = CachedFrame(FrameCacheKey(1, 2, "f", 0), 1, 1, "image/png", "X" * 1024, 1, "digest")
    assert not cache.store(frame)
    assert len(cache) == 0
    assert cache.stats().current_bytes == 0
    roomy = CuaFrameCache(max_bytes=1000000)
    roomy.put(pid=1, window_id=2, frame_id="metadata", payload_b64="x", width=1, height=1,
              elements=({"large": "x" * 65536},))
    assert len(roomy) == 0
    roomy.put(pid=1, window_id=2, frame_id="keys", payload_b64="x", width=1, height=1,
              elements=({str(i): i for i in range(600)},))
    assert len(roomy) == 0


def test_accounting_uses_utf8_payload_plus_metadata_and_detaches_caller_data():
    clock = _ManualClock()
    cache = CuaFrameCache(clock=clock)
    element = {"label": "small"}
    cache.put(pid=1, window_id=2, frame_id="f", payload_b64="é" * 100, payload_bytes_len=1,
              width=1, height=1, elements=(element,))
    element["label"] = "x" * 100000
    frame = cache.get_latest(1, 2).frame
    assert frame is not None
    assert frame.elements[0]["label"] == "small"
    frame.elements[0]["label"] = "external mutation"
    again = cache.get_latest(1, 2).frame
    assert again is not None
    assert again.elements[0]["label"] == "small"
    assert cache.stats().current_bytes == frame.retained_bytes
    assert frame.retained_bytes > 200
    cache.invalidate()
    assert cache.stats().current_bytes == 0


def test_latest_uses_capture_time_with_insertion_tiebreak_and_preserves_newer_same_key():
    clock = _ManualClock(100)
    cache = CuaFrameCache(clock=clock, default_ttl_s=100)
    for name, ts in [("new", 99), ("old", 98), ("tie", 99)]:
        cache.put(pid=1, window_id=2, frame_id=name, captured_at=ts, payload_b64="x", width=1, height=1)
    newest = cache.get_latest(1, 2).frame
    assert newest is not None
    assert newest.key.frame_id == "tie"
    cache.put(pid=1, window_id=2, frame_id="tie", captured_at=97, payload_b64="old", width=1, height=1)
    preserved = cache.get_latest(1, 2).frame
    assert preserved is not None
    assert preserved.payload_b64 == "x"


@pytest.mark.parametrize("meta", [None, OverlayExclusionMeta(), OverlayExclusionMeta(overlay_excluded=False)])
def test_missing_overlay_provenance_never_counts_as_clean(meta):
    cache = CuaFrameCache()
    cache.put(pid=1, window_id=2, frame_id="f", payload_b64="x", width=1, height=1, overlay_meta=meta)
    assert cache.get_latest(1, 2).hit
    assert cache.get_latest(1, 2, require_overlay_excluded=True).reason == "overlay_not_excluded"
    assert cache.get_by_key(1, 2, "f", require_overlay_excluded=True).reason == "overlay_not_excluded"


def test_cache_bounds_the_same_metadata_snapshot_it_retains(monkeypatch):
    from tools import cua_frame_cache

    cache = CuaFrameCache(max_bytes=4096)
    element = {"label": "small"}
    dumps = cua_frame_cache.json.dumps

    def mutate_during_accounting(obj, *args, **kwargs):
        if isinstance(obj, dict) and "elements" in obj:
            # This mutation comes after the accounting snapshot was taken. The
            # cache must not take another copy of caller data for retention.
            element["label"] = "X" * 100000
        return dumps(obj, *args, **kwargs)

    monkeypatch.setattr(cua_frame_cache.json, "dumps", mutate_during_accounting)
    cache.put(pid=1, window_id=2, frame_id="f", payload_b64="x", width=1, height=1, elements=(element,))
    assert len(element["label"]) == 100000
    retained = cache.get_latest(1, 2).frame
    assert retained is not None
    assert retained.elements == ({"label": "small"},)
    assert cache.stats().current_bytes <= 4096