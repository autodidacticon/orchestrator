#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Dict, List, Optional, Tuple


def find_repo_root(start: Path) -> Path:
    cur = start.resolve()
    for candidate in [cur] + list(cur.parents):
        if (candidate / ".git").exists() or (candidate / ".agents").exists():
            return candidate
    return cur


def derive_context(repo_root: Path, use_worktree_isolation: bool, http_port_override: int, cdp_port_override: int) -> Dict:
    dot_git = repo_root / ".git"
    is_worktree = dot_git.is_file()
    digest = hashlib.sha256(str(repo_root).encode("utf-8")).hexdigest()[:8]
    num = int(digest, 16)

    if use_worktree_isolation or is_worktree:
        default_cdp = 9300 + (num % 600)
        default_http = 4100 + ((num >> 8) % 800)
        slot = digest
    else:
        default_cdp = 9222
        default_http = 3000
        slot = "main"

    cdp_port = cdp_port_override or default_cdp
    http_port = http_port_override or default_http
    state_dir = repo_root / ".agents" / ".local" / "worktree-state" / slot
    evidence_dir = repo_root / ".agents" / "evidence"

    return {
        "repo_root": str(repo_root),
        "is_worktree": is_worktree,
        "worktree_id": digest,
        "slot": slot,
        "cdp_port": cdp_port,
        "http_port": http_port,
        "state_dir": str(state_dir),
        "evidence_dir": str(evidence_dir),
    }


def enforce_worktree_flag(ctx: Dict, worktree_flag: bool, explicit_override: bool) -> None:
    if ctx["is_worktree"] and not worktree_flag and not explicit_override:
        print(
            "REFUSED: Current directory is an isolated git worktree (.git is a file), "
            "but '--worktree' (or an explicit port override) was omitted.\n"
            "Pass '--worktree' so ports and state directories stay isolated from your main workspace session.",
            file=sys.stderr,
        )
        sys.exit(2)


def is_port_open(port: int, host: str = "127.0.0.1") -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.25)
        return sock.connect_ex((host, port)) == 0


def pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def load_pids(state_dir: Path) -> List[Dict]:
    pfile = state_dir / "pids.json"
    if not pfile.exists():
        return []
    try:
        return json.loads(pfile.read_text(encoding="utf-8"))
    except Exception:
        return []


def save_pids(state_dir: Path, entries: List[Dict]) -> None:
    state_dir.mkdir(parents=True, exist_ok=True)
    (state_dir / "pids.json").write_text(json.dumps(entries, indent=2) + "\n", encoding="utf-8")


def write_evidence(evidence_dir: Path, label: str, payload: Dict) -> Path:
    evidence_dir.mkdir(parents=True, exist_ok=True)
    safe_label = "".join(c if (c.isalnum() or c in "-_") else "-" for c in label).strip("-") or "proof"
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    out_path = evidence_dir / f"{stamp}-{safe_label}.json"
    payload["recorded_at"] = stamp
    out_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return out_path


def cmd_info(args: argparse.Namespace, ctx: Dict) -> int:
    state_dir = Path(ctx["state_dir"])
    managed = [e for e in load_pids(state_dir) if pid_alive(e["pid"])]
    out = {
        **ctx,
        "http_listening": is_port_open(ctx["http_port"]),
        "cdp_listening": is_port_open(ctx["cdp_port"]),
        "managed_processes": managed,
    }
    print(json.dumps(out, indent=2))
    return 0


def cmd_doctor(args: argparse.Namespace, ctx: Dict) -> int:
    state_dir = Path(ctx["state_dir"])
    evidence_dir = Path(ctx["evidence_dir"])
    managed = load_pids(state_dir)
    alive = [e for e in managed if pid_alive(e["pid"])]
    stale = [e for e in managed if not pid_alive(e["pid"])]
    if stale:
        save_pids(state_dir, alive)

    evidence_count = len(list(evidence_dir.glob("*.json"))) if evidence_dir.is_dir() else 0
    report = {
        "ok": True,
        "context": "worktree" if ctx["is_worktree"] else "main",
        "slot": ctx["slot"],
        "http_port": ctx["http_port"],
        "http_listening": is_port_open(ctx["http_port"]),
        "cdp_port": ctx["cdp_port"],
        "cdp_listening": is_port_open(ctx["cdp_port"]),
        "managed_alive_pids": [e["pid"] for e in alive],
        "evidence_artifacts": evidence_count,
    }
    if not args.quiet:
        print(json.dumps(report, indent=2))
    return 0


def cmd_launch(args: argparse.Namespace, ctx: Dict) -> int:
    enforce_worktree_flag(ctx, args.worktree, bool(args.http_port or args.cdp_port))
    cmd_tokens = list(args.command)
    if cmd_tokens and cmd_tokens[0] == "--":
        cmd_tokens = cmd_tokens[1:]
    if not cmd_tokens:
        print("Error: launch requires a command after '--'.", file=sys.stderr)
        return 1

    state_dir = Path(ctx["state_dir"])
    state_dir.mkdir(parents=True, exist_ok=True)

    formatted = [
        tok.replace("{HTTP_PORT}", str(ctx["http_port"]))
        .replace("{CDP_PORT}", str(ctx["cdp_port"]))
        .replace("{STATE_DIR}", str(state_dir))
        for tok in cmd_tokens
    ]

    env = os.environ.copy()
    env["PORT"] = str(ctx["http_port"])
    env["HTTP_PORT"] = str(ctx["http_port"])
    env["CDP_PORT"] = str(ctx["cdp_port"])
    env["AGENT_STATE_DIR"] = str(state_dir)

    log_path = state_dir / "service.log"
    log_fp = open(log_path, "a", encoding="utf-8")
    proc = subprocess.Popen(
        formatted,
        cwd=ctx["repo_root"],
        env=env,
        stdout=log_fp,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )

    entries = [e for e in load_pids(state_dir) if pid_alive(e["pid"])]
    entries.append({"pid": proc.pid, "pgid": proc.pid, "cmd": formatted, "started_at": time.time(), "log": str(log_path)})
    save_pids(state_dir, entries)

    if args.wait_http:
        url = f"http://127.0.0.1:{ctx['http_port']}{args.wait_http if args.wait_http.startswith('/') else '/' + args.wait_http}"
        deadline = time.time() + args.timeout
        ready = False
        while time.time() < deadline:
            if proc.poll() is not None:
                break
            try:
                with urllib.request.urlopen(url, timeout=1.0) as resp:
                    if 200 <= resp.status < 500:
                        ready = True
                        break
            except Exception:
                time.sleep(0.2)
        if not ready:
            tail = log_path.read_text(encoding="utf-8")[-1500:] if log_path.exists() else ""
            print(f"Error: launched process (pid={proc.pid}) did not become ready at {url}.\nLog tail:\n{tail}", file=sys.stderr)
            return 1

    print(json.dumps({"launched_pid": proc.pid, "http_port": ctx["http_port"], "cdp_port": ctx["cdp_port"], "log": str(log_path)}, indent=2))
    return 0


def cmd_http(args: argparse.Namespace, ctx: Dict) -> int:
    enforce_worktree_flag(ctx, args.worktree, bool(args.http_port or args.url))
    url = args.url or f"http://127.0.0.1:{ctx['http_port']}{args.path if args.path.startswith('/') else '/' + args.path}"
    data = args.body.encode("utf-8") if args.body is not None else None
    req = urllib.request.Request(url, data=data, method=args.method.upper())
    if args.body is not None:
        req.add_header("Content-Type", "application/json")

    t0 = time.time()
    status = 0
    body_text = ""
    err_msg = ""
    try:
        with urllib.request.urlopen(req, timeout=args.timeout) as resp:
            status = resp.status
            body_text = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        status = e.code
        body_text = e.read().decode("utf-8", errors="replace")
    except Exception as e:
        err_msg = str(e)

    elapsed_ms = int((time.time() - t0) * 1000)
    ok = (not err_msg) and (status == args.expect_status)
    if ok and args.expect_contains and args.expect_contains not in body_text:
        ok = False
        err_msg = f"Expected substring '{args.expect_contains}' not found in response body."

    evidence_path = write_evidence(
        Path(ctx["evidence_dir"]),
        args.label,
        {
            "kind": "http",
            "ok": ok,
            "slot": ctx["slot"],
            "url": url,
            "method": args.method.upper(),
            "status": status,
            "expected_status": args.expect_status,
            "elapsed_ms": elapsed_ms,
            "error": err_msg,
            "body_preview": body_text[:2000],
        },
    )
    print(json.dumps({"ok": ok, "status": status, "url": url, "evidence": str(evidence_path), "error": err_msg}, indent=2))
    return 0 if ok else 1


def cmd_cli(args: argparse.Namespace, ctx: Dict) -> int:
    enforce_worktree_flag(ctx, args.worktree, False)
    cmd_tokens = list(args.command)
    if cmd_tokens and cmd_tokens[0] == "--":
        cmd_tokens = cmd_tokens[1:]
    if not cmd_tokens:
        print("Error: cli requires a command after '--'.", file=sys.stderr)
        return 1

    sandbox_dir = Path(ctx["state_dir"]) / "cli-sandbox"
    sandbox_dir.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env["AGENT_STATE_DIR"] = str(sandbox_dir)
    env["XDG_DATA_HOME"] = str(sandbox_dir / "data")
    env["XDG_CONFIG_HOME"] = str(sandbox_dir / "config")

    t0 = time.time()
    proc = subprocess.run(cmd_tokens, cwd=ctx["repo_root"], env=env, capture_output=True, text=True, timeout=args.timeout)
    elapsed_ms = int((time.time() - t0) * 1000)
    combined = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()

    ok = proc.returncode == args.expect_exit
    err_msg = ""
    if not ok:
        err_msg = f"Expected exit {args.expect_exit}, got {proc.returncode}"
    elif args.expect_contains and args.expect_contains not in combined:
        ok = False
        err_msg = f"Expected substring '{args.expect_contains}' not found in output."

    evidence_path = write_evidence(
        Path(ctx["evidence_dir"]),
        args.label,
        {
            "kind": "cli",
            "ok": ok,
            "slot": ctx["slot"],
            "command": cmd_tokens,
            "exit_code": proc.returncode,
            "expected_exit": args.expect_exit,
            "elapsed_ms": elapsed_ms,
            "error": err_msg,
            "stdout_preview": (proc.stdout or "")[:2000],
            "stderr_preview": (proc.stderr or "")[:1000],
        },
    )
    print(json.dumps({"ok": ok, "exit_code": proc.returncode, "evidence": str(evidence_path), "error": err_msg}, indent=2))
    return 0 if ok else 1


def find_chrome_binary() -> Optional[str]:
    candidates = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        shutil.which("google-chrome"),
        shutil.which("chromium"),
    ]
    for c in candidates:
        if c and Path(c).exists():
            return str(c)
    return None


def cmd_cdp(args: argparse.Namespace, ctx: Dict) -> int:
    enforce_worktree_flag(ctx, args.worktree, bool(args.cdp_port))
    evidence_dir = Path(ctx["evidence_dir"])
    evidence_dir.mkdir(parents=True, exist_ok=True)
    cdp_base = f"http://127.0.0.1:{ctx['cdp_port']}"

    # Case 1: Live CDP debugger endpoint is already listening (e.g. Electron / Chrome --remote-debugging-port)
    if is_port_open(ctx["cdp_port"]):
        try:
            with urllib.request.urlopen(f"{cdp_base}/json/version", timeout=3.0) as r1:
                version_info = json.loads(r1.read().decode("utf-8"))
            with urllib.request.urlopen(f"{cdp_base}/json/list", timeout=3.0) as r2:
                targets = json.loads(r2.read().decode("utf-8"))
            ev = write_evidence(
                evidence_dir,
                args.label,
                {"kind": "cdp-endpoint", "ok": True, "slot": ctx["slot"], "cdp_port": ctx["cdp_port"], "version": version_info, "targets": targets},
            )
            print(json.dumps({"ok": True, "targets_count": len(targets), "evidence": str(ev)}, indent=2))
            return 0
        except Exception as e:
            print(json.dumps({"ok": False, "error": str(e)}, indent=2))
            return 1

    # Case 2: Screenshot & DOM dump of --url via isolated headless Chrome user-data-dir
    if args.url:
        chrome = find_chrome_binary()
        if not chrome:
            print("Error: No active CDP listener on port and no local Chrome/Chromium binary found for headless capture.", file=sys.stderr)
            return 1
        stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
        png_path = evidence_dir / f"{stamp}-{args.label}.png"
        profile_dir = Path(ctx["state_dir"]) / "chrome-profile"
        profile_dir.mkdir(parents=True, exist_ok=True)
        proc = subprocess.run(
            [
                chrome,
                "--headless=new",
                "--disable-gpu",
                f"--user-data-dir={profile_dir}",
                f"--screenshot={png_path}",
                "--window-size=1280,800",
                args.url,
            ],
            capture_output=True,
            text=True,
            timeout=25,
        )
        ok = proc.returncode == 0 and png_path.exists()
        ev = write_evidence(
            evidence_dir,
            args.label,
            {"kind": "headless-screenshot", "ok": ok, "slot": ctx["slot"], "url": args.url, "screenshot": str(png_path)},
        )
        print(json.dumps({"ok": ok, "screenshot": str(png_path), "evidence": str(ev)}, indent=2))
        return 0 if ok else 1

    print(f"Error: Nothing listening on CDP port {ctx['cdp_port']} and no --url specified.", file=sys.stderr)
    return 1


def cmd_cleanup(args: argparse.Namespace, ctx: Dict) -> int:
    enforce_worktree_flag(ctx, args.worktree, bool(args.http_port or args.cdp_port))
    state_dir = Path(ctx["state_dir"])
    evidence_dir = Path(ctx["evidence_dir"])
    terminated = []

    for entry in load_pids(state_dir):
        pid = entry["pid"]
        if pid_alive(pid):
            try:
                os.killpg(pid, signal.SIGTERM)
            except OSError:
                try:
                    os.kill(pid, signal.SIGTERM)
                except OSError:
                    pass
            deadline = time.time() + 3.0
            while time.time() < deadline and pid_alive(pid):
                time.sleep(0.1)
            if pid_alive(pid):
                try:
                    os.killpg(pid, signal.SIGKILL)
                except OSError:
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except OSError:
                        pass
            terminated.append(pid)

    if state_dir.exists():
        shutil.rmtree(state_dir)

    preserved = len(list(evidence_dir.glob("*"))) if evidence_dir.is_dir() else 0
    print(json.dumps({"cleaned_slot": ctx["slot"], "terminated_pids": terminated, "preserved_evidence_files": preserved}, indent=2))
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Worktree-isolated application verification driver (CLI, HTTP, CDP).")
    p.add_argument("--repo", default=".", help="Repository path")
    p.add_argument("--worktree", action="store_true", help="Use worktree-derived ports and isolated state directory")
    p.add_argument("--http-port", type=int, default=0, help="Explicit HTTP port override")
    p.add_argument("--cdp-port", type=int, default=0, help="Explicit CDP port override")

    sub = p.add_subparsers(dest="subcmd", required=True)

    s_info = sub.add_parser("info", help="Show worktree slot, derived ports, and managed processes")
    s_info.set_defaults(func=cmd_info)

    s_doc = sub.add_parser("doctor", help="Read-only health check of ports, managed PIDs, and evidence")
    s_doc.add_argument("--quiet", action="store_true")
    s_doc.set_defaults(func=cmd_doctor)

    s_launch = sub.add_parser("launch", help="Launch a managed background app/server in this slot")
    s_launch.add_argument("--worktree", action="store_true")
    s_launch.add_argument("--wait-http", default="", help="Wait for HTTP path (e.g. /health) before returning")
    s_launch.add_argument("--timeout", type=float, default=20.0)
    s_launch.add_argument("command", nargs=argparse.REMAINDER)
    s_launch.set_defaults(func=cmd_launch)

    s_http = sub.add_parser("http", help="Assert HTTP endpoint response and record durable proof")
    s_http.add_argument("--worktree", action="store_true")
    s_http.add_argument("--url", default="")
    s_http.add_argument("--path", default="/")
    s_http.add_argument("--method", default="GET")
    s_http.add_argument("--body", default=None)
    s_http.add_argument("--expect-status", type=int, default=200)
    s_http.add_argument("--expect-contains", default="")
    s_http.add_argument("--timeout", type=float, default=10.0)
    s_http.add_argument("--label", default="http-proof")
    s_http.set_defaults(func=cmd_http)

    s_cli = sub.add_parser("cli", help="Run CLI command in isolated state sandbox and record durable proof")
    s_cli.add_argument("--worktree", action="store_true")
    s_cli.add_argument("--expect-exit", type=int, default=0)
    s_cli.add_argument("--expect-contains", default="")
    s_cli.add_argument("--timeout", type=float, default=30.0)
    s_cli.add_argument("--label", default="cli-proof")
    s_cli.add_argument("command", nargs=argparse.REMAINDER)
    s_cli.set_defaults(func=cmd_cli)

    s_cdp = sub.add_parser("cdp", help="Inspect active CDP target or capture isolated headless Chrome screenshot")
    s_cdp.add_argument("--worktree", action="store_true")
    s_cdp.add_argument("--url", default="")
    s_cdp.add_argument("--label", default="cdp-proof")
    s_cdp.set_defaults(func=cmd_cdp)

    s_clean = sub.add_parser("cleanup", help="Terminate only PIDs started by this slot and preserve .agents/evidence/")
    s_clean.add_argument("--worktree", action="store_true")
    s_clean.set_defaults(func=cmd_cleanup)

    return p


def main() -> int:
    # Allow '--worktree' either before or after the subcommand seamlessly
    raw_argv = sys.argv[1:]
    global_wt = "--worktree" in raw_argv
    parser = build_parser()
    args = parser.parse_args()
    if global_wt:
        args.worktree = True

    repo_root = find_repo_root(Path(args.repo))
    ctx = derive_context(repo_root, args.worktree, args.http_port, args.cdp_port)
    return args.func(args, ctx)


if __name__ == "__main__":
    sys.exit(main())
