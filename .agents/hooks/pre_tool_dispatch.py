#!/usr/bin/env python3
import argparse
import fnmatch
import json
import os
import re
import sys
from pathlib import Path
from typing import Dict, List, Optional, Tuple


ALWAYS_BLOCKED_CMD_RULES: List[Tuple[str, re.Pattern, str]] = [
    (
        "no-hook-bypass",
        re.compile(r"\bgit\s+(?:commit|push|merge|rebase)\b[^\n;|&]*(?:--no-verify|\s-n(?:\s|$))"),
        "Bypassing git verification hooks (--no-verify / -n) is forbidden. Fix the underlying verification failure instead.",
    ),
    (
        "no-destructive-git-reset",
        re.compile(r"\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*[fd][a-zA-Z]*)\b"),
        "Destructive working-tree wipe (git reset --hard / git clean -fd) is blocked. Revert specific files surgically with 'git checkout -- <file>'.",
    ),
    (
        "no-force-push-protected",
        re.compile(
            r"\bgit\s+push\b(?=[^\n;|&]*(?:--force(?:-with-lease)?|\s-f(?:\s|$)))(?=[^\n;|&]*\b(?:main|master|production|prod|release)\b)"
        ),
        "Force-pushing to a protected branch (main/master/production/release) is forbidden.",
    ),
    (
        "no-raw-force-push",
        re.compile(r"\bgit\s+push\b[^\n;|&]*(?:--force(?!-with-lease)|\s-f(?:\s|$))"),
        "Raw 'git push --force' is blocked; use '--force-with-lease' on feature branches only when rebasing is required.",
    ),
    (
        "no-process-name-kill",
        re.compile(r"\b(?:pkill|killall)\b"),
        "Killing processes by name (pkill/killall) is forbidden because it kills parallel worktrees and user apps. Use 'control-app.py cleanup' for PID-scoped teardown.",
    ),
    (
        "no-pipe-to-shell",
        re.compile(r"\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:ba)?sh\b"),
        "Piping remote network content directly into a shell (curl/wget | sh) is blocked.",
    ),
    (
        "no-privilege-or-disk-ops",
        re.compile(r"(?:^|[;&|]\s*)(?:sudo|mkfs\S*|diskutil\s+erase\S*|dd\s+if=|chmod\s+-R\s+777)\b"),
        "Privileged or destructive system/disk command is blocked by agent-rig firewall.",
    ),
]

UNATTENDED_EXTRA_CMD_RULES: List[Tuple[str, re.Pattern, str]] = [
    (
        "unattended-no-pr-merge",
        re.compile(r"\bgh\s+pr\s+merge\b"),
        "Unattended mode cannot merge pull requests. Leave verified commits on the worktree branch or open a draft PR for morning review.",
    ),
    (
        "unattended-no-protected-push",
        re.compile(r"\bgit\s+push\s+(?:\S+\s+)?(?:HEAD:)?(?:main|master|production|prod)\b"),
        "Unattended mode cannot push directly to main/master/production. Push only to 'agent/<task>' branches.",
    ),
    (
        "unattended-no-prod-publish-or-deploy",
        re.compile(
            r"\b(?:npm\s+publish|pnpm\s+publish|yarn\s+publish|cargo\s+publish|twine\s+upload|wrangler\s+deploy|railway\s+up|fly(?:ctl)?\s+deploy|vercel\s+--prod|gcloud\s+(?:alpha\s+|beta\s+)?run\s+deploy)\b"
        ),
        "Unattended mode cannot publish packages or deploy to cloud environments.",
    ),
]

GUARDRAIL_PROTECTED_REL_PATHS = {
    ".agents/guardrails.json",
    ".agents/guardrails.default.json",
    ".agents/guardrails-baseline.json",
    ".agents/hooks.json",
    ".agents/bin/guardrails.py",
    ".agents/bin/verify",
    ".agents/hooks/stop_dispatch.py",
    ".agents/hooks/pre_tool_dispatch.py",
    ".agents/hooks/git-pre-commit.sh",
    ".claude/settings.json",
    ".codex/hooks.json",
    ".cursor/hooks.json",
    "opencode.json",
    ".opencode/plugin/agent-rig.js",
}


def resolve_repo_root(payload: Dict) -> Path:
    script_repo = Path(__file__).resolve().parent.parent.parent
    if (script_repo / ".agents").is_dir():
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
            if (anc / ".agents").is_dir() or (anc / ".git").exists():
                return anc
    return script_repo


def load_firewall_cfg(repo_root: Path) -> Dict:
    for name in ("guardrails.json", "guardrails.default.json"):
        p = repo_root / ".agents" / name
        if p.exists():
            try:
                return json.loads(p.read_text(encoding="utf-8")).get("firewall", {})
            except Exception:
                return {}
    return {}


def is_unattended(repo_root: Path) -> bool:
    if os.environ.get("AGENT_RIG_UNATTENDED", "").strip() in ("1", "true", "yes"):
        return True
    if (repo_root / ".agents" / ".local" / "unattended.lock").exists():
        return True
    return False


def is_safe_temp_path(resolved: Path) -> bool:
    posix = resolved.as_posix()
    return (
        posix.startswith("/tmp/")
        or posix.startswith("/private/tmp/")
        or posix.startswith("/var/folders/")
        or posix.startswith("/private/var/folders/")
    )


def is_within_repo(target: Path, repo_root: Path) -> bool:
    try:
        target.resolve().relative_to(repo_root.resolve())
        return True
    except ValueError:
        return False


def check_rm_targets(cmd: str, repo_root: Path) -> Optional[str]:
    for m in re.finditer(r"(?:^|[;&|]\s*)rm\s+([^\n;|&]+)", cmd):
        arg_str = m.group(1).strip()
        tokens = [t.strip("\"'") for t in arg_str.split() if t.strip()]
        flags = [t for t in tokens if t.startswith("-")]
        targets = [t for t in tokens if not t.startswith("-")]
        is_recursive = any(("r" in f.lower() or "--recursive" == f.lower()) for f in flags)

        for t in targets:
            if t in ("/", "~", "$HOME", "${HOME}", ".", "..", "*", "/*", "../*", ".git", ".agents"):
                return f"Blocked high-risk 'rm' target '{t}'."
            if t.startswith("~") or t.startswith("$HOME") or t.startswith("${HOME}"):
                return f"Blocked 'rm' targeting home directory path '{t}'."
            if is_recursive:
                candidate = (Path(t) if os.path.isabs(t) else (repo_root / t)).resolve()
                if candidate == repo_root.resolve():
                    return "Blocked recursive 'rm' targeting the repository root itself."
                if not is_within_repo(candidate, repo_root) and not is_safe_temp_path(candidate):
                    return f"Blocked recursive 'rm' outside repository boundary: '{t}'."
    return None


def check_sensitive_path(file_path_str: str, repo_root: Path, fw_cfg: Dict, unattended: bool) -> Optional[str]:
    if not file_path_str:
        return None

    expanded = os.path.expanduser(file_path_str)
    target = (Path(expanded) if os.path.isabs(expanded) else (repo_root / expanded)).resolve()
    home = Path.home().resolve()

    # Never allow modifying SSH, AWS, GCP, or global shell credential folders
    for secret_dir in (home / ".ssh", home / ".aws", home / ".config" / "gcloud", home / ".gnupg"):
        try:
            target.relative_to(secret_dir)
            return f"Modifying host credential directory '{secret_dir}' is blocked."
        except ValueError:
            pass

    if unattended and not is_within_repo(target, repo_root) and not is_safe_temp_path(target):
        return f"Unattended mode cannot write files outside the active worktree ('{file_path_str}')."

    name = target.name
    allowed_templates = set(fw_cfg.get("allowed_env_templates", [".env.example", ".env.sample", ".env.template", ".env.test"]))
    if name not in allowed_templates:
        globs = fw_cfg.get(
            "sensitive_file_globs",
            [".env", ".env.*", "*.pem", "*.key", "*id_rsa*", "*id_ed25519*", "*credentials*.json", "*service-account*.json"],
        )
        for g in globs:
            if fnmatch.fnmatch(name, g):
                return f"Writing sensitive secret/credential file '{name}' is blocked by agent-rig firewall."

    if unattended and is_within_repo(target, repo_root):
        rel_posix = target.relative_to(repo_root.resolve()).as_posix()
        if (
            rel_posix in GUARDRAIL_PROTECTED_REL_PATHS
            or rel_posix.startswith(".git/hooks/")
            or rel_posix.startswith(".agents/hooks/")
            or rel_posix.startswith(".agents/bin/")
        ):
            return (
                f"Unattended mode cannot modify guardrail or hook enforcement file '{rel_posix}'. "
                "Fix the code to satisfy the guardrail rather than editing the guardrail."
            )

    return None


def check_shell_command(cmd: str, repo_root: Path, fw_cfg: Dict, unattended: bool) -> Optional[str]:
    if not cmd or not cmd.strip():
        return None

    for _rule_id, pattern, reason in ALWAYS_BLOCKED_CMD_RULES:
        if pattern.search(cmd):
            return reason

    rm_err = check_rm_targets(cmd, repo_root)
    if rm_err:
        return rm_err

    for custom_pat in fw_cfg.get("custom_blocked_command_patterns", []):
        try:
            if re.search(custom_pat, cmd):
                return f"Command matched repo blocked pattern '{custom_pat}'."
        except re.error:
            pass

    if unattended:
        for _rule_id, pattern, reason in UNATTENDED_EXTRA_CMD_RULES:
            if pattern.search(cmd):
                return reason

        # Catch shell redirection or in-place mutation against protected guardrail files in unattended mode
        for prot in GUARDRAIL_PROTECTED_REL_PATHS:
            if prot in cmd and re.search(r"(?:>|tee\b|sed\s+-i|perl\s+-i|rm\b|mv\b|cp\b)", cmd):
                return f"Unattended shell modification of protected guardrail file '{prot}' is blocked."

    return None


def extract_tool_action(harness: str, payload: Dict) -> Tuple[str, str]:
    """Returns (shell_command, file_path) extracted from the harness's stdin JSON."""
    if harness == "agy":
        tc = payload.get("toolCall") or {}
        name = str(tc.get("name") or "").lower()
        args = tc.get("args") or {}
        if name == "run_command":
            return str(args.get("CommandLine") or ""), ""
        if name in ("write_file", "edit_file"):
            return "", str(args.get("Path") or "")
        return "", ""

    if harness in ("claude", "codex"):
        tname = str(payload.get("tool_name") or "").lower()
        tinput = payload.get("tool_input") or {}
        if tname in ("bash", "shell", "exec_command"):
            return str(tinput.get("command") or tinput.get("cmd") or ""), ""
        if tname in ("write", "edit", "multiedit"):
            return "", str(tinput.get("file_path") or tinput.get("path") or "")
        return "", ""

    if harness == "cursor-shell":
        return str(payload.get("command") or ""), ""

    if harness == "cursor-tool":
        tinput = payload.get("tool_input") or payload.get("args") or {}
        return (
            str(tinput.get("command") or ""),
            str(tinput.get("file_path") or tinput.get("path") or tinput.get("target_file") or ""),
        )

    if harness == "cli-check":
        return str(payload.get("command") or ""), str(payload.get("file_path") or "")

    return "", ""


def emit_allow(harness: str) -> int:
    if harness == "agy":
        print(json.dumps({"decision": "allow"}))
    elif harness in ("cursor-shell", "cursor-tool"):
        print(json.dumps({"permission": "allow"}))
    elif harness == "cli-check":
        print(json.dumps({"ok": True}))
    else:
        print("{}")
    return 0


def emit_deny(harness: str, reason: str) -> int:
    prefixed = f"[agent-rig safety firewall] {reason}"
    if harness == "agy":
        print(json.dumps({"decision": "deny", "reason": prefixed}))
        return 0
    if harness in ("claude", "codex"):
        print(
            json.dumps(
                {
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": "deny",
                        "permissionDecisionReason": prefixed,
                    }
                }
            )
        )
        return 0
    if harness in ("cursor-shell", "cursor-tool"):
        print(
            json.dumps(
                {
                    "permission": "deny",
                    "user_message": prefixed,
                    "agent_message": prefixed,
                }
            )
        )
        return 0
    if harness == "cli-check":
        print(json.dumps({"ok": False, "reason": prefixed}))
        return 2
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="PreToolUse destructive-command and secret/guardrail firewall.")
    parser.add_argument(
        "--harness",
        choices=["agy", "claude", "codex", "cursor-shell", "cursor-tool", "cli-check"],
        required=True,
    )
    args = parser.parse_args()

    raw_in = sys.stdin.read().strip() if not sys.stdin.isatty() else ""
    payload: Dict = {}
    if raw_in:
        try:
            payload = json.loads(raw_in)
        except Exception:
            payload = {}

    repo_root = resolve_repo_root(payload)
    fw_cfg = load_firewall_cfg(repo_root)
    if not fw_cfg.get("enabled", True):
        return emit_allow(args.harness)

    unattended = is_unattended(repo_root)
    cmd, fpath = extract_tool_action(args.harness, payload)

    if cmd:
        err = check_shell_command(cmd, repo_root, fw_cfg, unattended)
        if err:
            return emit_deny(args.harness, err)

    if fpath:
        err = check_sensitive_path(fpath, repo_root, fw_cfg, unattended)
        if err:
            return emit_deny(args.harness, err)

    return emit_allow(args.harness)


if __name__ == "__main__":
    sys.exit(main())
