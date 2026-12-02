"""Run with python3 on a machine with OpenCode 1.18.30 and a POSIX terminal."""
import contextlib
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import shutil
import signal
import socket
import sqlite3
import struct
import subprocess
import tempfile
import termios
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

binary = shutil.which("opencode")
assert binary and subprocess.check_output([binary, "--version"], text=True).strip() == "1.18.30"
report_text = json.dumps({"kind": "submit", "summary": "fixture-complete", "tests": ["verified sentinel"], "acceptance": [{"criterion": "sentinel exists", "evidence": "cwd recorded"}]})
fixture = Path(__file__).resolve().parent
host = fixture.parents[3] / "hosts/opencode"


def run(root):
    project = root / "project"
    project.mkdir()
    def git(*args):
        subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@invalid",
                        "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", *args],
                       cwd=project, check=True, capture_output=True)
    git("init", "-b", "fixture-base")
    git("commit", "--allow-empty", "-m", "base")
    git("config", "user.name", "Fixture")
    git("config", "user.email", "fixture@invalid")
    (project / "orchestrator.yaml").write_text(json.dumps({
        "integrationBranch": "fixture-base", "checkCommand": "true", "tickIntervalMs": 200, "capacity": 2,
        "runner": {"kind": "opencode", "confirmProfile": False,
                   "opencode": {"model": "fixture/worker", "effort": "high", "commit": "daemon", "permission": "allow"}}}))
    (project / "graph.yaml").write_text(json.dumps({"nodes": [
        {"id": task, "deps": deps, "description": "Record native-cwd-" + task, "acceptanceCriteria": ["sentinel exists"]}
        for task, deps in [("A", []), ("B", []), ("C", ["A", "B"])] ]}))
    git("add", ".")
    git("commit", "-m", "fixture-config")
    state = {"start": None, "selections": [], "calls": [], "claims": [], "bindings": [], "reports": [], "usage": [], "errors": []}

    class Mock(BaseHTTPRequestHandler):
        def log_message(self, *args): pass

        def reply(self, value):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(value).encode())

        def do_GET(self):
            if self.path == "/start" and state["start"]:
                parent = state["start"]
                state["start"] = None
                self.reply({"sessionID": parent})
            else:
                self.send_response(204)
                self.end_headers()

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path.startswith("/proof/"):
                state[self.path.split("/")[-1]].append(body)
                self.reply({})
                return
            assert self.path == "/v1/chat/completions"
            state["calls"].append({"model": body["model"], "effort": body.get("reasoning_effort")})
            use_tool = not any(m["role"] == "tool" for m in body["messages"])
            delta = {"role": "assistant"}
            if use_tool:
                task, = [t for t in "ABC" if "Record native-cwd-" + t in str(body["messages"])]
                command = "pwd > native-cwd-" + task
                delta["tool_calls"] = [{"index": 0, "id": "fixture_call", "type": "function", "function": {
                    "name": "bash", "arguments": json.dumps({"description": "Record worker cwd", "command": command})}}]
            else:
                delta["content"] = report_text
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for chunk_delta, finish in [(delta, None), ({}, "tool_calls" if use_tool else "stop")]:
                chunk = {"id": "fixture-response", "object": "chat.completion.chunk", "created": 1, "model": body["model"],
                         "choices": [{"index": 0, "delta": chunk_delta, "finish_reason": finish}],
                         "usage": {"prompt_tokens": 11, "completion_tokens": 3, "total_tokens": 14}}
                self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
            self.wfile.write(b"data: [DONE]\n\n")

    mock = ThreadingHTTPServer(("127.0.0.1", 0), Mock)
    threading.Thread(target=mock.serve_forever, daemon=True).start()
    endpoint = "http://127.0.0.1:" + str(mock.server_port)
    models = {m: {"name": m, "reasoning": True, "limit": {"context": 64000, "output": 2048},
                  "variants": {"high": {"reasoningEffort": "high"}}} for m in ["root", "worker"]}
    config = {"enabled_providers": ["fixture"], "provider": {"fixture": {"npm": "@ai-sdk/openai-compatible",
              "models": models, "options": {"apiKey": "fixture-only", "baseURL": endpoint + "/v1"}}},
              "model": "fixture/root", "small_model": "fixture/root", "autoupdate": False, "snapshot": False, "share": "disabled"}
    (project / "opencode.json").write_text(json.dumps(config | {"plugin": [(fixture / "plugin.mjs").as_uri()]}))
    conf = root / "config/opencode"
    (conf / "node_modules").mkdir(parents=True)
    (conf / "package-lock.json").write_text(json.dumps({"lockfileVersion": 3, "packages": {
        "": {"dependencies": {"@opencode-ai/plugin": "1.18.30"}}}}))
    (conf / "opencode.json").write_text(json.dumps(config))
    env = {"PATH": os.environ["PATH"], "HOME": str(root), "XDG_DATA_HOME": str(root / "data"),
           "XDG_CACHE_HOME": str(root / "cache"), "XDG_CONFIG_HOME": str(root / "config"),
           "XDG_STATE_HOME": str(root / "state"), "OPENCODE_TEST_HOME": str(root),
           "OPENCODE_DISABLE_AUTOUPDATE": "1", "OPENCODE_DISABLE_MODELS_FETCH": "1",
           "OPENCODE_DISABLE_LSP_DOWNLOAD": "1", "OPENCODE_DISABLE_SHARE": "1", "ORCH_HOME": str(root/"orch-home"), "FIXTURE_URL": endpoint}
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        url = "http://127.0.0.1:" + str(sock.getsockname()[1])
    def request(path, body=None):
        req = urllib.request.Request(url + path, data=None if body is None else json.dumps(body).encode(),
                                     headers={"content-type": "application/json", "x-opencode-directory": str(project)})
        with urllib.request.urlopen(req, timeout=3) as r: return json.load(r)
    def wait(fn):
        for _ in range(220):
            if state["errors"]: raise RuntimeError(state["errors"])
            try:
                value = fn()
                if value: return value
            except (OSError, urllib.error.URLError): pass
            time.sleep(.1)
        raise RuntimeError("fixture timeout " + repr(state))
    def screen(fd, seconds):
        until = time.monotonic() + seconds
        out = bytearray()
        while time.monotonic() < until:
            if select.select([fd], [], [], .04)[0]: out.extend(os.read(fd, 32768))
        return out
    with contextlib.ExitStack() as cleanup:
        cleanup.callback(mock.server_close)
        cleanup.callback(mock.shutdown)
        def stop_daemon():
            if list((root / "orch-home").rglob("daemon.pid")):
                subprocess.run(["node", str(host / "bin/orchestrator.mjs"), "ctl", "stop", "--repo", str(project)],
                               cwd=project, env=env, timeout=20, capture_output=True)
        cleanup.callback(stop_daemon)
        def spawn(args, **kwargs):
            proc = subprocess.Popen([binary, *args], cwd=project, env=env | {"TERM": "xterm-256color"},
                                    start_new_session=True, **kwargs)
            def stop():
                if proc.poll() is None:
                    os.killpg(proc.pid, signal.SIGTERM)
                    try: proc.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        os.killpg(proc.pid, signal.SIGKILL)
                        proc.wait()
            cleanup.callback(stop)
        log = cleanup.enter_context((root / "server.log").open("w"))
        spawn(["serve", "--hostname", "127.0.0.1", "--port", url.split(":")[-1], "--print-logs"], stdout=log, stderr=log)
        wait(lambda: request("/global/health"))
        parent = request("/session", {"title": "Already open parent"})["id"]
        master, slave = pty.openpty()
        cleanup.callback(os.close, master)
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 46, 154, 0, 0))
        spawn(["attach", url, "--dir", str(project), "--session", parent], stdin=slave, stdout=slave, stderr=slave)
        os.close(slave)
        assert b"Already open parent" in screen(master, 4)
        state["start"] = parent
        wait(lambda: len(state["reports"]) == 3)
        assert all(r["kind"] == "submit" for r in state["reports"]), state["reports"]
        screen(master, .5)
        os.write(master, b"\x18")
        time.sleep(.1)
        os.write(master, b"\x1b[B")
        assert b"fixture-complete" in screen(master, 2), "stock child navigation"
        assert sorted(c["task"] for c in state["claims"][:2]) == ["A", "B"]
        assert state["claims"][2]["task"] == "C"
        assert len({c["tree"] for c in state["claims"]}) == 3
        for claim in state["claims"]:
            sentinel = project / ("native-cwd-" + claim["task"])
            wait(sentinel.exists)
            assert Path(sentinel.read_text().strip()).resolve() == Path(claim["tree"]).resolve()
        children = request("/session/" + parent + "/children")
        bindings = {r["launch"]: r["child"] for r in state["bindings"]}
        assert len(bindings) == len(children) == 3
        assert set(bindings.values()) == {c["id"] for c in children if c["parentID"] == parent}
        assert not request("/session/" + parent + "/message")
        assert state["calls"] == [{"model": "worker", "effort": "high"}] * 6, state["calls"]
        assert len(state["usage"]) == 3
        assert all(r["tokens"]["input"] == 22 and r["child"] == bindings[r["launch"]] for r in state["usage"])
        assert state["selections"] == [{"destination": "this-session", "graph": "imported"}]
        dbfile, = (root / "orch-home/runs").glob("*/store.sqlite")
        with sqlite3.connect("file:" + str(dbfile) + "?mode=ro", uri=True) as db:
            launches = [json.loads(row[0]) for row in db.execute("select doc from launches order by created_at")]
            results = {t:json.loads(d)["publishedSha"] for t,d in db.execute(
                "select task_id,doc from verifier_jobs where status='published'")}
        assert sorted(results) == ["A", "B", "C"]
        state["results"] = [{"task": l["taskId"], "graph": l["graphRev"], "base": l["baseSha"],
                             "commit": results[l["taskId"]]} for l in launches]
        print(json.dumps({"host": "OpenCode 1.18.30", "destination": "this-session", "parent": parent,
                          "childNavigation": "stock TUI rendered child response", **state}, indent=2))

if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="orch-opencode-tui-") as scratch:
        run(Path(scratch).resolve())
