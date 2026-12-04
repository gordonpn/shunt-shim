#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
image="$(sed -n 's|^[[:space:]]*uses:[[:space:]]*docker://\(pragent/pr-agent:[^[:space:]]*\)[[:space:]]*$|\1|p' "$repo_dir/.github/workflows/pr-agent.yml" | sort -u)"
if [[ ! "$image" =~ ^pragent/pr-agent:github_action@sha256:[0-9a-f]{64}$ ]]; then
  echo 'Expected one pinned PR-Agent image in the workflow.' >&2
  exit 1
fi

docker run --rm --network none \
  --mount "type=bind,source=$repo_dir/.github,target=/fixtures,readonly" \
  --env PYTHONPATH=/app \
  --entrypoint python "$image" /fixtures/scripts/test-pr-agent-output.py
