#!/usr/bin/env python3
"""Exercise the checkout's built CLI and daemon in a disposable agent-rig slot."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import uuid

ROOT = Path(__file__).resolve().parents[4]
CONTROL = ROOT / ".agents/bin/control-app.py"
CLI = "dist/src/operator/cli.js"
FEATURES = ("plan-workers", "core-smoke", "capacity", "pause-resume", "agy-toolchain", "graph-import")


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("feature", nargs="?", choices=("all", *FEATURES), default="all")
    selection = parser.parse_args().feature
    features = FEATURES if selection == "all" else (selection,)
    run = uuid.uuid4().hex[:10]
    steps = []
    observations = {}
    env = {"PATH": os.environ["PATH"], "PYTHONDONTWRITEBYTECODE": "1"}

    def control(*args):
        result = subprocess.run([CONTROL, "--worktree", *args], cwd=ROOT, env=env,
                                stdout=subprocess.PIPE, text=True)
        print(result.stdout, end="", flush=True)
        result.check_returncode()
        return json.loads(result.stdout)

    def prove(label, kind, *args):
        command = [kind, "--label", f"{run}-{label}", *args]
        report = control(*command)
        path = Path(report["evidence"])
        steps.append({"command": command, "evidence": path.name})
        return json.loads(path.read_text())

    doctor = control("doctor")
    info = control("info")
    state = Path(info["state_dir"])
    port = info["http_port"]
    url = f"http://127.0.0.1:{port}"
    require(not info["http_listening"] and not info["managed_processes"],
            "Slot already in use. Leave its processes alone.")
    require(not state.exists(), f"Inspect the existing slot before reuse: {state}")
    state.mkdir(parents=True, exist_ok=False)
    env.update(HOME=str(state), ORCH_HOME=str(state / "orch"))

    def cli(label, expected, *args, code=0):
        endpoint = [] if args[0] == "plan-workers" else ["--url", url]
        return prove(label, "cli", "--expect-exit", str(code), "--expect-contains", expected,
                     "--", "node", CLI, *endpoint, *args)["stdout_preview"]

    def http(label, route, expected, body=None, status=200):
        request = [] if body is None else ["--method", "PUT", "--body", json.dumps(body)]
        return prove(label, "http", "--path", route, "--expect-status", str(status),
                     "--expect-contains", expected, *request)["body_preview"]

    try:
        if "plan-workers" in features:
            plan = json.loads(cli("plan-split", '"recommendation": "split"', "plan-workers",
                                  "test/fixtures/benchmark/independent-migrations/draft.yaml"))
            require(plan["idealMinutes"] == {"grouped": 80, "split": 45}, "Unexpected migration estimates")
            require([[c["name"] for c in group] for group in plan["plans"]["split"]]
                    == [["sqlite"], ["object-store"]], "Unexpected split plan")
            cli("plan-reject", "unrecognized_keys", "plan-workers",
                "test/fixtures/equivalence/e2e/graph.yaml", code=2)

        if selection != "plan-workers":
            repo = state / "repo"
            subprocess.run(["git", "clone", "--quiet", "--local", "--no-hardlinks", ".", repo],
                           cwd=ROOT, env=env, check=True)
            (repo / "orchestrator.yaml").write_text(
                f"apiPort: {port}\napiBind: 127.0.0.1\nrunner:\n  mode: pull\n")
            launch = control("launch", "--wait-http", "/readyz", "--",
                             "node", "dist/src/main.js", "--repo", str(repo))
            record, = (state / "orch/runs").glob("*/daemon.json")
            daemon = json.loads(record.read_text())
            require((daemon["pid"], daemon["url"], daemon["repo"]) ==
                    (launch["launched_pid"], url, str(repo)), "Daemon identity mismatch")
            observations["daemon"] = daemon
            http("ready", "/readyz", '"ok":true')
            cli("empty-status", "graph not loaded", "status")
            cli("detected-check", '"value": "npm test"', "config")
            http("derived-tools", "/v1/config", "Bash(npm run:*)")

        if "capacity" in features:
            cli("capacity-set", '"ok": true', "config", "--capacity", "3")
            http("capacity-read", "/v1/config", '"capacity":{"value":3,"source":"argument"}')
            cli("capacity-clear", '"ok": true', "config", "--clear", "capacity")
            http("capacity-default", "/v1/config", '"capacity":{"value":2,"source":"default"}')

        if "pause-resume" in features:
            for action, paused in (("pause", "true"), ("resume", "false")):
                cli(action, f'"paused": {paused}', action)
                http(action + "-status", "/v1/status", f'"paused":{paused}')

        if "agy-toolchain" in features:
            agy_plan = json.loads(cli("agy-plan", '"recommendation": "split"', "plan-workers",
                                      "test/fixtures/benchmark/independent-migrations/draft.yaml"))
            require(agy_plan["idealMinutes"] == {"grouped": 80, "split": 45}, "Unexpected agy plan estimates")
            cli("agy-set-kind", '"ok": true', "config", "--runner-kind", "agy")
            http("agy-config-read", "/v1/config", '"runnerKind":{"value":"agy","source":"argument"}')
            http("agy-model-read", "/v1/config", '"model":{"value":"gemini-4-neon","source":"default","applied":true}')
            http("agy-status-read", "/v1/status", '"agy":{"verdict":"idle","claimable":0,"preparing":0,"working":0}')
            cli("agy-clear-kind", '"ok": true', "config", "--clear", "runnerKind")

        if "graph-import" in features:
            graph = {"nodes": [{"id": "UPSTREAM", "kind": "external", "done": False},
                               {"id": "LOCAL", "deps": ["UPSTREAM"]}]}
            imported = json.loads(http("graph-accept", "/v1/graph", '"accepted":true', graph))
            rev = imported["rev"]
            require(imported["active"] == rev, "Submitted graph never became active")
            http("graph-reject", "/v1/graph", '"code":"selfLoop"',
                 {"nodes": [{"id": "BAD", "deps": ["BAD"]}]}, status=400)
            status = http("graph-status", "/v1/status", f'"graphRev":"{rev}"')
            require('"unstarted":["LOCAL"]' in status, "Task should wait for UPSTREAM")
            saved = record.parent / "graph.yaml"
            observations["savedGraphSha256"] = hashlib.sha256(saved.read_bytes()).hexdigest()
            require(observations["savedGraphSha256"] == rev, "Stored graph changed")
    finally:
        env.pop("HOME")
        env.pop("ORCH_HOME")
        cleanup = control("cleanup")
        after = control("doctor")
        require(not after["http_listening"] and not after["managed_alive_pids"]
                and not state.exists(), "Incomplete teardown")

    evidence = Path(info["evidence_dir"])
    for step in steps:
        proof = json.loads((evidence / step["evidence"]).read_text())
        require(proof["ok"] and proof["slot"] == doctor["slot"], "Invalid evidence after cleanup")
    manifest = evidence / f"{run}-sweep.json"
    summary = {"ok": True, "features": features, "doctor": doctor, "steps": steps,
               "observations": observations, "cleanup": cleanup, "afterCleanup": after}
    manifest.write_text(json.dumps(summary, indent=2) + "\n")
    print(f"Verified {len(steps)} artifacts after cleanup. Sweep record at {manifest}")


if __name__ == "__main__":
    main()
