"""Allowlisted accounting for a disposable Codex fixture rollout. Never emit messages or tool arguments."""
import json


def trace(file):
    turns, calls, notifications, activities, deliveries, responses = [], [], [], [], [], {}
    thread = None
    for line in file.read_text().splitlines():
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            continue  # host may be appending the final row
        p = row.get("payload", {})
        kind, event, time = row["type"], p.get("type"), row["timestamp"]
        if kind == "session_meta":
            thread = p["id"]
        elif kind == "event_msg" and event in ("task_started", "task_complete"):
            turns.append({"time": time, "event": event, "turn": p.get("turn_id"),
                          "trigger": (p.get("turn_attribution") or {}).get("turn_trigger")})
        elif kind == "response_item" and event in ("function_call", "custom_tool_call"):
            calls.append({"time": time, "name": p["name"]})
        elif kind == "inter_agent_communication_metadata":
            notifications.append({"time": time, "triggerTurn": p.get("trigger_turn")})
        elif kind == "event_msg" and event == "item_completed":
            item = p.get("item", {})
            if item.get("type") == "SubAgentActivity":
                activities.append({"time": time, "kind": item.get("kind"), "child": item.get("agent_thread_id")})
            elif item.get("type") == "McpToolCall" and item.get("tool") == "codex_ready_batch":
                content = (item.get("result") or {}).get("content") or []
                body = json.loads(content[0]["text"]) if content else {}
                deliveries.append({"time": time, "status": body.get("status"), "size": len(body.get("batch", []))})
        elif kind == "token_usage_record":
            responses[p["response_id"]] = (time, p["usage"])
    counts = {k:sum(u[k] for _, u in responses.values()) for k in ("input_tokens","cached_input_tokens","output_tokens")}
    counts["other_input_tokens"] = counts["input_tokens"] - counts["cached_input_tokens"]
    return {"thread": thread, "turns": turns, "calls": calls, "notifications": notifications, "activities": activities,
            "batches": deliveries, "responses": len(responses), "responseTimes": [time for time, _ in responses.values()], "tokens": counts}
