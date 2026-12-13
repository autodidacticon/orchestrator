#!/usr/bin/env python3
import argparse
import ast
import fnmatch
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import time
import tokenize
from collections import Counter
from pathlib import Path
from typing import Dict, List, Optional, Set, Tuple

TS_EXTS = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts", ".cjs", ".cts"}
PY_EXTS = {".py"}
RS_EXTS = {".rs"}
ALL_SOURCE_EXTS = TS_EXTS | PY_EXTS | RS_EXTS

KEEP_PREFIX_RE = re.compile(
    r"^\s*(?:SAFETY|EXTERNAL|FOREIGN|VENDOR|INVARIANT|EFFECT-JUSTIFIED|PERF-BUDGET)\s*:\s*\S+",
    re.IGNORECASE,
)
LEGAL_RE = re.compile(
    r"(?:SPDX-License-Identifier|Copyright\s*(?:\(c\)|©|\d{4})|Licensed under|All rights reserved|MIT License|Apache License)",
    re.IGNORECASE,
)
FORMATTER_RE = re.compile(
    r"^\s*(?:prettier-ignore|biome-ignore\s+format|fmt:\s*(?:off|on|skip)|rustfmt::skip|deno-fmt-ignore)\b",
    re.IGNORECASE,
)
ISSUE_OR_RFC_RE = re.compile(
    r"(?:https?://\S+|\bRFC[\s-]?\d+\b|\b(?:issue|bug|ticket)\s*#\d+\b)",
    re.IGNORECASE,
)
OPENSPEC_TRACE_RE = re.compile(
    r"(?:^|[\s(])(?:see\s+)?(?:specs|openspec)/[A-Za-z0-9_./-]+",
    re.IGNORECASE,
)
SUPPRESSION_TS_RE = re.compile(
    r"@ts-ignore\b|@ts-expect-error\b|@ts-nocheck\b|eslint-disable(?:-next-line|-line)?\b|biome-ignore\b"
)
SUPPRESSION_PY_RE = re.compile(r"#\s*(?:type:\s*ignore|noqa|pyright:\s*ignore)\b")


def hydrate_env() -> Dict[str, str]:
    env = os.environ.copy()
    home = Path.home()
    extra_paths = [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        str(home / ".local" / "bin"),
        str(home / ".cargo" / "bin"),
        str(home / ".local" / "share" / "fnm" / "aliases" / "default" / "bin"),
    ]
    fnm_multishells = home / ".local" / "state" / "fnm_multishells"
    if fnm_multishells.is_dir():
        shells = sorted(fnm_multishells.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True)
        for s in shells[:3]:
            b = s / "bin"
            if (b / "node").exists():
                extra_paths.append(str(b))
                break
    current = env.get("PATH", "").split(os.pathsep)
    merged = []
    for p in extra_paths + current:
        if p and p not in merged:
            merged.append(p)
    env["PATH"] = os.pathsep.join(merged)
    return env


def find_repo_root(start: Path) -> Path:
    cur = start.resolve()
    for candidate in [cur] + list(cur.parents):
        if (candidate / ".agents" / "guardrails.json").exists() or (candidate / ".git").exists():
            return candidate
    return cur


def load_config(repo_root: Path) -> Dict:
    cfg_path = repo_root / ".agents" / "guardrails.json"
    default_path = repo_root / ".agents" / "guardrails.default.json"
    for p in (cfg_path, default_path):
        if p.exists():
            return json.loads(p.read_text(encoding="utf-8"))
    return {
        "version": 1,
        "mode": "strict",
        "stacks": ["auto"],
        "ignore_globs": [".git/**", ".agents/**", "node_modules/**", "target/**", ".venv/**"],
        "rules": {
            "no_narrative_comments": True,
            "no_unjustified_suppressions": True,
            "no_escape_hatches": True,
            "no_react_use_effect": True,
            "no_rust_unwrap_in_prod": True,
            "require_rust_safety_comment": True,
            "feature_encapsulation": True,
            "layer_boundaries": True,
            "max_file_lines": 600,
        },
        "architecture": {
            "feature_roots": ["src/features", "features", "app/features"],
            "feature_public_entrypoints": ["index", "public", "mod", "lib", "__init__", "api", "contract", "types"],
            "forbidden_layer_imports": [],
        },
        "stage2_commands": {"typescript": [], "python": [], "rust": [], "custom": []},
    }


def matches_any_glob(rel_posix: str, globs: List[str]) -> bool:
    for g in globs:
        if fnmatch.fnmatch(rel_posix, g):
            return True
        if g.startswith("**/") and fnmatch.fnmatch(rel_posix, g[3:]):
            return True
        if g.endswith("/**") and (rel_posix == g[:-3] or rel_posix.startswith(g[:-2])):
            return True
    return False


def is_test_file(rel_posix: str) -> bool:
    name = Path(rel_posix).name
    parts = Path(rel_posix).parts
    if any(p in {"tests", "test", "__tests__", "benches", "examples", "fixtures"} for p in parts):
        return True
    if re.search(r"(?:\.test|\.spec|_test|_spec)\.[^.]+$", name):
        return True
    if name.startswith("test_") and name.endswith(".py"):
        return True
    return False


def get_candidate_files(repo_root: Path, cfg: Dict, scope: str) -> List[Path]:
    ignore_globs = cfg.get("ignore_globs", [])
    files: Set[Path] = set()

    if scope in ("diff", "staged"):
        try:
            if scope == "staged":
                out = subprocess.check_output(
                    ["git", "diff", "--cached", "--name-only", "--diff-filter=ACMR"],
                    cwd=repo_root,
                    stderr=subprocess.DEVNULL,
                    text=True,
                )
                for line in out.splitlines():
                    if line.strip():
                        files.add(repo_root / line.strip())
            else:
                for cmd in (
                    ["git", "diff", "--name-only", "--diff-filter=ACMR", "HEAD"],
                    ["git", "diff", "--name-only", "--diff-filter=ACMR"],
                    ["git", "diff", "--cached", "--name-only", "--diff-filter=ACMR"],
                    ["git", "ls-files", "--others", "--exclude-standard"],
                ):
                    rc = subprocess.run(cmd, cwd=repo_root, capture_output=True, text=True)
                    if rc.returncode == 0:
                        for line in rc.stdout.splitlines():
                            if line.strip():
                                files.add(repo_root / line.strip())
        except Exception:
            scope = "all"

    if scope == "all":
        rc = subprocess.run(
            ["git", "ls-files", "--cached", "--others", "--exclude-standard"],
            cwd=repo_root,
            capture_output=True,
            text=True,
        )
        if rc.returncode == 0:
            for line in rc.stdout.splitlines():
                if line.strip():
                    files.add(repo_root / line.strip())
        else:
            for root, dirs, filenames in os.walk(repo_root):
                rel_dir = Path(root).relative_to(repo_root).as_posix()
                dirs[:] = [
                    d for d in dirs
                    if not matches_any_glob((f"{rel_dir}/{d}" if rel_dir != "." else d) + "/", ignore_globs)
                    and d not in {".git", "node_modules", "target", ".venv", ".agents"}
                ]
                for fn in filenames:
                    files.add(Path(root) / fn)

    result = []
    for p in sorted(files):
        if not p.is_file() or p.suffix not in ALL_SOURCE_EXTS:
            continue
        rel = p.relative_to(repo_root).as_posix()
        if matches_any_glob(rel, ignore_globs):
            continue
        result.append(p)
    return result


class Violation:
    def __init__(self, rel_path: str, line: int, rule: str, message: str, snippet: str, fix_hint: str):
        self.rel_path = rel_path
        self.line = line
        self.rule = rule
        self.message = message
        self.snippet = snippet.strip()[:160]
        self.fix_hint = fix_hint

    def fingerprint(self) -> str:
        norm = re.sub(r"\s+", " ", self.snippet)
        raw = f"{self.rel_path}|{self.rule}|{norm}"
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]

    def to_dict(self) -> Dict:
        return {
            "file": self.rel_path,
            "line": self.line,
            "rule": self.rule,
            "message": self.message,
            "snippet": self.snippet,
            "fix_hint": self.fix_hint,
            "fingerprint": self.fingerprint(),
        }


def is_allowed_comment_body(body: str, is_doc: bool = False, allow_openspec: bool = False) -> bool:
    if is_doc:
        return True
    stripped = body.strip()
    if not stripped:
        return False
    if KEEP_PREFIX_RE.match(stripped):
        return True
    if LEGAL_RE.search(stripped):
        return True
    if FORMATTER_RE.match(stripped):
        return True
    if ISSUE_OR_RFC_RE.search(stripped):
        return True
    if allow_openspec and OPENSPEC_TRACE_RE.search(stripped):
        return True
    return False


def group_contiguous_line_comments(
    comments: List[Tuple[int, str, bool]],
    raw_lines: List[str],
    comment_starter: str,
) -> Dict[int, str]:
    """
    Maps each comment line number to the combined text of its contiguous standalone comment paragraph,
    so multi-line '// ... \\n // ... See specs/...' or '// EXTERNAL: ... \\n // details' blocks evaluate coherently.
    """
    standalone_lines = set()
    for ln, _body, is_doc in comments:
        if not is_doc and 1 <= ln <= len(raw_lines):
            if raw_lines[ln - 1].lstrip().startswith(comment_starter):
                standalone_lines.add(ln)

    ordered = [(ln, body) for ln, body, is_doc in comments if not is_doc and ln in standalone_lines]
    ordered.sort(key=lambda x: x[0])

    paragraphs: List[List[Tuple[int, str]]] = []
    for ln, body in ordered:
        if paragraphs and ln == paragraphs[-1][-1][0] + 1:
            paragraphs[-1].append((ln, body))
        else:
            paragraphs.append([(ln, body)])

    merged: Dict[int, str] = {}
    for para in paragraphs:
        combined = "\n".join(b.strip() for _, b in para)
        for ln, _ in para:
            merged[ln] = combined
    return merged


def scan_clike_tokens(source: str, is_rust: bool = False) -> Tuple[List[Tuple[int, str, bool]], str]:
    """
    Lexically separates comments and strings from code for TS/JS and Rust.
    Returns:
      - comments: list of (line_no, comment_body, is_doc_comment)
      - code_only: source with string contents blanked and comments replaced by spaces (preserving line breaks)
    """
    comments: List[Tuple[int, str, bool]] = []
    code_chars: List[str] = []
    n = len(source)
    i = 0
    line = 1

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""

        if ch == "\n":
            code_chars.append("\n")
            line += 1
            i += 1
            continue

        if i == 0 and source.startswith("#!"):
            end = source.find("\n")
            if end == -1:
                break
            i = end
            continue

        # Line comment
        if ch == "/" and nxt == "/":
            after = source[i + 2 : i + 4]
            is_doc = False
            if is_rust and (source[i + 2 : i + 3] in ("/", "!") and after != "///"):
                is_doc = True
            end = source.find("\n", i + 2)
            if end == -1:
                end = n
            raw_body = source[i + 2 : end]
            if is_doc:
                raw_body = raw_body[1:]
            comments.append((line, raw_body, is_doc))
            code_chars.append(" " * (end - i))
            i = end
            continue

        # Block comment
        if ch == "/" and nxt == "*":
            third = source[i + 2 : i + 3]
            fourth = source[i + 3 : i + 4]
            is_doc = (third == "*" and fourth != "*") or (is_rust and third == "!")
            start_line = line
            end = source.find("*/", i + 2)
            if end == -1:
                end = n
                seg = source[i + 2 :]
                i = n
            else:
                seg = source[i + 2 : end]
                i = end + 2
            comments.append((start_line, seg, is_doc))
            for c in seg:
                code_chars.append("\n" if c == "\n" else " ")
                if c == "\n":
                    line += 1
            code_chars.append("    ")
            continue

        # Rust raw string r#"..."#
        if is_rust and ch == "r" and (nxt == '"' or nxt == "#"):
            j = i + 1
            hashes = 0
            while j < n and source[j] == "#":
                hashes += 1
                j += 1
            if j < n and source[j] == '"':
                closing = '"' + ("#" * hashes)
                end = source.find(closing, j + 1)
                if end == -1:
                    end = n
                else:
                    end += len(closing)
                seg = source[i:end]
                code_chars.append('"')
                for c in seg[1:-1]:
                    if c == "\n":
                        code_chars.append("\n")
                        line += 1
                    else:
                        code_chars.append(" ")
                code_chars.append('"')
                i = end
                continue

        # Strings: "...", '...', `...`
        if ch in ('"', "'", "`"):
            if is_rust and ch == "'":
                # Distinguish Rust lifetime ('a, 'static, '_) from char literal ('x', '\n')
                m_char = re.match(r"^'(?:\\.|[^'\\\n])'", source[i:])
                if m_char:
                    code_chars.append("'" + (" " * (len(m_char.group(0)) - 2)) + "'")
                    i += len(m_char.group(0))
                    continue
                else:
                    code_chars.append(ch)
                    i += 1
                    continue
            if is_rust and ch == "`":
                code_chars.append(ch)
                i += 1
                continue

            quote = ch
            code_chars.append(quote)
            i += 1
            while i < n:
                c = source[i]
                if c == "\\":
                    code_chars.append("  ")
                    if i + 1 < n and source[i + 1] == "\n":
                        line += 1
                    i += 2
                    continue
                if c == "\n":
                    code_chars.append("\n")
                    line += 1
                    i += 1
                    if quote != "`":
                        break
                    continue
                if c == quote:
                    code_chars.append(quote)
                    i += 1
                    break
                code_chars.append(" ")
                i += 1
            continue

        code_chars.append(ch)
        i += 1

    return comments, "".join(code_chars)


def extract_feature_owner(rel_posix: str, feature_roots: List[str]) -> Optional[Tuple[str, str, str]]:
    """
    If rel_posix is inside a configured feature root (e.g. src/features/auth/login.ts),
    returns (feature_root_matched, feature_name, sub_path_inside_feature).
    """
    for pattern in feature_roots:
        if "*" in pattern:
            parts = pattern.split("*")
            prefix = parts[0]
            suffix = parts[1] if len(parts) > 1 else ""
            if rel_posix.startswith(prefix) and suffix in rel_posix:
                idx = rel_posix.find(suffix, len(prefix))
                matched_root = rel_posix[: idx + len(suffix)].strip("/")
                rest = rel_posix[len(matched_root) :].lstrip("/")
                segs = rest.split("/")
                if len(segs) >= 2:
                    return matched_root, segs[0], "/".join(segs[1:])
        else:
            norm = pattern.strip("/")
            if rel_posix.startswith(norm + "/"):
                rest = rel_posix[len(norm) + 1 :]
                segs = rest.split("/")
                if len(segs) >= 2:
                    return norm, segs[0], "/".join(segs[1:])
    return None


def resolve_relative_import(rel_posix: str, spec: str) -> Optional[str]:
    if spec.startswith("."):
        base_dir = Path(rel_posix).parent
        resolved = os.path.normpath((base_dir / spec).as_posix())
        return resolved.replace("\\", "/")
    for alias in ("@/", "~/", "src/"):
        if spec.startswith(alias):
            tail = spec[len(alias) :] if alias != "src/" else spec
            if rel_posix.startswith("src/") and alias in ("@/", "~/"):
                return f"src/{tail}"
            return tail
    return None


def check_import_boundaries(
    rel_posix: str,
    line_no: int,
    raw_line: str,
    target_rel: str,
    cfg: Dict,
    violations: List[Violation],
) -> None:
    rules = cfg.get("rules", {})
    arch = cfg.get("architecture", {})
    feature_roots = arch.get("feature_roots", [])
    public_entries = set(arch.get("feature_public_entrypoints", ["index", "public", "mod", "lib", "__init__"]))

    if rules.get("feature_encapsulation", True):
        src_feat = extract_feature_owner(rel_posix, feature_roots)
        dst_feat = extract_feature_owner(target_rel, feature_roots)
        if dst_feat is not None:
            dst_root, dst_name, dst_sub = dst_feat
            src_same = src_feat is not None and src_feat[0] == dst_root and src_feat[1] == dst_name
            if not src_same:
                stem = Path(dst_sub).stem
                is_top_level_public = ("/" not in dst_sub) and (stem in public_entries)
                if not is_top_level_public:
                    violations.append(
                        Violation(
                            rel_posix,
                            line_no,
                            "feature-encapsulation",
                            f"Cross-feature private import into '{dst_root}/{dst_name}/{dst_sub}' is forbidden.",
                            raw_line,
                            f"Import only from '{dst_root}/{dst_name}' public entrypoint ({', '.join(sorted(public_entries))}).",
                        )
                    )
        else:
            # Handle directory import directly to feature folder (e.g. ../other-feature) -> allowed!
            pass

    if rules.get("layer_boundaries", True):
        for rule in arch.get("forbidden_layer_imports", []):
            from_globs = rule.get("from_globs", [])
            bad_globs = rule.get("cannot_import_globs", [])
            if matches_any_glob(rel_posix, from_globs):
                probe = target_rel if "/" in target_rel else f"{target_rel}/index"
                if matches_any_glob(target_rel, bad_globs) or matches_any_glob(probe, bad_globs):
                    violations.append(
                        Violation(
                            rel_posix,
                            line_no,
                            f"layer-boundary:{rule.get('name', 'forbidden-import')}",
                            f"Forbidden cross-layer import '{target_rel}': {rule.get('reason', '')}",
                            raw_line,
                            "Move shared logic behind a typed command/RPC boundary or shared lower-level module.",
                        )
                    )


def check_typescript_file(rel_posix: str, source: str, cfg: Dict) -> List[Violation]:
    violations: List[Violation] = []
    rules = cfg.get("rules", {})
    raw_lines = source.splitlines()
    comments, code_only = scan_clike_tokens(source, is_rust=False)
    code_lines = code_only.splitlines()
    comment_by_line: Dict[int, List[str]] = {}
    for ln, body, _is_doc in comments:
        comment_by_line.setdefault(ln, []).append(body.strip())

    allow_openspec = bool(rules.get("allow_openspec_traceability", False) or cfg.get("orchestrator_compat", False))
    para_by_line = group_contiguous_line_comments(comments, raw_lines, "//")

    for ln, body, is_doc in comments:
        raw_line = raw_lines[ln - 1] if ln - 1 < len(raw_lines) else body
        stripped = body.strip()

        if SUPPRESSION_TS_RE.search(stripped):
            if rules.get("no_unjustified_suppressions", True):
                if "@ts-ignore" in stripped or "@ts-nocheck" in stripped:
                    violations.append(
                        Violation(
                            rel_posix,
                            ln,
                            "no-ts-ignore",
                            "@ts-ignore / @ts-nocheck is banned; fix the type or use @ts-expect-error -- EXTERNAL: <reason>.",
                            raw_line,
                            "Replace with accurate types, or if forced by a vendor bug use '@ts-expect-error -- EXTERNAL: <reason>'.",
                        )
                    )
                elif "--" not in stripped and not KEEP_PREFIX_RE.search(stripped):
                    violations.append(
                        Violation(
                            rel_posix,
                            ln,
                            "no-unjustified-suppression",
                            "Lint/type suppression lacks an explicit '-- EXTERNAL: <reason>' justification.",
                            raw_line,
                            "Fix the underlying violation or append '-- EXTERNAL: <specific external constraint>'.",
                        )
                    )
            continue

        effective_body = para_by_line.get(ln, body)
        if rules.get("no_narrative_comments", True) and not is_allowed_comment_body(effective_body, is_doc, allow_openspec):
            violations.append(
                Violation(
                    rel_posix,
                    ln,
                    "no-narrative-comments",
                    "Inline narrative comment is banned (Dune/pstack rule: rename symbols to self-document or encode in types/tests).",
                    raw_line,
                    "Delete the comment and clarify symbol/type names, or prefix with 'EXTERNAL:' / 'SAFETY:' / 'INVARIANT:' if documenting an external constraint.",
                )
            )

    def has_external_tag_near(line_no: int, tag_pattern: re.Pattern = KEEP_PREFIX_RE) -> bool:
        for check_ln in (line_no, line_no - 1):
            for cbody in comment_by_line.get(check_ln, []):
                if tag_pattern.match(cbody):
                    return True
        return False

    effect_tag_re = re.compile(r"^\s*(?:EFFECT-JUSTIFIED|EXTERNAL)\s*:\s*\S+", re.IGNORECASE)
    import_re = re.compile(
        r"""(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\(\s*['"]([^'"]+)['"]\s*\)"""
    )

    for idx, cline in enumerate(code_lines):
        ln = idx + 1
        raw_line = raw_lines[idx] if idx < len(raw_lines) else cline

        if rules.get("no_react_use_effect", True) and not is_test_file(rel_posix):
            if re.search(r"\b(?:React\.)?useEffect\s*\(", cline):
                if not has_external_tag_near(ln, effect_tag_re):
                    violations.append(
                        Violation(
                            rel_posix,
                            ln,
                            "no-react-use-effect",
                            "Raw useEffect is banned; derive values during render or trigger side effects in event handlers.",
                            raw_line,
                            "Refactor to derived state / event handler, or precede with '// EFFECT-JUSTIFIED: <external DOM/subscription sync>'.",
                        )
                    )

        if rules.get("no_escape_hatches", True) and not is_test_file(rel_posix):
            if re.search(r"(?::\s*any\b|\bas\s+any\b|<\s*any\s*>|\bArray<\s*any\s*>)", cline):
                if not has_external_tag_near(ln):
                    violations.append(
                        Violation(
                            rel_posix,
                            ln,
                            "no-explicit-any",
                            "Explicit 'any' breaks mechanical type safety.",
                            raw_line,
                            "Use 'unknown' with narrowing, a concrete type/generic, or '// EXTERNAL: <vendor reason>' above.",
                        )
                    )
            if re.search(r"\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}", cline):
                violations.append(
                    Violation(
                        rel_posix,
                        ln,
                        "no-empty-catch",
                        "Empty catch block silently swallows runtime failures.",
                        raw_line,
                        "Handle or propagate the error explicitly.",
                    )
                )

        # Import boundary scanning on original line (when code_only confirms import keyword outside comments)
        if re.search(r"\b(?:import|export|require)\b", cline):
            for m in import_re.finditer(raw_line):
                spec = m.group(1) or m.group(2) or m.group(3)
                if spec:
                    resolved = resolve_relative_import(rel_posix, spec)
                    if resolved:
                        check_import_boundaries(rel_posix, ln, raw_line, resolved, cfg, violations)

    return violations


def collect_python_docstring_lines(tree: ast.AST) -> Set[int]:
    doc_lines: Set[int] = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.body and isinstance(node.body[0], ast.Expr):
                val = node.body[0].value
                if isinstance(val, ast.Constant) and isinstance(val.value, str):
                    start = node.body[0].lineno
                    end = getattr(node.body[0], "end_lineno", start)
                    for lno in range(start, end + 1):
                        doc_lines.add(lno)
    return doc_lines


def check_python_file(rel_posix: str, source: str, cfg: Dict) -> List[Violation]:
    violations: List[Violation] = []
    rules = cfg.get("rules", {})
    raw_lines = source.splitlines()

    try:
        tree = ast.parse(source, filename=rel_posix)
    except SyntaxError as exc:
        violations.append(
            Violation(
                rel_posix,
                exc.lineno or 1,
                "python-syntax-error",
                f"Python syntax error: {exc.msg}",
                raw_lines[(exc.lineno or 1) - 1] if raw_lines else "",
                "Fix the Python syntax error.",
            )
        )
        return violations

    allow_openspec = bool(rules.get("allow_openspec_traceability", False) or cfg.get("orchestrator_compat", False))
    py_comments_raw: List[Tuple[int, str, bool]] = []
    comment_by_line: Dict[int, str] = {}
    try:
        tok_stream = tokenize.generate_tokens(io.StringIO(source).readline)
        for tok_type, tok_str, (srow, _scol), _end, _line in tok_stream:
            if tok_type == tokenize.COMMENT:
                if srow == 1 and tok_str.startswith("#!"):
                    continue
                body = tok_str.lstrip("#").strip()
                comment_by_line[srow] = body
                py_comments_raw.append((srow, body, False))
    except tokenize.TokenError:
        pass

    py_para_by_line = group_contiguous_line_comments(py_comments_raw, raw_lines, "#")
    for srow, body, _ in py_comments_raw:
        raw_line = raw_lines[srow - 1] if srow - 1 < len(raw_lines) else body
        tok_str = f"# {body}"
        if SUPPRESSION_PY_RE.search(tok_str):
            if rules.get("no_unjustified_suppressions", True):
                has_code = bool(re.search(r"(?:type:\s*ignore\[[^\]]+\]|noqa:\s*[A-Z]+\d+|pyright:\s*ignore\[[^\]]+\])", tok_str))
                has_reason = ("--" in body) or bool(KEEP_PREFIX_RE.search(body))
                if not (has_code and has_reason):
                    violations.append(
                        Violation(
                            rel_posix,
                            srow,
                            "no-unjustified-suppression",
                            "Python suppression must name a specific error code AND '-- EXTERNAL: <reason>'.",
                            raw_line,
                            "Use e.g. '# type: ignore[arg-type] -- EXTERNAL: vendor stub mismatch' or fix the type.",
                        )
                    )
            continue

        effective_body = py_para_by_line.get(srow, body)
        if rules.get("no_narrative_comments", True) and not is_allowed_comment_body(effective_body, is_doc=False, allow_openspec=allow_openspec):
            violations.append(
                Violation(
                    rel_posix,
                    srow,
                    "no-narrative-comments",
                    "Inline narrative comment is banned; use self-explanatory names, types, or docstrings on public contracts.",
                    raw_line,
                    "Delete the comment and improve naming, or prefix with '# EXTERNAL:' / '# INVARIANT:' for unchangeable external constraints.",
                )
            )

    def has_external_near(ln: int) -> bool:
        for check_ln in (ln, ln - 1):
            c = comment_by_line.get(check_ln, "")
            if KEEP_PREFIX_RE.match(c):
                return True
        return False

    for node in ast.walk(tree):
        if rules.get("no_escape_hatches", True) and not is_test_file(rel_posix):
            if isinstance(node, ast.ExceptHandler):
                ln = node.lineno
                raw_line = raw_lines[ln - 1] if ln - 1 < len(raw_lines) else ""
                if node.type is None:
                    violations.append(
                        Violation(
                            rel_posix,
                            ln,
                            "no-bare-except",
                            "Bare 'except:' catches SystemExit/KeyboardInterrupt and hides bugs.",
                            raw_line,
                            "Catch a specific exception class and handle or re-raise it.",
                        )
                    )
                elif (
                    len(node.body) == 1
                    and isinstance(node.body[0], (ast.Pass, ast.Expr))
                    and (
                        isinstance(node.body[0], ast.Pass)
                        or (isinstance(node.body[0].value, ast.Constant) and node.body[0].value.value is Ellipsis)
                    )
                    and not has_external_near(ln)
                ):
                    violations.append(
                        Violation(
                            rel_posix,
                            ln,
                            "no-silent-except-pass",
                            "Silent 'except ...: pass' swallows exceptions without logging or recovery.",
                            raw_line,
                            "Handle the error explicitly or document an external constraint with '# EXTERNAL: <reason>'.",
                        )
                    )

            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                defaults = list(node.args.defaults) + [d for d in node.args.kw_defaults if d is not None]
                for d in defaults:
                    if isinstance(d, (ast.List, ast.Dict, ast.Set)):
                        ln = node.lineno
                        violations.append(
                            Violation(
                                rel_posix,
                                ln,
                                "no-mutable-default-arg",
                                f"Function '{node.name}' uses a mutable default argument.",
                                raw_lines[ln - 1] if ln - 1 < len(raw_lines) else node.name,
                                "Default to 'None' and initialize a fresh collection inside the function.",
                            )
                        )

            if isinstance(node, ast.Name) and node.id == "Any":
                ln = node.lineno
                if not has_external_near(ln):
                    # Verify it's not an import line itself
                    raw_line = raw_lines[ln - 1] if ln - 1 < len(raw_lines) else ""
                    if not re.match(r"^\s*(?:from|import)\s+", raw_line):
                        violations.append(
                            Violation(
                                rel_posix,
                                ln,
                                "no-python-any",
                                "Explicit 'Any' disables static type verification.",
                                raw_line,
                                "Use a Protocol, TypedDict, dataclass, generic TypeVar, or 'object' with isinstance narrowing.",
                            )
                        )

        # Python import boundary checks
        if isinstance(node, ast.Import):
            ln = node.lineno
            raw_line = raw_lines[ln - 1] if ln - 1 < len(raw_lines) else ""
            for alias in node.names:
                target_path = alias.name.replace(".", "/")
                check_import_boundaries(rel_posix, ln, raw_line, target_path, cfg, violations)
        elif isinstance(node, ast.ImportFrom):
            ln = node.lineno
            raw_line = raw_lines[ln - 1] if ln - 1 < len(raw_lines) else ""
            base_dir = Path(rel_posix).parent
            if node.level and node.level > 0:
                anc = base_dir
                for _ in range(node.level - 1):
                    anc = anc.parent
                mod_part = (node.module or "").replace(".", "/")
                base_target = (anc / mod_part).as_posix() if mod_part else anc.as_posix()
            else:
                base_target = (node.module or "").replace(".", "/")
            for alias in node.names:
                candidate = f"{base_target}/{alias.name}".strip("/") if alias.name != "*" else base_target
                check_import_boundaries(rel_posix, ln, raw_line, base_target, cfg, violations)
                if candidate != base_target:
                    check_import_boundaries(rel_posix, ln, raw_line, candidate, cfg, violations)

    return violations


def check_rust_file(rel_posix: str, source: str, cfg: Dict) -> List[Violation]:
    violations: List[Violation] = []
    rules = cfg.get("rules", {})
    raw_lines = source.splitlines()
    comments, code_only = scan_clike_tokens(source, is_rust=True)
    code_lines = code_only.splitlines()
    comment_by_line: Dict[int, List[str]] = {}
    for ln, body, _is_doc in comments:
        comment_by_line.setdefault(ln, []).append(body.strip())

    allow_openspec = bool(rules.get("allow_openspec_traceability", False) or cfg.get("orchestrator_compat", False))
    rs_para_by_line = group_contiguous_line_comments(comments, raw_lines, "//")

    for ln, body, is_doc in comments:
        raw_line = raw_lines[ln - 1] if ln - 1 < len(raw_lines) else body
        effective_body = rs_para_by_line.get(ln, body)
        if rules.get("no_narrative_comments", True) and not is_allowed_comment_body(effective_body, is_doc, allow_openspec):
            violations.append(
                Violation(
                    rel_posix,
                    ln,
                    "no-narrative-comments",
                    "Inline narrative comment is banned; use Rust doc comments (/// or //!) for public contracts or '// SAFETY:' for invariants.",
                    raw_line,
                    "Delete the comment and express intent via types/enums, or use '///' on public items / '// SAFETY: <invariant>'.",
                )
            )

    def has_tag_near(ln: int, pattern: re.Pattern = KEEP_PREFIX_RE) -> bool:
        for check_ln in (ln, ln - 1, ln - 2):
            for cbody in comment_by_line.get(check_ln, []):
                if pattern.match(cbody):
                    return True
        return False

    safety_re = re.compile(r"^\s*SAFETY\s*:\s*\S+", re.IGNORECASE)
    cfg_test_line: Optional[int] = None
    use_re = re.compile(r"\buse\s+(?:crate|super|self)::([a-zA-Z0-9_:]+)")

    for idx, cline in enumerate(code_lines):
        ln = idx + 1
        raw_line = raw_lines[idx] if idx < len(raw_lines) else cline

        if re.search(r"#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]", cline):
            cfg_test_line = ln

        in_test_context = is_test_file(rel_posix) or (cfg_test_line is not None and ln >= cfg_test_line)

        if rules.get("require_rust_safety_comment", True):
            if re.search(r"\bunsafe\s*(?:\{|fn\b|impl\b|trait\b)", cline):
                if not has_tag_near(ln, safety_re):
                    violations.append(
                        Violation(
                            rel_posix,
                            ln,
                            "rust-unsafe-requires-safety-comment",
                            "Rust 'unsafe' block/item lacks an adjacent '// SAFETY: <invariant>' proof comment.",
                            raw_line,
                            "Prefer safe Rust (#![forbid(unsafe_code)]), or document the exact memory/aliasing invariant with '// SAFETY: ...'.",
                        )
                    )

        if rules.get("no_unjustified_suppressions", True):
            if re.search(r"#!?\s*\[\s*allow\s*\(", cline):
                if not has_tag_near(ln):
                    violations.append(
                        Violation(
                            rel_posix,
                            ln,
                            "no-unjustified-suppression",
                            "Rust #[allow(...)] attribute lacks an adjacent '// EXTERNAL:' or '// SAFETY:' justification.",
                            raw_line,
                            "Fix the compiler/clippy warning or add '// EXTERNAL: <reason>' directly above.",
                        )
                    )

        if not in_test_context:
            if rules.get("no_rust_unwrap_in_prod", True) and re.search(r"\.unwrap\s*\(\s*\)", cline):
                if not has_tag_near(ln):
                    violations.append(
                        Violation(
                            rel_posix,
                            ln,
                            "no-rust-unwrap",
                            "'.unwrap()' in non-test Rust code can panic at runtime.",
                            raw_line,
                            "Propagate errors with '?', match explicitly, or use '.expect(\"invariant reason\")' only for proven invariants.",
                        )
                    )
            if rules.get("no_escape_hatches", True) and re.search(r"\b(?:todo|unimplemented)!\s*\(", cline):
                violations.append(
                    Violation(
                        rel_posix,
                        ln,
                        "no-rust-todo-macro",
                        "todo!() / unimplemented!() panic stubs cannot remain in non-test code.",
                        raw_line,
                        "Complete the implementation before finishing.",
                    )
                )

        m_use = use_re.search(cline)
        if m_use:
            rust_mod_path = "src/" + m_use.group(1).replace("::", "/")
            check_import_boundaries(rel_posix, ln, raw_line, rust_mod_path, cfg, violations)

    return violations


def scan_files(repo_root: Path, files: List[Path], cfg: Dict) -> List[Violation]:
    all_violations: List[Violation] = []
    max_lines = cfg.get("rules", {}).get("max_file_lines", 600)

    for path in files:
        rel_posix = path.relative_to(repo_root).as_posix()
        try:
            source = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue

        line_count = len(source.splitlines())
        if max_lines and line_count > max_lines and not is_test_file(rel_posix):
            all_violations.append(
                Violation(
                    rel_posix,
                    max_lines,
                    "max-file-lines",
                    f"File has {line_count} lines (limit: {max_lines}). Oversized files degrade agent context accuracy.",
                    f"{rel_posix} ({line_count} lines)",
                    "Split cohesive responsibilities into isolated colocated files under the feature folder.",
                )
            )

        if path.suffix in TS_EXTS:
            all_violations.extend(check_typescript_file(rel_posix, source, cfg))
        elif path.suffix in PY_EXTS:
            all_violations.extend(check_python_file(rel_posix, source, cfg))
        elif path.suffix in RS_EXTS:
            all_violations.extend(check_rust_file(rel_posix, source, cfg))

    return all_violations


def filter_ratchet_baseline(repo_root: Path, violations: List[Violation]) -> Tuple[List[Violation], int]:
    baseline_path = repo_root / ".agents" / "guardrails-baseline.json"
    if not baseline_path.exists():
        return violations, 0

    try:
        data = json.loads(baseline_path.read_text(encoding="utf-8"))
        allowed_counts: Counter = Counter(data.get("fingerprints", {}))
    except Exception:
        return violations, 0

    active: List[Violation] = []
    suppressed = 0
    for v in violations:
        fp = v.fingerprint()
        if allowed_counts[fp] > 0:
            allowed_counts[fp] -= 1
            suppressed += 1
        else:
            active.append(v)
    return active, suppressed


def write_ratchet_baseline(repo_root: Path, cfg: Dict) -> Dict:
    files = get_candidate_files(repo_root, cfg, scope="all")
    violations = scan_files(repo_root, files, cfg)
    counts = Counter(v.fingerprint() for v in violations)
    baseline_path = repo_root / ".agents" / "guardrails-baseline.json"
    payload = {
        "version": 1,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "total_suppressed_instances": sum(counts.values()),
        "unique_fingerprints": len(counts),
        "fingerprints": dict(sorted(counts.items())),
    }
    baseline_path.parent.mkdir(parents=True, exist_ok=True)
    baseline_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return payload


def detect_stacks(repo_root: Path, cfg: Dict) -> Set[str]:
    configured = set(cfg.get("stacks", ["auto"]))
    if "auto" not in configured:
        return configured

    detected: Set[str] = set()
    if (repo_root / "tsconfig.json").exists() or (repo_root / "package.json").exists():
        detected.add("typescript")
    if (repo_root / "pyproject.toml").exists() or (repo_root / "requirements.txt").exists():
        detected.add("python")
    if (repo_root / "Cargo.toml").exists():
        detected.add("rust")

    for p in get_candidate_files(repo_root, cfg, scope="all")[:200]:
        if p.suffix in TS_EXTS:
            detected.add("typescript")
        elif p.suffix in PY_EXTS:
            detected.add("python")
        elif p.suffix in RS_EXTS:
            detected.add("rust")
    return detected


def run_stage2_toolchains(repo_root: Path, cfg: Dict, env: Dict[str, str]) -> List[Dict]:
    failures: List[Dict] = []
    stacks = detect_stacks(repo_root, cfg)
    custom_cmds = cfg.get("stage2_commands", {})

    def exec_check(label: str, cmd: List[str], cwd: Path = repo_root) -> None:
        proc = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True)
        if proc.returncode != 0:
            out = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
            failures.append({"tool": label, "command": " ".join(cmd), "output": out[-2500:]})

    # Custom overrides first if explicitly listed
    if "typescript" in stacks:
        if custom_cmds.get("typescript"):
            for c in custom_cmds["typescript"]:
                exec_check("typescript-custom", ["sh", "-c", c])
        else:
            local_tsc = repo_root / "node_modules" / ".bin" / "tsc"
            if (repo_root / "tsconfig.json").exists() and local_tsc.exists():
                exec_check("tsc", [str(local_tsc), "--noEmit"])
            elif (repo_root / "tsconfig.json").exists() and shutil.which("tsc", path=env["PATH"]):
                exec_check("tsc", ["tsc", "--noEmit"])

    if "python" in stacks:
        if custom_cmds.get("python"):
            for c in custom_cmds["python"]:
                exec_check("python-custom", ["sh", "-c", c])
        else:
            venv_ruff = repo_root / ".venv" / "bin" / "ruff"
            if venv_ruff.exists():
                exec_check("ruff", [str(venv_ruff), "check", "."])
            elif shutil.which("ruff", path=env["PATH"]):
                exec_check("ruff", ["ruff", "check", "."])

            venv_pyright = repo_root / ".venv" / "bin" / "pyright"
            if venv_pyright.exists():
                exec_check("pyright", [str(venv_pyright)])
            elif shutil.which("pyright", path=env["PATH"]) and (repo_root / "pyrightconfig.json").exists():
                exec_check("pyright", ["pyright"])

    if "rust" in stacks:
        if custom_cmds.get("rust"):
            for c in custom_cmds["rust"]:
                exec_check("rust-custom", ["sh", "-c", c])
        elif (repo_root / "Cargo.toml").exists() and shutil.which("cargo", path=env["PATH"]):
            if shutil.which("cargo-clippy", path=env["PATH"]):
                exec_check("cargo-clippy", ["cargo", "clippy", "--all-targets", "--", "-D", "warnings"])
            else:
                exec_check("cargo-check", ["cargo", "check", "--all-targets"])

    for c in custom_cmds.get("custom", []):
        exec_check("custom", ["sh", "-c", c])

    return failures


def format_report(violations: List[Violation], tool_failures: List[Dict], mode: str, suppressed: int, elapsed_ms: int) -> str:
    if not violations and not tool_failures:
        extra = f" ({suppressed} baseline legacy item(s) ratcheted)" if suppressed else ""
        return f"PASS [{mode}, {elapsed_ms}ms]{extra}: 0 mechanical guardrail violations."

    lines = [
        f"FAIL [{mode}, {elapsed_ms}ms]: {len(violations)} mechanical guardrail violation(s)"
        + (f", {len(tool_failures)} toolchain failure(s)" if tool_failures else "")
        + "."
    ]
    for v in violations[:25]:
        lines.append(f"  - {v.rel_path}:{v.line} [{v.rule}] {v.message}")
        if v.snippet:
            lines.append(f"      code: {v.snippet}")
        lines.append(f"      fix:  {v.fix_hint}")
    if len(violations) > 25:
        lines.append(f"  ... and {len(violations) - 25} additional violation(s).")

    for tf in tool_failures:
        lines.append(f"  - [toolchain:{tf['tool']}] `{tf['command']}` failed:")
        for ol in tf["output"].splitlines()[:20]:
            lines.append(f"      {ol}")

    return "\n".join(lines)


def main() -> int:
    t0 = time.time()
    parser = argparse.ArgumentParser(description="Dune/pstack mechanical guardrail checker (TS + Python + Rust)")
    parser.add_argument("--repo", default=".", help="Repository path")
    parser.add_argument("--stage", choices=["fast", "full"], default="fast", help="fast (<2s diff scan) or full (compilers/linters)")
    parser.add_argument("--scope", choices=["auto", "diff", "staged", "all"], default="auto", help="File selection scope")
    parser.add_argument("--mode", choices=["auto", "strict", "ratchet"], default="auto", help="Override strict vs ratchet mode")
    parser.add_argument("--write-baseline", action="store_true", help="Write/refresh .agents/guardrails-baseline.json for ratchet mode")
    parser.add_argument("--json", action="store_true", help="Output machine-readable JSON")
    args = parser.parse_args()

    env = hydrate_env()
    repo_root = find_repo_root(Path(args.repo))
    cfg = load_config(repo_root)

    if args.write_baseline:
        payload = write_ratchet_baseline(repo_root, cfg)
        if args.json:
            print(json.dumps(payload, indent=2))
        else:
            print(
                f"Wrote ratchet baseline to {repo_root / '.agents/guardrails-baseline.json'} "
                f"({payload['total_suppressed_instances']} legacy instances across {payload['unique_fingerprints']} fingerprints)."
            )
        return 0

    mode = cfg.get("mode", "strict") if args.mode == "auto" else args.mode
    if args.scope == "auto":
        scope = "diff" if args.stage == "fast" else ("diff" if mode == "ratchet" else "all")
    else:
        scope = args.scope

    files = get_candidate_files(repo_root, cfg, scope=scope)
    violations = scan_files(repo_root, files, cfg)
    suppressed = 0
    if mode == "ratchet":
        violations, suppressed = filter_ratchet_baseline(repo_root, violations)

    tool_failures: List[Dict] = []
    if args.stage == "full":
        tool_failures = run_stage2_toolchains(repo_root, cfg, env)

    elapsed_ms = int((time.time() - t0) * 1000)
    ok = (len(violations) == 0) and (len(tool_failures) == 0)
    summary = format_report(violations, tool_failures, mode, suppressed, elapsed_ms)

    if args.json:
        print(
            json.dumps(
                {
                    "ok": ok,
                    "mode": mode,
                    "stage": args.stage,
                    "scope": scope,
                    "files_scanned": len(files),
                    "suppressed_by_baseline": suppressed,
                    "elapsed_ms": elapsed_ms,
                    "violations": [v.to_dict() for v in violations],
                    "toolchain_failures": tool_failures,
                    "summary": summary,
                },
                indent=2,
            )
        )
    else:
        print(summary)

    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
