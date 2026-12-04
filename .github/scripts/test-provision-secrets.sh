#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
mkdir -p "$TMP_DIR/bin" "$TMP_DIR/values"

cat > "$TMP_DIR/bin/pnpm" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$MOCK_ROOT/calls"
[[ "$#" == 5 && "$1 $2 $3 $4" == "exec wrangler secret put" ]]
name="$5"
case "$name" in
  GEMINI_API_KEY|GROQ_API_KEY|GATEWAY_TOKENS|TAVILY_API_KEY|EXA_API_KEY|BRAVE_API_KEY|PARALLEL_API_KEY) ;;
  *) exit 91 ;;
esac
value=$(cat)
[[ -n "${value//[[:space:]]/}" ]]
printf '%s' "$value" > "$MOCK_ROOT/values/$name"
printf '%s\n' "$name" >> "$MOCK_ROOT/puts"
MOCK
chmod +x "$TMP_DIR/bin/pnpm"

fail() { echo "$1" >&2; exit 1; }

run() {
  : > "$TMP_DIR/calls"
  : > "$TMP_DIR/puts"
  rm -rf "$TMP_DIR/values"
  mkdir -p "$TMP_DIR/values"
  status=0
  output=$(env -i PATH="$TMP_DIR/bin:/usr/bin:/bin" MOCK_ROOT="$TMP_DIR" \
    HOME="$TMP_DIR" \
    "$@" \
    bash "$REPO_ROOT/.github/scripts/provision-secrets.sh" 2>&1) || status=$?
  if [[ "$output" == *secret-value* ]]; then
    fail 'Secret leaked in command output'
  fi
}

expect_puts() {
  printf '%s\n' "$@" > "$TMP_DIR/expected-puts"
  cmp -s "$TMP_DIR/puts" "$TMP_DIR/expected-puts" || fail 'Unexpected secret put list'
}

run \
  GEMINI_API_KEY=secret-value-gemini \
  GROQ_API_KEY=secret-value-groq \
  GATEWAY_TOKENS=secret-value-gateway \
  LINKUP_API_KEY=secret-value-linkup
[[ "$status" == 0 ]] || fail "Required-only provisioning failed: $output"
expect_puts GEMINI_API_KEY GROQ_API_KEY GATEWAY_TOKENS
[[ ! -e "$TMP_DIR/values/LINKUP_API_KEY" ]] || fail 'Linkup was provisioned'
for skipped in TAVILY_API_KEY EXA_API_KEY BRAVE_API_KEY PARALLEL_API_KEY; do
  [[ "$output" == *"Skipped unset optional secret ${skipped}"* ]] || fail "Missing skip for $skipped"
  [[ ! -e "$TMP_DIR/values/$skipped" ]] || fail "$skipped was provisioned while unset"
done
[[ "$(cat "$TMP_DIR/values/GEMINI_API_KEY")" == secret-value-gemini ]] || fail 'Gemini value mismatch'

run \
  GEMINI_API_KEY=secret-value-gemini \
  GROQ_API_KEY=secret-value-groq \
  GATEWAY_TOKENS=secret-value-gateway \
  TAVILY_API_KEY='  secret-value-tavily  ' \
  EXA_API_KEY='   ' \
  PARALLEL_API_KEY=secret-value-parallel
[[ "$status" == 0 ]] || fail "Optional provisioning failed: $output"
expect_puts GEMINI_API_KEY GROQ_API_KEY GATEWAY_TOKENS TAVILY_API_KEY PARALLEL_API_KEY
[[ "$(cat "$TMP_DIR/values/TAVILY_API_KEY")" == '  secret-value-tavily  ' ]] || fail 'Optional value was rewritten'
[[ ! -e "$TMP_DIR/values/EXA_API_KEY" ]] || fail 'Blank Exa key was provisioned'
[[ ! -e "$TMP_DIR/values/BRAVE_API_KEY" ]] || fail 'Unset Brave key was provisioned'
[[ "$output" == *'Skipped unset optional secret EXA_API_KEY'* ]] || fail 'Blank Exa key was not skipped'

run GROQ_API_KEY=secret-value-groq GATEWAY_TOKENS=secret-value-gateway
[[ "$status" != 0 && "$output" == *'Missing required environment variable: GEMINI_API_KEY'* ]] || fail 'Missing Gemini was accepted'
[[ ! -s "$TMP_DIR/puts" ]] || fail 'Uploaded secrets before required validation'

run GEMINI_API_KEY=secret-value-gemini GATEWAY_TOKENS=''
[[ "$status" != 0 ]] || fail 'Empty gateway token was accepted'
[[ "$output" == *'Missing required environment variable: GROQ_API_KEY'* ]] || fail 'Missing Groq was not reported'
[[ "$output" == *'Missing required environment variable: GATEWAY_TOKENS'* ]] || fail 'Empty gateway token was not reported'
[[ ! -s "$TMP_DIR/puts" ]] || fail 'Uploaded secrets when required values were absent'

echo 'All provision-secrets test cases passed successfully.'
