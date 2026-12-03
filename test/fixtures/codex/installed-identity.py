"""Check identity delivery through the installed Codex plugin without a model turn.

Build the checkout first. Optionally pass the Desktop-bundled codex binary.
Only the disposable plugin copy records the thread identity present on MCP stdin.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sqlite3
import sys
import time
import tempfile
from uuid import uuid4
from rollout_summary import trace

checkout = Path(__file__).resolve().parents[3]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("codex", nargs="?", default="codex")
modes = parser.add_mutually_exclusive_group()
modes.add_argument("--live", action="store_true", help="start one authenticated parent model turn")
modes.add_argument("--timeout", action="store_true", help="measure one empty receive in an authenticated turn")
modes.add_argument("--prepare-desktop", action="store_true", help="leave a private fixture for a visually observed Desktop run")
args = parser.parse_args()
codex = args.codex


def run(root):
    root = root.resolve()
    home = root / "home"
    home.mkdir()
    (home / ".codex").mkdir()
    work = root / "repo"
    work.mkdir()
    env = {"PATH": os.environ["PATH"], "HOME": str(home), "CODEX_HOME": str(home / ".codex"),
           "ORCH_HOME": str(home / "orchestrator"), "ORCH_REPO": str(work),
           "GIT_AUTHOR_NAME": "Fixture", "GIT_AUTHOR_EMAIL": "fixture@invalid",
           "GIT_COMMITTER_NAME": "Fixture", "GIT_COMMITTER_EMAIL": "fixture@invalid"}
    subprocess.run(["git", "init", "-q", str(work)], env=env, check=True)
    subprocess.run(["git", "config", "user.name", "Fixture"], cwd=work, env=env, check=True)
    subprocess.run(["git", "config", "user.email", "fixture@invalid"], cwd=work, env=env, check=True)
    subprocess.run(["git", "checkout", "-qb", "fixture-base"], cwd=work, env=env, check=True)
    model = "gpt-6.2-sol"
    (work / "orchestrator.yaml").write_text(json.dumps({"integrationBranch": "fixture-base",
        "checkCommand": "git diff --check", "tickIntervalMs": 100, "capacity": 2,
        "runner": {"kind": "codex", "confirmProfile": False, "codex": {
            "model": model, "effort": "low", "commit": "daemon"}}}))
    (work / "graph.yaml").write_text(json.dumps({"nodes": [{"id": task, "deps": ["A", "B"] if task == "C" else [],
        "description": "Create " + task + ".txt containing the task ID", "acceptanceCriteria": ["Task file exists"]}
        for task in "ABC"]}))
    subprocess.run(["git", "add", "."], cwd=work, env=env, check=True)
    subprocess.run(["git", "commit", "-qm", "Fixture graph"], cwd=work, env=env, check=True)
    if args.live or args.timeout:
        # Sign in explicitly to the disposable profile. Never read the account's normal auth files.
        subprocess.run([codex, "login", "--device-auth"], env=env, cwd=work, check=True, stdout=sys.stderr)
    market = root / "market"
    shutil.copytree(checkout / ".agents/plugins", market / ".agents/plugins")
    plugin = market / "hosts/codex"
    shutil.copytree(checkout / "hosts/codex", plugin)
    for install_args in [["marketplace", "add", str(market)], ["add", "orchestrator-codex@orchestrator"]]:
        subprocess.run([codex, "plugin", *install_args], env=env, cwd=work, check=True, stdout=subprocess.DEVNULL)
    if args.live or args.timeout or args.prepare_desktop:
        # The operator authorized these three actions for this temporary graph only.
        # Keep human decision/review tools outside the approved set.
        with (home / ".codex/config.toml").open("a") as config:
            for tool_name in ("codex_ready_batch", "codex_bootstrap", "launch_report"):
                config.write(f'\n[plugins."orchestrator-codex@orchestrator".mcp_servers.orchestrator_operator.tools.{tool_name}]\napproval_mode = "approve"\n')
    installed, = (home / ".codex/plugins/cache").glob("*/orchestrator-codex/*")
    package = installed / "node_modules/@autodidacticon/orchestrator"
    package.parent.mkdir(parents=True, exist_ok=True)
    if args.prepare_desktop:
        # This handoff may outlive the launch worktree.
        package.mkdir()
        shutil.copy2(checkout / "package.json", package / "package.json")
        for directory in ("dist", "src", "hosts", "node_modules"):
            shutil.copytree(checkout / directory, package / directory, symlinks=True)
    else:
        package.symlink_to(checkout, target_is_directory=True)
    record = root / "calls.jsonl"
    # Transparent stdio relay. Preserve every byte sent to the real launcher. Log only
    # tool name, thread identity and the names of other metadata fields.
    tap = installed / "bin/tap.mjs"
    tap.write_text("""
import {spawn} from 'node:child_process';
import {appendFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
const child = spawn(process.execPath, ['./bin/orchestrator.mjs', 'mcp'], {stdio:['pipe','inherit','inherit']});
process.stdin.pipe(child.stdin);
createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if(m.method !== 'tools/call') return;
  const meta = m.params._meta ?? {};
  const ids = {threadId: meta.threadId ?? null};
  appendFileSync(RECORD, JSON.stringify({tool:m.params.name, env:process.env.CODEX_THREAD_ID ?? null, metaKeys:Object.keys(meta), ids})+'\\n');
});
child.on('exit', code => process.exit(code ?? 1));
""".replace("RECORD", json.dumps(str(record))))
    mcp = installed / ".mcp.json"
    config = json.loads(mcp.read_text())
    config["mcpServers"]["orchestrator_operator"]["args"] = ["./bin/tap.mjs"]
    mcp.write_text(json.dumps(config))
    if args.prepare_desktop:
        shutil.copy2(checkout / "test/fixtures/destinations/README.md", root / "ACCEPTANCE.md")
        print(json.dumps({"repository":str(work), "CODEX_HOME":env["CODEX_HOME"], "ORCH_HOME":env["ORCH_HOME"],
                          "installedPlugin":str(installed), "runtimeWorkspaceRoot":str(root)}, indent=2))
        return
    child = subprocess.Popen([codex, "app-server"], cwd=work, env=env, stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    seq = 0

    def call(method, **params):
        nonlocal seq
        seq += 1
        child.stdin.write(json.dumps({"id": seq, "method": method, "params": params}) + "\n")
        child.stdin.flush()
        for line in child.stdout:
            result = json.loads(line)
            if result.get("id") == seq:
                if "error" in result:
                    raise RuntimeError(result["error"])
                return result["result"]
        raise RuntimeError("host closed")

    try:
        call("initialize", clientInfo={"name": "orch_probe", "version": "1"},
             capabilities={"experimentalApi": True})
        def start():
            thread = call("thread/start", cwd=str(work), model=model, sandbox="workspace-write",
                approvalPolicy="never", runtimeWorkspaceRoots=[str(root)], config={"model_reasoning_effort": "low"})["thread"]["id"]
            servers = call("mcpServerStatus/list", threadId=thread)["data"]
            server, = [s for s in servers if "codex_bootstrap" in s["tools"]]
            assert server["pluginId"] == "orchestrator-codex@orchestrator"
            return thread, server["name"]

        def tool(session, name, **params):
            thread, server = session
            r = call("mcpServer/tool/call", threadId=thread, server=server, tool=name,
                     arguments={"repo": str(work), **params})
            return json.loads(r["content"][0]["text"])

        parent = start()
        selected = tool(parent, "run", destination="this-session", threadId=parent[0], path="graph.yaml")
        assert selected.get("destination", {}).get("value") == "this-session", selected.get("error")
        proof = {"host": subprocess.check_output([codex, "--version"], env=env, text=True).strip(),
                 "plugin": "orchestrator-codex@orchestrator", "parent": parent[0], "graph": selected["graph"]}
        if args.live or args.timeout:
            prompt = f"""Work the disposable A+B then C graph in {work}. You are its already-attached native
coordinator. Get the first codex_ready_batch with capacity 2 and waitMs 20000. Spawn once per offer using the
exact task_name, model, reasoning_effort and fork_turns none. Give each child only its launchId, bootstrap
and repository and these instructions: Call codex_bootstrap first and use its inline nativeBrief. Write the task file in
the returned worktree and call launch_report without a token, seq 1 kind submit, with
criterion 1 evidence. Daemon commits. Finish immediately on success. Never message the parent.
After spawning A and B, call codex_ready_batch once with waitMs 85000. Spawn C, then end your turn.
Do not poll, claim, bind, perform status checks, wait for C or react to routine child progress/completion.
On an empty timeout or any error, finish and identify the reason; no retries. All of these are disposable native children."""
            if args.timeout:
                # Reserve both first-wave entries before the measured turn; no fixture child can publish C.
                primed = tool(parent, "codex_ready_batch", capacity=2, waitMs=10000)
                assert len(primed.get("batch", [])) == 2
                prompt = f"""In {work} receive from the installed codex_ready_batch tool once with capacity 2 and
waitMs 2000. The two ready entries are already reserved by the fixture. End this turn when the receive returns empty.
Do not poll, spawn, inspect status or start another receive."""
            turn = call("turn/start", threadId=parent[0], input=[{"type": "text", "text": prompt}])
            proof["turn"] = turn["turn"]["id"]
            dbfile, = (home / "orchestrator/runs").glob("*/store.sqlite")
            db = sqlite3.connect("file:" + str(dbfile) + "?mode=ro", uri=True)
            deadline = time.monotonic() + 240
            while time.monotonic() < deadline:
                rollouts = list((home / '.codex/sessions').rglob('*' + parent[0] + '.jsonl'))
                if rollouts and any(t['event'] == 'task_complete' for t in trace(rollouts[0])['turns']):
                    time.sleep(30)
                    break
                time.sleep(1)
            proof["jobs"] = [dict(task=t, status=s, result=json.loads(d).get("publishedSha"))
                             for t,s,d in db.execute("select task_id,status,doc from verifier_jobs")]
            proof["workers"] = []
            for row, in db.execute("select doc from launches order by created_at"):
                d = json.loads(row)
                proof["workers"].append({k:d.get(k) for k in ("taskId","launchId","worktree","graphRev","baseSha",
                                         "endReason","tokens","usageUnavailableReason") } |
                                        {"native":d.get("worker",{}).get("native")})
            db.close()
            proof["traces"] = [trace(f) for f in sorted((home / ".codex/sessions").rglob("*.jsonl"))]
        else:
            leaf = start()
            probe = tool(leaf, "codex_bootstrap", launchId=str(uuid4()), bootstrap=str(uuid4()))
            assert probe["status"] == 403, probe
            received = tool(parent, "codex_ready_batch", capacity=2, waitMs=10000)
            assert len(received.get("batch", [])) == 2, received.get("error")
            proof["unboundThread"] = leaf[0]
            proof["unrelatedBootstrapStatus"] = probe["status"]
            proof["batchSize"] = len(received["batch"])
        proof["requests"] = [json.loads(line) for line in record.read_text().splitlines()]
        print(json.dumps(proof, indent=2))
        if args.live:
            assert sorted(j["task"] for j in proof["jobs"] if j["status"] == "published") == list("ABC")
            root_trace, = [t for t in proof["traces"] if t["thread"] == parent[0]]
            assert [b["size"] for b in root_trace["batches"]] == [2, 1]
            assert sum(c["name"] == "spawn_agent" for c in root_trace["calls"]) == 3
            assert len([t for t in root_trace["turns"] if t["event"] == "task_started"]) == 1
        if args.timeout:
            root_trace, = proof["traces"]
            delivery, = root_trace["batches"]
            assert delivery["status"] == 200 and delivery["size"] == 0
            assert [turn["event"] for turn in root_trace["turns"]] == ["task_started", "task_complete"]
            assert not any(call["time"] >= delivery["time"] for call in root_trace["calls"])
            assert not any(call["name"] == "spawn_agent" for call in root_trace["calls"])
            remaining = [time for time in root_trace["responseTimes"] if time >= delivery["time"]]
            assert len(remaining) <= 1
            assert all(time <= root_trace["turns"][-1]["time"] for time in remaining)
    finally:
        if list((home / "orchestrator/runs").glob("*/daemon.pid")):
            subprocess.run(["node", str(checkout / "hosts/codex/bin/orchestrator.mjs"), "ctl", "stop", "--repo", str(work)],
                           cwd=work, env=env, capture_output=True, timeout=20)
        child.terminate()
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


if __name__ == "__main__":
    signal.signal(signal.SIGALRM, lambda *_: sys.exit("probe timed out"))
    signal.alarm(900 if args.live or args.timeout else 90)
    if args.prepare_desktop:
        run(Path(tempfile.mkdtemp(prefix="orch-desktop-gate-")))
    else:
        with tempfile.TemporaryDirectory(prefix="orch-codex-identity-") as scratch:
            run(Path(scratch))
