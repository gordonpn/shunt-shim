import { type ApiError, createErrorResponse } from "./errors.js";
import type { GatewayEnv } from "./index.js";
import {
  MAX_COMPLETION_TOKENS,
  type ValidatedChatCompletionRequest,
  type ValidatedTool,
  type ValidatedToolCall,
  type ValidatedToolChoice,
} from "./validation.js";

/**
 * Normalized choice item in a chat completion response.
 */
export interface NormalizedChoice {
  index: number;
  message: {
    role: "assistant";
    content: string | null;
    tool_calls?: ValidatedToolCall[];
    reasoning_content?: string;
  };
  finish_reason: "stop" | "length" | "tool_calls" | "content_filter";
}

/**
 * Normalized OpenAI-compatible chat completion response object.
 */
export interface NormalizedChatCompletion {
  id: string;
  object: "chat.completion";
  created: number;
  model: "fast";
  choices: NormalizedChoice[];
  usage?: Record<string, unknown>;
}

/**
 * Optional execution bounds and cancellation signals for upstream dispatch.
 */
export interface ForwardChatCompletionOptions {
  signal?: AbortSignal;
  /** Maximum milliseconds to wait for primary response headers and cap each fallback attempt when set. */
  connectTimeoutMs?: number;
  totalDeadlineMs?: number;
}

/**
 * Diagnostic metadata captured during upstream request processing.
 */
export interface UpstreamDiagnosticMetadata {
  provider?: "groq" | "gemini";
  model?: string;
  attempts?: number;
  upstreamStatus?: number;
  fallbackReason?: string | undefined;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  rateLimitProvider?: "groq" | "gemini";
  rateLimitRemainingRequests?: number;
  rateLimitRemainingTokens?: number;
}

/**
 * Result of an upstream completion dispatch attempt.
 */
export type UpstreamCompletionResult =
  | {
      ok: true;
      data: NormalizedChatCompletion;
      diagnostic: UpstreamDiagnosticMetadata;
    }
  | {
      ok: false;
      status: 429 | 502 | 503 | 504;
      error: ApiError;
      headers?: Record<string, string>;
      diagnostic: UpstreamDiagnosticMetadata;
    };

const RETRY_HEADERS = [
  "Retry-After",
  "x-ratelimit-limit-requests",
  "x-ratelimit-limit-tokens",
  "x-ratelimit-remaining-requests",
  "x-ratelimit-remaining-tokens",
  "x-ratelimit-reset-requests",
  "x-ratelimit-reset-tokens",
] as const;

function getRetryHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of RETRY_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return headers;
}

function parseNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return undefined;
}

function extractUsageMetrics(
  usage: Record<string, unknown> | undefined,
): Pick<
  UpstreamDiagnosticMetadata,
  "promptTokens" | "completionTokens" | "totalTokens"
> {
  if (!usage) {
    return {};
  }
  const promptTokens = parseNonNegativeNumber(usage.prompt_tokens);
  const completionTokens = parseNonNegativeNumber(usage.completion_tokens);
  const totalTokens = parseNonNegativeNumber(usage.total_tokens);
  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function parseNonNegativeHeaderInt(value: string | null): number | undefined {
  if (value === null) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function extractRateLimitMetrics(
  response: Response,
): Pick<
  UpstreamDiagnosticMetadata,
  "rateLimitRemainingRequests" | "rateLimitRemainingTokens"
> {
  const remainingRequests = parseNonNegativeHeaderInt(
    response.headers.get("x-ratelimit-remaining-requests"),
  );
  const remainingTokens = parseNonNegativeHeaderInt(
    response.headers.get("x-ratelimit-remaining-tokens"),
  );
  return {
    ...(remainingRequests !== undefined
      ? { rateLimitRemainingRequests: remainingRequests }
      : {}),
    ...(remainingTokens !== undefined
      ? { rateLimitRemainingTokens: remainingTokens }
      : {}),
  };
}

const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const DEFAULT_TOTAL_DEADLINE_MS = 60000;
const MAX_UPSTREAM_RESPONSE_BYTES = 10 * 1024 * 1024;
const UPSTREAM_RESPONSE_TOO_LARGE_MESSAGE =
  "Upstream provider response exceeded the maximum size";

// Upstream HTTP 413 indicates per-request/TPM size rejection on smaller free-tier providers (e.g., Groq),
// while Cloudflare Workers resolves origin/DNS failures to HTTP 530 instead of rejecting fetch().
const ELIGIBLE_PRIMARY_FAILURE_REASONS = new Map<number, string>([
  [413, "payload_too_large"],
  [429, "rate_limit_exceeded"],
  [503, "service_unavailable"],
  [530, "origin_dns_error"],
]);

const REDIRECT_STATUS_CODES = new Set([300, 301, 302, 303, 307, 308]);

function isRedirectStatus(status: number): boolean {
  return REDIRECT_STATUS_CODES.has(status);
}

function getPrimaryFailureReason(status: number): string | undefined {
  if (isRedirectStatus(status)) {
    return "upstream_redirect";
  }
  return ELIGIBLE_PRIMARY_FAILURE_REASONS.get(status);
}

interface AttemptSignal {
  signal: AbortSignal;
  cleanup: () => void;
  isTimedOut: () => boolean;
}

function createAttemptSignal(
  clientSignal: AbortSignal | undefined,
  deadlineSignal: AbortSignal,
  timeoutMs: number,
): AttemptSignal {
  let timedOut = false;
  const attemptController = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    attemptController.abort(
      new DOMException("Connection timeout", "TimeoutError"),
    );
  }, timeoutMs);

  const signals: AbortSignal[] = [deadlineSignal, attemptController.signal];
  if (clientSignal) {
    signals.push(clientSignal);
  }
  const signal = AbortSignal.any(signals);

  return {
    signal,
    cleanup: () => {
      clearTimeout(timer);
    },
    isTimedOut: () => timedOut || attemptController.signal.aborted,
  };
}

// A faulty stream cleanup hook must not mask the upstream failure or outlive
// request bounds. Cancellation rejection is ignored so the caller keeps its error.
async function raceCancellation(
  cancellation: Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  let onAbort = () => {};
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([cancellation, aborted]);
  } catch {
    // Cleanup is best effort; preserve the caller's error.
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function cancelErrorBody(
  response: Response,
  signal: AbortSignal,
): Promise<void> {
  if (!response.body) return;
  await raceCancellation(response.body.cancel(), signal);
}

interface ProviderConfig {
  name: "groq" | "gemini";
  targetUrl: string;
  model: string;
  apiKey: string;
}

function trimTrailingSlashes(url: string): string {
  let trimmed = url.trim();
  while (trimmed.endsWith("/")) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

function resolveGroqConfig(env: GatewayEnv): ProviderConfig {
  const baseUrl = env.GROQ_BASE_URL
    ? trimTrailingSlashes(env.GROQ_BASE_URL)
    : "https://api.groq.com/openai/v1";
  const targetUrl = `${baseUrl}/chat/completions`;
  const model = env.PRIMARY_MODEL ?? "qwen/qwen3.8-27b";
  const apiKey = env.GROQ_API_KEY ?? "";
  return { name: "groq", targetUrl, model, apiKey };
}

function resolveGeminiConfig(env: GatewayEnv): ProviderConfig {
  const baseUrl = env.GEMINI_BASE_URL
    ? trimTrailingSlashes(env.GEMINI_BASE_URL)
    : "https://generativelanguage.googleapis.com/v1beta/openai";
  const targetUrl = `${baseUrl}/chat/completions`;
  const model = env.FALLBACK_MODEL ?? "gemini-2.5-flash-lite";
  const apiKey = env.GEMINI_API_KEY ?? "";
  return { name: "gemini", targetUrl, model, apiKey };
}

function resolveProviderConfigs(env: GatewayEnv): {
  primary: ProviderConfig;
  fallback: ProviderConfig;
} {
  const isGeminiPrimary = env.PRIMARY_PROVIDER === "gemini";
  const groq = resolveGroqConfig(env);
  const gemini = resolveGeminiConfig(env);
  return isGeminiPrimary
    ? { primary: gemini, fallback: groq }
    : { primary: groq, fallback: gemini };
}

interface UpstreamRequestBody {
  model: string;
  messages: ValidatedChatCompletionRequest["messages"];
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  tools?: ValidatedTool[];
  tool_choice?: ValidatedToolChoice;
  stream: boolean;
}

const GEMINI_UNSUPPORTED_SCHEMA_KEYS = new Set([
  "$schema",
  "$id",
  "$ref",
  "$defs",
  "definitions",
  "additionalProperties",
  "patternProperties",
  "propertyNames",
  "examples",
  "default",
  "const",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "unevaluatedProperties",
  "if",
  "then",
  "else",
  "not",
  "dependentRequired",
  "dependentSchemas",
]);

const GEMINI_SUPPORTED_FORMATS = new Set(["enum", "date-time"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function setOwnProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function sanitizeGeminiSchemaObject(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(schema)) {
    if (GEMINI_UNSUPPORTED_SCHEMA_KEYS.has(key)) {
      continue;
    }
    if (
      key === "format" &&
      typeof entry === "string" &&
      !GEMINI_SUPPORTED_FORMATS.has(entry)
    ) {
      continue;
    }
    if (key === "type" && Array.isArray(entry)) {
      const nonNullType = entry.find(
        (item): item is string => typeof item === "string" && item !== "null",
      );
      sanitized.type = nonNullType ?? "string";
      continue;
    }
    if (key === "properties" && isPlainRecord(entry)) {
      const props: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(entry)) {
        setOwnProperty(props, propName, sanitizeGeminiSchema(propSchema));
      }
      sanitized.properties = props;
      continue;
    }
    setOwnProperty(sanitized, key, sanitizeGeminiSchema(entry));
  }
  return sanitized;
}

/**
 * Strips JSON Schema keywords and format extensions rejected by Gemini's OpenAI
 * compatibility endpoint without mutating caller tool definitions.
 *
 * @param value - Arbitrary JSON Schema node from an OpenAI tool parameter definition.
 * @returns Sanitized copy safe to dispatch to Gemini.
 */
export function sanitizeGeminiSchema(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeGeminiSchema);
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  return sanitizeGeminiSchemaObject(value);
}

function sanitizeToolsForGemini(tools: ValidatedTool[]): ValidatedTool[] {
  return tools.map((tool) => {
    if (tool.function.parameters === undefined) {
      return tool;
    }
    return {
      ...tool,
      function: {
        ...tool.function,
        parameters: sanitizeGeminiSchemaObject(tool.function.parameters),
      },
    };
  });
}

function buildUpstreamRequestBody(
  req: ValidatedChatCompletionRequest,
  provider: ProviderConfig,
): UpstreamRequestBody {
  const body: UpstreamRequestBody = {
    model: provider.model,
    messages: req.messages,
    stream: false,
  };

  if (req.max_completion_tokens !== undefined) {
    body.max_completion_tokens = req.max_completion_tokens;
  } else if (req.max_tokens !== undefined) {
    body.max_tokens = req.max_tokens;
  } else {
    body.max_completion_tokens = MAX_COMPLETION_TOKENS;
  }

  if (req.temperature !== undefined) {
    body.temperature = req.temperature;
  }

  if (req.tools !== undefined && req.tools.length > 0) {
    body.tools =
      provider.name === "gemini"
        ? sanitizeToolsForGemini(req.tools)
        : req.tools;
  }

  if (req.tool_choice !== undefined) {
    body.tool_choice = req.tool_choice;
  }

  return body;
}

const VALID_FINISH_REASONS = new Set([
  "stop",
  "length",
  "tool_calls",
  "content_filter",
]);

function validateUpstreamToolCalls(
  rawToolCalls: unknown,
): ValidatedToolCall[] | null {
  if (!Array.isArray(rawToolCalls) || rawToolCalls.length === 0) {
    return null;
  }

  const validated: ValidatedToolCall[] = [];
  for (const tc of rawToolCalls) {
    if (typeof tc !== "object" || tc === null || Array.isArray(tc)) {
      return null;
    }
    const record = tc as Record<string, unknown>;
    if (typeof record.id !== "string" || record.id.length === 0) {
      return null;
    }
    if (record.type !== "function") {
      return null;
    }
    if (
      typeof record.function !== "object" ||
      record.function === null ||
      Array.isArray(record.function)
    ) {
      return null;
    }
    const fn = record.function as Record<string, unknown>;
    if (
      typeof fn.name !== "string" ||
      fn.name.length === 0 ||
      typeof fn.arguments !== "string"
    ) {
      return null;
    }
    validated.push({
      id: record.id,
      type: "function",
      function: {
        name: fn.name,
        arguments: fn.arguments,
      },
    });
  }

  return validated;
}

function normalizeChoice(
  rawChoice: unknown,
  fallbackIndex: number,
): NormalizedChoice | null {
  if (typeof rawChoice !== "object" || rawChoice === null) {
    return null;
  }

  const record = rawChoice as Record<string, unknown>;
  const finishReason = record.finish_reason;
  if (
    typeof finishReason !== "string" ||
    !VALID_FINISH_REASONS.has(finishReason)
  ) {
    return null;
  }

  if (typeof record.message !== "object" || record.message === null) {
    return null;
  }

  const messageRecord = record.message as Record<string, unknown>;
  let content: string | null = null;
  const rawContent = messageRecord.content;

  if (typeof rawContent === "string") {
    content = rawContent;
  } else if (rawContent === null || rawContent === undefined) {
    content = null;
  } else if (Array.isArray(rawContent)) {
    let concatenated = "";
    for (const block of rawContent) {
      if (
        typeof block !== "object" ||
        block === null ||
        (block as Record<string, unknown>).type !== "text" ||
        typeof (block as Record<string, unknown>).text !== "string"
      ) {
        return null;
      }
      concatenated += (block as Record<string, unknown>).text as string;
    }
    content = concatenated;
  } else {
    return null;
  }

  let toolCalls: ValidatedToolCall[] | undefined;
  if (
    messageRecord.tool_calls !== undefined &&
    messageRecord.tool_calls !== null
  ) {
    const validated = validateUpstreamToolCalls(messageRecord.tool_calls);
    if (validated === null) {
      return null;
    }
    toolCalls = validated;
  }

  if (content === null && toolCalls === undefined) {
    return null;
  }

  const normalizedMessage: NormalizedChoice["message"] = {
    role: "assistant",
    content,
    ...(toolCalls !== undefined ? { tool_calls: toolCalls } : {}),
    ...(typeof messageRecord.reasoning_content === "string"
      ? { reasoning_content: messageRecord.reasoning_content }
      : {}),
  };

  const choiceIndex =
    typeof record.index === "number" ? record.index : fallbackIndex;

  return {
    index: choiceIndex,
    message: normalizedMessage,
    finish_reason: finishReason as NormalizedChoice["finish_reason"],
  };
}

const USAGE_COUNT_KEYS = [
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
] as const;

const USAGE_DETAIL_KEYS = [
  "cached_tokens",
  "audio_tokens",
  "reasoning_tokens",
  "accepted_prediction_tokens",
  "rejected_prediction_tokens",
] as const;

const USAGE_DETAIL_FIELDS = [
  "prompt_tokens_details",
  "completion_tokens_details",
] as const;

function copyFiniteCounts(
  source: Record<string, unknown>,
  keys: readonly string[],
): Record<string, number> {
  const copied: Record<string, number> = {};
  for (const key of keys) {
    const value = parseNonNegativeNumber(source[key]);
    if (value !== undefined) {
      copied[key] = value;
    }
  }
  return copied;
}

function sanitizeUsageDetails(
  value: unknown,
): Record<string, number> | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const copied = copyFiniteCounts(value, USAGE_DETAIL_KEYS);
  if (Object.keys(copied).length === 0) {
    return undefined;
  }
  return copied;
}

function sanitizeUsage(usage: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(usage)) {
    return undefined;
  }
  const sanitized: Record<string, unknown> = {
    ...copyFiniteCounts(usage, USAGE_COUNT_KEYS),
  };
  for (const field of USAGE_DETAIL_FIELDS) {
    const details = sanitizeUsageDetails(usage[field]);
    if (details !== undefined) {
      sanitized[field] = details;
    }
  }
  return sanitized;
}

function normalizeUpstreamResponse(
  rawJson: unknown,
): NormalizedChatCompletion | null {
  if (typeof rawJson !== "object" || rawJson === null) {
    return null;
  }

  const record = rawJson as Record<string, unknown>;
  if (!Array.isArray(record.choices) || record.choices.length === 0) {
    return null;
  }

  const normalizedChoices: NormalizedChoice[] = [];
  for (let i = 0; i < record.choices.length; i++) {
    const rawChoice = record.choices[i];
    const normalized = normalizeChoice(rawChoice, i);
    if (!normalized) {
      return null;
    }
    normalizedChoices.push(normalized);
  }

  const id =
    typeof record.id === "string" && record.id
      ? record.id
      : `chatcmpl-${crypto.randomUUID()}`;
  const created =
    typeof record.created === "number"
      ? record.created
      : Math.floor(Date.now() / 1000);

  const completion: NormalizedChatCompletion = {
    id,
    object: "chat.completion",
    created,
    model: "fast",
    choices: normalizedChoices,
  };

  const usage = sanitizeUsage(record.usage);
  if (usage !== undefined) {
    completion.usage = usage;
  }

  return completion;
}

function createAbortOrDeadlineResult(
  provider: ProviderConfig,
  attempts: 1 | 2,
  clientAborted: boolean | undefined,
  deadlineAborted: boolean,
  elapsedMs: number,
  totalDeadlineMs: number,
  responseMetadata: Pick<
    UpstreamDiagnosticMetadata,
    "upstreamStatus" | "rateLimitRemainingRequests" | "rateLimitRemainingTokens"
  >,
  fallbackReason?: string,
): UpstreamCompletionResult | undefined {
  if (!clientAborted && !deadlineAborted && elapsedMs < totalDeadlineMs) {
    return undefined;
  }
  const message = clientAborted
    ? "Client closed request or operation timed out"
    : "Total request deadline exceeded";
  return {
    ok: false,
    status: 504,
    error: createErrorResponse(message, "api_error", "gateway_timeout"),
    diagnostic: {
      provider: provider.name,
      model: provider.model,
      attempts,
      ...responseMetadata,
      ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    },
  };
}

class UpstreamResponseTooLargeError extends Error {
  constructor() {
    super(UPSTREAM_RESPONSE_TOO_LARGE_MESSAGE);
  }
}

/**
 * Reads an upstream response body up to a raw byte ceiling and parses JSON.
 *
 * @param response - Upstream response whose body is consumed.
 * @param limit - Maximum number of raw body bytes to accept.
 * @param signal - Bounds the wait for cancellation after the body exceeds the ceiling.
 * @returns Parsed JSON value.
 * @throws When the body exceeds the ceiling, reading fails, or JSON is invalid.
 */
export async function readUpstreamResponseJson(
  response: Response,
  limit: number,
  signal: AbortSignal,
): Promise<unknown> {
  const body = response.body;
  if (body === null) {
    throw new SyntaxError("Unexpected end of JSON input");
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    totalBytes += value.byteLength;
    if (totalBytes > limit) {
      await raceCancellation(reader.cancel(), signal);
      throw new UpstreamResponseTooLargeError();
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return JSON.parse(text);
}

function createUpstreamBodyFailureResult(
  error: unknown,
  provider: ProviderConfig,
  attempts: 1 | 2,
  clientAborted: boolean | undefined,
  deadlineAborted: boolean,
  elapsedMs: number,
  totalDeadlineMs: number,
  responseMetadata: Pick<
    UpstreamDiagnosticMetadata,
    "upstreamStatus" | "rateLimitRemainingRequests" | "rateLimitRemainingTokens"
  >,
  fallbackReason?: string,
): UpstreamCompletionResult {
  const abortedResult = createAbortOrDeadlineResult(
    provider,
    attempts,
    clientAborted,
    deadlineAborted,
    elapsedMs,
    totalDeadlineMs,
    responseMetadata,
    fallbackReason,
  );
  if (abortedResult) {
    return abortedResult;
  }
  const message =
    error instanceof UpstreamResponseTooLargeError
      ? UPSTREAM_RESPONSE_TOO_LARGE_MESSAGE
      : "Upstream provider returned malformed JSON";
  return {
    ok: false,
    status: 502,
    error: createErrorResponse(message, "invalid_request_error", "bad_gateway"),
    diagnostic: {
      provider: provider.name,
      model: provider.model,
      attempts,
      ...responseMetadata,
      ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    },
  };
}

/**
 * Forwards a validated non-streaming chat completion request to an upstream provider.
 *
 * @param req - Validated chat completion request payload.
 * @param env - Gateway environment bindings containing secrets and routing configuration.
 * @param options - Optional execution parameters such as abort signals and timeout limits.
 * @returns Result object containing the normalized completion or an API error.
 */
export async function forwardChatCompletion(
  req: ValidatedChatCompletionRequest,
  env: GatewayEnv,
  options?: ForwardChatCompletionOptions,
): Promise<UpstreamCompletionResult> {
  if (options?.signal?.aborted) {
    return {
      ok: false,
      status: 504,
      error: createErrorResponse(
        "Client closed request or operation timed out",
        "api_error",
        "gateway_timeout",
      ),
      diagnostic: {
        attempts: 0,
      },
    };
  }

  const { primary, fallback } = resolveProviderConfigs(env);
  if (!primary.apiKey) {
    return {
      ok: false,
      status: 502,
      error: createErrorResponse(
        "Missing upstream API key configuration",
        "invalid_request_error",
        "bad_gateway",
      ),
      diagnostic: {
        provider: primary.name,
        model: primary.model,
        attempts: 0,
      },
    };
  }

  const connectTimeoutMs =
    options?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const totalDeadlineMs = options?.totalDeadlineMs ?? DEFAULT_TOTAL_DEADLINE_MS;
  const startTime = Date.now();

  const deadlineController = new AbortController();
  const deadlineTimer = setTimeout(() => {
    deadlineController.abort(
      new DOMException("Total request deadline exceeded", "TimeoutError"),
    );
  }, totalDeadlineMs);

  const cleanupSignal = AbortSignal.any(
    options?.signal
      ? [deadlineController.signal, options.signal]
      : [deadlineController.signal],
  );
  let fallbackReason: string | undefined;

  try {
    const primaryAttemptTimeoutMs = Math.max(
      1,
      Math.min(connectTimeoutMs, totalDeadlineMs),
    );
    const primaryAttempt = createAttemptSignal(
      options?.signal,
      deadlineController.signal,
      primaryAttemptTimeoutMs,
    );

    const primaryBody = buildUpstreamRequestBody(req, primary);
    let primaryResponse: Response | undefined;
    let isPrimaryEligibleFailure = false;

    try {
      primaryResponse = await fetch(primary.targetUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${primary.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(primaryBody),
        redirect: "manual",
        signal: primaryAttempt.signal,
      });
    } catch (err) {
      if (options?.signal?.aborted) {
        return {
          ok: false,
          status: 504,
          error: createErrorResponse(
            "Client closed request or operation timed out",
            "api_error",
            "gateway_timeout",
          ),
          diagnostic: {
            provider: primary.name,
            model: primary.model,
            attempts: 1,
          },
        };
      }
      if (
        deadlineController.signal.aborted ||
        Date.now() - startTime >= totalDeadlineMs
      ) {
        return {
          ok: false,
          status: 504,
          error: createErrorResponse(
            "Total request deadline exceeded",
            "api_error",
            "gateway_timeout",
          ),
          diagnostic: {
            provider: primary.name,
            model: primary.model,
            attempts: 1,
          },
        };
      }
      isPrimaryEligibleFailure = true;
      const isTimeout =
        primaryAttempt.isTimedOut() ||
        (err instanceof Error &&
          (err.name === "TimeoutError" ||
            err.message.toLowerCase().includes("timeout")));
      fallbackReason = isTimeout ? "connection_timeout" : "network_error";
    } finally {
      primaryAttempt.cleanup();
    }

    const primaryRateLimits = primaryResponse
      ? extractRateLimitMetrics(primaryResponse)
      : {};
    const primaryStatus = primaryResponse
      ? {
          upstreamStatus: primaryResponse.status,
          ...primaryRateLimits,
        }
      : {};

    if (primaryResponse && !primaryResponse.ok) {
      await cancelErrorBody(primaryResponse, cleanupSignal);
    }

    if (options?.signal?.aborted) {
      return {
        ok: false,
        status: 504,
        error: createErrorResponse(
          "Client closed request or operation timed out",
          "api_error",
          "gateway_timeout",
        ),
        diagnostic: {
          provider: primary.name,
          model: primary.model,
          attempts: 1,
          ...primaryStatus,
        },
      };
    }

    if (primaryResponse?.ok) {
      let rawJson: unknown;
      try {
        rawJson = await readUpstreamResponseJson(
          primaryResponse,
          MAX_UPSTREAM_RESPONSE_BYTES,
          cleanupSignal,
        );
      } catch (error) {
        return createUpstreamBodyFailureResult(
          error,
          primary,
          1,
          options?.signal?.aborted,
          deadlineController.signal.aborted,
          Date.now() - startTime,
          totalDeadlineMs,
          primaryStatus,
        );
      }

      const normalized = normalizeUpstreamResponse(rawJson);
      if (!normalized) {
        return {
          ok: false,
          status: 502,
          error: createErrorResponse(
            "Upstream provider returned an invalid completion payload",
            "invalid_request_error",
            "bad_gateway",
          ),
          diagnostic: {
            provider: primary.name,
            model: primary.model,
            attempts: 1,
            ...primaryStatus,
          },
        };
      }

      return {
        ok: true,
        data: normalized,
        diagnostic: {
          provider: primary.name,
          model: primary.model,
          attempts: 1,
          ...primaryStatus,
          ...extractUsageMetrics(normalized.usage),
        },
      };
    }

    const primaryEligibility = primaryResponse
      ? getPrimaryFailureReason(primaryResponse.status)
      : undefined;
    if (primaryEligibility !== undefined) {
      isPrimaryEligibleFailure = true;
      fallbackReason = primaryEligibility;
    }

    if (!isPrimaryEligibleFailure) {
      return {
        ok: false,
        status: 502,
        error: createErrorResponse(
          "Upstream provider returned an error response",
          "invalid_request_error",
          "bad_gateway",
        ),
        diagnostic: {
          provider: primary.name,
          model: primary.model,
          attempts: 1,
          ...primaryStatus,
        },
      };
    }

    const elapsedMs = Date.now() - startTime;
    const remainingMs = totalDeadlineMs - elapsedMs;
    if (remainingMs <= 0 || deadlineController.signal.aborted) {
      return {
        ok: false,
        status: 504,
        error: createErrorResponse(
          "Total request deadline exceeded",
          "api_error",
          "gateway_timeout",
        ),
        diagnostic: {
          provider: primary.name,
          model: primary.model,
          attempts: 1,
          ...primaryStatus,
          fallbackReason,
        },
      };
    }

    if (!fallback.apiKey) {
      return {
        ok: false,
        status: 502,
        error: createErrorResponse(
          "Missing fallback upstream API key configuration",
          "invalid_request_error",
          "bad_gateway",
        ),
        diagnostic: {
          provider: primary.name,
          model: primary.model,
          attempts: 1,
          ...primaryStatus,
          fallbackReason,
        },
      };
    }

    // Without streaming SSE, upstream headers arrive only after full completion;
    // allow Attempt 2 up to the remaining total deadline unless connectTimeoutMs is overridden.
    const fallbackLimitMs = options?.connectTimeoutMs ?? remainingMs;
    const fallbackTimeoutMs = Math.max(
      1,
      Math.min(fallbackLimitMs, remainingMs),
    );
    const fallbackAttempt = createAttemptSignal(
      options?.signal,
      deadlineController.signal,
      fallbackTimeoutMs,
    );

    const fallbackBody = buildUpstreamRequestBody(req, fallback);
    let fallbackResponse: Response;
    try {
      fallbackResponse = await fetch(fallback.targetUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${fallback.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(fallbackBody),
        redirect: "manual",
        signal: fallbackAttempt.signal,
      });
    } catch {
      const diagnostic = {
        provider: fallback.name,
        model: fallback.model,
        attempts: 2,
        fallbackReason,
        ...primaryRateLimits,
        ...(Object.keys(primaryRateLimits).length > 0
          ? { rateLimitProvider: primary.name }
          : {}),
      };
      if (options?.signal?.aborted) {
        return {
          ok: false,
          status: 504,
          error: createErrorResponse(
            "Client closed request or operation timed out",
            "api_error",
            "gateway_timeout",
          ),
          diagnostic,
        };
      }
      if (
        deadlineController.signal.aborted ||
        Date.now() - startTime >= totalDeadlineMs
      ) {
        return {
          ok: false,
          status: 504,
          error: createErrorResponse(
            "Total request deadline exceeded",
            "api_error",
            "gateway_timeout",
          ),
          diagnostic,
        };
      }
      return {
        ok: false,
        status: 504,
        error: createErrorResponse(
          "Upstream provider timed out or connection failed",
          "api_error",
          "gateway_timeout",
        ),
        diagnostic,
      };
    } finally {
      fallbackAttempt.cleanup();
    }

    const fallbackStatus = {
      upstreamStatus: fallbackResponse.status,
      ...extractRateLimitMetrics(fallbackResponse),
    };

    if (!fallbackResponse.ok) {
      await cancelErrorBody(fallbackResponse, cleanupSignal);
      if (cleanupSignal.aborted) {
        return {
          ok: false,
          status: 504,
          error: createErrorResponse(
            "Client closed request or operation timed out",
            "api_error",
            "gateway_timeout",
          ),
          diagnostic: {
            provider: fallback.name,
            model: fallback.model,
            attempts: 2,
            fallbackReason,
            ...fallbackStatus,
          },
        };
      }
    }

    if (fallbackResponse.ok) {
      let rawJson: unknown;
      try {
        rawJson = await readUpstreamResponseJson(
          fallbackResponse,
          MAX_UPSTREAM_RESPONSE_BYTES,
          cleanupSignal,
        );
      } catch (error) {
        return createUpstreamBodyFailureResult(
          error,
          fallback,
          2,
          options?.signal?.aborted,
          deadlineController.signal.aborted,
          Date.now() - startTime,
          totalDeadlineMs,
          fallbackStatus,
          fallbackReason,
        );
      }

      const normalized = normalizeUpstreamResponse(rawJson);
      if (!normalized) {
        return {
          ok: false,
          status: 502,
          error: createErrorResponse(
            "Upstream provider returned an invalid completion payload",
            "invalid_request_error",
            "bad_gateway",
          ),
          diagnostic: {
            provider: fallback.name,
            model: fallback.model,
            attempts: 2,
            ...fallbackStatus,
            fallbackReason,
          },
        };
      }

      return {
        ok: true,
        data: normalized,
        diagnostic: {
          provider: fallback.name,
          model: fallback.model,
          attempts: 2,
          ...fallbackStatus,
          ...extractUsageMetrics(normalized.usage),
          fallbackReason,
        },
      };
    }

    if (fallbackResponse.status === 429) {
      return {
        ok: false,
        status: 429,
        error: createErrorResponse(
          "All upstream providers exceeded rate limits or quota",
          "invalid_request_error",
          "rate_limit_exceeded",
        ),
        headers: getRetryHeaders(fallbackResponse),
        diagnostic: {
          provider: fallback.name,
          model: fallback.model,
          attempts: 2,
          ...fallbackStatus,
          fallbackReason,
        },
      };
    }

    if (fallbackResponse.status === 503) {
      return {
        ok: false,
        status: 503,
        headers: getRetryHeaders(fallbackResponse),
        error: createErrorResponse(
          "All upstream providers are currently unavailable",
          "api_error",
          "service_unavailable",
        ),
        diagnostic: {
          provider: fallback.name,
          model: fallback.model,
          attempts: 2,
          ...fallbackStatus,
          fallbackReason,
        },
      };
    }

    if (isRedirectStatus(fallbackResponse.status)) {
      return {
        ok: false,
        status: 502,
        error: createErrorResponse(
          "Upstream provider returned a redirect response",
          "invalid_request_error",
          "bad_gateway",
        ),
        diagnostic: {
          provider: fallback.name,
          model: fallback.model,
          attempts: 2,
          ...fallbackStatus,
          fallbackReason,
        },
      };
    }

    return {
      ok: false,
      status: 502,
      error: createErrorResponse(
        "Upstream provider returned an unrecoverable error",
        "invalid_request_error",
        "bad_gateway",
      ),
      diagnostic: {
        provider: fallback.name,
        model: fallback.model,
        attempts: 2,
        ...fallbackStatus,
        fallbackReason,
      },
    };
  } finally {
    clearTimeout(deadlineTimer);
  }
}
