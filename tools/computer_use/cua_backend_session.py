"""cua-driver MCP session plumbing: the asyncio bridge thread and the lazily-started, self-healing
``_CuaDriverSession`` (MCP transport with a ``cua-driver call`` CLI fallback). Config/policy
helpers are looked up lazily through the facade."""

from __future__ import annotations

import asyncio
import base64
import concurrent.futures
import contextlib
import json
import logging
import os
import threading
from contextvars import ContextVar
from dataclasses import dataclass
from types import TracebackType
from typing import Any, Dict, List, Optional

from hermes_cli._subprocess_compat import windows_hide_flags
from tools.computer_use import cua_backend_driver as _driver
from tools.computer_use.cua_backend_parse import _extract_tool_result, _mcp_field, _tool_envelope
from tools.computer_use.cua_observation import (
    DesktopCapture, authorize_desktop_input, capture_desktop_targets, valid_capture,
)
from tools.computer_use.cua_safety import check_execution_allowed, read_local_fence, record_pointer_motion

logger = logging.getLogger("tools.computer_use.cua_backend")


@dataclass
class _InputReceipt:
    request_id: int | str | None = None


_INPUT_RECEIPT: ContextVar[_InputReceipt | None] = ContextVar("cua_input_receipt", default=None)
_SafetyStamp = tuple[int, tuple[str, str]]


class _McpWriter:
    """Record the actual wire id for an input call, without guessing the SDK's next id."""

    def __init__(self, stream: Any) -> None:
        self._stream = stream

    async def send(self, message: Any) -> None:
        receipt = _INPUT_RECEIPT.get()
        if receipt is not None and receipt.request_id is None:
            request = getattr(message.message, "root", message.message)
            if getattr(request, "method", None) == "tools/call":
                receipt.request_id = request.id
        await self._stream.send(message)

    async def __aenter__(self) -> _McpWriter:
        await self._stream.__aenter__()
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self._stream.__aexit__(*exc)

    async def aclose(self) -> None:
        await self._stream.aclose()


class _AsyncBridge:
    """Runs one asyncio loop on a daemon thread; marshals coroutines from the caller."""

    def __init__(self) -> None:
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._thread: Optional[threading.Thread] = None
        self._ready = threading.Event()

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._ready.clear()

        def _run() -> None:
            self._loop = asyncio.new_event_loop()
            asyncio.set_event_loop(self._loop)
            self._ready.set()
            try:
                self._loop.run_forever()
            finally:
                with contextlib.suppress(Exception):
                    self._loop.close()

        self._thread = threading.Thread(target=_run, daemon=True, name="cua-driver-loop")
        self._thread.start()
        if not self._ready.wait(timeout=5.0):
            raise RuntimeError("cua-driver asyncio bridge failed to start")

    def run(self, coro, timeout: Optional[float] = 30.0) -> Any:
        from agent.async_utils import safe_schedule_threadsafe
        alive = self._loop is not None and self._thread is not None and self._thread.is_alive()
        fut = safe_schedule_threadsafe(coro, self._loop) if alive else None  # closes the coroutine on failure
        if fut is None:
            if asyncio.iscoroutine(coro):
                coro.close()  # no-op when safe_schedule_threadsafe already closed it
            raise RuntimeError("cua-driver bridge not started")
        return fut.result(timeout=timeout)

    def stop(self) -> None:
        if self._loop and self._loop.is_running():
            self._loop.call_soon_threadsafe(self._loop.stop)
        if self._thread:
            self._thread.join(timeout=2.0)
        self._thread = self._loop = None

# Fail-closed messages for calls whose effect on the remote screen is unknown. The action MAY have landed, so it
# is never replayed; the caller decides after taking fresh state.
_UNKNOWN_OUTCOME_MESSAGES = {
    "safety_outcome_unknown": (
        "The Computer Use safety fence aborted {name}. Input already delivered may have taken effect; "
        "Hermes did not replay it. Take fresh state before sending input again."),
    "transport_outcome_unknown": (
        "cua-driver transport failed during {name}; the action outcome is unknown, so Hermes "
        "did not replay it. Take fresh state before deciding whether to act again."),
    "timeout_outcome_unknown": (
        "cua-driver MCP call {name} timed out; the action outcome is unknown and may still have "
        "taken effect on the remote screen. The session has been marked suspect and will be "
        "recreated before the next computer-use call. Take fresh state before deciding "
        "whether to act again."),
}

def _outcome_unknown(name: str, exc: Exception, code: str) -> dict[str, Any]:
    """Fail-closed ``isError`` result for *code* (see ``_UNKNOWN_OUTCOME_MESSAGES``)."""
    message = _UNKNOWN_OUTCOME_MESSAGES[code].format(name=name)
    return _tool_envelope(message, [], {"ok": False, "code": code, "message": message, "operation": name,
                                        "next_step": "fresh_state", "detail": str(exc)}, True, [])


def _guard_refusal(name: str, code: str, message: str, *, next_step: str = "fresh_state",
                   reason: Optional[str] = None) -> dict[str, Any]:
    """Fail-closed ``isError`` envelope when local safety/fresh-capture state blocks an input action."""
    structured: dict[str, Any] = {
        "ok": False, "code": code, "message": message, "operation": name, "next_step": next_step,
    }
    if reason:
        structured["reason"] = reason
    return _tool_envelope(message, [], structured, True, [])


def _result_has_unknown_outcome(result: Any) -> bool:
    """True when an in-band tool result reports an unknown action outcome."""
    if not isinstance(result, dict):
        return False
    structured = result.get("structuredContent")
    if not isinstance(structured, dict):
        return False
    code = str(structured.get("code") or structured.get("reason_code") or "").strip().lower()
    outcome = str(structured.get("outcome") or "").strip().lower()
    effect = str(structured.get("effect") or "").strip().lower()
    return (code == "unknown" or code.endswith("_outcome_unknown") or outcome == "unknown"
            or effect in {"unknown", "ambiguous", "unverifiable"})

def _tool_field(obj: Any, *names: str) -> Any:
    """``_mcp_field`` plus the ``model_extra`` fallback some MCP SDKs (Pydantic v2) forward custom fields via."""
    value = _mcp_field(obj, names[0], names[-1])
    return (getattr(obj, "model_extra", None) or {}).get(names[-1]) if value is None else value

_CLI_ATTEMPTS = 4  # CLI fallback transport retries (backoff 0.5s doubling)

_NO_JSON = object()


def cli_json(out: str, err: str, name: str) -> Any:
    """The JSON value a ``cua-driver call`` printed (``_NO_JSON`` when it printed none yet: an EAGAIN warning,
    empty output). "daemon is not running" raises: the CLI needs a daemon socket. Shared by the local CLI
    transport and the user's-computer transport (``cua_backend_device``), which runs the same command there."""
    if "daemon is not running" in out or "daemon is not running" in err:
        raise RuntimeError(f"cua-driver CLI fallback for {name} unavailable: the "
                           "machine-wide cua-driver daemon is not running (the "
                           "CLI transport requires it; the MCP runtime does not).")
    start = min((i for i in (out.find("{"), out.find("[")) if i != -1), default=-1)
    with contextlib.suppress(json.JSONDecodeError):
        if start != -1:
            return json.loads(out[start:])
    return _NO_JSON


def _cli_run_json(cmd: list[str], env: dict[str, str], name: str, timeout: float) -> Any:
    """Run ``cua-driver call`` with backoff until it prints JSON; return the parsed value. "daemon is not running"
    is PERMANENT for this invocation (the CLI needs the machine-wide daemon socket, which Linux installs typically
    never start) -> fail fast, no ~3.5s backoff."""
    import subprocess as _subprocess
    import time as _time

    backoff, last_err = 0.5, ""
    for attempt in range(_CLI_ATTEMPTS):
        try:
            proc = _subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                                   timeout=max(15.0, timeout), creationflags=windows_hide_flags(), env=env,
                                   stdin=_subprocess.DEVNULL, check=False)
        except Exception as e:  # pragma: no cover - subprocess spawn failure
            raise RuntimeError(f"cua-driver CLI fallback for {name} failed to spawn: {e}") from e
        out, err = (proc.stdout or "").strip(), proc.stderr or ""
        last_err = out[:200] or err[:200]
        parsed = cli_json(out, err, name)
        if parsed is not _NO_JSON:
            return parsed
        if attempt < _CLI_ATTEMPTS - 1:  # no JSON (EAGAIN warning / empty) — retry with backoff
            logger.warning("cua-driver CLI fallback for %s got no JSON (attempt %d/%d); "
                           "retrying in %.1fs", name, attempt + 1, _CLI_ATTEMPTS, backoff)
            _time.sleep(backoff)
            backoff *= 2
    raise RuntimeError(f"cua-driver CLI fallback for {name} returned no JSON after "
                       f"{_CLI_ATTEMPTS} attempts: {last_err}")

def _cli_result(parsed: Any, shot_file: Optional[str]) -> dict[str, Any]:
    """Remap a ``cua-driver call`` JSON body into the ``_extract_tool_result`` shape (no ``image_mime_types`` key)."""
    if not isinstance(parsed, dict):
        return _tool_envelope(None, [], None, False)
    # In-band logical failures with exit 0 must still fail closed.
    is_error = parsed.get("isError") is True or parsed.get("is_error") is True
    shot = parsed.get("screenshot_png_b64")
    # Otherwise the screenshot was routed to a file (ours or the daemon's choice).
    fpath = parsed.get("screenshot_file_path") or shot_file
    if not shot and fpath and os.path.exists(fpath):
        try:
            with open(fpath, "rb") as fh:
                shot = base64.b64encode(fh.read()).decode("ascii")
        except Exception as e:
            logger.debug("cua-driver CLI fallback: failed reading %s: %s", fpath, e)
    data: Any = parsed.get("tree_markdown")
    if data is not None and parsed.get("element_count") is not None:
        data = f"{parsed['element_count']} elements\n{data}"
    return _tool_envelope(data, [shot] if shot else [], parsed, is_error)


def _logical_error_text(result: dict[str, Any]) -> str:
    """Flatten a logical MCP error into text for narrow classification."""
    chunks: list[str] = []
    for value in (result.get("data"), result.get("structuredContent")):
        if value is None:
            continue
        try:
            chunks.append(value if isinstance(value, str) else json.dumps(value, sort_keys=True))
        except (TypeError, ValueError):
            chunks.append(str(value))
    return "\n".join(chunks)

def _is_ended_session_result(result: Any) -> bool:
    """Recognise cua-driver's explicit recoverable ended-session result."""
    if not isinstance(result, dict) or result.get("isError") is not True:
        return False
    message = _logical_error_text(result).lower()
    return ("session" in message and "start_session" in message
            and ("has ended" in message or "session ended" in message))


class _CuaDriverSession:
    """Holds the mcp ClientSession. Spawned lazily; re-entered on drop. Lifecycle ownership: one long-running
    coroutine (`_lifecycle_coro`) opens the stdio_client + ClientSession contexts, populates capabilities, sets
    `_ready_event`, waits on `_shutdown_event`, then closes the contexts — enter and exit in the SAME task, as
    anyio's cancel-scope invariant requires (each `bridge.run(coro)` is a NEW task). Tool calls run in short-lived
    tasks touching only the session object."""

    # Handshake calls issued BY start()/stop() — exempt from call_tool's auto-restart guard, or start() would recurse.
    _LIFECYCLE_CALLS = frozenset({"start_session", "end_session"})
    # Idempotent reads, safe to replay after a broken transport. Mutations stay out: a lost response does not
    # prove they failed.
    _TRANSPORT_REPLAY_SAFE_TOOLS = frozenset({"get_cursor_position", "get_displays", "get_screen_size",
                                              "get_window_state", "list_apps", "list_windows"})
    # Capture tools that re-establish fresh visual/accessibility state after pause/resume or an unknown outcome.
    _CAPTURE_TOOLS = frozenset({"get_window_state", "get_desktop_state", "screenshot"})
    # Mutating input tools refused while paused/locked or while a fresh capture is mandatory.
    _INPUT_ACTION_TOOLS = frozenset({"bring_to_front", "click", "double_click", "drag", "scroll", "type_text",
                                     "press_key", "hotkey", "set_value"})
    # A timed-out MCP session is wedged for later calls, so it is recreated before the next non-lifecycle
    # call_tool. Class-level default: tests that bypass __init__ see healthy.
    # See #74799.
    _timeout_suspect = False
    _uses_local_fence = True
    _capture_generation = 0
    _fresh_fence_generation = ""
    _desktop_capture: DesktopCapture | None = None
    _paused = False
    _locked = False
    _capture_required = False
    _capture_required_reason: Optional[str] = None

    def __init__(self, bridge: _AsyncBridge, embedded_daemon: Optional[Any] = None) -> None:
        self._bridge, self._embedded_daemon, self._session = bridge, embedded_daemon, None
        self._lock, self._started = threading.Lock(), False
        self._paused = False
        self._locked = False
        self._capture_required = False
        self._capture_required_reason = None
        # Per-tool capability-token sets from `tools/list` (read via supports_capability). Raw input schemas are
        # the source of truth for action properties: 0.9-era drivers advertise delivery_mode in inputSchema
        # without the ``input.delivery_mode`` token.
        # Keys are tool names (e.g. "click", "get_window_state"); values are sets of capability strings
        # (e.g. "accessibility.element_tokens", "input.keyboard.type.terminal_safe"). Empty until the
        # session starts; consumers should call `supports_capability` rather than reading directly. See
        # #47072.
        self._capabilities: dict[str, set] = {}
        self._tool_schemas: dict[str, dict[str, Any]] = {}
        self._ready_event = threading.Event()
        self._shutdown_event: Optional[asyncio.Event] = None  # created on bridge loop
        self._lifecycle_future = None  # concurrent.futures.Future
        self._setup_error: Optional[BaseException] = None
        # Declared via start_session; revives an ended-session rejection non-re-entrantly.
        # Stable driver-side identity declared through start_session. Used to revive a logical ended-session
        # rejection without recursive call_tool re-entry or backend-owned state (#71166).
        self._declared_session_id: Optional[str] = None
        self._transport_generation, self._transport_reset_callback = 0, None

    async def _lifecycle_coro(self) -> None:
        """Owns the stdio MCP contexts: open, signal ready, block on shutdown, clean up — all in one task."""
        import time as _time
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client
        from tools.computer_use import cua_backend as _cb
        from terminal_backends.local import _sanitize_subprocess_env

        self._shutdown_event = asyncio.Event()  # built on the loop's own thread
        _t0 = _time.monotonic()
        # Phase marker: the ready-timeout error reports HOW FAR a wedged startup got.
        # Phase marker surfaced by the ready-timeout error (issue #57025): when startup wedges, the caller
        # reports HOW FAR it got instead of an opaque "never reached ready".
        self._startup_phase = "binary-check"
        try:
            driver_cmd = _driver.resolve_cua_driver_cmd()
            sandbox_inv = _cb.sandbox_mcp_invocation()
            if not driver_cmd and sandbox_inv is None:
                raise RuntimeError(_driver.cua_driver_install_hint())
            self._startup_phase = "manifest-discovery"
            daemon = self._embedded_daemon
            if daemon is not None:
                (command, args), child_env = daemon.proxy_invocation(), daemon.child_env()
            elif sandbox_inv is not None:
                (command, args), child_env = sandbox_inv
            else:
                assert driver_cmd is not None
                (command, args), child_env = _driver._resolve_mcp_invocation(driver_cmd), _cb.cua_driver_child_env()
            _t_manifest = _time.monotonic()
            # Telemetry policy first (default: disabled), then strip Hermes secrets.
            params = StdioServerParameters(command=command, args=args, env=_sanitize_subprocess_env(child_env))
            async with stdio_client(params) as (read, write):
                self._startup_phase = "mcp-initialize"
                async with ClientSession(read, _McpWriter(write)) as session:
                    await session.initialize()
                    _t_init = _time.monotonic()
                    # Capabilities BEFORE exposing the session: the first call sees them.
                    self._startup_phase = "capability-discovery"
                    await self._populate_capabilities(session)
                    self._session, self._startup_phase = session, "ready"
                    self._ready_event.set()
                    logger.info("cua-driver session ready in %.1fs (manifest=%.1fs, mcp_init=%.1fs)",
                                _time.monotonic() - _t0, _t_manifest - _t0, _t_init - _t_manifest)
                    await self._shutdown_event.wait()
        except BaseException as e:
            # Ordinary errors and anyio CancelledError alike: start() surfaces this.
            self._setup_error = e
            self._ready_event.set()
            raise
        finally:
            # A session that dies for ANY reason must be re-enterable: the next call sees _started False and
            # rebuilds. Atomic bool write — stop() may hold _lock.
            self._session, self._started = None, False

    # Reset _started so a session that dies for ANY reason (MCP connection drop, driver crash, unexpected
    # coro exit) is re-enterable: the next start()/call sees _started False and rebuilds the session instead
    # of hanging forever on a dead one via _require_started(). On the normal stop() path this is a harmless
    # idempotent no-op (stop() already set it False). A plain bool write is atomic in CPython, so this is
    # safe from the bridge-loop thread without taking self._lock (which stop() may hold while awaiting this
    # coro's future). See #55048 Bug 1.
    async def _populate_capabilities(self, session: Any) -> None:
        """Cache per-tool capability sets and input schemas from tools/list. Soft
        prerequisite: on failure the map stays empty (capability False)."""
        self._capabilities, self._tool_schemas = {}, {}
        try:
            tools_list = await session.list_tools()
            self._record_tool_list(getattr(tools_list, "tools", []) or [])
        except Exception as e:
            logger.debug("cua-driver tools/list capability discovery failed: %s", e, exc_info=True)

    def _record_tool_list(self, tools: Any) -> None:
        """Cache each listed tool's capability tokens and input schema (``tools/list`` entries: MCP models,
        or namespaces built from the same JSON by ``cua_backend_device``)."""
        for tool in tools:
            tool_name = getattr(tool, "name", None)
            if not isinstance(tool_name, str):
                continue
            caps, schema = _tool_field(tool, "capabilities"), _tool_field(tool, "input_schema", "inputSchema")
            self._capabilities[tool_name] = (
                {c for c in caps if isinstance(c, str)} if isinstance(caps, list) else set())
            self._tool_schemas[tool_name] = dict(schema) if isinstance(schema, dict) else {}

    def start(self) -> None:
        with self._lock:
            if not self._started:
                self._bridge.start()
                self._start_lifecycle_locked()
                self._started = True

    def _start_lifecycle_locked(self) -> None:
        """Spawn the lifecycle owner and wait for ready. Caller holds self._lock."""
        self._ready_event = threading.Event()
        self._setup_error = self._shutdown_event = None
        # The future tracks the WHOLE lifecycle; readiness is signalled via _ready_event.
        loop = self._bridge._loop
        if loop is None:
            raise RuntimeError("cua-driver bridge not started")
        self._lifecycle_future = asyncio.run_coroutine_threadsafe(self._lifecycle_coro(), loop)
        if not self._ready_event.wait(timeout=30.0):
            self._signal_shutdown_locked()
            # Surface which startup phase wedged (issue #57025) — "doctor passes but the wrapper times out"
            # reports are undiagnosable from a bare "never reached ready".
            from hermes_constants import display_hermes_home
            raise RuntimeError(
                f"cua-driver session never reached ready (timeout 30s; stuck in phase: "
                f"{getattr(self, '_startup_phase', 'unknown')}). Run `hermes computer-use doctor` and check "
                f"{display_hermes_home()}/logs/agent.log for the phase timings.")
        if self._setup_error is not None:
            raise RuntimeError(f"cua-driver session setup failed: {self._setup_error}") from self._setup_error
        self._transport_generation += 1
        if self._transport_generation > 1:
            self._notify_transport_reset()

    def stop(self) -> None:
        with self._lock:
            if self._started:
                self._started = False
                self._stop_lifecycle_locked()

    def set_transport_reset_callback(self, callback: Any) -> None:
        """Register a synchronous cache invalidation hook for transport swaps."""
        self._transport_reset_callback = callback

    def _notify_transport_reset(self) -> None:
        try:
            if (callback := getattr(self, "_transport_reset_callback", None)) is not None:
                callback()
        except Exception as exc:
            logger.debug("cua-driver transport reset callback failed: %s", exc)

    def _stop_lifecycle_locked(self) -> None:
        self._signal_shutdown_locked()
        fut, self._lifecycle_future = self._lifecycle_future, None
        try:
            if fut is not None:
                fut.result(timeout=5.0)
        except concurrent.futures.TimeoutError:
            logger.warning("cua-driver session shutdown timed out (5s)")
        except Exception as e:
            logger.warning("cua-driver shutdown error: %s", e)

    def _signal_shutdown_locked(self) -> None:
        """Set the asyncio shutdown event from the caller's thread."""
        loop, event = self._bridge._loop, self._shutdown_event
        if loop is not None and event is not None and loop.is_running():
            with contextlib.suppress(RuntimeError):  # loop closed — nothing to signal
                loop.call_soon_threadsafe(event.set)

    async def _call_tool_async(self, name: str, args: dict[str, Any],
                               started: _SafetyStamp | None = None) -> dict[str, Any]:
        if (refusal := self._check_input_guard(name)) is not None:
            return refusal
        session = self._session
        if session is None:
            raise RuntimeError("cua-driver session is not initialized")
        if name not in self._INPUT_ACTION_TOOLS:
            return _extract_tool_result(await session.call_tool(name, args))
        if (refusal := self._authorize_input(name, args, started)) is not None:
            return refusal
        if self._uses_local_fence and name in {"click", "double_click", "drag", "scroll"}:
            screen_global = args.get("window_id") is None
            if name == "drag":
                px = args.get("to_x") if args.get("to_x") is not None else args.get("end_x")
                py = args.get("to_y") if args.get("to_y") is not None else args.get("end_y")
            else:
                px = args.get("x")
                py = args.get("y")
            if px is None:
                px = args.get("x")
            if py is None:
                py = args.get("y")
            record_pointer_motion(
                x=px if (screen_global and isinstance(px, (int, float))) else None,
                y=py if (screen_global and isinstance(py, (int, float))) else None,
                clicking=name in {"click", "double_click"},
                action_label="scrolling" if name == "scroll" else None,
            )
        return await self._run_guarded_input(session, name, args, started)

    async def _run_guarded_input(self, session: Any, name: str, args: dict[str, Any],
                                 started: _SafetyStamp) -> dict[str, Any]:
        if started != self._safety_stamp() or check_execution_allowed(local=False):
            return _guard_refusal(name, "fresh_capture_required", "The safety policy changed before input was sent.")
        shutdown = self._shutdown_event
        receipt = _InputReceipt()
        token = _INPUT_RECEIPT.set(receipt)
        try:
            request = asyncio.create_task(session.call_tool(name, args))
        finally:
            _INPUT_RECEIPT.reset(token)
        try:
            while True:
                # Electron publishes fence changes across processes; the generation also catches
                # a pause followed by resume between polls, including while a result is arriving.
                await asyncio.wait((request,), timeout=0.05)
                if started != self._safety_stamp() or check_execution_allowed(local=False):
                    return await self._abort_input(session, name, receipt, request, shutdown)
                if request.done():
                    return _extract_tool_result(request.result())
        finally:
            if not request.done():
                request.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await request

    async def _abort_input(self, session: Any, name: str, receipt: _InputReceipt,
                           request: asyncio.Task, shutdown: asyncio.Event | None) -> dict[str, Any]:
        reason = "safety_outcome_unknown"
        self.mark_capture_required(reason)
        self._timeout_suspect = True
        try:
            # Stop the local sender first; a queued write must not run after the cancellation.
            request.cancel()
            await asyncio.gather(request, return_exceptions=True)
            if receipt.request_id is not None:
                await self._notify_cancelled_input(session, receipt.request_id)
        finally:
            # The SDK only cancels the waiter. Close our stdio transport as well, even if the
            # driver ignores the cancellation notification. We cannot retract OS events already sent.
            if shutdown is not None:
                shutdown.set()
        return _outcome_unknown(name, RuntimeError("Computer Use safety fence changed"), reason)

    @staticmethod
    async def _notify_cancelled_input(session: Any, request_id: int | str) -> None:
        from mcp import types  # health: allow PLC0415 -- MCP is an optional dependency
        from anyio import BrokenResourceError, ClosedResourceError  # health: allow PLC0415 -- optional MCP transport

        params = types.CancelledNotificationParams.model_validate({
            "requestId": request_id, "reason": "Computer Use safety fence changed",
        })
        cancellation = types.CancelledNotification(params=params)
        # MCP 1.x wraps notifications in a RootModel; 2.x accepts the notification directly.
        wrap = getattr(types.ClientNotification, "model_validate", None)
        notification = wrap(cancellation) if wrap else cancellation
        try:
            await asyncio.wait_for(session.send_notification(notification), timeout=0.2)
        except (TimeoutError, BrokenResourceError, ClosedResourceError) as exc:
            logger.debug("cua-driver cancellation notification failed: %s", exc)

    # ── Capability detection ─────────────────────────────────────────
    # See #47072.
    def supports_capability(self, capability: str, tool: Optional[str] = None) -> bool:
        """Driver advertises *capability* for *tool* (or ANY tool). False before start.

        capability token (trycua/cua#1961 capability vocabulary).
        """
        caps = [self._capabilities.get(tool, set())] if tool is not None else self._capabilities.values()
        return any(capability in c for c in caps)

    def _has_tool(self, name: str) -> bool:
        """``tools/list`` advertised *name*. Routes capture() (PNG capture moved into ``get_window_state``).
        False before discovery — callers treat that as "unknown"."""
        return name in self._capabilities

    def supports_input_property(self, tool: str, property_name: str) -> bool:
        """Live tools/list schema accepts *property_name* (fails closed; no version guessing)."""
        schema = getattr(self, "_tool_schemas", {}).get(tool, {})
        properties = schema.get("properties") if isinstance(schema, dict) else None
        return isinstance(properties, dict) and property_name in properties

    def supports_input_value(self, tool: str, property_name: str, value: Any) -> bool:
        """Validate a value against the live property schema, never fetching remote refs.

        jsonschema ships with MCP; missing/invalid schemas or an unavailable validator fail closed.
        Property presence alone is insufficient for enums such as get_window_state.tree_format.
        """
        if not self.supports_input_property(tool, property_name):
            return False
        schema = self._tool_schemas[tool]
        try:
            from jsonschema.validators import validator_for
            from referencing import Registry

            validator = validator_for(schema)
            validator.check_schema(schema)
            return validator(schema, registry=Registry()).evolve(
                schema=schema["properties"][property_name]).is_valid(value)
        except Exception:
            logger.debug("cua-driver input value schema validation failed for %s.%s", tool, property_name,
                         exc_info=True)
            return False

    @property
    def capabilities_discovered(self) -> bool:
        """tools/list populated the map; when False ``_has_tool`` is untrustworthy."""
        return bool(self._capabilities)

    # ── Error classification (instance-patchable seams; result-shape checks live at module level) ──
    @staticmethod
    def _is_closed_session_error(exc: Exception) -> bool:
        """True for MCP/stdio failures that are recoverable by reconnecting."""
        name, module = exc.__class__.__name__, getattr(exc.__class__, "__module__", "")
        return (name in {"ClosedResourceError", "BrokenResourceError", "EndOfStream"}
                or (module.startswith("anyio") and "Resource" in name)
                or isinstance(exc, (BrokenPipeError, EOFError)))

    @staticmethod
    def _is_transient_daemon_error(exc: Exception) -> bool:
        """Daemon-proxy EAGAIN congestion: on macOS the ``cua-driver mcp`` bridge uses a non-blocking unix socket
        and heavy ops (``get_window_state``) fail with ``os error 35`` when its buffer is full. A retry succeeds,
        so back off / fall back instead of surfacing an empty 0x0 capture."""
        msg = str(exc)
        return any(needle in msg for needle in ("Resource temporarily unavailable", "os error 35",
                                                "daemon transport error", "daemon proxy"))

    # ── Recovery ─────────────────────────────────────────────────────
    def _redeclare_session(self, timeout: float, failure_msg: str) -> bool:
        """start_session with the declared id; log *failure_msg* and return False on rejection."""
        session_id = self._declared_session_id
        result = self._bridge.run(self._call_tool_async("start_session", {"session": session_id}), timeout=timeout)
        if result.get("isError") is True:
            logger.warning(failure_msg, session_id, _logical_error_text(result))
        return result.get("isError") is not True

    def _recreate_session(self, name: str, timeout: float, log_msg: str, *, restart: bool = True,
                          clear_timeout_suspect: bool = False) -> None:
        """Log *log_msg* (``%s`` = *name*), then either start() a dead session or (``restart``) tear
        down and rebuild the MCP lifecycle under ``_lock`` with capabilities repopulated from scratch;
        finally re-attach the declared public label inside the replacement private lifecycle."""
        logger.warning(log_msg, name)
        if not restart:
            self.start()
        else:
            with self._lock:
                try:
                    if self._started:
                        self._stop_lifecycle_locked()
                except Exception as e:
                    logger.debug("cua-driver session cleanup before reconnect failed: %s", e)
                self._started = False
                self._capabilities, self._tool_schemas = {}, {}
                self._start_lifecycle_locked()
                self._started = True
            if clear_timeout_suspect:
                self._timeout_suspect = False
        if getattr(self, "_declared_session_id", None):
            self._redeclare_session(timeout, "cua-driver public session label %s could not be restored: %s")

    def _call_tool_via_cli(self, name: str, args: dict[str, Any], timeout: float) -> dict[str, Any]:
        """Fallback transport: ``cua-driver call <tool> <json>`` subprocess. The MCP stdio bridge can persistently
        fail heavy calls (``get_window_state``) with EAGAIN while the plain CLI, on its own daemon socket, keeps
        working. Output is remapped to the ``_extract_tool_result`` shape. ``get_window_state`` routes its
        screenshot to a temp file (``screenshot_out_file``) so the daemon returns a tiny JSON body, not the
        multi-megabyte base64 blob that congests the socket; ``_cli_result`` reads it back."""
        import tempfile as _tempfile
        from tools.computer_use import cua_backend as _cb
        from terminal_backends.local import _sanitize_subprocess_env

        call_args, shot_file = dict(args), None
        if name == "get_window_state" and "screenshot_out_file" not in call_args:
            fd, shot_file = _tempfile.mkstemp(prefix="cua_shot_", suffix=".png")
            os.close(fd)
            call_args["screenshot_out_file"] = shot_file
        driver_command = _driver.resolve_cua_driver_cmd()
        if not driver_command:
            raise RuntimeError(_driver.cua_driver_install_hint())
        child_env, socket_args = _cb.cua_driver_child_env(), []
        daemon = getattr(self, "_embedded_daemon", None)
        if daemon is not None:
            driver_command, child_env = daemon.proxy_invocation()[0], daemon.child_env()
            socket_args = ["--socket", daemon.socket_path]
        cmd = [driver_command, "call", name, json.dumps(call_args), *socket_args]
        try:
            return _cli_result(_cli_run_json(cmd, _sanitize_subprocess_env(child_env), name, timeout), shot_file)
        finally:
            if shot_file and os.path.exists(shot_file):
                with contextlib.suppress(OSError):
                    os.remove(shot_file)

    # ── Local safety / fresh-capture guard ───────────────────────────
    def pause(self, reason: str = "paused") -> None:
        """Pause input actions locally; a fresh capture is required after Resume."""
        self._capture_generation += 1
        self._paused = True
        self._capture_required = True
        self._capture_required_reason = "keyboard_takeover" if reason == "user_input" else reason

    def resume(self) -> None:
        """Clear local pause while keeping the fresh-capture requirement armed."""
        self._paused = False
        self._capture_required = True
        self._capture_required_reason = "resume"
        self._capture_generation += 1

    def lock(self, reason: str = "kill_switch") -> None:
        """Hard-lock input actions locally (e.g. Double-Esc kill-switch)."""
        self._capture_generation += 1
        self._locked = True
        self._paused = False
        self._capture_required = True
        self._capture_required_reason = reason

    def unlock(self) -> None:
        """Lift a local hard lock while keeping the fresh-capture requirement armed."""
        self._capture_generation += 1
        self._locked = False
        self._capture_required = True
        self._capture_required_reason = "unlock"

    def mark_capture_required(self, reason: str = "unknown_outcome") -> None:
        """Require a fresh capture before any further coordinate/input action runs."""
        self._capture_required = True
        self._capture_required_reason = reason
        self._capture_generation += 1

    @property
    def is_paused(self) -> bool:
        return bool(getattr(self, "_paused", False))

    @property
    def is_locked(self) -> bool:
        return bool(getattr(self, "_locked", False))

    @property
    def capture_required(self) -> bool:
        return bool(getattr(self, "_capture_required", False))

    def _remember_desktop_targets(self, name: str, args: dict[str, Any], result: dict[str, Any],
                                  started: _SafetyStamp) -> None:
        if name in self._CAPTURE_TOOLS:
            self._desktop_capture = None
            if name == "get_window_state" and started == self._safety_stamp() and valid_capture(result):
                self._desktop_capture = capture_desktop_targets(args, result)

    def _authorize_input(self, name: str, args: dict[str, Any], started: _SafetyStamp) -> dict[str, Any] | None:
        if name not in self._INPUT_ACTION_TOOLS:
            return None
        if refusal := self._check_input_guard(name):
            return refusal
        if started != self._safety_stamp():
            return _guard_refusal(name, "fresh_capture_required", "The safety fence changed before input was sent.")
        if blocked := authorize_desktop_input(name, args, self._desktop_capture, started):
            message = "Desktop input requires verified human approval for this exact action."
            return _tool_envelope(message, [], {**blocked, "message": message, "operation": name}, True, [])
        if started != self._safety_stamp():
            return _guard_refusal(name, "fresh_capture_required", "The safety fence changed before input was sent.")
        return None

    def _check_input_guard(self, name: str) -> Optional[dict[str, Any]]:
        """Refuse input actions while locked/paused or until a fresh capture runs."""
        if name not in self._INPUT_ACTION_TOOLS:
            return None
        if blocked := check_execution_allowed(local=False):
            message = "Orbit Ask mode does not allow desktop input."
            return _tool_envelope(message, [], {**blocked, "message": message, "operation": name}, True, [])
        state, generation = self._local_fence()
        if state != "active":
            return _guard_refusal(name, "cua_paused" if state == "paused" else "cua_locked",
                                  "Computer Use is fenced by the local safety controller.",
                                  next_step="resume_and_capture")
        if generation != self._fresh_fence_generation:
            self.mark_capture_required("local_resume")
        if getattr(self, "_locked", False):
            return _guard_refusal(
                name, "cua_locked",
                f"cua-driver is locked locally; refused {name} without executing.",
                next_step="unlock_and_capture", reason=getattr(self, "_capture_required_reason", None))
        if getattr(self, "_paused", False):
            return _guard_refusal(
                name, "cua_paused",
                f"cua-driver is paused locally; refused {name} until explicit Resume and a fresh capture.",
                next_step="resume_and_capture", reason=getattr(self, "_capture_required_reason", None))
        if getattr(self, "_capture_required", False):
            reason = getattr(self, "_capture_required_reason", None) or "unknown_outcome"
            return _guard_refusal(
                name, "fresh_capture_required",
                f"Refused {name} ({reason}): run a fresh capture before sending further input actions.",
                next_step="fresh_state", reason=reason)
        return None

    def _local_fence(self) -> tuple[str, str]:
        return read_local_fence() if self._uses_local_fence else ("active", "")

    def _safety_stamp(self) -> _SafetyStamp:
        return self._capture_generation, self._local_fence()

    def _update_capture_guard_from_result(self, name: str, result: Any,
                                          started: _SafetyStamp | None = None) -> None:
        """Clear fresh-capture gate on successful capture; arm it on any unknown action outcome."""
        if not isinstance(result, dict):
            return
        if _result_has_unknown_outcome(result):
            sc = result.get("structuredContent") or {}
            reason = str(sc.get("code") or sc.get("reason_code") or "unknown_outcome")
            if reason != "safety_outcome_unknown":  # Armed before transport teardown.
                self.mark_capture_required(reason)
        elif name in self._CAPTURE_TOOLS:
            fence = self._local_fence()
            if (valid_capture(result) and started == (self._capture_generation, fence)
                    and fence[0] == "active" and not self.is_paused and not self.is_locked):
                self._fresh_fence_generation = fence[1]
                self._capture_required = False
                self._capture_required_reason = None

    def call_tool(self, name: str, args: dict[str, Any], timeout: float = 30.0) -> dict[str, Any]:
        started = self._safety_stamp()
        if (refusal := self._check_input_guard(name)) is not None:
            return refusal
        if name not in self._LIFECYCLE_CALLS:
            # A prior MCP timeout marks the session suspect (possibly wedged): recreate it so one timeout never
            # poisons the run. Healthy sessions are never restarted here.
            if self._timeout_suspect:
                self._recreate_session(
                    name, timeout, "cua-driver session suspect after earlier MCP timeout; recreating before %s",
                    clear_timeout_suspect=True)
            # A prior session may have died (MCP drop / driver crash) and reset _started.
            if not self._started:
                self._recreate_session(
                    name, timeout, "cua-driver session not active on %s; (re)starting before call", restart=False)
        if not self._started:
            raise RuntimeError("cua-driver session not started")
        try:
            result = self._bridge.run(self._call_tool_async(name, args, started), timeout=timeout)
        except concurrent.futures.TimeoutError as e:
            # Fail closed: the action may have landed, so never replay it.
            # MCP deadline hit (#74799): the session is suspect and must be recreated before the next call.
            # Fail closed — the action may have taken effect on the remote screen, so never replay it here;
            # surface the uncertainty instead (#74799).
            self._timeout_suspect = True
            self.mark_capture_required("timeout_outcome_unknown")
            logger.warning("cua-driver MCP timed out on %s; marking session suspect "
                           "for recreation before the next call", name)
            return _outcome_unknown(name, e, "timeout_outcome_unknown")
        except Exception as e:
            if self._is_transient_daemon_error(e):
                if name not in self._TRANSPORT_REPLAY_SAFE_TOOLS:
                    self._notify_transport_reset()
                    self.mark_capture_required("transport_outcome_unknown")
                    return _outcome_unknown(name, e, "transport_outcome_unknown")
                logger.warning("cua-driver MCP transport failed on %s (%s); "
                               "falling back to CLI transport", name, e)
                cli_res = self._call_tool_via_cli(name, args, timeout)
                self._remember_desktop_targets(name, args, cli_res, started)
                self._update_capture_guard_from_result(name, cli_res, started)
                return cli_res
            if not self._is_closed_session_error(e):
                raise
            self._recreate_session(name, timeout, "cua-driver MCP session closed during %s; reconnecting once")
            if name not in self._TRANSPORT_REPLAY_SAFE_TOOLS:
                self.mark_capture_required("transport_outcome_unknown")
                return _outcome_unknown(name, e, "transport_outcome_unknown")
            result = self._bridge.run(self._call_tool_async(name, args, started), timeout=timeout)
        # Remember only a SUCCESSFULLY declared identity: no stale recovery state.
        declared_id, ok = args.get("session"), result.get("isError") is not True
        if name == "start_session" and ok and isinstance(declared_id, str) and declared_id:
            self._declared_session_id = declared_id
        if _is_ended_session_result(result):
            # Revive the stable session and replay the rejected call once; a 2nd rejection surfaces as-is.
            # Never re-runs lifecycle calls -> an end_session result is final.
            session_id = self._declared_session_id
            if session_id and name not in self._LIFECYCLE_CALLS:
                logger.warning("cua-driver session %s ended during %s; reviving and retrying once", session_id, name)
                if self._redeclare_session(timeout, "cua-driver session %s could not be revived: %s"):
                    result = self._bridge.run(self._call_tool_async(name, args, started), timeout=timeout)
        elif name == "end_session" and ok and declared_id == self._declared_session_id:
            self._declared_session_id = None
        self._remember_desktop_targets(name, args, result, started)
        self._update_capture_guard_from_result(name, result, started)
        return result