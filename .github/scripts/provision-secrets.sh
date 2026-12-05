#!/usr/bin/env bash
set -euo pipefail

# Uploads Worker runtime secrets. Chat and gateway keys are required.
# Search provider keys are optional and are skipped when unset or blank.
# Linkup is not provisioned.

put_secret() {
  local name="$1"
  local value="$2"
  if ! printf '%s' "$value" | pnpm exec wrangler secret put "$name"; then
    printf 'Failed to provision %s\n' "$name" >&2
    exit 1
  fi
}

missing=0
if [[ -z "${GEMINI_API_KEY-}" ]]; then
  printf 'Missing required environment variable: GEMINI_API_KEY\n' >&2
  missing=1
fi
if [[ -z "${GROQ_API_KEY-}" ]]; then
  printf 'Missing required environment variable: GROQ_API_KEY\n' >&2
  missing=1
fi
if [[ -z "${GATEWAY_TOKENS-}" ]]; then
  printf 'Missing required environment variable: GATEWAY_TOKENS\n' >&2
  missing=1
fi
[[ "$missing" == 0 ]] || exit 1

put_secret GEMINI_API_KEY "$GEMINI_API_KEY"
put_secret GROQ_API_KEY "$GROQ_API_KEY"
put_secret GATEWAY_TOKENS "$GATEWAY_TOKENS"

put_optional() {
  local name="$1"
  local value="$2"
  if [[ -z "${value//[[:space:]]/}" ]]; then
    printf 'Skipped unset optional secret %s\n' "$name"
    return 0
  fi
  put_secret "$name" "$value"
}

put_optional TAVILY_API_KEY "${TAVILY_API_KEY-}"
put_optional EXA_API_KEY "${EXA_API_KEY-}"
put_optional BRAVE_API_KEY "${BRAVE_API_KEY-}"
put_optional PARALLEL_API_KEY "${PARALLEL_API_KEY-}"
