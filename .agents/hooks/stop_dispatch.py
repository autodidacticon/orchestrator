#!/usr/bin/env python3
import argparse
import hashlib
import json
import subprocess
import sys
import time
from pathlib import Path
from typing import Dict


def emit_allow(harness: str) -> int:
    if harness == "agy":
        print(json.dumps({"decision": "allow"}))
    else:
        print("{}")
    return 0


def emit_block(harness: str, reason: str) -> int:
    if harness == "agy":
        print(json.dumps({"decision": "continue", "reason": reason}))
    elif harness in ("claude", "codex"):
        print(json.dumps({"decision": "block", "reason": reason}))
    elif harness == "cursor":
        print(json.dumps({"followup_message": reason}))
    else:
        print("{}")
    return 0


def resolve_repo_root(payload: Dict) -> Path:
    # Prefer script's parent repo (.agents/hooks/stop_dispatch.py -> ../..)
    script_repo = Path(__file__).resolve().parent.parent.parent
    if (script_repo / ".agents" / "bin" / "guardrails.py").exists():
        return script_repo

    candidates = []
    if isinstance(payload.get("cwd"), str) and payload["cwd"]:
        candidates.append(Path(payload["cwd"]))
    wps = payload.get("workspacePaths")
    if isinstance(wps, list) and wps and isinstance(wps[0], str):
        candidates.append(Path(wps[0]))

    for c in candidates:
        cur = c.resolve()
        for anc in [cur] + list(cur.parents):
            if (anc / ".agents" / "bin" / "guardrails.py").exists():
                return anc
    return script_repo


def check_and_record_loop_guard(repo_root: Path, session_key: str, summary_sig: str, max_repeats: int = 2) -> bool:
    """Returns True if we already blocked max_repeats times for this session+violation signature recently."""
    state_file = repo_root / ".agents" / ".local" / "hook-loop.json"
    state_file.parent.mkdir(parents=True, exist_ok=True)
    now = time.time()
    data: Dict = {}
    if state_file.exists():
        try:
            data = json.loads(state_file.read_text(encoding="utf-8"))
        except Exception:
            data = {}

    # Prune entries older than 10 minutes
    data = {k: v for k, v in data.items() if isinstance(v, dict) and now - v.get("ts", 0) < 600}
    entry = data.get(session_key, {})
    if entry.get("sig") == summary_sig and entry.get("count", 0) >= max_repeats:
        data.pop(session_key, None)
        state_file.write_text(json.dumps(data) + "\n", encoding="utf-8")
        return True

    count = (entry.get("count", 0) + 1) if entry.get("sig") == summary_sig else 1
    data[session_key] = {"sig": summary_sig, "count": count, "ts": now}
    state_file.write_text(json.dumps(data) + "\n", encoding="utf-8")
    return False


def clear_loop_guard(repo_root: Path, session_key: str) -> None:
    state_file = repo_root / ".agents" / ".local" / "hook-loop.json"
    if not state_file.exists():
        return
    try:
        data = json.loads(state_file.read_text(encoding="utf-8"))
        if session_key in data:
            data.pop(session_key, None)
            state_file.write_text(json.dumps(data) + "\n", encoding="utf-8")
    except Exception:
        pass


def main() -> int:
    parser = argparse.ArgumentParser(description="Unified fast turn-end guardrail Stop hook dispatcher.")
    parser.add_argument("--harness", choices=["agy", "claude", "codex", "cursor"], required=True)
    args = parser.parse_args()

    raw_in = sys.stdin.read().strip() if not sys.stdin.isatty() else ""
    payload: Dict = {}
    if raw_in:
        try:
            payload = json.loads(raw_in)
        except Exception:
            payload = {}

    # Native harness loop / non-normal-stop guards
    if args.harness == "agy":
        term = payload.get("terminationReason", "NO_TOOL_CALL")
        if term not in ("", "NO_TOOL_CALL") or payload.get("continuationActive") is True:
            return emit_allow(args.harness)
    elif args.harness in ("claude", "codex"):
        if payload.get("stop_hook_active") is True:
            return emit_allow(args.harness)

    repo_root = resolve_repo_root(payload)
    guard_py = repo_root / ".agents" / "bin" / "guardrails.py"
    if not guard_py.exists():
        return emit_allow(args.harness)

    session_key = str(
        payload.get("conversationId")
        or payload.get("session_id")
        or payload.get("conversation_id")
        or f"{args.harness}-default"
    )

    proc = subprocess.run(
        ["/usr/bin/python3", str(guard_py), "--repo", str(repo_root), "--stage", "fast", "--json"],
        cwd=repo_root,
        capture_output=True,
        text=True,
        timeout=12,
    )

    try:
        report = json.loads(proc.stdout)
    except Exception:
        return emit_allow(args.harness)

    if report.get("ok", True):
        clear_loop_guard(repo_root, session_key)
        return emit_allow(args.harness)

    summary = report.get("summary", "Mechanical guardrail check failed.")
    sig = hashlib.sha256(summary.encode("utf-8")).hexdigest()[:12]
    if check_and_record_loop_guard(repo_root, session_key, sig, max_repeats=2):
        return emit_allow(args.harness)

    prompt = (
        "Mechanical guardrail check failed on modified files. Fix these violations before ending your turn:\n\n"
        f"{summary}"
    )
    return emit_block(args.harness, prompt)


if __name__ == "__main__":
    sys.exit(main())
