# shunt-shim project task runner

set dotenv-load
set dotenv-filename := ".dev.vars"

default:
    @just --list

# Check documentation diff formatting
check-docs:
    git diff --check
    git diff --cached --check

# Resolve deterministic OCR coverage and review rules
review-docs:
    ocr delegate preview --format json
    ocr delegate rule --format json Justfile README.md docs/MVP.md docs/COMPATIBILITY.md docs/ARCHITECTURE.md docs/CONFIGURATION.md docs/RUNBOOK.md docs/adr/*.md docs/GROQ_CAPABILITY.md docs/GEMINI_CAPABILITY.md docs/decisions.md

# Start local edge development server using wrangler
dev *args:
    pnpm exec wrangler dev {{ args }}

# Verify local edge development server startup and health without credentials
verify-dev:
    bash .github/scripts/verify-dev.sh

# Build edge worker bundle for deployment verification
build:
    pnpm run build

# Format source files using Biome
format:
    pnpm run format

# Check formatting without modifying files
check-format:
    pnpm run format:check

# Lint source files using Biome
lint:
    pnpm run lint

# Generate a cryptographically secure random token for GATEWAY_TOKENS
generate-token:
    @node --experimental-strip-types scripts/generate-token.ts

# Provision runtime secrets from environment to Cloudflare Workers.
# Optional search keys are uploaded only when they contain a non-blank value.
provision-secrets: check-secrets
    @bash .github/scripts/provision-secrets.sh

# Deploy edge worker to Cloudflare
deploy:
    pnpm exec wrangler deploy

# Synchronize production GitHub environment policy and secrets
sync-github-secrets:
    @bash .github/scripts/sync-secrets.sh

# Deploy worker preview version with optional alias
deploy-preview alias="":
    pnpm exec wrangler versions upload {{ if alias != "" { "--preview-alias " + quote(alias) } else { "" } }}

# Deploy preview version and verify ingress
deploy-preview-ci pr="":
    bash .github/scripts/deploy-preview.sh {{ quote(pr) }}

# Deploy to production with automatic rollback on ingress failure
deploy-production-ci:
    bash .github/scripts/deploy-production.sh

# Inspect deployment history
deployments:
    pnpm exec wrangler deployments list

# Rollback worker deployment to previous or specified version
rollback deployment_id="":
    pnpm exec wrangler rollback {{ if deployment_id != "" { deployment_id } else { "" } }} -y

# Verify ingress endpoints and conformance
verify-ingress url *args:
    node --experimental-strip-types scripts/verify-ingress.ts {{ quote(url) }} {{ args }}

# Verify ingress endpoints with live end-to-end chat completion
verify-ingress-live url:
    node --experimental-strip-types scripts/verify-ingress.ts {{ quote(url) }} --live

# Verify exact-limit body parsing without consuming provider quota
verify-ingress-resource url:
    node --experimental-strip-types scripts/verify-ingress.ts {{ quote(url) }} --resource

# Inspect real-time edge runtime logs
tail:
    pnpm exec wrangler tail

# Validate environment secrets
check-secrets:
    @status=0; \
    if [ -z "${GATEWAY_TOKENS:-}" ]; then \
        echo "Missing required environment variable: GATEWAY_TOKENS" >&2; \
        status=1; \
    fi; \
    if [ -z "${GEMINI_API_KEY:-}" ]; then \
        echo "Missing required environment variable: GEMINI_API_KEY" >&2; \
        status=1; \
    fi; \
    if [ -z "${GROQ_API_KEY:-}" ]; then \
        echo "Missing required environment variable: GROQ_API_KEY" >&2; \
        status=1; \
    fi; \
    exit $status

# Validate secrets and optional settings using the runtime validator
check-env:
    @node --experimental-strip-types scripts/check-env.mjs

# Verify secret check behavior against edge cases
test-secrets:
    bash .github/scripts/test-check-secrets.sh

# Verify deploy scripts behavior against edge cases
test-deploy-scripts:
    bash .github/scripts/test-deploy-scripts.sh

# Verify DeepSeek prompt writer behavior against edge cases
test-deepseek-review-prompt:
    bash .github/scripts/test-deepseek-review-prompt.sh

# Validate repository automation without application code or secrets
check-workflows: lint-workflows test-secrets test-deploy-scripts test-deepseek-review-prompt test-reviewers test-sync-secrets test-provision-secrets
    sed -n '/"compatibility_flags"[[:space:]]*:[[:space:]]*\[/,/\]/p' wrangler.jsonc | grep -Eq '^[[:space:]]*"enable_request_signal"'
    shellcheck .github/scripts/*.sh
    git diff --check $(git hash-object -t tree /dev/null)
    git diff --cached --check

lint-workflows:
    actionlint

test-sync-secrets:
    bash .github/scripts/test-sync-secrets.sh

# Verify optional search secret provisioning without uploading credentials
test-provision-secrets:
    bash .github/scripts/test-provision-secrets.sh

# Imported pnpm gates run in CI only when the project files exist
install-ci:
    pnpm install --frozen-lockfile

typecheck:
    pnpm run typecheck

test:
    pnpm test

test-coverage:
    pnpm run test:coverage

review-biome:
    bash .github/scripts/biome-review.sh

review-workflows:
    ocr delegate preview --format json
    ocr delegate rule --format json .github/workflows/*.yml .github/scripts/*.sh Justfile mise.toml README.md docs/AUTOMATION.md .pr_agent.toml

# Resolve deterministic OCR coverage and review rules for source code
review-code:
    ocr delegate preview --format json
    ocr delegate rule --format json package.json tsconfig.json biome.json wrangler.jsonc vitest.config.ts src/*.ts test/*.ts scripts/*.ts

# Verify reviewer eligibility and credential failures
test-reviewers:
    bash .github/scripts/test-review-credentials.sh

# Exercise sanitized output fixtures against the pinned reviewer image
test-pr-agent-output:
    bash .github/scripts/test-pr-agent-output.sh
