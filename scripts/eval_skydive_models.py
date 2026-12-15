"""Multi-Model Live Agent Harness Benchmark (8 unscripted B4 browser-ref tasks).

Runs lightweight LLM API calls from M4 (where provider OAuth/keys live) while driving
ONE headless Chromium + SkydiveSandbox on M5 over SSH stdio NDJSON RPC.
ZERO fabricated results: every unreachable/429 model is probed honestly and recorded verbatim.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

HERMES_HOME_REPO = os.path.expanduser("~/.hermes/hermes-agent")
if HERMES_HOME_REPO not in sys.path:
    sys.path.insert(0, HERMES_HOME_REPO)

from hermes_cli.runtime_provider import resolve_runtime_provider
from run_agent import AIAgent

M5_TEST_PY = "/Users/leonphull/.hermes/installs/b131da4fb8a2c9d3/test-environment/gen-05a14344366842f2a66f496748fcf9f2/venv/bin/python"

SYSTEM_PROMPT = """You are a browser automation agent operating on a compact Accessibility (AX) snapshot.
Each interactive element has a ref like [e1], [e2], and the snapshot header gives the current snapshot_id (e.g. snap-...-3).
IMPORTANT: Always pass qualified refs formatted as "<snapshot_id>:<ref>" (for example "snap-abc-1:e2")!
On each turn, respond with ONLY a single JSON object (no markdown fences, no commentary):
- Click: {"action": "click_ref", "ref": "<snapshot_id>:<ref>"}
- Type: {"action": "type_ref", "ref": "<snapshot_id>:<ref>", "text": "..."}
- Select native <select> option by value: {"action": "select_ref", "ref": "<snapshot_id>:<ref>", "value": "..."}
- Finish when goal is achieved: {"action": "done"}
Never output anything except that single JSON object."""

MODELS_TO_BENCH: list[tuple[str, str]] = [
    ("google-ai-ultra", "gemini-4-neon"),
    ("openai-codex", "gpt-6.2-sol"),
    ("openai-codex", "gpt-6.3-astra"),
    ("zai", "glm-5.3"),
    ("xai-oauth", "grok-4"),
    ("claude-subscription-directsdk-experimental", "claude-opus-5-5[1m]"),
    ("claude-subscription-directsdk-experimental", "claude-sonnet-5-5[1m]"),
]

MAX_STEPS = 7


def parse_action(raw: str) -> dict[str, Any] | None:
    text = (raw or "").strip()
    # Strip optional markdown code fences
    text = re.sub(r"^```(?:json)?\s*", "", text)
    text = re.sub(r"\s*```$", "", text)
    m = re.search(r"\{.*\}", text, flags=re.DOTALL)
    if not m:
        return None
    try:
        obj = json.loads(m.group(0))
        return obj if isinstance(obj, dict) and "action" in obj else None
    except json.JSONDecodeError:
        return None


class M5RpcClient:
    def __init__(self) -> None:
        cmd = [
            "ssh",
            "schnitt",
            f"cd ~/workspace/m5-wt-o2-bench && PYTHONPATH=$PWD {M5_TEST_PY} scripts/skydive_m5_browser_rpc.py",
        ]
        self.proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        assert self.proc.stdout is not None
        ready_line = self.proc.stdout.readline()
        if not ready_line:
            err = self.proc.stderr.read() if self.proc.stderr else ""
            raise RuntimeError(f"M5 RPC failed to start: {err}")
        info = json.loads(ready_line)
        self.tasks: dict[str, dict[str, str]] = info["tasks"]

    def call(self, payload: dict[str, Any]) -> dict[str, Any]:
        assert self.proc.stdin and self.proc.stdout
        self.proc.stdin.write(json.dumps(payload) + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("M5 RPC stream closed unexpectedly")
        return json.loads(line)

    def close(self) -> None:
        try:
            self.call({"cmd": "quit"})
        except (OSError, RuntimeError, ValueError):
            self.proc.terminate()
        else:
            self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait(timeout=5)


def probe_model(provider: str, model: str) -> tuple[bool, str, float]:
    t0 = time.perf_counter()
    try:
        rt = resolve_runtime_provider(requested=provider)
        agent = AIAgent(
            model=model,
            provider=provider,
            api_key=rt.get("api_key"),
            base_url=rt.get("base_url"),
            api_mode=rt.get("api_mode"),
            enabled_toolsets=[],
            max_iterations=1,
            quiet_mode=True,
            skip_context_files=True,
            skip_memory=True,
            ephemeral_system_prompt="Reply ONLY with PONG.",
        )
        res = agent.run_conversation("Reply ONLY with PONG")
        dt = round((time.perf_counter() - t0) * 1000.0, 1)
        if res.get("error"):
            return False, str(res["error"])[:240], dt
        final = (res.get("final_response") or "").strip()
        if not final:
            return False, "empty_response", dt
        return True, "ok", dt
    except Exception as exc:  # health: allow BLE001 -- model availability probe records provider errors into report
        dt = round((time.perf_counter() - t0) * 1000.0, 1)
        return False, f"{type(exc).__name__}: {str(exc)[:200]}", dt


def run_single_task(
    rpc: M5RpcClient,
    provider: str,
    model: str,
    rt: dict[str, Any],
    task_id: str,
    task_meta: dict[str, str],
) -> dict[str, Any]:
    t0 = time.perf_counter()
    state = rpc.call({"cmd": "reset_task", "task_id": task_id})
    history: list[str] = []
    steps = 0
    invalid_refs = 0
    parse_errors = 0
    last_err = None

    for step in range(1, MAX_STEPS + 1):
        steps = step
        prompt = (
            f"GOAL: {task_meta['goal']}\n\n"
            f"CURRENT_SNAPSHOT_ID: {state.get('snapshot_id')}\n"
            f"AX_SNAPSHOT:\n{state.get('snapshot')}\n\n"
            f"HISTORY (last 4 steps):\n" + ("\n".join(history[-4:]) if history else "(none)") + "\n\n"
            "Output ONLY the next JSON action."
        )
        agent = AIAgent(
            model=model,
            provider=provider,
            api_key=rt.get("api_key"),
            base_url=rt.get("base_url"),
            api_mode=rt.get("api_mode"),
            enabled_toolsets=[],
            max_iterations=1,
            quiet_mode=True,
            skip_context_files=True,
            skip_memory=True,
            ephemeral_system_prompt=SYSTEM_PROMPT,
        )
        res = agent.run_conversation(prompt)
        if res.get("error"):
            last_err = str(res["error"])[:200]
            break
        raw = str(res.get("final_response") or "")
        act = parse_action(raw)
        if act is None:
            parse_errors += 1
            history.append(f"Step {step}: PARSE_ERROR on {raw[:80]!r}")
            continue
        action_name = act.get("action")
        if action_name == "done":
            history.append(f"Step {step}: done")
            break
        if action_name not in ("click_ref", "type_ref", "select_ref"):
            invalid_refs += 1
            history.append(f"Step {step}: INVALID_ACTION {action_name!r}")
            continue
        rpc_req: dict[str, Any] = {"cmd": action_name, "ref": act.get("ref", "")}
        if action_name == "type_ref":
            rpc_req["text"] = act.get("text", "")
        elif action_name == "select_ref":
            rpc_req["value"] = act.get("value", "")
        resp = rpc.call(rpc_req)
        if resp.get("ok"):
            diff = resp.get("result", {}).get("diff", "")[:160].replace("\n", " | ")
            history.append(f"Step {step}: {action_name}({rpc_req['ref']}) -> OK | {diff}")
            state = resp
        else:
            invalid_refs += 1
            err_msg = f"{resp.get('error_type')}: {resp.get('error')}"
            history.append(f"Step {step}: {action_name}({rpc_req['ref']}) -> ERROR {err_msg[:140]}")
            if resp.get("snapshot"):
                state = resp

    ver = rpc.call({"cmd": "verify", "task_id": task_id})
    dt = round((time.perf_counter() - t0) * 1000.0, 1)
    return {
        "task_id": task_id,
        "name": task_meta["name"],
        "passed": bool(ver.get("passed")),
        "verify_detail": ver.get("detail", ""),
        "steps": steps,
        "invalid_refs": invalid_refs,
        "parse_errors": parse_errors,
        "latency_ms": dt,
        "error": last_err,
        "trace": history,
    }


def main() -> int:
    out_path = Path(
        sys.argv[1]
        if len(sys.argv) > 1
        else "/Volumes/T9-Mac Mini/Coding/workspace/overnight-results/o2-models.json"
    )
    rpc = M5RpcClient()
    model_results: list[dict[str, Any]] = []

    try:
        for provider, model in MODELS_TO_BENCH:
            label = f"{provider}/{model}"
            ok, reason, probe_ms = probe_model(provider, model)
            print(f"\n=== MODEL PROBE: {label} -> reachable={ok} ({probe_ms}ms) reason={reason[:100]} ===", flush=True)
            if not ok:
                model_results.append(
                    {
                        "provider": provider,
                        "model": model,
                        "status": "unavailable",
                        "probe_ms": probe_ms,
                        "reason": reason,
                        "tasks": [],
                        "summary": None,
                    }
                )
                continue

            rt = resolve_runtime_provider(requested=provider)
            task_runs: list[dict[str, Any]] = []
            for tid, meta in rpc.tasks.items():
                tr = run_single_task(rpc, provider, model, rt, tid, meta)
                task_runs.append(tr)
                tag = "PASS" if tr["passed"] else "FAIL"
                print(
                    f"  [{tag}] {label} | {tid} ({meta['name']}) — steps={tr['steps']}, "
                    f"inv_ref={tr['invalid_refs']}, {tr['latency_ms']}ms | {tr['verify_detail']}",
                    flush=True,
                )

            n_pass = sum(1 for t in task_runs if t["passed"])
            total_steps = sum(t["steps"] for t in task_runs)
            total_inv = sum(t["invalid_refs"] for t in task_runs)
            total_ms = round(sum(t["latency_ms"] for t in task_runs), 1)
            model_results.append(
                {
                    "provider": provider,
                    "model": model,
                    "status": "benchmarked",
                    "probe_ms": probe_ms,
                    "reason": "ok",
                    "summary": {
                        "passed": n_pass,
                        "total": len(task_runs),
                        "pass_rate_pct": round((n_pass / len(task_runs)) * 100.0, 2) if task_runs else 0.0,
                        "avg_steps": round(total_steps / len(task_runs), 2) if task_runs else 0.0,
                        "total_invalid_refs": total_inv,
                        "invalid_ref_rate_pct": round((total_inv / max(1, total_steps)) * 100.0, 2),
                        "total_wall_ms": total_ms,
                        "avg_task_ms": round(total_ms / len(task_runs), 1) if task_runs else 0.0,
                    },
                    "tasks": task_runs,
                }
            )
    finally:
        rpc.close()

    payload = {
        "suite": "skydive-multi-model-b4-harness",
        "timestamp_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "task_count": len(rpc.tasks),
        "models": model_results,
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"\nSaved multi-model benchmark matrix to {out_path}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
