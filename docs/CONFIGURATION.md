# Configuration Reference

This document describes configuration schemas, environment variables, edge secrets, and virtual aliases for `shunt-shim`. The Worker service is implemented under [ADR 0001](adr/0001-runtime-target-and-shared-request-bounds.md).

## MVP Configuration Constraints

The [client settings and canonical contract](COMPATIBILITY.md) govern the runtime. Configure one or more random gateway secrets, one `fast` alias, and the default Groq-primary and Gemini-fallback routing with verified model allowlists.

By default, the gateway routes primary traffic to Groq (`qwen/qwen3.8-27b`) and falls back to Google AI Studio (`gemini-2.5-flash-lite`). The runtime accepts optional overrides: `PRIMARY_PROVIDER` (switching primary between `groq` and `gemini`), `GROQ_BASE_URL` (overriding Groq API endpoint), and `GEMINI_BASE_URL` (overriding Google AI Studio OpenAI endpoint).

`GATEWAY_TOKENS` accepts a single random secret or a comma-separated list of independent bearer secrets (trimmed and deduplicated at evaluation time). Entries may use optional `<label>:<secret>` syntax (where `<label>` matches `[a-zA-Z0-9._-]{1,64}`) so diagnostics can log the caller label (`client`) for per-repository attribution and independent token revocation without multi-tenant catalogs or per-token quotas; unlabeled entries default to `"default"`. Direct provider model names are rejected with HTTP 404 `model_not_found`. Accept either Bearer or `x-api-key` matching any configured secret, and reject conflicting dual headers on the same request. Provider keys are independent and never sent to clients.

The first colon separates the label from its secret. To keep an existing client credential that contains a colon, prefix its configured entry with `default:`. For example, configure `default:part1:part2` and keep sending `part1:part2` from the client. Commas separate entries and cannot be part of a secret.

The total request deadline covers both attempts, fits client timeouts, and remains below ingress timeouts. No database, KV namespace, multi-tenant token catalog, context router, or paid fallback is enabled by the MVP configuration.

## 1. Edge Secrets and Environment Variables

Upstream API keys and edge runtime configurations are managed via Cloudflare Worker bindings.

| Variable Name | Type | Description | Required | Example |
| :--- | :--- | :--- | :--- | :--- |
| `GEMINI_API_KEY` | Secret | API key for Google AI Studio | Yes | `AIzaSy...` |
| `GROQ_API_KEY` | Secret | API key for Groq Cloud | Yes | `gsk_...` |
| `GATEWAY_TOKENS` | Secret | Gateway authentication secret(s), comma-separated (`<secret>` or `<label>:<secret>`) for per-client attribution and zero-downtime rotation | Yes | `repo-a:<token-1>,<token-2>` |
| `GATEWAY_ENV` | Variable | Runtime environment identifier | No | `production` (default: `development`) |
| `PORT` | Variable | Local development server port | No | `8787` (default: `8787`) |
| `GROQ_BASE_URL` | Variable | Groq API base URL override | No | `https://api.groq.com/openai/v1` |
| `GEMINI_BASE_URL` | Variable | Google AI Studio OpenAI-compatible base URL override | No | `https://generativelanguage.googleapis.com/v1beta/openai` |
| `PRIMARY_PROVIDER` | Variable | Primary provider selector (`ALLOWED_PRIMARY_PROVIDERS`: `groq`, `gemini`) | No | `groq` (default: `groq`) |
| `PRIMARY_MODEL` | Variable | Primary model name (restricted to `ALLOWED_PRIMARY_MODELS`: `qwen/qwen3.8-27b`) | No | `qwen/qwen3.8-27b` |
| `FALLBACK_MODEL` | Variable | Fallback model name (restricted to `ALLOWED_FALLBACK_MODELS`: `gemini-2.5-flash-lite`) | No | `gemini-2.5-flash-lite` |
| `TAVILY_API_KEY` | Secret | Tavily search API key. Uploaded only when set. Not synchronized to GitHub Actions. | No | |
| `EXA_API_KEY` | Secret | Exa search API key. Uploaded only when set. Not synchronized to GitHub Actions. | No | |
| `BRAVE_API_KEY` | Secret | Brave Search API key. Uploaded only when set. Quarantined while the free-only policy is enabled. | No | |
| `PARALLEL_API_KEY` | Secret | Parallel Search API key. Uploaded only when set. Quarantined while the free-only policy is enabled. | No | |
| `FREE_ONLY_POLICY` | Variable | Fail-closed search spend policy. The default quarantines card-backed providers. Set this as a plain [Worker variable](RUNBOOK.md#step-2-provision-edge-secrets) when configuring production. | No | `true` |

> [!NOTE]
> `PRIMARY_MODEL` and `FALLBACK_MODEL` are validated against strict environment allowlists (`ALLOWED_PRIMARY_MODELS` and `ALLOWED_FALLBACK_MODELS`). For the MVP, only the verified models (`qwen/qwen3.8-27b` for primary Groq and `gemini-2.5-flash-lite` for fallback Gemini) are permitted. Configuring any other model string causes `validateEnvironment()` to reject the configuration with HTTP 500. `PRIMARY_PROVIDER` must be either `groq` or `gemini`.

### Secret Management Commands
Secrets must never be committed to source control. Set secrets in production using Wrangler:
```bash
pnpm exec wrangler secret put GEMINI_API_KEY
pnpm exec wrangler secret put GROQ_API_KEY
pnpm exec wrangler secret put GATEWAY_TOKENS
```

For local development, copy `.env.example` to `.dev.vars` (which is excluded by `.gitignore`):
```bash
cp .env.example .dev.vars
```

Validate configured secrets locally using the task runner:
```bash
just check-secrets
```

## 2. Wrangler Configuration (`wrangler.jsonc`)

The implemented Worker deployment configuration:

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "shunt-shim",
  "main": "src/worker.ts",
  "compatibility_date": "2026-03-01",
  "compatibility_flags": [
    "enable_request_signal"
  ],
  "preview_urls": true,
  "workers_dev": true,
  "routes": [
    {
      "pattern": "shunt-shim.gordon-pn.com",
      "custom_domain": true
    }
  ],
  "observability": {
    "enabled": true
  }
}
```

The `enable_request_signal` flag enables downstream client disconnect detection through `Request.signal` in the Workers runtime, allowing the gateway to abort in-flight upstream fetches via `AbortController` when clients close their connection. The MVP requires no KV namespace or database bindings.

## 3. Virtual Model Aliases and Routing Matrix

Client applications query virtual aliases rather than hardcoded provider models. The router evaluates fallbacks sequentially if the primary route encounters errors or quota exhaustion.

The MVP accepts exactly one virtual alias: `fast`.

| Virtual Alias | Primary Provider and Model | Fallback Provider and Model | Target Use Case |
| :--- | :--- | :--- | :--- |
| `fast` | Groq (`qwen/qwen3.8-27b`) | Google AI Studio (`gemini-2.5-flash-lite`) | Code review, tool calls, and automated PR analysis |

Direct provider model names and unknown aliases return HTTP 404 `model_not_found` prior to upstream dispatch. Additional aliases (`deep`, `reasoning`) and third-party providers (OpenRouter, Workers AI) are deferred beyond the MVP.

`qwen/qwen3.8-27b` is pinned as the primary model because it reliably supports all four `tool_choice` variants (`auto`, `required`, named, and `none`) without upstream failure. `gemini-2.5-flash-lite` serves as the fallback via Google AI Studio's OpenAI-compatible endpoint.

## 4. Request Bounds and Timeout Limits

The gateway enforces deterministic bounds across all requests:

| Parameter / Bound | Value | Enforcement Behavior |
| :--- | :--- | :--- |
| Inbound Request Body Limit | 10 MB (10,485,760 bytes) | Rejects oversized requests with HTTP 413 `payload_too_large` before JSON parsing. |
| Upstream Response Body Limit | 10 MB (10,485,760 bytes) | Successful provider bodies are counted while they are read. Bodies above this ceiling are canceled and return HTTP 502 `bad_gateway` without failover. The cancellation wait ends on the total deadline or client disconnect, and those cases still return HTTP 504. Outbound provider fetches use `redirect: "manual"` and refuse HTTP 300, 301, 302, 303, 307, and 308 explicitly (`upstream_redirect` failover on primary, HTTP 502 `bad_gateway` on fallback). |
| Shared Context Window Ceiling | 128,000 tokens | Requests exceeding combined character-based prompt estimate (`Math.ceil(chars / 4)`) and requested completion tokens return HTTP 400 `context_length_exceeded`. |
| Maximum Output Tokens | 8,192 tokens | Supported via `max_tokens` or `max_completion_tokens`. When neither is set, the gateway reserves 8,192 tokens in the context estimate and sends `max_completion_tokens: 8192`. |
| Upstream Primary Timeout | 5,000 ms (5 seconds) | Primary attempt timeout. Reaching 5s on primary triggers fallback; non-streaming fallback runs up to the remaining 60s total deadline by default. |
| Total Request Deadline | 60,000 ms (60 seconds) | Total wall-clock deadline across all attempts. Expiration returns HTTP 504 `gateway_timeout`. |

## 5. Streaming Request Rejection (Deferred Feature)

Streaming completions (`stream: true`) and stream configuration options (`stream_options`) are deferred to post-MVP. The gateway deterministically rejects streaming requests before upstream dispatch with HTTP 400 Bad Request:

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

If `stream_options` is supplied in the request body, the gateway returns HTTP 400 with code `unsupported_parameter`, param `stream_options`, and message `"stream_options is not supported by this gateway."`.

Client applications must configure non-streaming completions (`stream: false` or omitted).

## 6. Deferred Multi-Tenant Catalogs, Accounting, and Fallback Extensions

`GATEWAY_TOKENS` accepts comma-separated static bearer secrets for independent client revocation and zero-downtime rotation without privilege tiers. Multi-tenant token catalogs (`sk-proj-*`), priority tiers, context-based model switching, and shared usage counters remain deferred beyond the MVP.

Configurable multi-provider fallback ordering (`FALLBACK_ORDER`, generalizing the MVP `PRIMARY_PROVIDER` toggle) and an optional `DEEPSEEK_API_KEY` binding for last-resort paid credit fallback are also planned beyond the MVP. By policy, free-tier providers always remain ahead of DeepSeek so paid credits are consumed only if every configured free-tier upstream fails or exhausts quota.

No KV namespace or database is provisioned. Upstream HTTP status codes (HTTP 413, HTTP 429, HTTP 503, HTTP 530) and connection timeouts drive bounded fallback directly.

## Validate before deployment

Run `just check-env` after setting `.dev.vars` or environment bindings. It uses
the same validator as the Worker for required secrets, allowlisted model/provider
settings, and HTTPS upstream URLs. Invalid optional values fail before deployment;
error messages name the setting without displaying its value. `just check-secrets`
remains the lightweight required-secret presence check for automation.

Body ingestion decodes UTF-8 incrementally and counts raw bytes against the 10 MB
limit. It does not retain a chunk array or allocate a second contiguous byte buffer;
JSON parsing still requires the complete decoded string.
