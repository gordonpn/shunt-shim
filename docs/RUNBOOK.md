# Operational Runbook

This runbook documents setup, deployment, verification, monitoring, rollback, and incident response procedures for `shunt-shim`. The Worker service architecture is defined by [ARCHITECTURE.md](ARCHITECTURE.md), based on foundational decisions in [ADR 0001](adr/0001-runtime-target-and-shared-request-bounds.md).

Live-completion prerequisites: Groq and Google AI Studio API keys and one random gateway secret are required. Local health probes and mocked quality gates need no provider credentials. The MVP defers shared accounting and requires no KV namespace or database.

## 1. Prerequisites and Local Environment

Ensure the following tools are installed:
- Node.js 22 (v22.12.0+) and `pnpm` 10.28.1 (pinned in `package.json`)
- `just` (command runner)
- `wrangler` (Cloudflare Workers CLI, available via `pnpm exec wrangler`)

Ensure active developer accounts and API keys from upstream providers:
- Google AI Studio API Key ([aistudio.google.com](https://aistudio.google.com))
- Groq Cloud API Key ([console.groq.com](https://console.groq.com))

## 2. Local Development Setup and Secret Generation

### Clean-checkout verification (no provider credentials)

Install dependencies before invoking the project scripts:

```bash
just install-ci
just check-format
just lint
just typecheck
just build
just test
just dev
```

After Wrangler reports ready, run `curl --fail http://127.0.0.1:8787/health`
in another terminal and expect `{"status":"ok","service":"shunt-shim"}`.
Stop the server with Ctrl-C. Tests mock upstream calls; the dry-run build does
not deploy. For workflow checks, install `mise.toml` tools with `mise install`
and run `mise exec -- just check-workflows`.

The following steps configure live provider calls. Skip them for mocked tests
and the local health probe.

### Step 1: Generate Gateway Secret
Generate a cryptographically secure 32-byte hex secret (64 lowercase hex characters):
```bash
just generate-token
```

### Step 2: Configure Local Environment
1. Copy the environment template:
   ```bash
   cp .env.example .dev.vars
   ```

2. Populate `.dev.vars` with real API credentials:
   ```ini
   GEMINI_API_KEY="AIzaSy..."
   GROQ_API_KEY="gsk_..."
   GATEWAY_TOKENS="<generated-token-from-step-1>"
   ```

3. Validate required environment secrets:
   ```bash
   just check-secrets
   ```

4. Run local test suite and quality gates:
   ```bash
   just typecheck
   just test
   ```

5. Start the local worker emulator:
   ```bash
   just dev
   ```
   The local edge server listens by default at `http://127.0.0.1:8787`.

### Coordinated Secret Rotation
`GATEWAY_TOKENS` accepts comma-separated bearer tokens, allowing overlapping zero-downtime rotation and independent revocation of client tokens (for example separating `PRODUCTION_GATEWAY_TOKENS` from a PR review token).

To rotate a token without downtime:
1. Generate a replacement secret: `just generate-token`.
2. Add the new secret first alongside every still-active token in `GATEWAY_TOKENS` (`"<new-token>,<active-token>"`) so existing clients keep authenticating during cutover, and push it to the Worker:
   ```bash
   pnpm exec wrangler secret put GATEWAY_TOKENS
   ```
   Or update `.dev.vars` and run `just provision-secrets`.
3. Update downstream client configurations to use the new secret and verify via `.dev.vars` (`GATEWAY_TOKENS` first entry `<new-token>`) without passing secrets as CLI arguments:
   ```bash
   just verify-ingress https://shunt-shim.<subdomain>.workers.dev
   ```
4. Remove the retired token from `GATEWAY_TOKENS` and re-run `just provision-secrets` (or `wrangler secret put GATEWAY_TOKENS`) so the old secret immediately returns HTTP 401.

## 3. Production Deployment to Cloudflare Workers

### Step 1: Authenticate with Cloudflare
```bash
pnpm exec wrangler login
```

### Step 2: Provision Edge Secrets
Automated provisioning from `.dev.vars` / environment:
```bash
just provision-secrets
```
This pipes each required credential from the local environment into `wrangler secret put` non-interactively without leaking values in shell history or process arguments. Optional `TAVILY_API_KEY`, `EXA_API_KEY`, `BRAVE_API_KEY`, and `PARALLEL_API_KEY` values are uploaded only when non-blank. Unset or blank search keys are skipped. Search provider keys are not synchronized to GitHub Actions. Linkup is not provisioned.

Blanking a local value leaves any existing Worker secret in place. To retire a key, revoke it with the provider, remove it from the local provisioning inputs, and explicitly remove the secret from the intended Worker. Run `pnpm exec wrangler secret delete <SECRET_NAME>` with the configuration and account for that Worker. This deploys a new Worker version immediately. Confirm the name is gone with `pnpm exec wrangler secret list`.

Search is not exposed by the current Worker. Provisioning credentials prepares the bindings and leaves routing unchanged. The free-only policy defaults to enabled and keeps card-backed providers quarantined. To record an explicit production setting, put `FREE_ONLY_POLICY` with the string value `"true"` in the top-level `vars` object in `wrangler.jsonc` and deploy the configuration. `.dev.vars` configures local development. `just provision-secrets` only uploads secrets and does not sync this policy.

### Step 3: Deploy Worker
Deploy the bundle to Cloudflare Workers:
```bash
just deploy
```
The deployed worker URLs will be displayed in the terminal output (for example, `https://shunt-shim.<your-subdomain>.workers.dev` and `shunt-shim.gordon-pn.com`).

#### Custom Domain Prerequisites (`shunt-shim.gordon-pn.com`)
`wrangler.jsonc` binds `shunt-shim.gordon-pn.com` using Cloudflare Workers Custom Domains (`custom_domain: true`), coexisting with explicit `workers_dev: true` and `preview_urls: true`:
- The `gordon-pn.com` zone must be active in the target Cloudflare account.
- No conflicting DNS record (`A`, `AAAA`, or `CNAME`) may exist for `shunt-shim.gordon-pn.com`.
- On `just deploy`, Cloudflare automatically creates the managed DNS record and provisions the edge TLS certificate. Initial certificate issuance can take up to a few minutes.

### Step 4: Inspect Deployments and Rollback
List deployment history with versions, timestamps, and deployment IDs:
```bash
just deployments
```

To roll back immediately to the previous deployment if an issue arises:
```bash
just rollback
```

To roll back to a specific Worker version ID (not the deployment ID):
```bash
just rollback <worker-version-id>
```

### Step 5: Preview Deployments and Automated Delivery

#### Pull Request Previews
To deploy an isolated Worker version with a preview alias locally:
```bash
just deploy-preview pr-80
```
Use a dedicated non-production Cloudflare account with a pre-existing `shunt-shim` Worker for PR previews. Bootstrap it from trusted code with a preview-only config without production domain routes before enabling preview credentials. Never give PR-controlled code production provisioning credentials, and never provision live free-tier upstream API keys on the preview Worker (to avoid consuming free quota): use dummy `GROQ_API_KEY` / `GEMINI_API_KEY` values for standard 11-probe `just verify-ingress` (which makes no upstream calls), or set `GROQ_BASE_URL` and `GEMINI_BASE_URL` to an `https://` mock upstream when testing `--live` completions.

This uploads a Worker Version with `preview_urls: true` and generates a deterministic endpoint (for example, `https://pr-80-shunt-shim.<subdomain>.workers.dev`) without shifting production traffic.

Preview URL lifecycle:
- Each push reassigns the `pr-<number>` alias URL to the newest version.
- Closed or merged pull requests leave the preview endpoint pinned to the last uploaded version until pruned per Cloudflare version retention limits.
- Preview deployments never impact production routes or traffic.

#### Continuous Delivery Pipeline
The GitHub Actions deployment workflow (`.github/workflows/deploy.yml`) automates both preview and production releases:
- Pull requests from the same repository with separate preview credentials upload a version with `--preview-alias pr-<number>` and run `just verify-ingress`.
- Merges to `main` run quality checks, execute `just deploy`, verify both `workers.dev` and the custom domain, and trigger `just rollback` if either fails. Both endpoints are checked after rollback; DNS, routing, or certificate failures may need operator intervention because a Worker-version rollback does not necessarily restore them.
- Production credentials belong in the `production` GitHub environment restricted to `main`: `CLOUDFLARE_PRODUCTION_API_TOKEN`, `CLOUDFLARE_PRODUCTION_ACCOUNT_ID`, and `PRODUCTION_GATEWAY_TOKENS`. Preview jobs use only `CLOUDFLARE_PREVIEW_API_TOKEN`, `CLOUDFLARE_PREVIEW_ACCOUNT_ID`, and `PREVIEW_GATEWAY_TOKENS` for a separate non-production account. See [credential permissions and migration](AUTOMATION.md#separate-preview-and-production-credentials). Rotate and remove legacy production repository secrets; changing workflow references alone does not revoke them.

## 4. Verification and Smoke Testing

### Automated Ingress Verification Suite
Run the automated verification suite against local or deployed ingress:
```bash
# Verify local emulator
just verify-ingress http://127.0.0.1:8787

# Verify deployed worker (workers.dev and custom domain)
just verify-ingress https://shunt-shim.<subdomain>.workers.dev
just verify-ingress https://shunt-shim.gordon-pn.com
```

The recipes load `GATEWAY_TOKENS` from `.dev.vars`; do not pass it as a command-line argument.

To execute a live end-to-end chat completion against the primary upstream model through the ingress route:
```bash
just verify-ingress-live https://shunt-shim.<subdomain>.workers.dev
just verify-ingress-live https://shunt-shim.gordon-pn.com
```

### Maximum-body and deployment evidence

```bash
# Set the actual URL printed by deployment before running these probes.
export BASE_URL="https://shunt-shim.<your-subdomain>.workers.dev"
just verify-ingress-resource "$BASE_URL"
```

This opt-in probe parses an exact 10 MB JSON body and expects streaming rejection
before upstream dispatch. It does not consume provider quota. Record live probe,
resource, disconnect/deadline, and rollback outcomes using the
[deployment evidence checklist](DEPLOYMENT_EVIDENCE.md). Do not mark #38 complete
from mocked tests or health checks alone. SSE streaming remains outside the MVP.

### Automated Ingress Probes Executed
The `verify-ingress` script executes the following checks:
1. `GET /`: Unauthenticated root probe returns HTTP 200 `{ status: "ok", service: "shunt-shim" }` and verifies `x-request-id` response header presence.
2. `GET /health`: Unauthenticated health probe returns HTTP 200 `{ status: "ok", service: "shunt-shim" }`.
3. `GET /v1/models` (unauthenticated): Returns HTTP 401 with error code `invalid_api_key`.
4. `GET /v1/models` (invalid credentials): Returns HTTP 401 with error code `invalid_api_key`.
5. `POST /v1/chat/completions` (unauthenticated): Returns HTTP 401 with error code `invalid_api_key`.
6. `GET /v1/models` (authenticated): Returns HTTP 200 list containing virtual model `fast`.
7. `POST /v1/models` (method constraint): Returns HTTP 405 with `Allow: GET, OPTIONS` and error code `method_not_allowed`.
8. `POST /v1/chat/completions` (stream rejected): Requests with `"stream": true` return HTTP 400 with code `unsupported_parameter` and param `stream`.
9. `POST /v1/chat/completions` (stream_options rejected): Requests with `"stream_options"` return HTTP 400 with code `unsupported_parameter` and param `stream_options`.
10. `POST /v1/chat/completions` (unknown model routing): Requests for unmapped models return HTTP 404 with code `model_not_found`.
11. `POST /v1/chat/completions` (payload size limit): Payloads exceeding 10 MB return HTTP 413 with code `payload_too_large`.
12. `POST /v1/chat/completions` (live completion, optional via `--live`): Confirms end-to-end upstream model generation returning valid OpenAI-compatible JSON.

### Manual Smoke Testing via curl

Set the actual URL printed by deployment and enter the gateway token without
saving it in shell history (Bash):
```bash
export BASE_URL="https://shunt-shim.<your-subdomain>.workers.dev"
read -rsp 'Gateway token: ' GATEWAY_TOKENS; echo
export GATEWAY_TOKENS
```

The examples below use this deployed URL; set `BASE_URL=http://127.0.0.1:8787`
to test locally. They use the gateway token, never upstream provider keys.

#### Verify Unauthenticated Health Endpoints
```bash
curl -i -s "${BASE_URL}/health"
```
Expected response: HTTP 200 with `{"status":"ok","service":"shunt-shim"}`.

#### Verify Virtual Models Catalog
```bash
curl -s -X GET "${BASE_URL}/v1/models" \
  -H "Authorization: Bearer ${GATEWAY_TOKENS}" | jq .
```
Expected response:
```json
{
  "object": "list",
  "data": [
    {"id": "fast", "object": "model", "owned_by": "shunt-shim"}
  ]
}
```

#### Test Non-Streaming Chat Completion (`fast` alias)
```bash
curl --max-time 65 -sS -X POST "${BASE_URL}/v1/chat/completions" \
  -H "Authorization: Bearer ${GATEWAY_TOKENS}" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "fast",
    "messages": [
      {"role": "user", "content": "Respond in five words or fewer: system check."}
    ]
  }' | jq .
```
Expected response: HTTP 200 with OpenAI-compatible JSON completion.

#### Verify Streaming Request Rejection (`stream: true`)
Streaming is deferred to post-MVP. Verify that requests with `stream: true` are rejected with HTTP 400 Bad Request:
```bash
curl -i -s -X POST "${BASE_URL}/v1/chat/completions" \
  -H "Authorization: Bearer ${GATEWAY_TOKENS}" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "fast",
    "stream": true,
    "messages": [
      {"role": "user", "content": "Hello"}
    ]
  }'
```
Expected response: HTTP 400 Bad Request with:
```json
{
  "error": {
    "message": "Streaming is not supported by this gateway. Please omit 'stream' or set 'stream': false.",
    "type": "invalid_request_error",
    "code": "unsupported_parameter",
    "param": "stream"
  }
}
```

#### Verify Authentication Enforcement
```bash
curl -i -X GET "${BASE_URL}/v1/models" \
  -H "Authorization: Bearer invalid-token"
```
Verify that the server rejects the request with HTTP `401 Unauthorized`.

## 5. Observability and Monitoring

### Real-Time Log Streaming
Tail edge execution logs live:
```bash
just tail
```

### Safe Structured Diagnostics
Every request emits a single structured JSON line upon completion. To safeguard user privacy and security, diagnostic records strictly adhere to an explicit metadata allowlist:

| Field | Type | Description |
|---|---|---|
| `timestamp` | string | ISO 8601 UTC timestamp of request completion. |
| `requestId` | string | Correlation identifier from `x-request-id` header or generated UUID. |
| `client` | string (optional) | Configured token label from `GATEWAY_TOKENS` (`"default"` for unlabeled tokens). Omitted when unauthenticated. |
| `status` | number | Gateway HTTP response status code. |
| `upstreamStatus` | number (optional) | Final attempted provider HTTP status. Omitted before dispatch or when that attempt received no HTTP response. |
| `latencyMs` | number | Total request execution duration in milliseconds. |
| `provider` | string (optional) | Upstream provider serving the request (`groq` or `gemini`). Omitted on pre-dispatch rejections. |
| `model` | string (optional) | Concrete upstream model name. Omitted on pre-dispatch rejections. |
| `fallbackReason` | string (optional) | Reason triggering fallback dispatch (`payload_too_large`, `rate_limit_exceeded`, `service_unavailable`, `origin_dns_error`, `connection_timeout`, `network_error`). |
| `attempts` | number (optional) | Count of upstream dispatch attempts executed (`0`, `1`, or `2`). |
| `promptTokens` | number (optional) | Normalized `usage.prompt_tokens` reported by the upstream completion response. |
| `completionTokens` | number (optional) | Normalized `usage.completion_tokens` reported by the upstream completion response. |
| `totalTokens` | number (optional) | Normalized `usage.total_tokens` reported by the upstream completion response. |
| `rateLimitProvider` | string (optional) | Provider that supplied the quota readings when the fallback failed before returning headers. Otherwise, quota readings belong to `provider`. |
| `rateLimitRemainingRequests` | number (optional) | Valid `x-ratelimit-remaining-requests` header from the final upstream HTTP response received. |
| `rateLimitRemainingTokens` | number (optional) | Valid `x-ratelimit-remaining-tokens` header from the final upstream HTTP response received. |

**Privacy Controls and Credential Exclusion:**
- Payloads, user prompts, system prompts, assistant completions, tool arguments, and tool results are never logged.
- Client credentials (`Authorization`, `x-api-key`) and upstream secrets (`GROQ_API_KEY`, `GEMINI_API_KEY`) are strictly excluded.
- Pre-dispatch rejections (such as HTTP 400, 401, 404, 405, and inbound body-limit HTTP 413) omit provider and model rather than fabricating placeholder values.
- Downstream clients receive the correlation identifier in the `x-request-id` HTTP response header for tracking.

Example diagnostic log entry:
```json
{"timestamp":"2026-10-29T21:44:57.285Z","requestId":"7be65a03-4510-4139-9175-12e3eceab564","status":200,"latencyMs":142,"provider":"groq","model":"qwen/qwen3.8-27b","attempts":1}
```

Example fallback log entry:
```json
{"timestamp":"2026-10-29T21:44:57.285Z","requestId":"c3a10d92-2310-4f51-b856-02e48aa12d09","status":200,"latencyMs":328,"provider":"gemini","model":"gemini-2.5-flash-lite","fallbackReason":"rate_limit_exceeded","attempts":2}
```

Final HTTP 429 and 503 responses preserve only `Retry-After` and the six standard request/token `x-ratelimit-{limit,remaining,reset}-{requests,tokens}` headers from the final attempt. Earlier attempt headers and arbitrary upstream headers are excluded.

### Quota Diagnostics
The MVP has no shared quota counters or circuit-breaker state to inspect. Use upstream status codes, rate-limit headers when available, and provider dashboards as the source of truth.

## 6. Platform Limits and Resource Bounds

The service operates within defined platform and gateway constraints:

| Boundary | Limit / Specification | Enforcement Mechanism |
|---|---|---|
| Inbound Body Size | 10 MB (10,485,760 bytes) | Inspected via `Content-Length` and stream byte count in `src/validation.ts`. Returns HTTP 413 `payload_too_large`. |
| Upstream Response Body | 10 MB (10,485,760 bytes) | Successful provider bodies are counted while they are read. Bodies above this ceiling are canceled and return HTTP 502 `bad_gateway` without failover. The cancellation wait ends on the total deadline or client disconnect, and those cases still return HTTP 504. Outbound provider fetches use `redirect: "manual"` and refuse HTTP 300, 301, 302, 303, 307, and 308 explicitly (`upstream_redirect` failover on primary, HTTP 502 `bad_gateway` on fallback). |
| Workers CPU Limit | 10 ms CPU time per request (Free tier) | Non-blocking asynchronous I/O (network wait time is unmetered by Cloudflare Workers). |
| Workers Request Quota | 100,000 requests per day (Free tier) | Cloudflare edge enforcement. Rate limits return HTTP 429 when exhausted. |
| Upstream Attempt Timeout | 5 seconds per attempt | Covers connection setup and the wait for response headers. A timer aborts the upstream fetch through AbortSignal.any. Triggers fallback with connection_timeout. |
| Total Gateway Deadline | 60 seconds total request bound | Gateway aborts active requests and returns HTTP 504 `gateway_timeout`. |
| Client Disconnect | Request-signal propagation | `compatibility_flags = ["enable_request_signal"]` links client TCP disconnect to `Request.signal`; confirm deployed cancellation before relying on it operationally. |

## 7. Incident Handling and Diagnostics

### Upstream HTTP 429 (Rate Limit Tripped)
- Symptom: Real-time logs indicate upstream 429 from Groq.
- Action: Verify that fallback to Gemini was attempted before returning. If both providers are rate-limited, the gateway returns an explicit HTTP 429 error. Inspect provider limits in respective dashboards.

### Upstream Connection Timeout or Outage
- Symptom: Primary request exceeds 5s connection timeout or returns HTTP 503.
- Action: The gateway will automatically attempt fallback to Gemini. If the 60s total request deadline expires, the gateway returns HTTP 504 `gateway_timeout`.

### Client Disconnect
- Symptom: Client aborts the request before completion.
- Operational Verification:
  1. In one terminal, run `just tail` to stream real-time logs from the deployed Worker (or inspect stdout when testing locally via `just dev`).
  2. In a second terminal, execute a request against the deployed endpoint with an explicit `x-request-id` header for correlation and abort it before completion:
     ```bash
     curl -s -X POST "https://<worker>.<subdomain>.workers.dev/v1/chat/completions" \
       -H "Authorization: Bearer ${GATEWAY_TOKENS}" \
       -H "Content-Type: application/json" \
       -H "x-request-id: disconnect-probe-01" \
       -d '{"model":"fast","messages":[{"role":"user","content":"write a long story"}]}' \
       --max-time 0.2
     ```
  3. Inspect `just tail` output for the matching `requestId` (`disconnect-probe-01`). The diagnostic record only correlates the probe with a completion entry. Its `latencyMs` and `status` do not show that upstream work was cancelled, because `DiagnosticRecord` has no abort field. Do not treat this step as proof of cancellation. Confirm cancellation with a deterministic deployed check before relying on it.
- Invariants: The unit suites (`test/index.test.ts` and `test/cancellation.test.ts`) verify that the linked `AbortController` aborts active upstream work when the request signal fires. Cloudflare Workers propagation requires `enable_request_signal` in `wrangler.jsonc`.
