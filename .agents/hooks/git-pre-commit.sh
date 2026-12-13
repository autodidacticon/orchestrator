#!/usr/bin/env bash
set -euo pipefail

HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HOOK_DIR/../.." && pwd)"

exec /usr/bin/python3 "$REPO_ROOT/.agents/bin/guardrails.py" --repo "$REPO_ROOT" --stage full --scope staged
