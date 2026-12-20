#!/usr/bin/env python3
"""Zero-dependency OpenSpec 2.x validator, delta-merge simulator, CLI strict-archive gate, and backlink scanner."""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

MAX_REQ_CHARS = 500
MIN_PURPOSE_CHARS = 50
IGNORED_DIRS = {".git", "node_modules", "dist", "build", "target", "__pycache__", ".venv", "venv", ".artifacts", ".agents", "openspec"}
NORMATIVE_RE = re.compile(r"\b(?:SHALL|MUST)\b")
DELTA_HEADER_RE = re.compile(r"^##\s+(ADDED|MODIFIED|REMOVED|RENAMED)\s+Requirements\s*$")
REQ_HEADER_RE = re.compile(r"^###\s+Requirement:\s*(.+?)\s*$")
SCENARIO_HEADER_RE = re.compile(r"^####\s+Scenario:\s*(.+?)\s*$")
RENAME_FROM_RE = re.compile(r"^\s*-\s*FROM:\s*`?###\s+Requirement:\s*(.+?)`?\s*$")
RENAME_TO_RE = re.compile(r"^\s*-\s*TO:\s*`?###\s+Requirement:\s*(.+?)`?\s*$")


def detect_openspec_cli() -> Dict[str, Any]:
    binary = shutil.which("openspec")
    if not binary:
        return {"present": False, "version": None, "ok": True, "binary": None}
    proc = subprocess.run([binary, "--version"], capture_output=True, text=True, env={**os.environ, "NO_COLOR": "1"})
    raw = (proc.stdout or proc.stderr or "").strip()
    ver = raw.splitlines()[0].strip() if raw else ""
    if proc.returncode != 0 or not re.match(r"^2\.\d+\.\d+(?:[-+].*)?$", ver):
        err = f"Unsupported openspec CLI version '{ver or 'unknown'}': only OpenSpec 2.x is supported."
        return {"present": True, "version": ver or "unknown", "ok": False, "binary": binary, "error": err}
    return {"present": True, "version": ver, "ok": True, "binary": binary}


def parse_config_2x(openspec_dir: Path) -> Tuple[Optional[Dict[str, str]], List[str]]:
    errs: List[str] = []
    if (openspec_dir / "project.md").exists():
        errs.append("openspec/project.md [UNSUPPORTED_OPENSPEC_1X] Legacy OpenSpec 1.x project.md detected; only OpenSpec 2.x (openspec/config.yaml) is supported.")
    cfg_path = openspec_dir / "config.yaml"
    if not cfg_path.is_file():
        errs.append("openspec/config.yaml [MISSING_CONFIG_2X] OpenSpec directory requires openspec/config.yaml (OpenSpec 2.x only).")
        return None, errs
    schema_val = ""
    for raw in cfg_path.read_text(encoding="utf-8", errors="replace").splitlines():
        stripped = raw.strip()
        if stripped and not stripped.startswith("#") and not raw.startswith((" ", "\t")) and ":" in stripped:
            k, v = stripped.split(":", 1)
            if k.strip() == "schema":
                schema_val = v.strip().strip("\"'")
    if not schema_val:
        errs.append("openspec/config.yaml [CONFIG_SCHEMA] openspec/config.yaml must declare top-level 'schema:' (e.g. 'schema: spec-driven').")
        return None, errs
    return {"schema": schema_val}, errs


def parse_requirement_blocks(lines: List[str], source_label: str) -> Tuple[List[Dict[str, Any]], List[str]]:
    reqs: List[Dict[str, Any]] = []
    errs: List[str] = []
    cur: Optional[Dict[str, Any]] = None
    cur_scen: Optional[Dict[str, Any]] = None
    for idx, line in enumerate(lines, start=1):
        m_req = REQ_HEADER_RE.match(line)
        if m_req:
            if cur is not None:
                reqs.append(cur)
            cur = {"name": m_req.group(1).strip(), "line": idx, "stmt_lines": [], "scenarios": [], "source": source_label}
            cur_scen = None
            continue
        if line.startswith("## ") and not line.startswith("### "):
            if cur is not None:
                reqs.append(cur)
                cur, cur_scen = None, None
            continue
        if cur is None:
            continue
        m_scen = SCENARIO_HEADER_RE.match(line)
        if m_scen:
            cur_scen = {"name": m_scen.group(1).strip(), "line": idx, "lines": []}
            cur["scenarios"].append(cur_scen)
        elif cur_scen is None:
            cur["stmt_lines"].append(line)
        else:
            cur_scen["lines"].append(line)
    if cur is not None:
        reqs.append(cur)
    if not reqs and any("Requirement:" in ln for ln in lines):
        errs.append(f"{source_label} [MALFORMED_REQUIREMENT] Malformed '### Requirement:' heading.")
    return reqs, errs


def validate_req_record(label: str, req: Dict[str, Any]) -> List[str]:
    errs: List[str] = []
    name, stmt = req["name"], "\n".join(req["stmt_lines"]).strip()
    if not stmt:
        return [f"{label} [EMPTY_REQUIREMENT] Requirement '{name}' has an empty statement."]
    if len(stmt) > MAX_REQ_CHARS:
        errs.append(f"{label} [REQ_TOO_LONG] Requirement '{name}' is {len(stmt)} chars (max {MAX_REQ_CHARS} in OpenSpec 2.x --strict).")
    if not NORMATIVE_RE.search(stmt):
        errs.append(f"{label} [MISSING_NORMATIVE] Requirement '{name}' must contain SHALL or MUST.")
    if not req["scenarios"]:
        errs.append(f"{label} [MISSING_SCENARIO] Requirement '{name}' must include at least one '#### Scenario:' block.")
    else:
        for sc in req["scenarios"]:
            sbody = "\n".join(sc["lines"])
            if not re.search(r"\bWHEN\b", sbody) or not re.search(r"\bTHEN\b", sbody):
                errs.append(f"{label} [SCENARIO_CLAUSE] Scenario '{sc['name']}' in '{name}' must contain WHEN and THEN.")
    return errs


def extract_purpose_text(lines: List[str]) -> str:
    in_purpose, buf = False, []
    for line in lines:
        if re.match(r"^##\s+Purpose\s*$", line):
            in_purpose = True
        elif in_purpose and line.startswith("## "):
            break
        elif in_purpose:
            buf.append(line)
    return "\n".join(buf).strip()


def load_canonical_specs(openspec_dir: Path) -> Tuple[Dict[str, Dict[str, Dict[str, Any]]], List[str]]:
    specs_root = openspec_dir / "specs"
    catalog: Dict[str, Dict[str, Dict[str, Any]]] = {}
    errs: List[str] = []
    if not specs_root.is_dir():
        return catalog, errs
    for cap_dir in sorted(specs_root.iterdir()):
        if not cap_dir.is_dir() or cap_dir.name.startswith("."):
            continue
        spec_file = cap_dir / "spec.md"
        rel = f"openspec/specs/{cap_dir.name}/spec.md"
        if not spec_file.is_file():
            errs.append(f"{rel} [MISSING_SPEC_MD] Capability directory missing spec.md.")
            continue
        raw_lines = spec_file.read_text(encoding="utf-8", errors="replace").splitlines()
        purpose = extract_purpose_text(raw_lines)
        if len(purpose) < MIN_PURPOSE_CHARS:
            errs.append(f"{rel} [PURPOSE_TOO_BRIEF] '## Purpose' must be at least {MIN_PURPOSE_CHARS} chars in OpenSpec 2.x --strict (got {len(purpose)}).")
        reqs, p_errs = parse_requirement_blocks(raw_lines, rel)
        errs.extend(p_errs)
        cap_map: Dict[str, Dict[str, Any]] = {}
        for r in reqs:
            if r["name"] in cap_map:
                errs.append(f"{rel}:{r['line']} [DUPLICATE_REQ] Duplicate requirement '{r['name']}'.")
            cap_map[r["name"]] = r
            errs.extend(validate_req_record(f"{rel}:{r['line']}", r))
        catalog[cap_dir.name] = cap_map
    return catalog, errs


def apply_pending_changes(openspec_dir: Path, catalog: Dict[str, Dict[str, Dict[str, Any]]]) -> Tuple[List[str], List[str]]:
    changes_root = openspec_dir / "changes"
    pending: List[str] = []
    errs: List[str] = []
    if not changes_root.is_dir():
        return pending, errs
    merged = {cap: dict(rmap) for cap, rmap in catalog.items()}
    for ch_dir in sorted(changes_root.iterdir()):
        if not ch_dir.is_dir() or ch_dir.name == "archive" or ch_dir.name.startswith("."):
            continue
        pending.append(ch_dir.name)
        rel_ch = f"openspec/changes/{ch_dir.name}"
        for req_doc in ("proposal.md", "tasks.md"):
            if not (ch_dir / req_doc).is_file():
                errs.append(f"{rel_ch}/{req_doc} [MISSING_ARTIFACT] Pending OpenSpec 2.x change requires {req_doc}.")
        delta_files = sorted((ch_dir / "specs").glob("*/spec.md")) if (ch_dir / "specs").is_dir() else []
        if not delta_files:
            errs.append(f"{rel_ch}/specs [MISSING_DELTAS] Pending OpenSpec 2.x change must declare at least one specs/<capability>/spec.md delta.")
            continue
        for df in delta_files:
            cap, rel_df = df.parent.name, f"{rel_ch}/specs/{df.parent.name}/spec.md"
            cap_map = merged.setdefault(cap, {})
            sections: List[Tuple[str, int, List[str]]] = []
            cur_kind: Optional[str] = None
            cur_start, cur_buf = 1, []
            for idx, line in enumerate(df.read_text(encoding="utf-8", errors="replace").splitlines(), start=1):
                m_dh = DELTA_HEADER_RE.match(line)
                if m_dh:
                    if cur_kind is not None:
                        sections.append((cur_kind, cur_start, cur_buf))
                    cur_kind, cur_start, cur_buf = m_dh.group(1), idx, []
                elif cur_kind is not None:
                    cur_buf.append(line)
            if cur_kind is not None:
                sections.append((cur_kind, cur_start, cur_buf))
            if not sections:
                errs.append(f"{rel_df} [NO_DELTA_SECTIONS] Delta spec must contain ## ADDED|MODIFIED|REMOVED|RENAMED Requirements.")
                continue
            for kind, sec_line, buf in sections:
                if kind == "RENAMED":
                    p_from, pairs = None, 0
                    for ln in buf:
                        mf, mt = RENAME_FROM_RE.match(ln), RENAME_TO_RE.match(ln)
                        if mf:
                            p_from = mf.group(1).strip()
                        elif mt and p_from:
                            new_name, pairs = mt.group(1).strip(), pairs + 1
                            if p_from not in cap_map:
                                errs.append(f"{rel_df}:{sec_line} [RENAME_MISSING] Cannot rename absent requirement '{p_from}'.")
                            elif new_name in cap_map:
                                errs.append(f"{rel_df}:{sec_line} [RENAME_COLLISION] Target '{new_name}' already exists.")
                            else:
                                rec = dict(cap_map.pop(p_from))
                                rec["name"] = new_name
                                cap_map[new_name] = rec
                            p_from = None
                    if pairs == 0:
                        errs.append(f"{rel_df}:{sec_line} [RENAME_EMPTY] RENAMED section has no FROM/TO pairs.")
                    continue
                reqs, p_errs = parse_requirement_blocks(buf, rel_df)
                errs.extend(p_errs)
                if not reqs:
                    errs.append(f"{rel_df}:{sec_line} [EMPTY_DELTA_SECTION] '{kind} Requirements' contains no '### Requirement:' entries.")
                for r in reqs:
                    loc = f"{rel_df}:{sec_line + r['line']}"
                    if kind == "REMOVED":
                        if r["name"] not in cap_map:
                            errs.append(f"{loc} [REMOVE_MISSING] Cannot remove absent requirement '{r['name']}'.")
                        else:
                            cap_map.pop(r["name"], None)
                    elif kind == "MODIFIED":
                        if r["name"] not in cap_map:
                            errs.append(f"{loc} [MODIFY_MISSING] Cannot modify absent requirement '{r['name']}'.")
                        errs.extend(validate_req_record(loc, r))
                        cap_map[r["name"]] = r
                    elif kind == "ADDED":
                        if r["name"] in cap_map:
                            errs.append(f"{loc} [ADD_COLLISION] ADDED requirement '{r['name']}' already exists in '{cap}'.")
                        errs.extend(validate_req_record(loc, r))
                        cap_map[r["name"]] = r
    return pending, errs


def run_cli_strict_archive(openspec_dir: Path, pending: List[str], cli: Dict[str, Any]) -> List[str]:
    if not cli.get("present") or not cli.get("ok"):
        return [] if cli.get("ok") else [f"openspec-cli [VERSION] {cli.get('error')}"]
    binary, env = str(cli["binary"]), {**os.environ, "NO_COLOR": "1"}
    tmp_root = Path(tempfile.mkdtemp(prefix="openspec-2x-gate-"))
    errs: List[str] = []
    try:
        shutil.copytree(openspec_dir, tmp_root / "openspec")
        rem, last_out = list(pending), {}
        while rem:
            failed: List[str] = []
            for ch in rem:
                proc = subprocess.run([binary, "archive", ch, "--yes"], cwd=tmp_root, capture_output=True, text=True, env=env)
                if proc.returncode != 0 or (tmp_root / "openspec" / "changes" / ch).exists():
                    failed.append(ch)
                    last_out[ch] = ((proc.stdout or "") + (proc.stderr or "")).strip()
            if len(failed) == len(rem):
                errs.extend([f"openspec/changes/{ch} [CLI_ARCHIVE_FAILED] {last_out.get(ch, 'archive failed')}" for ch in failed])
                break
            rem = failed
        vproc = subprocess.run([binary, "validate", "--specs", "--strict", "--json"], cwd=tmp_root, capture_output=True, text=True, env=env)
        try:
            items = json.loads(vproc.stdout).get("items", [])
        except Exception:
            has_specs = (tmp_root / "openspec" / "specs").is_dir() and any((tmp_root / "openspec" / "specs").iterdir())
            if has_specs:
                errs.append(f"openspec [CLI_VALIDATE_ERROR] openspec validate --specs --strict --json failed (rc={vproc.returncode}).")
            items = []
        for item in items:
            if not (item.get("valid") and not item.get("issues")):
                cap_id = item.get("id", "spec")
                for iss in item.get("issues") or [{"level": "ERROR", "path": cap_id, "message": "invalid spec"}]:
                    errs.append(f"openspec/specs/{cap_id} [CLI_STRICT_{iss.get('level', 'ISSUE')}] {iss.get('path', '')}: {iss.get('message', '')}")
        return errs
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)


def scan_backlinks(repo_root: Path, capabilities: List[str]) -> Dict[str, List[str]]:
    exec_blobs, src_blobs = [], []
    scan_roots = ("test", "tests", "src", "hosts", "apps", "packages", "crates", ".agents/skills/verify-app")
    exts = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".md"}
    for sub in scan_roots:
        base = repo_root / sub
        if not base.exists():
            continue
        for p in sorted(base.rglob("*")):
            rel_parts = p.relative_to(repo_root).parts
            if (not sub.startswith(".agents/") and any(part in IGNORED_DIRS for part in rel_parts)) or not p.is_file() or p.suffix not in exts:
                continue
            rel = p.relative_to(repo_root).as_posix()
            is_exec = rel.startswith(("test/", "tests/", ".agents/skills/verify-app/")) or ".test." in p.name or "_test." in p.name or p.name.startswith("test_")
            (exec_blobs if is_exec else src_blobs).append(p.read_text(encoding="utf-8", errors="replace"))
    exec_text, src_text = "\n".join(exec_blobs), "\n".join(src_blobs)
    exec_linked, src_only, unlinked = [], [], []
    for cap in sorted(capabilities):
        tokens = (f"specs/{cap}", f"spec/{cap}")
        if any(tok in exec_text for tok in tokens):
            exec_linked.append(cap)
        elif any(tok in src_text for tok in tokens):
            src_only.append(cap)
        else:
            unlinked.append(cap)
    return {"executable_linked": exec_linked, "source_only_linked": src_only, "unlinked": unlinked}


def audit_repo(repo_root: Path, max_pending: int, fail_on_stale: bool, require_backlinks: bool) -> Tuple[bool, Dict[str, Any]]:
    openspec_dir, cli = repo_root / "openspec", detect_openspec_cli()
    if not openspec_dir.exists():
        reason = "openspec/ directory absent (opt-in inactive; run --init to scaffold OpenSpec 2.x)."
        return True, {"ok": True, "active": False, "openspec_version_policy": "2.x-only", "cli": cli, "reason": reason}
    cfg, cfg_errs = parse_config_2x(openspec_dir)
    if cfg_errs or cfg is None:
        return False, {"ok": False, "active": True, "openspec_version_policy": "2.x-only", "cli": cli, "violations": cfg_errs}
    catalog, spec_errs = load_canonical_specs(openspec_dir)
    pending, delta_errs = apply_pending_changes(openspec_dir, catalog)
    cli_errs = run_cli_strict_archive(openspec_dir, pending, cli)
    backlinks = scan_backlinks(repo_root, list(catalog.keys()))
    violations = cfg_errs + spec_errs + delta_errs + cli_errs
    stale_exceeded = len(pending) > max_pending
    if fail_on_stale and stale_exceeded:
        violations.append(f"openspec/changes [PENDING_CAP_EXCEEDED] {len(pending)} unarchived changes exceed max_pending={max_pending}.")
    if require_backlinks and backlinks["unlinked"]:
        violations.append(f"openspec/specs [UNLINKED_SPECS] Capabilities missing code/test/FEATURE_MAP backlinks: {', '.join(backlinks['unlinked'])}.")

    evidence_dir = repo_root / ".agents" / "evidence"
    out_dir = evidence_dir if (evidence_dir.is_dir() and not (repo_root / ".artifacts").is_dir()) else (repo_root / ".artifacts" / "openspec")
    out_dir.mkdir(parents=True, exist_ok=True)
    report_path = out_dir / "OPENSPEC_REPORT.md"
    report_lines = [
        "# OpenSpec 2.x Specification & Traceability Report",
        "",
        f"- **Generated:** `{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}`",
        f"- **Schema:** `{cfg['schema']}` (`2.x-only`) | **CLI:** `{cli.get('version') or 'absent (Python gate active)'}`",
        f"- **Capabilities:** `{len(catalog)}` | **Pending Changes:** `{len(pending)}` (cap `{max_pending}`)",
        f"- **Violations:** `{len(violations)}` | **Unlinked Capabilities (Advisory):** `{len(backlinks['unlinked'])}`",
        "",
        "## 1. Hard Gate Violations",
        "",
        *([f"- `{v}`" for v in violations] or ["- None."]),
        "",
        "## 2. Pending Unarchived Changes",
        "",
        *([f"- `{ch}`" for ch in pending] or ["- None (clean archive state)."]),
        "",
        "## 3. Capability Backlink Coverage",
        "",
        f"- **Executable Test / Verify-App Linked ({len(backlinks['executable_linked'])}):** {', '.join(backlinks['executable_linked']) or 'none'}",
        f"- **Source-Only Linked ({len(backlinks['source_only_linked'])}):** {', '.join(backlinks['source_only_linked']) or 'none'}",
        f"- **Unlinked Advisory ({len(backlinks['unlinked'])}):** {', '.join(backlinks['unlinked']) or 'none'}",
    ]
    report_path.write_text("\n".join(report_lines) + "\n", encoding="utf-8")
    return (not violations), {
        "ok": not violations,
        "active": True,
        "openspec_version_policy": "2.x-only",
        "schema": cfg["schema"],
        "cli": cli,
        "capabilities": len(catalog),
        "pending_changes": pending,
        "pending_cap_exceeded_advisory": stale_exceeded,
        "backlinks": backlinks,
        "report_path": str(report_path),
        "violations": violations,
    }


def init_openspec_2x(repo_root: Path) -> Tuple[bool, Dict[str, Any]]:
    openspec_dir = repo_root / "openspec"
    if (openspec_dir / "project.md").exists():
        return False, {"ok": False, "error": "Legacy OpenSpec 1.x openspec/project.md exists; delete or migrate before --init."}
    (openspec_dir / "specs").mkdir(parents=True, exist_ok=True)
    (openspec_dir / "changes" / "archive").mkdir(parents=True, exist_ok=True)
    cfg_path = openspec_dir / "config.yaml"
    if not cfg_path.exists():
        cfg_path.write_text(
            "schema: spec-driven\n\ncontext: |\n  Governed by agent-rig OpenSpec 2.x mechanical gate.\n"
            "  Specs use SHALL/MUST requirements (<= 500 chars) with WHEN/THEN scenarios and executable backlinks.\n",
            encoding="utf-8",
        )
    return True, {"ok": True, "initialized": str(cfg_path.relative_to(repo_root))}


def check_harness() -> Tuple[bool, Dict[str, Any]]:
    cli, tmp = detect_openspec_cli(), Path(tempfile.mkdtemp(prefix="openspec-harness-"))
    try:
        v1_dir = tmp / "v1" / "openspec"
        v1_dir.mkdir(parents=True)
        (v1_dir / "project.md").write_text("# Legacy 1.x\n", encoding="utf-8")
        ok_v1, res_v1 = audit_repo(tmp / "v1", 5, False, False)
        rejects_1x = (not ok_v1) and any("UNSUPPORTED_OPENSPEC_1X" in v for v in res_v1.get("violations", []))

        v2_root = tmp / "v2"
        init_openspec_2x(v2_root)
        cap_dir = v2_root / "openspec" / "specs" / "auth-session"
        cap_dir.mkdir(parents=True)
        (cap_dir / "spec.md").write_text(
            "# Auth Session Specification\n\n## Purpose\n"
            "Define session token validation, revocation fencing, and HTTP status invariants for authenticated API routes.\n\n"
            "## Requirements\n\n### Requirement: Session token fencing\nThe server SHALL reject stale tokens with HTTP 401.\n\n"
            "#### Scenario: Stale token rejected\n- **WHEN** a client sends a revoked token\n- **THEN** the server responds 401\n",
            encoding="utf-8",
        )
        (v2_root / "tests").mkdir(parents=True)
        (v2_root / "tests" / "test_auth.py").write_text('"""See specs/auth-session."""\n', encoding="utf-8")
        ok_clean, _ = audit_repo(v2_root, 5, True, True)

        ch_dir = v2_root / "openspec" / "changes" / "overflow-mod"
        (ch_dir / "specs" / "auth-session").mkdir(parents=True)
        (ch_dir / "proposal.md").write_text("# Proposal\n", encoding="utf-8")
        (ch_dir / "tasks.md").write_text("- [x] 1.1 Test\n", encoding="utf-8")
        long_stmt = "The server SHALL " + ("enforce strict fencing across sessions " * 15)
        (ch_dir / "specs" / "auth-session" / "spec.md").write_text(
            f"## MODIFIED Requirements\n\n### Requirement: Session token fencing\n{long_stmt}\n\n"
            "#### Scenario: Stale token rejected\n- **WHEN** a revoked token arrives\n- **THEN** 401 is returned\n",
            encoding="utf-8",
        )
        ok_over, res_over = audit_repo(v2_root, 5, False, False)
        catches_500 = (not ok_over) and any("REQ_TOO_LONG" in v for v in res_over.get("violations", []))
        all_ok = cli.get("ok", False) and rejects_1x and ok_clean and catches_500
        checks = {
            "rejects_openspec_1x": rejects_1x,
            "validates_openspec_2x_and_backlinks": ok_clean,
            "catches_modified_500_char_overflow": catches_500,
        }
        return all_ok, {"ok": all_ok, "openspec_version_policy": "2.x-only", "cli": cli, "self_checks": checks}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="Enforce OpenSpec 2.x specification, delta-archive, and backlink invariants.")
    parser.add_argument("--repo", default="")
    parser.add_argument("--audit", action="store_true")
    parser.add_argument("--init", action="store_true")
    parser.add_argument("--check-harness", action="store_true")
    parser.add_argument("--max-pending", type=int, default=5)
    parser.add_argument("--fail-on-stale", action="store_true")
    parser.add_argument("--require-backlinks", action="store_true")
    args = parser.parse_args()
    if args.check_harness:
        ok, payload = check_harness()
    else:
        repo_root = Path(args.repo).resolve() if args.repo else Path(__file__).resolve().parents[3]
        ok, payload = init_openspec_2x(repo_root) if args.init else audit_repo(repo_root, args.max_pending, args.fail_on_stale, args.require_backlinks)
    print(json.dumps(payload, indent=2))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
