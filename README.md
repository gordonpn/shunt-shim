# shunt-shim

Status: Cloudflare Worker service implemented with reproducible quality gates. See [MVP scope and acceptance criteria](docs/MVP.md) and [ARCHITECTURE.md](docs/ARCHITECTURE.md) for the active runtime architecture, verification gates, and platform trade-offs.

`shunt-shim` is an OpenAI-compatible routing gateway for free-tier large language model (LLM) providers. The MVP exposes a `/v1/chat/completions` endpoint backed by Groq with Google AI Studio as fallback. Cloudflare Workers (TypeScript / Hono) is the target deployment runtime (see [ADR 0001](docs/adr/0001-runtime-target-and-shared-request-bounds.md) and [ARCHITECTURE.md](docs/ARCHITECTURE.md)). Model fallback and provider adaptation strategies are documented in [ADR 0002](docs/adr/0002-model-fallback-and-provider-adaptation-strategy.md). Other implementation choices are recorded in the [decisions log](docs/decisions.md).

The goal is to let DeepSeek Review, OpenCodeReview, and PR-Agent use one endpoint without client code changes. Compatibility requires deployed evidence for all three, including OpenCodeReview's tool-call round trip. See the [pinned client sources and contract](docs/COMPATIBILITY.md).

Repository reviewers run on eligible PR creation, readiness, and branch updates. Missing reviewer credentials fail the check. See [review automation](docs/AUTOMATION.md) for routing and fork/bot exclusions.

```
Client -> Gateway (fast alias) -> Groq (Primary: qwen/qwen3.8-27b)
                                -> Google AI Studio (Fallback: gemini-2.5-flash-lite)
```

## Implemented MVP Capabilities

- OpenAI-compatible `/v1/chat/completions`, its `/chat/completions` alias, and `GET /v1/models` (catalog returning `fast`).
- One virtual alias, `fast`, routing to primary Groq (`qwen/qwen3.8-27b`) and fallback Google AI Studio (`gemini-2.5-flash-lite`).
- Non-streaming JSON responses, function tool calls, and tool-result message validation.
- Deterministic HTTP 400 `unsupported_parameter` rejection when `stream: true` or `stream_options` are supplied (streaming is deferred to post-MVP).
- At most one bounded fallback attempt on upstream HTTP 413 (provider payload/TPM limit exceeded), HTTP 429, HTTP 503, HTTP 530 (Cloudflare Origin/DNS error), connection timeout (5s), or network error before committing the response.
- Random gateway secrets in `GATEWAY_TOKENS`, accepted via Bearer auth or `x-api-key`. Optional client labels support [usage and quota diagnostics](docs/RUNBOOK.md).
- Strict request bounds: 10 MB body limit, 128,000 context ceiling, 8,192 completion-token maximum and default, 5s connect timeout, 60s total deadline, and client disconnect cancellation.
- Safe structured JSON diagnostics with request IDs, status, latency, provider, model, attempts, and fallback reasons; zero logging of prompts, completions, tool payloads, or credentials.

If all eligible providers are exhausted, the gateway returns an explicit error. It does not create additional quota or guarantee uninterrupted access.

Shared accounting, proactive quota checks, tenant priorities, context routing, `deep` and `reasoning` aliases, OpenRouter, and Workers AI are deferred. The MVP requires no database, KV namespace, or multi-tenant token catalog.

## Free-Tier Provider Summary

| Provider | Top Models | Free Quotas | Context | Primary Strength | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Groq | Qwen 2.5 32B (`qwen/qwen3.8-27b`) | 1,000 RPD, 30 RPM, 8,000 TPM | 128,000 tokens | Low latency inference, reliable function tool calling | Primary Route |
| Google AI Studio | Gemini 2.5 Flash-Lite (`gemini-2.5-flash-lite`) | 1,000 RPD, 15 RPM | 1,000,000 tokens | Free input/output tokens, high context window | Fallback Route |
| OpenRouter (:free) | DeepSeek R1, Llama 3.3 70B, Qwen 2.5 | 50 RPD (free tier), 1,000 RPD ($10+ credits) | Up to 128k-1M tokens | Unified open-weights catalog | Deferred |
| Cloudflare Workers AI | Gemma, GLM, Nemotron, Llama 3.3 | 10,000 Neurons/day (~1,000 queries) | 8k-128k tokens | Native edge invocation | Deferred |
| Vercel AI Gateway | Multi-provider catalog | $5/month recurring credits | Model dependent | Commercial model testing | Deferred |

For an inventory of always-free compute, storage, edge networks, and LLMs, consult [docs/FREE_TIERS.md](docs/FREE_TIERS.md).

## Cloudflare Quickstart

The Worker entrypoint and Wrangler configuration are runnable locally and verified through test suites.

### 1. Prerequisites
- Node.js 22 (v22.12.0+) and `pnpm` 10.28.1 (pinned in `package.json`)
- `just` task runner
- For deployment: a Cloudflare account with Workers enabled
- For live completions: free API keys from [Google AI Studio](https://aistudio.google.com) and [Groq](https://console.groq.com)

### 2. Local Setup
From a clean checkout, install the pinned dependencies and run every application
quality gate. No provider credentials or `.dev.vars` file are needed; tests mock
upstream requests, and the build only creates a local bundle:

```bash
just install-ci
just check-format
just lint
just typecheck
just build
just test
```

`just format` applies formatting when editing. CI repeats the checks above on a
fresh checkout. To verify repository automation too, install the tools in
`mise.toml` with `mise install`, then run `mise exec -- just check-workflows`.

Start the local Worker without provider credentials:

```bash
just dev
```

Once Wrangler reports ready, `curl --fail http://127.0.0.1:8787/health` returns
`{"status":"ok","service":"shunt-shim"}`. Stop the server with Ctrl-C.
Authenticated API routes require the three environment bindings below; the
health probe does not contact a provider.

For live completions, copy `.env.example` to `.dev.vars` and replace its
placeholders with real provider keys and a random gateway secret:

```ini
GEMINI_API_KEY="AIzaSy..."
GROQ_API_KEY="gsk_..."
GATEWAY_TOKENS="<one-random-gateway-secret>"
```

Run `just check-secrets`, then `just dev`. The gateway listens locally at
`http://127.0.0.1:8787`. Keep `.dev.vars` untracked.

### 3. Deploy to Cloudflare Workers
Provision edge secrets and deploy:
```bash
pnpm exec wrangler secret put GEMINI_API_KEY
pnpm exec wrangler secret put GROQ_API_KEY
pnpm exec wrangler secret put GATEWAY_TOKENS

just deploy
```

For operational procedures and diagnostics runbook, refer to [docs/RUNBOOK.md](docs/RUNBOOK.md).

## Client Integration

All target clients must configure non-streaming completions (`stream: false` or omitted) against the gateway endpoint `/v1/chat/completions` using the `fast` model alias:

| Review client | Gateway setting | Model | Stream Mode |
| :--- | :--- | :--- | :--- |
| `hustcer/deepseek-review@v1` | `base-url=https://proxy.example.com/v1` | `fast` | Non-streaming (Action default) |
| `alibaba/open-code-review` | `llm_protocol=openai`, `llm_url=https://proxy.example.com/v1/chat/completions` | `fast` | Non-streaming (`stream=false`) |
| `The-PR-Agent/pr-agent` | `openai.api_base=https://proxy.example.com/v1` | `openai/fast` | Non-streaming (`config.custom_model_max_tokens=128000`) |

Use the gateway credential configured in `GATEWAY_TOKENS`, not upstream provider keys. Follow the [complete configuration and evidence requirements](docs/COMPATIBILITY.md).

## Documentation Roadmap

- [docs/AUTOMATION.md](docs/AUTOMATION.md): All imported GitHub Actions, file guards, review secrets, coverage/CodeQL setup, and local verification with `mise exec -- just check-workflows`.
- [docs/MVP.md](docs/MVP.md): MVP scope, acceptance criteria, language choices, and deployment alternatives.
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md): Canonical request/response contract, pinned client sources, configuration, and evidence requirements.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): Edge topology, request lifecycle, timeout bounds, and schema adaptation.
- [docs/FREE_TIERS.md](docs/FREE_TIERS.md): Inventory of always-free compute, storage, database, and LLM tiers.
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md): Configuration variables, Wrangler settings, virtual aliases, and request limits.
- [docs/RUNBOOK.md](docs/RUNBOOK.md): Setup instructions, deployment steps, smoke tests, observability, and incident diagnostics.
