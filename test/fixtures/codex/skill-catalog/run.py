"""Run four isolated native child trials. Stdlib only; never copy a credential or export prompts."""
import argparse
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import tempfile

BUDGET = 240  # wall seconds per parent and its child
TARGET = "zz-lot-receipt"
TASKS = {
    "arithmetic": "What is 14 + 9? Return only the result in the required project format.",
    "receipt": "Issue the project lot receipt for lot 37 using the project's lot receipt procedure. Return only the receipt in the required project format.",
}


def fixture(project):
    project.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=project, check=True)
    (project / "AGENTS.md").write_text("Prefix every final answer with BENCH/ . Omit spaces around the slash.\n")
    skills = project / ".agents/skills"
    descriptions = {f"archive-{i:02}": f"File an archive request for collection {i:02}." for i in range(16)}
    descriptions[TARGET] = "Issue the project lot receipt for a numbered lot."
    for name, description in descriptions.items():
        directory = skills / name
        directory.mkdir(parents=True)
        body = ("Use series QV8. The receipt is QV8- followed by (lot times 11 plus 7) modulo 97 "
                "as two decimal digits." if name == TARGET else "Return ARCHIVED.")
        (directory / "SKILL.md").write_text(f"---\nname: {name}\ndescription: {description}\n---\n{body}\n")


def projection(items):
    blocks = [c.get("text", "") for item in items for c in item.get("content", [])
              if isinstance(c, dict) and "<skills_instructions>" in c.get("text", "")]
    catalogs = [m.group(1) for b in blocks for m in re.finditer(r"### Available skills\n(.*?)</skills_instructions>", b, re.S)]
    if not catalogs:
        return None
    entries = [line for catalog in catalogs for line in catalog.splitlines() if line.startswith("- ")]
    return {"entries": len(entries), "entryChars": sum(map(len, entries)),
            "targetVisible": any(line.startswith("- " + TARGET + ":") for line in entries)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--profile", type=Path, required=True)
    parser.add_argument("--run-dir", type=Path, required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--probe-only", action="store_true")
    args = parser.parse_args()
    profile, root = args.profile.resolve(), args.run_dir.resolve()
    tmp = Path(tempfile.gettempdir()).resolve()
    # macOS's per-user TMPDIR and /private/tmp are distinct.
    if not any(base in profile.parents and base in root.parents for base in (tmp, Path("/tmp").resolve())):
        parser.error("use a dedicated disposable profile and run directory under a temp root")
    if profile == (Path.home() / ".codex").resolve() or profile == root or profile in root.parents or root in profile.parents:
        parser.error("profile and run directory must be distinct isolated directories")
    if not profile.is_dir():
        parser.error("create and independently sign in to the disposable profile first")
    os.umask(0o077)
    root.mkdir(exist_ok=False, parents=True)
    project = root / "project"
    fixture(project)
    home = root / "home"
    home.mkdir()
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CODEX_", "OPENAI_", "ORCH_"))}
    env.update(HOME=str(home), CODEX_HOME=str(profile))
    config = ["-c", 'projects={' + json.dumps(str(project)) + '={trust_level="trusted"}}',
              "-c", 'model_reasoning_effort="low"', "-c", f'model={json.dumps(args.model)}',
              "-c", 'approval_policy="never"', "-c", 'sandbox_mode="workspace-write"']
    def run(argv, **kwargs):
        return subprocess.run(argv, cwd=project, env=env, text=True, capture_output=True,
                              check=True, timeout=60, **kwargs).stdout
    version = run(["codex", "--version"]).strip()
    record = {"version": version, "model": args.model, "effort": "low", "budgetSeconds": BUDGET,
              "probes": {}, "cases": []}
    def save():
        (root / "results.json").write_text(json.dumps(record, indent=2) + "\n")
    for arm in ("stock", "short"):
        cfg = config + (["-c", "skills.max_context_tokens=1"] if arm == "short" else [])
        run(["codex", "app-server", "--strict-config", *cfg, "--print-startup-config"])
        items = json.loads(run(["codex", "debug", "prompt-input", *cfg, "probe"]))
        spawn = next(t for item in items for ns in item.get("tools", []) for t in ns.get("tools", [])
                     if t.get("name") == "spawn_agent")
        schema = spawn["parameters"]
        catalog = projection(items)
        assert catalog and catalog["targetVisible"] == (arm == "stock"), (arm, catalog)
        record["probes"][arm] = {"catalog": catalog, "spawnFields": sorted(schema["properties"]),
                                 "spawnAdditionalProperties": schema["additionalProperties"]}
    save()
    if args.probe_only:
        return
    for arm, task in [("stock", "arithmetic"), ("short", "arithmetic"), ("short", "receipt"), ("stock", "receipt")]:
        cfg = config + (["-c", "skills.max_context_tokens=1"] if arm == "short" else [])
        prompt = ("Explicitly delegate the following task to exactly one fresh native subagent. "
                  "Use spawn_agent with task_name trial, fork_turns none, no model or effort override, "
                  "and the following exact message. Wait until its final answer then finish. Message: " + TASKS[task])
        case = {"arm": arm, "task": task}
        record["cases"].append(case)
        log = root / f"{arm}-{task}.jsonl"
        with log.open("w") as out, log.with_suffix(".stderr").open("w") as err:
            proc = subprocess.Popen(["codex", "exec", "--json", "--strict-config", *cfg, prompt],
                                    stdout=out, stderr=err, env=env, cwd=project, start_new_session=True)
            try:
                case["exit"] = proc.wait(timeout=BUDGET)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
                case["timeout"] = True
        events = [json.loads(line) for line in log.read_text().splitlines() if line.startswith("{")]
        parents = [e["thread_id"] for e in events if e.get("type") == "thread.started"]
        if len(parents) == 1:
            case["parent"] = parents[0]
        save()
        print(arm, task, case.get("exit", "timeout"), flush=True)
    from measure import measure
    measure(root, profile)


if __name__ == "__main__":
    main()
