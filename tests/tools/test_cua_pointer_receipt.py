import json
from pathlib import Path

import pytest

from tools import cua_pointer_receipt


def test_pointer_receipt_retries_when_reader_locks_target(tmp_path, monkeypatch):
    replace = Path.replace
    attempts = []
    sleeps = []

    def locked_once(self, target):
        attempts.append(target)
        if len(attempts) == 1:
            raise PermissionError("reader holds the target")
        return replace(self, target)

    monkeypatch.setattr(Path, "replace", locked_once)
    monkeypatch.setattr(cua_pointer_receipt.time, "sleep", sleeps.append)
    home = tmp_path / "receipts"
    cua_pointer_receipt.record_pointer_motion(home, 15, 20, visual_only=True)
    target = home / "browser-pointer.json"
    assert attempts == [target, target]
    assert sleeps == [0.005]
    assert list(home.iterdir()) == [target]
    payload = json.loads(target.read_text(encoding="utf-8"))
    assert (payload["x"], payload["y"], payload["clicking"]) == (15, 20, False)


def test_pointer_receipt_removes_temp_after_permanent_failure(tmp_path, monkeypatch):
    attempts = []

    def locked(self, target):
        attempts.append(target)
        raise PermissionError("reader holds the target")

    home = tmp_path / "receipts"
    cua_pointer_receipt.record_pointer_motion(home)
    target = home / "cua-pointer.json"
    previous = target.read_bytes()
    monkeypatch.setattr(Path, "replace", locked)
    monkeypatch.setattr(cua_pointer_receipt.time, "sleep", lambda _: None)
    with pytest.raises(PermissionError):
        cua_pointer_receipt.record_pointer_motion(home, 15, 20)
    assert attempts == [target, target, target]
    assert list(home.iterdir()) == [target]
    assert target.read_bytes() == previous
