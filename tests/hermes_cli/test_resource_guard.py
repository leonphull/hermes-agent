"""Regression tests for host resource guard (load/swap thresholds, worker caps, concurrency slots)."""

from __future__ import annotations

import pytest

from hermes_cli.resource_guard import (
    TestRunSlotLock,
    _parse_macos_swapusage,
    acquire_test_run_guard,
    cap_worker_count,
    check_resource_budget,
    format_throttle_message,
)


def test_swap_over_80_percent_blocks_new_run_with_offload_hint():
    res = check_resource_budget(
        max_load=12.0,
        max_swap_pct=80.0,
        requested_workers=6,
        max_workers=3,
        offload_host="mac-mini-m5-pro-schnitt",
        load_1m=4.0,
        swap_pct=85.5,
    )
    assert res.allowed is False
    assert any("swap" in r for r in res.reasons)
    msg = format_throttle_message(res)
    assert "mac-mini-m5-pro-schnitt" in msg
    assert "85.5%" in msg


def test_high_load_blocks_new_run():
    res = check_resource_budget(
        max_load=12.0,
        max_swap_pct=80.0,
        requested_workers=6,
        load_1m=18.2,
        swap_pct=20.0,
    )
    assert res.allowed is False
    assert any("load" in r for r in res.reasons)


def test_worker_cap_bounds_to_2_or_3():
    assert cap_worker_count(12, max_workers=3, load_1m=2.0, swap_pct=10.0) == 3
    assert cap_worker_count(12, max_workers=3, load_1m=9.5, swap_pct=10.0, max_load=12.0) == 2
    assert cap_worker_count(12, max_workers=3, load_1m=2.0, swap_pct=65.0) == 2
    assert cap_worker_count(1, max_workers=3, load_1m=2.0, swap_pct=10.0) == 1


@pytest.mark.platforms("posix")
def test_slot_lock_caps_concurrent_runs_at_two(tmp_path):
    slot_a = TestRunSlotLock(tmp_path, max_concurrent=2)
    slot_b = TestRunSlotLock(tmp_path, max_concurrent=2)
    slot_c = TestRunSlotLock(tmp_path, max_concurrent=2)

    try:
        assert slot_a.try_acquire() is True
        assert slot_b.try_acquire() is True
        assert slot_c.try_acquire() is False

        slot_a.release()
        assert slot_c.try_acquire() is True
    finally:
        slot_a.release()
        slot_b.release()
        slot_c.release()


@pytest.mark.platforms("posix")
def test_acquire_test_run_guard_enforces_slot_limit(tmp_path, monkeypatch):
    monkeypatch.setattr("hermes_cli.resource_guard.read_load_average_1m", lambda: 2.0)
    monkeypatch.setattr("hermes_cli.resource_guard.read_swap_usage_percent", lambda: 10.0)

    with acquire_test_run_guard(lock_dir=tmp_path, max_concurrent=1, requested_workers=8) as res:
        assert res.allowed is True
        assert res.recommended_workers == 3
        with pytest.raises(RuntimeError, match="concurrent test slot"):
            with acquire_test_run_guard(lock_dir=tmp_path, max_concurrent=1, requested_workers=4):
                pass


def test_parse_macos_swapusage():
    sample = "total = 25600.00M  used = 23700.00M  free = 1900.00M  (encrypted)"
    pct = _parse_macos_swapusage(sample)
    assert pct is not None
    assert abs(pct - (23700.0 / 25600.0) * 100.0) < 0.01
    assert _parse_macos_swapusage("total = 0.00M  used = 0.00M  free = 0.00M  (encrypted)") == 0.0
