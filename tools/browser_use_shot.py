"""Screenshot and tab helpers that browser_exec installs over browser-harness's own.

Chrome draws no compositor frame for a hidden tab, and some remotes (Browser Use cloud) never answer
``Page.captureScreenshot`` with ``format: "png"`` for one, so the harness's ``capture_screenshot()`` hangs
for its full 60 s IPC timeout. Its ``new_tab()`` and its daemon both create tabs with ``background=True``,
so the tab the agent drives is often hidden. The shim uses a bounded PNG attempt and a JPEG fallback.
Snapshots and opt-in screenshot reuse live only for one browser_exec call. The launcher loads these
helpers and their standalone siblings in a private package, not the Hermes runtime.
"""

from __future__ import annotations

import base64
import contextlib
import io
import json
import logging
import os
import tempfile
from functools import partial
from pathlib import Path
from typing import Any, Callable

from .orbit_safety_gate import host_home
from .browser_snapshot_cdp import install_snapshot_helpers
from .cua_frame_cache import CuaFrameCache, OverlayExclusionMeta

# A png that has not arrived by then will not: a visible tab answers in well under a second, a hidden
# one on Browser Use cloud never does. jpeg on the same hidden tab answers in a few seconds.
PNG_DEADLINE_S = 10.0
JPEG_DEADLINE_S = 60.0
_HARNESS_MODULE = "browser_harness.helpers"
_log = logging.getLogger("hermes_browser_use_shot")


def _default_shot_path() -> str:
    try:
        from browser_harness import _ipc  # the harness's own per-user temp dir
        return str(_ipc._TMP / "shot.png")
    except (ImportError, AttributeError):
        return os.path.join(tempfile.gettempdir(), "shot.png")


def _bring_to_front_if_hidden(cdp: Callable[..., Any], current_tab: Callable[[], dict]) -> None:
    """Activate the attached tab when the page reports it is hidden. A visible tab is left alone, so a
    capture never takes window focus it does not need."""
    try:
        state = cdp("Runtime.evaluate", expression="document.visibilityState", returnByValue=True)
        if (state.get("result") or {}).get("value") != "hidden":
            return
        cdp("Target.activateTarget", targetId=current_tab()["targetId"])
    # A CDP error (Lightpanda has no Target.activateTarget) or a slow IPC round trip: capture anyway.
    except (RuntimeError, OSError, KeyError):
        return


def _write_shot(data: bytes, path: str, fmt: str) -> None:
    """Write ``data`` (encoded as ``fmt``) to ``path``, re-encoding a jpeg as png when the path says png:
    callers and the screenshot embed trust the extension."""
    if fmt == "jpeg" and path.lower().endswith(".png"):
        from PIL import Image
        Image.open(io.BytesIO(data)).save(path, format="PNG")
        return
    with open(path, "wb") as f:
        f.write(data)


# CDP page images have no OS pid/window; the browser target and loader are in frame_id.
_PAGE_CAPTURE_SLOT = (0, 0)


def _page_frame_key(cdp: Callable[..., Any], current_tab: Callable[[], dict], full: bool) -> str:
    try:
        tab = current_tab()
        target = tab.get("targetId") or tab.get("target_id")
        frame = cdp("Page.getFrameTree").get("frameTree", {}).get("frame", {})
        if target and frame.get("id") and frame.get("loaderId"):
            return json.dumps((target, frame["id"], frame["loaderId"], frame.get("url"), bool(full)))
    except (RuntimeError, OSError, KeyError, TimeoutError):
        pass  # An unproven document can still take fresh screenshots.
    return ""


def _capture_page_image(cdp: Callable[..., Any], full: bool) -> tuple[str, str]:
    try:
        r = cdp("Page.captureScreenshot", _response_timeout=PNG_DEADLINE_S,
                format="png", captureBeyondViewport=full)
        return r["data"], "png"
    except TimeoutError:
        try:
            r = cdp("Page.captureScreenshot", _response_timeout=JPEG_DEADLINE_S,
                    format="jpeg", quality=90, captureBeyondViewport=full)
            return r["data"], "jpeg"
        except TimeoutError as e:
            raise RuntimeError(
                f"Page.captureScreenshot timed out (png after {PNG_DEADLINE_S:g}s, "
                f"jpeg after {JPEG_DEADLINE_S:g}s)") from e


def _store_page_image(cache: CuaFrameCache, key: str, payload: str, fmt: str, data: bytes) -> None:
    from PIL import Image  # health: allow PLC0415 -- keep basic browser tools importable without Pillow on Python < 3.14

    with contextlib.suppress(OSError), Image.open(io.BytesIO(data)) as img:
        cache.put(pid=_PAGE_CAPTURE_SLOT[0], window_id=_PAGE_CAPTURE_SLOT[1], frame_id=key,
                  width=img.width, height=img.height, mime_type=f"image/{fmt}", payload_b64=payload,
                  payload_bytes_len=len(data), mode="vision", overlay_meta=OverlayExclusionMeta(capture_scope="page"))


def make_capture_screenshot(cdp: Callable[..., Any], current_tab: Callable[[], dict],
                            activate_hidden: Callable[[], bool] = lambda: False) -> Callable[..., str]:
    """Activate hidden tabs only on cloud browsers; retain at most two opt-in page images per call."""
    cache = CuaFrameCache(max_entries=2)

    def capture_screenshot(path=None, full=False, max_dim=None, *, reuse_recent=False):
        """Save a screenshot. Set max_dim to cap dimensions.

        With reuse_recent=True, accept pixels up to 0.75 s old from the same tab, document and
        full/viewport mode in this call. In-document changes can make these pixels stale. Leave
        reuse_recent=False (the default) for post-action verification or exact current pixels.
        """
        path = os.fspath(path or _default_shot_path())
        key = _page_frame_key(cdp, current_tab, full) if reuse_recent else ""
        frame = cache.get_by_key(*_PAGE_CAPTURE_SLOT, key).frame if key else None
        if frame is not None:
            fmt = frame.mime_type.removeprefix("image/")
            data = base64.b64decode(frame.payload_b64)
        else:
            if activate_hidden():
                _bring_to_front_if_hidden(cdp, current_tab)
            payload, fmt = _capture_page_image(cdp, full)
            data = base64.b64decode(payload)
            # Never stamp a frame with the old loader if capture spanned a navigation.
            if key and key == _page_frame_key(cdp, current_tab, full):
                _store_page_image(cache, key, payload, fmt, data)
        _write_shot(data, path, fmt)
        if max_dim:
            from PIL import Image
            with Image.open(path) as img:
                if max(img.size) > max_dim:
                    img.thumbnail((max_dim, max_dim))
                    img.save(path)
        return path
    return capture_screenshot


def make_new_tab(new_tab: Callable[..., Any], cdp: Callable[..., Any],
                 activate: Callable[[], bool] = lambda: True) -> Callable[..., Any]:
    def new_tab_in_front(url="about:blank"):
        """Open (or reuse a blank) tab, navigate to url, and bring it to the front on a cloud browser."""
        tid = new_tab(url)
        if tid and activate():
            try:
                cdp("Target.activateTarget", targetId=tid)
            # The tab exists either way; a provider that rejects activation leaves it in the background.
            except (RuntimeError, OSError) as e:
                _log.warning("new_tab: Target.activateTarget failed, tab left in background: %s", e)
        return tid
    return new_tab_in_front


def _is_harness_helper(fn: Any) -> bool:
    """True for the harness's own helper; a same-named function from the agent's workspace
    ``agent_helpers.py`` (loaded into the helpers module at import) is the agent's choice."""
    return callable(fn) and getattr(fn, "__module__", "") == _HARNESS_MODULE


# Which browser the tabs may be activated on, decided by browser_exec from the route it resolved.
ACTIVATE_NEVER = "never"        # local, connected or real-profile Chrome: a human may be looking at it
ACTIVATE_ALWAYS = "always"      # a cloud provider's session whose CDP endpoint Hermes itself resolved
ACTIVATE_IF_CLOUD = "if-cloud"  # BU_AUTOSPAWN: the harness picks the browser (a listening local Chrome wins)


def _harness_daemon_is_cloud() -> bool:
    """True only when the live harness daemon says it drives a Browser Use cloud browser (it was started
    with that browser's id). Asked per call, after the harness has chosen or replaced its daemon; an
    unreachable or older daemon counts as not cloud."""
    from browser_harness import admin
    return admin.daemon_browser_kind() == "cloud"


def _activation_check(mode: str) -> Callable[[], bool]:
    if mode == ACTIVATE_IF_CLOUD:
        return _harness_daemon_is_cloud
    return (lambda: True) if mode == ACTIVATE_ALWAYS else (lambda: False)


CREATED_TARGETS_ENV = "HERMES_BROWSER_CREATED_TARGETS_FILE"


def make_cdp(cdp: Callable[..., Any], log_path: str) -> Callable[..., Any]:
    """Wrap ``cdp`` to append every ``Target.createTarget`` target ID to ``log_path``."""
    def tracked_cdp(method, *args, **kwargs):
        result = cdp(method, *args, **kwargs)
        if method == "Target.createTarget" and isinstance(result, dict):
            tid = result.get("targetId")
            if isinstance(tid, str) and tid:
                try:
                    with open(log_path, "a", encoding="utf-8") as fh:
                        fh.write(f"{tid}\n")
                except OSError:
                    pass
        return result
    return tracked_cdp


@contextlib.contextmanager
def _harness_frame_routes(helpers: Any):
    """Attach only to discovered frame owners and release our sessions before exiting the harness."""
    sessions: dict[str, str] = {}

    def route(target_id: str):
        if target_id not in sessions:
            sessions[target_id] = helpers.cdp("Target.attachToTarget", targetId=target_id, flatten=True)["sessionId"]
        # Browser-harness sends Target.* on the browser connection and all other
        # methods on this explicit session without changing its active tab.
        return partial(helpers.cdp, session_id=sessions[target_id])

    try:
        yield route
    finally:
        for session_id in sessions.values():
            with contextlib.suppress(RuntimeError, OSError, TimeoutError):
                helpers.cdp("Target.detachFromTarget", sessionId=session_id)


def install(helpers: Any, activate: str = ACTIVATE_NEVER, *,
            cdp_for_target: Callable[..., Any] | None = None, pointer_home: str | None = None) -> None:
    """Rebind the helpers on the ``browser_harness.helpers`` module before ``browser_harness.run`` star-imports
    them, so the agent's code, the harness's step tracer and recorder all see these. Activation is for
    browsers no human is watching (cloud): there a background tab only costs throttling and blank
    screenshots, so new tabs and hidden tabs being captured are brought to the front; on a user's own
    Chrome the harness deliberately leaves the visible tab alone. ``activate`` is an ``ACTIVATE_*`` mode."""
    log_path = os.environ.get(CREATED_TARGETS_ENV, "")
    if log_path and callable(getattr(helpers, "cdp", None)):
        helpers.cdp = make_cdp(helpers.cdp, log_path)
    check = _activation_check(activate)
    if _is_harness_helper(helpers.capture_screenshot):
        helpers.capture_screenshot = make_capture_screenshot(helpers.cdp, helpers.current_tab,
                                                             activate_hidden=check)
    if activate != ACTIVATE_NEVER and _is_harness_helper(helpers.new_tab):
        helpers.new_tab = make_new_tab(helpers.new_tab, helpers.cdp, activate=check)
    install_snapshot_helpers(helpers, allow_activate=check, cdp_for_target=cdp_for_target,
                             pointer_home=Path(pointer_home) if pointer_home is not None else None)


_HARNESS_MODULE_ARGS = ["-m", "browser_harness.run"]
_LAUNCHER = """\
import contextlib, os, runpy, sys, types
package = types.ModuleType('_hermes_browser_exec')
package.__path__ = [os.path.dirname({path!r})]
sys.modules[package.__name__] = package
from _hermes_browser_exec import browser_use_shot as shot
import browser_harness.helpers as helpers
from pathlib import Path
home = {safety_home!r}
with (shot.host_home(Path(home)) if home else contextlib.nullcontext()), shot._harness_frame_routes(helpers) as frame_routes:
    shot.install(helpers, activate={activate!r}, cdp_for_target=frame_routes, pointer_home={pointer_home!r})
    runpy.run_module('browser_harness.run', run_name='__main__', alter_sys=True)
"""


def harness_command(cmd: list[str], activate: str, *, pointer_home: str | None = None,
                    safety_home: str | None = None) -> list[str]:
    """``python -m browser_harness.run`` as a launcher that installs these helpers first. The model's code
    still arrives untouched on stdin (no preamble shifting its traceback line numbers). This file is loaded
    by path: the harness interpreter has no Hermes checkout on sys.path."""
    if cmd[1:] != _HARNESS_MODULE_ARGS:
        return cmd
    return [cmd[0], "-c", _LAUNCHER.format(path=os.path.abspath(__file__), activate=activate,
                                           pointer_home=pointer_home, safety_home=safety_home or pointer_home)]