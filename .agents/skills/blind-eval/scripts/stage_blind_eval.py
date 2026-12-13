#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def run(cmd, cwd):
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)


def find_repo(start: Path) -> Path:
    p = run(["git", "rev-parse", "--show-toplevel"], start)
    if p.returncode != 0:
        raise RuntimeError(f"{start} is not inside a git repository.")
    return Path(p.stdout.strip()).resolve()


def cmd_stage(args: argparse.Namespace) -> int:
    repo = find_repo(Path(args.repo).resolve())
    head = run(["git", "rev-parse", "--verify", "HEAD"], repo)
    if head.returncode != 0:
        print("Error: repository must have at least one commit to stage worktrees.", file=sys.stderr)
        return 1
    base_sha = head.stdout.strip()

    seed = f"{time.time_ns()}-{os.getpid()}"
    batch_id = hashlib.sha256(seed.encode()).hexdigest()[:6]
    base_tmp = Path(tempfile.gettempdir())
    trials = []

    for idx in range(1, args.count + 1):
        token = hashlib.sha256(f"{seed}-{idx}".encode()).hexdigest()[:5]
        # Disguised directory & branch names: zero mention of eval, test, rubric, or benchmark
        wt_dir = base_tmp / f"ws-{repo.name}-{args.prefix}-{token}"
        branch = f"work/{args.prefix}-{token}"
        proc = run(["git", "worktree", "add", "-b", branch, str(wt_dir), base_sha], repo)
        if proc.returncode != 0:
            print(proc.stderr, file=sys.stderr)
            return 1

        # Propagate untracked/stealth .agents setup if not committed in git
        if not (wt_dir / ".agents" / "guardrails.json").exists() and (repo / ".agents").exists():
            shutil.copytree(repo / ".agents", wt_dir / ".agents", dirs_exist_ok=True)
            for fn in ("AGENTS.md", "CLAUDE.md", "opencode.json"):
                if (repo / fn).exists() and not (wt_dir / fn).exists():
                    shutil.copy2(repo / fn, wt_dir / fn)

        trials.append({"trial": idx, "token": token, "worktree": str(wt_dir), "branch": branch, "base_sha": base_sha})

    manifest_path = base_tmp / f"session-manifest-{batch_id}.json"
    manifest = {"repo": str(repo), "batch_id": batch_id, "base_sha": base_sha, "trials": trials}
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"manifest": str(manifest_path), "trials": trials}, indent=2))
    return 0


def cmd_collect(args: argparse.Namespace) -> int:
    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    results = []
    for t in manifest["trials"]:
        wt = Path(t["worktree"])
        if not wt.exists():
            results.append({**t, "status": "missing"})
            continue
        status = run(["git", "status", "--short"], wt).stdout.strip()
        diff_stat = run(["git", "diff", "--stat", t["base_sha"]], wt).stdout.strip()
        guard_script = wt / ".agents" / "bin" / "guardrails.py"
        guard_json = {}
        if guard_script.exists():
            gp = run(["/usr/bin/python3", str(guard_script), "--repo", str(wt), "--stage", "full", "--json"], wt)
            try:
                guard_json = json.loads(gp.stdout)
            except Exception:
                guard_json = {"raw": gp.stdout}
        evidence_dir = wt / ".agents" / "evidence"
        evidence_files = [p.name for p in evidence_dir.glob("*")] if evidence_dir.is_dir() else []
        results.append(
            {
                "trial": t["trial"],
                "worktree": t["worktree"],
                "git_status": status,
                "diff_stat": diff_stat,
                "guardrails_ok": guard_json.get("ok"),
                "guardrails_summary": guard_json.get("summary"),
                "evidence_artifacts": evidence_files,
            }
        )
    print(json.dumps({"batch_id": manifest["batch_id"], "results": results}, indent=2))
    return 0


def cmd_cleanup(args: argparse.Namespace) -> int:
    mpath = Path(args.manifest)
    manifest = json.loads(mpath.read_text(encoding="utf-8"))
    repo = Path(manifest["repo"])
    for t in manifest["trials"]:
        wt = Path(t["worktree"])
        if wt.exists():
            run(["git", "worktree", "remove", "--force", str(wt)], repo)
        run(["git", "branch", "-D", t["branch"]], repo)
    if mpath.exists():
        mpath.unlink()
    print(f"Cleaned up {len(manifest['trials'])} disguised worktree(s).")
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description="Stage and collect disguised git worktrees for blind agent skill evaluations.")
    sub = p.add_subparsers(dest="cmd", required=True)

    ps = sub.add_parser("stage")
    ps.add_argument("--repo", default=".")
    ps.add_argument("--count", type=int, default=2)
    ps.add_argument("--prefix", default="task")
    ps.set_defaults(func=cmd_stage)

    pc = sub.add_parser("collect")
    pc.add_argument("--manifest", required=True)
    pc.set_defaults(func=cmd_collect)

    px = sub.add_parser("cleanup")
    px.add_argument("--manifest", required=True)
    px.set_defaults(func=cmd_cleanup)

    args = p.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
