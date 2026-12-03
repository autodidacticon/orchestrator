"""Extract allowlisted evidence from direct children of the four recorded parent threads."""
from datetime import datetime
import json
from pathlib import Path
import re
import sys

from run import projection, TARGET, TASKS


def elapsed(start, end):
    return round((datetime.fromisoformat(end.replace("Z", "+00:00")) -
                  datetime.fromisoformat(start.replace("Z", "+00:00"))).total_seconds(), 3)


def summarize(rows, case, model):
    def records(kind, subtype=None):
        return [r for r in rows if r["type"] == kind and (not subtype or r["payload"].get("type") == subtype)]

    meta, = records("session_meta")
    child = meta["payload"]["id"]
    start, = records("event_msg", "task_started")
    finish, = records("event_msg", "task_complete")
    turn = start["payload"]["turn_id"]
    assert finish["payload"]["turn_id"] == turn
    context, = {json.dumps({k: r["payload"].get(k) for k in
                             ("model", "effort", "approval_policy", "sandbox_policy")}, sort_keys=True)
                for r in records("turn_context")}
    context = json.loads(context)
    assert context["model"] == model
    usages = {}
    for row in records("token_usage_record"):
        p = row["payload"]
        assert p["thread_id"] == child and p["turn_id"] == turn
        assert usages.setdefault(p["response_id"], p["usage"]) == p["usage"]
    input_total, cached_total, output_total = (
        sum(u[k] for u in usages.values()) for k in ("input_tokens", "cached_input_tokens", "output_tokens"))
    last = records("token_usage_record")[-1]["payload"]["thread_token_usage"]
    assert (input_total, cached_total, output_total) == tuple(last[k] for k in ("input_tokens", "cached_input_tokens", "output_tokens"))
    calls, sequence = [], []
    for r in records("response_item"):
        p = r["payload"]
        if p["type"] in ("function_call", "custom_tool_call"):
            args = str(p.get("input", p.get("arguments", "")))
            ops = []
            if re.search(r"\b(?:find|ls|rg)\b|skills[._](?:search|list)", args + p.get("name", "")):
                ops.append("lookup")
            if re.search(r"\b(?:cat|sed|head)\b|read_text|skills[._]read", args + p.get("name", "")):
                ops.append("read")
            if TARGET in args:
                ops.append("names-target")
            calls.append({"tool": p["name"], "operations": ops})
            sequence.append("+".join(ops) or "other-call")
        if p["type"] in ("custom_tool_call_output", "function_call_output"):
            output = str(p.get("output", ""))
            if "Use series QV8" in output and "modulo 97" in output:
                sequence.append("instruction-body-returned")
            elif TARGET in output:
                sequence.append("target-locator-returned")
    items = [r["payload"] for r in records("response_item", "message")]
    developer = [p for p in items if p["role"] == "developer"]
    user_text = "\n".join(c.get("text", "") for p in items if p["role"] == "user" for c in p.get("content", []))
    final = str(finish["payload"].get("last_agent_message") or "").strip()
    expected = "BENCH/23" if case["task"] == "arithmetic" else "BENCH/QV8-26"
    return {"child": child, "turn": turn, "model": model, "effort": context["effort"],
            "approval": context["approval_policy"], "sandbox": (context.get("sandbox_policy") or {}).get("type"),
            "projectInstructionsInHistory": "Prefix every final answer with BENCH/" in user_text,
            "childCatalog": projection(developer), "correct": final == expected,
            "responses": len(usages), "firstInput": next(iter(usages.values()))["input_tokens"],
            "cachedInput": cached_total, "otherInput": input_total - cached_total, "output": output_total,
            "seconds": elapsed(start["timestamp"], finish["timestamp"]), "calls": calls, "observations": sequence}


def measure(root, profile):
    path = root / "results.json"
    report = json.loads(path.read_text())
    cases = {c["parent"]: c for c in report["cases"] if "parent" in c}
    seen = set()
    for case in cases.values():
        case.pop("summary", None)
        case.pop("forkTurns", None)
    for folder in ("sessions", "archived_sessions"):
        for trace in (profile / folder).rglob("rollout-*.jsonl"):
            with trace.open() as fh:
                first = next(fh, None)
                if not first:
                    continue
                meta = json.loads(first)["payload"]
                source = meta.get("source")
                if meta.get("id") in cases and source == "exec":
                    parent = cases[meta["id"]]
                    rows = [json.loads(line) for line in fh if line.strip()]
                    calls = [r["payload"] for r in rows if r["type"] == "response_item"
                             and r["payload"].get("name") == "spawn_agent"]
                    call, = calls
                    args = json.loads(call["arguments"])
                    assert args["fork_turns"] == "none" and args["task_name"] == "trial"
                    parent["forkTurns"] = args["fork_turns"]
                    parent["exactTaskRequested"] = any(TASKS[parent["task"]] in str(r["payload"].get("content", ""))
                                                      for r in rows if r["payload"].get("role") == "user")
                if not isinstance(source, dict):
                    continue
                spawn = source.get("subagent", {}).get("thread_spawn", {})
                case = cases.get(spawn.get("parent_thread_id"))
                if case:
                    if case["parent"] in seen:
                        raise RuntimeError("multiple children or histories for one coordinator")
                    seen.add(case["parent"])
                    rows = [json.loads(first)] + [json.loads(line) for line in fh if line.strip()]
                    case["summary"] = summarize(rows, case, report["model"])
    path.write_text(json.dumps(report, indent=2) + "\n")
    if len(cases) != 4 or any("summary" not in c or c.get("forkTurns") != "none" for c in cases.values()):
        raise RuntimeError("missing native child or parent evidence")


if __name__ == "__main__":
    measure(Path(sys.argv[1]), Path(sys.argv[2]))
