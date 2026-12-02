import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DiagnosticRecord,
  emitDiagnostic,
  getCapturedDiagnostics,
  MAX_CAPTURED_RECORDS,
  resetDiagnosticSink,
  setDiagnosticCapture,
  setDiagnosticSink,
} from "../src/diagnostics.js";
import { app, forwardChatCompletion, type GatewayEnv } from "../src/index.js";
import { geminiFixtures, groqFixtures } from "./fixtures/factories.js";

function requireDefined<T>(
  val: T | undefined | null,
  message = "Expected value to be defined",
): T {
  if (val === undefined || val === null) {
    throw new Error(message);
  }
  return val;
}

const SECRET_GATEWAY_TOKEN = "gw-token-secret-marker-99999";
const SECRET_GROQ_KEY = "groq-key-secret-marker-88888";
const SECRET_GEMINI_KEY = "gemini-key-secret-marker-77777";
const SECRET_PROMPT_CONTENT = "CONFIDENTIAL_USER_PROMPT_PAYLOAD_12345";
const SECRET_COMPLETION_OUTPUT = "PROPRIETARY_MODEL_OUTPUT_ABC_67890";
const SECRET_TOOL_ARGUMENT = "CONFIDENTIAL_TOOL_ARGUMENT_XYZ_54321";
const SECRET_TOOL_RESULT = "CLASSIFIED_TOOL_RESULT_METRIC_09876";
const SECRET_ERROR_LEAK = "INTERNAL_UPSTREAM_STACK_TRACE_LEAK_44444";

const mockEnv: GatewayEnv = {
  GATEWAY_TOKENS: SECRET_GATEWAY_TOKEN,
  GROQ_API_KEY: SECRET_GROQ_KEY,
  GEMINI_API_KEY: SECRET_GEMINI_KEY,
};

function isGroqRequest(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === "api.groq.com";
  } catch {
    return false;
  }
}

describe("Private Diagnostics Specification (Task #37 / Story #36)", () => {
  let capturedLogs: string[];
  let capturedRecords: DiagnosticRecord[];

  beforeEach(() => {
    vi.restoreAllMocks();
    capturedLogs = [];
    capturedRecords = [];
    setDiagnosticSink((jsonString, record) => {
      capturedLogs.push(jsonString);
      capturedRecords.push(record);
    });
  });

  afterEach(() => {
    resetDiagnosticSink();
    vi.restoreAllMocks();
  });

  const postChat = async (
    payload: unknown = {
      model: "fast",
      messages: [{ role: "user", content: SECRET_PROMPT_CONTENT }],
    },
    env: GatewayEnv = mockEnv,
    authHeader = `Bearer ${SECRET_GATEWAY_TOKEN}`,
    extraHeaders?: Record<string, string>,
  ) => {
    return await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: authHeader,
          "Content-Type": "application/json",
          ...extraHeaders,
        },
        body: typeof payload === "string" ? payload : JSON.stringify(payload),
      },
      env,
    );
  };

  const captureFetch = (
    impl: (url: string, init?: RequestInit) => Promise<Response> | Response,
  ) => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof Request
              ? input.url
              : input.toString();
        return impl(url, init);
      },
    );
  };

  describe("Final upstream HTTP status (#72)", () => {
    it.each([200, 400, 401, 403, 500])(
      "captures primary HTTP %i",
      async (status) => {
        captureFetch(() =>
          status === 200
            ? Response.json(groqFixtures.textCompletion)
            : new Response(SECRET_ERROR_LEAK, { status }),
        );
        await postChat();
        expect(capturedRecords[0]?.upstreamStatus).toBe(status);
        expect(JSON.parse(capturedLogs[0] ?? "{}").upstreamStatus).toBe(status);
        expect(capturedLogs.join("")).not.toContain(SECRET_ERROR_LEAK);
      },
    );

    it.each([200, 429, 503, 400, 500])(
      "captures final fallback HTTP %i",
      async (status) => {
        captureFetch((url) =>
          isGroqRequest(url)
            ? new Response(null, { status: 429 })
            : status === 200
              ? Response.json(geminiFixtures.textCompletion)
              : new Response(null, { status }),
        );
        await postChat();
        expect(capturedRecords[0]?.upstreamStatus).toBe(status);
      },
    );

    it("omits HTTP status when the final attempt has no response", async () => {
      captureFetch((url) => {
        if (isGroqRequest(url)) return new Response(null, { status: 429 });
        throw new Error("network error");
      });
      await postChat();
      expect(capturedRecords[0]).not.toHaveProperty("upstreamStatus");
    });

    it("omits HTTP status before dispatch", async () => {
      captureFetch(() => {
        throw new Error("No dispatch expected");
      });
      await postChat({}, mockEnv, "Bearer invalid");
      await postChat({});
      await app.request("/missing");
      await postChat("x", mockEnv, `Bearer ${SECRET_GATEWAY_TOKEN}`, {
        "content-length": "10485761",
      });
      expect(capturedRecords).toHaveLength(4);
      for (const record of capturedRecords)
        expect(record).not.toHaveProperty("upstreamStatus");
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe("Metadata Allowlist and Normal Diagnostic Emission", () => {
    it("emits structured metadata on primary success without fabricating fallback", async () => {
      captureFetch(async (url) => {
        if (isGroqRequest(url)) {
          return Response.json({
            ...groqFixtures.textCompletion,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: SECRET_COMPLETION_OUTPUT,
                },
                finish_reason: "stop",
              },
            ],
          });
        }
        throw new Error("Fallback should not be called on primary success");
      });

      const res = await postChat();
      expect(res.status).toBe(200);

      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(typeof record.requestId).toBe("string");
      expect(record.requestId.length).toBeGreaterThan(0);
      expect(record.status).toBe(200);
      expect(record.provider).toBe("groq");
      expect(record.model).toBe("qwen/qwen3.8-27b");
      expect(record.attempts).toBe(1);
      expect(record.fallbackReason).toBeUndefined();
      expect(record.latencyMs).toBeGreaterThanOrEqual(0);

      expect(res.headers.get("x-request-id")).toBe(record.requestId);
    });

    it("emits fallback reason on primary HTTP 429 and records Gemini on fallback success", async () => {
      captureFetch(async (url) => {
        if (isGroqRequest(url)) {
          return new Response(
            JSON.stringify({
              error: {
                message: `Groq rate limit exceeded with ${SECRET_ERROR_LEAK}`,
                type: "invalid_request_error",
                code: "rate_limit_exceeded",
              },
            }),
            {
              status: 429,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        return Response.json(geminiFixtures.textCompletion);
      });

      const res = await postChat();
      expect(res.status).toBe(200);

      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.status).toBe(200);
      expect(record.provider).toBe("gemini");
      expect(record.model).toBe("gemini-2.5-flash-lite");
      expect(record.attempts).toBe(2);
      expect(record.fallbackReason).toBe("rate_limit_exceeded");
      expect(record.latencyMs).toBeGreaterThanOrEqual(0);
    });

    it("emits fallback reason on primary HTTP 503 and records Gemini on fallback success", async () => {
      captureFetch(async (url) => {
        if (isGroqRequest(url)) {
          return new Response(
            JSON.stringify({
              error: {
                message: `Groq service unavailable: ${SECRET_ERROR_LEAK}`,
                type: "api_error",
                code: "service_unavailable",
              },
            }),
            {
              status: 503,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        return Response.json(geminiFixtures.textCompletion);
      });

      const res = await postChat();
      expect(res.status).toBe(200);

      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.status).toBe(200);
      expect(record.provider).toBe("gemini");
      expect(record.model).toBe("gemini-2.5-flash-lite");
      expect(record.attempts).toBe(2);
      expect(record.fallbackReason).toBe("service_unavailable");
    });

    it("emits fallback reason on primary HTTP 413 and records Gemini on fallback success", async () => {
      captureFetch(async (url) => {
        if (isGroqRequest(url)) {
          return new Response(`Request too large ${SECRET_ERROR_LEAK}`, {
            status: 413,
            headers: { "Content-Type": "text/plain" },
          });
        }
        return Response.json(geminiFixtures.textCompletion);
      });

      const res = await postChat();
      expect(res.status).toBe(200);

      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.status).toBe(200);
      expect(record.provider).toBe("gemini");
      expect(record.model).toBe("gemini-2.5-flash-lite");
      expect(record.attempts).toBe(2);
      expect(record.fallbackReason).toBe("payload_too_large");
    });

    it("emits fallback reason on primary HTTP 530 and records Gemini on fallback success", async () => {
      captureFetch(async (url) => {
        if (isGroqRequest(url)) {
          return new Response(`error code: 1016 ${SECRET_ERROR_LEAK}`, {
            status: 530,
            headers: { "Content-Type": "text/plain" },
          });
        }
        return Response.json(geminiFixtures.textCompletion);
      });

      const res = await postChat();
      expect(res.status).toBe(200);

      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.status).toBe(200);
      expect(record.provider).toBe("gemini");
      expect(record.model).toBe("gemini-2.5-flash-lite");
      expect(record.attempts).toBe(2);
      expect(record.fallbackReason).toBe("origin_dns_error");
    });

    it("emits fallback reason on primary connect timeout", async () => {
      captureFetch(async (url) => {
        if (isGroqRequest(url)) {
          const error = new Error("Connection timeout");
          error.name = "TimeoutError";
          throw error;
        }
        return Response.json(geminiFixtures.textCompletion);
      });

      const res = await postChat();
      expect(res.status).toBe(200);

      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.status).toBe(200);
      expect(record.provider).toBe("gemini");
      expect(record.model).toBe("gemini-2.5-flash-lite");
      expect(record.attempts).toBe(2);
      expect(record.fallbackReason).toBe("connection_timeout");
    });

    it("emits fallback reason on primary network failure", async () => {
      captureFetch(async (url) => {
        if (isGroqRequest(url)) {
          throw new TypeError(
            `fetch failed: network socket reset ${SECRET_ERROR_LEAK}`,
          );
        }
        return Response.json(geminiFixtures.textCompletion);
      });

      const res = await postChat();
      expect(res.status).toBe(200);

      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.status).toBe(200);
      expect(record.provider).toBe("gemini");
      expect(record.model).toBe("gemini-2.5-flash-lite");
      expect(record.attempts).toBe(2);
      expect(record.fallbackReason).toBe("network_error");
    });

    it("emits metadata when both providers fail with HTTP 429", async () => {
      captureFetch(async (url) => {
        if (isGroqRequest(url)) {
          return new Response("Groq rate limited", { status: 429 });
        }
        return new Response("Gemini rate limited", { status: 429 });
      });

      const res = await postChat();
      expect(res.status).toBe(429);

      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.status).toBe(429);
      expect(record.provider).toBe("gemini");
      expect(record.model).toBe("gemini-2.5-flash-lite");
      expect(record.attempts).toBe(2);
      expect(record.fallbackReason).toBe("rate_limit_exceeded");
    });

    it.each([false, true])(
      "preserves primary quota provenance on a fallback connection failure (headers present: %s)",
      async (hasHeaders) => {
        captureFetch(async (url) => {
          if (isGroqRequest(url)) {
            return new Response(null, {
              status: 429,
              headers: hasHeaders
                ? {
                    "x-ratelimit-remaining-requests": "0",
                    "x-ratelimit-remaining-tokens": "42",
                  }
                : {},
            });
          }
          throw new Error("Fallback connection failed");
        });

        const response = await postChat();

        expect(response.status).toBe(504);
        const record = requireDefined(capturedRecords[0]);
        expect(record).toMatchObject({ provider: "gemini", attempts: 2 });
        expect(record).not.toHaveProperty("upstreamStatus");
        if (hasHeaders) {
          expect(record).toMatchObject({
            rateLimitProvider: "groq",
            rateLimitRemainingRequests: 0,
            rateLimitRemainingTokens: 42,
          });
        } else {
          expect(record).not.toHaveProperty("rateLimitProvider");
          expect(record).not.toHaveProperty("rateLimitRemainingRequests");
          expect(record).not.toHaveProperty("rateLimitRemainingTokens");
        }
      },
    );

    it("emits metadata when total deadline expires during primary", async () => {
      captureFetch(async (_url, init) => {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("Total request deadline exceeded");
            error.name = "TimeoutError";
            reject(error);
          });
        });
      });

      const result = await forwardChatCompletion(
        {
          model: "fast",
          messages: [{ role: "user", content: "hello" }],
          stream: false,
          extensions: {},
        },
        mockEnv,
        { totalDeadlineMs: 15 },
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(504);
        expect(result.diagnostic.provider).toBe("groq");
        expect(result.diagnostic.model).toBe("qwen/qwen3.8-27b");
        expect(result.diagnostic.attempts).toBe(1);
      }
    });

    it("emits metadata when total deadline expires during fallback", async () => {
      captureFetch(async (url, init) => {
        if (isGroqRequest(url)) {
          return new Response("Groq rate limited", { status: 429 });
        }
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            setTimeout(() => {
              const error = new Error("Total deadline exceeded");
              error.name = "TimeoutError";
              reject(error);
            }, 10);
          });
        });
      });

      const result = await forwardChatCompletion(
        {
          model: "fast",
          messages: [{ role: "user", content: "hello" }],
          stream: false,
          extensions: {},
        },
        mockEnv,
        { connectTimeoutMs: 1000, totalDeadlineMs: 50 },
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(504);
        expect(result.diagnostic.provider).toBe("gemini");
        expect(result.diagnostic.model).toBe("gemini-2.5-flash-lite");
        expect(result.diagnostic.attempts).toBe(2);
        expect(result.diagnostic.fallbackReason).toBe("rate_limit_exceeded");
      }
    });

    it("emits metadata when client disconnects prior to dispatch", async () => {
      const controller = new AbortController();
      controller.abort();
      const init: RequestInit = {
        method: "POST",
        headers: {
          Authorization: `Bearer ${SECRET_GATEWAY_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "fast",
          messages: [{ role: "user", content: "hello" }],
        }),
        signal: controller.signal,
      };
      const req = new Request("http://localhost/v1/chat/completions", init);
      const res = await app.request(req, undefined, mockEnv);

      expect(res.status).toBe(504);
      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.status).toBe(504);
      expect(record.attempts).toBe(0);
    });
  });

  describe("Pre-dispatch Rejections (No Fabricated Provider/Model)", () => {
    it("does not fabricate provider or model on HTTP 401 unauthorized", async () => {
      const res = await postChat(
        { model: "fast", messages: [{ role: "user", content: "hello" }] },
        mockEnv,
        "Bearer wrong-token",
      );

      expect(res.status).toBe(401);
      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.status).toBe(401);
      expect(record.provider).toBeUndefined();
      expect(record.model).toBeUndefined();
      expect(record.fallbackReason).toBeUndefined();
      expect(record.attempts).toBeUndefined();
    });

    it("does not fabricate provider or model on HTTP 400 invalid JSON", async () => {
      const res = await postChat("{ bad json", mockEnv);

      expect(res.status).toBe(400);
      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.status).toBe(400);
      expect(record.provider).toBeUndefined();
      expect(record.model).toBeUndefined();
    });

    it("does not fabricate provider or model on HTTP 400 unsupported stream: true", async () => {
      const res = await postChat({
        model: "fast",
        messages: [{ role: "user", content: "hello" }],
        stream: true,
      });

      expect(res.status).toBe(400);
      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.status).toBe(400);
      expect(record.provider).toBeUndefined();
      expect(record.model).toBeUndefined();
    });

    it("does not fabricate provider or model on HTTP 400 empty messages", async () => {
      const res = await postChat({
        model: "fast",
        messages: [],
      });

      expect(res.status).toBe(400);
      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.status).toBe(400);
      expect(record.provider).toBeUndefined();
      expect(record.model).toBeUndefined();
    });

    it("does not fabricate provider or model on HTTP 404 unknown model", async () => {
      const res = await postChat({
        model: "gpt-4o",
        messages: [{ role: "user", content: "hello" }],
      });

      expect(res.status).toBe(404);
      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.status).toBe(404);
      expect(record.provider).toBeUndefined();
      expect(record.model).toBeUndefined();
    });

    it("does not fabricate provider or model on HTTP 404 route not found", async () => {
      const res = await app.request(
        "/v1/unknown-route",
        { method: "GET" },
        mockEnv,
      );

      expect(res.status).toBe(404);
      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.status).toBe(404);
      expect(record.provider).toBeUndefined();
      expect(record.model).toBeUndefined();
    });

    it("does not fabricate provider or model on HTTP 405 method not allowed", async () => {
      const res = await app.request(
        "/v1/models",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${SECRET_GATEWAY_TOKEN}` },
        },
        mockEnv,
      );

      expect(res.status).toBe(405);
      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.status).toBe(405);
      expect(record.provider).toBeUndefined();
      expect(record.model).toBeUndefined();
    });

    it("does not fabricate provider or model on HTTP 500 environment validation failure", async () => {
      const invalidEnv: GatewayEnv = {
        GATEWAY_TOKENS: SECRET_GATEWAY_TOKEN,
        // missing GROQ_API_KEY and GEMINI_API_KEY
      };
      const res = await postChat(
        { model: "fast", messages: [{ role: "user", content: "hello" }] },
        invalidEnv,
      );

      expect(res.status).toBe(500);
      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.status).toBe(500);
      expect(record.provider).toBeUndefined();
      expect(record.model).toBeUndefined();
    });
  });

  describe("Absolute Privacy and Credential Exclusion", () => {
    it("strictly excludes prompts, completions, credentials, tool arguments, and raw errors from all logs", async () => {
      captureFetch(async (url) => {
        if (isGroqRequest(url)) {
          return new Response(
            JSON.stringify({
              error: {
                message: `Groq internal failure with prompt: ${SECRET_PROMPT_CONTENT} and token ${SECRET_GROQ_KEY}`,
                type: "api_error",
                code: "service_unavailable",
              },
            }),
            { status: 503, headers: { "Content-Type": "application/json" } },
          );
        }
        return Response.json({
          ...geminiFixtures.toolCall,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: SECRET_COMPLETION_OUTPUT,
                tool_calls: [
                  {
                    id: "call_123",
                    type: "function",
                    function: {
                      name: "test_tool",
                      arguments: JSON.stringify({ arg: SECRET_TOOL_ARGUMENT }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        });
      });

      const res = await postChat({
        model: "fast",
        messages: [
          { role: "system", content: "system instruction" },
          { role: "user", content: SECRET_PROMPT_CONTENT },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_prev",
                type: "function",
                function: {
                  name: "test_tool",
                  arguments: JSON.stringify({ arg: SECRET_TOOL_ARGUMENT }),
                },
              },
            ],
          },
          {
            role: "tool",
            tool_call_id: "call_prev",
            content: SECRET_TOOL_RESULT,
          },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "test_tool",
              parameters: { type: "object" },
            },
          },
        ],
      });

      expect(res.status).toBe(200);

      const allLogsCombined = capturedLogs.join("\n");

      // Verify that every single private marker is completely absent
      expect(allLogsCombined).not.toContain(SECRET_PROMPT_CONTENT);
      expect(allLogsCombined).not.toContain(SECRET_COMPLETION_OUTPUT);
      expect(allLogsCombined).not.toContain(SECRET_GATEWAY_TOKEN);
      expect(allLogsCombined).not.toContain(SECRET_GROQ_KEY);
      expect(allLogsCombined).not.toContain(SECRET_GEMINI_KEY);
      expect(allLogsCombined).not.toContain(SECRET_TOOL_ARGUMENT);
      expect(allLogsCombined).not.toContain(SECRET_TOOL_RESULT);
      expect(allLogsCombined).not.toContain("Authorization");
      expect(allLogsCombined).not.toContain("Bearer ");
      expect(allLogsCombined).not.toContain("x-api-key");
      expect(allLogsCombined).not.toContain("test_tool");
      expect(allLogsCombined).not.toContain("call_123");

      // Verify each captured log line is valid JSON with ONLY allowlisted keys
      const allowedKeys = new Set([
        "timestamp",
        "requestId",
        "status",
        "upstreamStatus",
        "timestamp",
        "requestId",
        "client",
        "status",
        "upstreamStatus",
        "latencyMs",
        "provider",
        "model",
        "fallbackReason",
        "attempts",
        "promptTokens",
        "completionTokens",
        "totalTokens",
        "rateLimitRemainingRequests",
        "rateLimitRemainingTokens",
      ]);

      for (const logLine of capturedLogs) {
        const parsed = JSON.parse(logLine) as Record<string, unknown>;
        for (const key of Object.keys(parsed)) {
          expect(allowedKeys.has(key)).toBe(true);
        }
      }
    });

    it("excludes secrets, prompts, and raw upstream errors across terminal fallback failure and malformed 200 bodies", async () => {
      captureFetch(async (url) => {
        if (isGroqRequest(url)) {
          return new Response(
            `Groq failure ${SECRET_PROMPT_CONTENT} ${SECRET_GROQ_KEY} ${SECRET_ERROR_LEAK}`,
            { status: 503 },
          );
        }
        return new Response(
          `not-json ${SECRET_COMPLETION_OUTPUT} ${SECRET_GEMINI_KEY} ${SECRET_TOOL_ARGUMENT}`,
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });

      const res = await postChat({
        model: "fast",
        messages: [{ role: "user", content: SECRET_PROMPT_CONTENT }],
      });

      expect(res.status).toBe(502);
      const responseText = await res.text();
      expect(capturedRecords).toHaveLength(1);
      expect(capturedRecords[0]).toMatchObject({
        status: 502,
        upstreamStatus: 200,
        provider: "gemini",
        attempts: 2,
        fallbackReason: "service_unavailable",
      });

      const combinedOutput = `${capturedLogs.join("\n")}\n${responseText}`;
      for (const secret of [
        SECRET_PROMPT_CONTENT,
        SECRET_COMPLETION_OUTPUT,
        SECRET_GATEWAY_TOKEN,
        SECRET_GROQ_KEY,
        SECRET_GEMINI_KEY,
        SECRET_TOOL_ARGUMENT,
        SECRET_ERROR_LEAK,
      ]) {
        expect(combinedOutput).not.toContain(secret);
      }

      const allowedKeys = new Set([
        "timestamp",
        "requestId",
        "client",
        "status",
        "upstreamStatus",
        "latencyMs",
        "provider",
        "model",
        "fallbackReason",
        "attempts",
        "promptTokens",
        "completionTokens",
        "totalTokens",
        "rateLimitRemainingRequests",
        "rateLimitRemainingTokens",
      ]);
      for (const key of Object.keys(
        JSON.parse(requireDefined(capturedLogs[0])) as Record<string, unknown>,
      )) {
        expect(allowedKeys.has(key)).toBe(true);
      }
    });

    it("uses console.log as default sink and does not retain records in memory unless opted in", async () => {
      resetDiagnosticSink();
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      captureFetch(async (url) => {
        if (isGroqRequest(url)) {
          return Response.json(groqFixtures.textCompletion);
        }
        return Response.json(geminiFixtures.textCompletion);
      });

      const res = await postChat();
      expect(res.status).toBe(200);

      expect(consoleSpy).toHaveBeenCalled();
      const lastCallArg = consoleSpy.mock.calls[0]?.[0];
      expect(typeof lastCallArg).toBe("string");
      const parsed = JSON.parse(lastCallArg as string) as Record<
        string,
        unknown
      >;
      expect(parsed.provider).toBe("groq");
      expect(parsed.status).toBe(200);

      // Verify records are NOT retained by default in memory
      expect(getCapturedDiagnostics().length).toBe(0);

      // Opt in to in-memory capture
      setDiagnosticCapture(true);
      await postChat();
      expect(getCapturedDiagnostics().length).toBe(1);

      // Disable in-memory capture and verify clearing
      setDiagnosticCapture(false);
      expect(getCapturedDiagnostics().length).toBe(0);
    });

    it("accepts valid client-provided x-request-id and echoes in response and diagnostics", async () => {
      captureFetch(async (url) => {
        if (isGroqRequest(url)) {
          return Response.json(groqFixtures.textCompletion);
        }
        return Response.json(geminiFixtures.textCompletion);
      });

      const customRequestId = "custom-trace-id-abc-123";
      const res = await postChat(
        { model: "fast", messages: [{ role: "user", content: "hello" }] },
        mockEnv,
        `Bearer ${SECRET_GATEWAY_TOKEN}`,
        { "x-request-id": customRequestId },
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("x-request-id")).toBe(customRequestId);
      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.requestId).toBe(customRequestId);
    });

    it("generates UUID when client-provided x-request-id contains invalid characters", async () => {
      captureFetch(async (url) => {
        if (isGroqRequest(url)) {
          return Response.json(groqFixtures.textCompletion);
        }
        return Response.json(geminiFixtures.textCompletion);
      });

      const invalidRequestId = "invalid request id with spaces and @@ symbols";
      const res = await postChat(
        { model: "fast", messages: [{ role: "user", content: "hello" }] },
        mockEnv,
        `Bearer ${SECRET_GATEWAY_TOKEN}`,
        { "x-request-id": invalidRequestId },
      );

      expect(res.status).toBe(200);
      const returnedId = res.headers.get("x-request-id");
      expect(returnedId).not.toBe(invalidRequestId);
      expect(returnedId?.length).toBe(36);
      expect(capturedRecords.length).toBe(1);
      const record = requireDefined(capturedRecords[0]);
      expect(record.requestId).toBe(returnedId);
    });

    it("returns 504 and zero attempts when forwardChatCompletion receives an already aborted signal", async () => {
      const abortController = new AbortController();
      abortController.abort();

      const result = await forwardChatCompletion(
        {
          model: "fast",
          messages: [{ role: "user", content: "hello" }],
          stream: false,
          extensions: {},
        },
        mockEnv,
        { signal: abortController.signal },
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(504);
        expect(result.diagnostic.attempts).toBe(0);
      }
    });

    it("bounds in-memory captured records to MAX_CAPTURED_RECORDS, discarding oldest", () => {
      resetDiagnosticSink();
      setDiagnosticCapture(true);

      for (let i = 0; i < MAX_CAPTURED_RECORDS + 5; i++) {
        emitDiagnostic({
          timestamp: new Date().toISOString(),
          requestId: `req-${i}`,
          status: 200,
          latencyMs: 1,
        });
      }

      const captured = getCapturedDiagnostics();
      expect(captured.length).toBe(MAX_CAPTURED_RECORDS);
      expect(captured[0]?.requestId).toBe("req-5");
      expect(captured[captured.length - 1]?.requestId).toBe(
        `req-${MAX_CAPTURED_RECORDS + 4}`,
      );
    });

    it("attributes client label from labeled or unlabeled GATEWAY_TOKENS without logging secrets", async () => {
      const labeledEnv: GatewayEnv = {
        ...mockEnv,
        GATEWAY_TOKENS: `repo-alpha:${SECRET_GATEWAY_TOKEN}, ${SECRET_GROQ_KEY}`,
      };
      captureFetch(async () => Response.json(groqFixtures.textCompletion));

      const labeledRes = await postChat(undefined, labeledEnv);
      expect(labeledRes.status).toBe(200);
      expect(capturedRecords[0]?.client).toBe("repo-alpha");

      const healthRes = await app.request("/health", undefined, labeledEnv);
      expect(healthRes.status).toBe(200);
      expect(capturedRecords[1]?.client).toBeUndefined();

      const unauthRes = await app.request("/v1/models", undefined, labeledEnv);
      expect(unauthRes.status).toBe(401);
      expect(capturedRecords[2]?.client).toBeUndefined();

      const defaultEnv: GatewayEnv = {
        ...mockEnv,
        GATEWAY_TOKENS: SECRET_GATEWAY_TOKEN,
      };
      const defaultRes = await postChat(undefined, defaultEnv);
      expect(defaultRes.status).toBe(200);
      expect(capturedRecords[3]?.client).toBe("default");
      expect(capturedLogs.join("\n")).not.toContain(SECRET_GATEWAY_TOKEN);
    });

    it("captures valid usage and rate-limit headroom on primary, fallback, and 429 responses while omitting invalid values", async () => {
      captureFetch(async (url) => {
        if (isGroqRequest(url)) {
          return new Response(
            JSON.stringify({
              ...groqFixtures.textCompletion,
              usage: {
                prompt_tokens: 120,
                completion_tokens: 30,
                total_tokens: 150,
              },
            }),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                "x-ratelimit-remaining-requests": "998",
                "x-ratelimit-remaining-tokens": "7850",
              },
            },
          );
        }
        throw new Error("Unexpected fallback");
      });

      const primaryRes = await postChat();
      expect(primaryRes.status).toBe(200);
      expect(capturedRecords[0]).toMatchObject({
        client: "default",
        promptTokens: 120,
        completionTokens: 30,
        totalTokens: 150,
        rateLimitRemainingRequests: 998,
        rateLimitRemainingTokens: 7850,
      });

      capturedRecords = [];
      captureFetch(async (url) => {
        if (isGroqRequest(url)) {
          return new Response(null, {
            status: 429,
            headers: { "x-ratelimit-remaining-requests": "0" },
          });
        }
        return new Response(
          JSON.stringify({
            ...geminiFixtures.textCompletion,
            usage: {
              prompt_tokens: 200,
              completion_tokens: -5,
              total_tokens: Number.NaN,
            },
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "x-ratelimit-remaining-requests": "bad",
              "x-ratelimit-remaining-tokens": "99999999999999999999",
            },
          },
        );
      });

      const fallbackRes = await postChat();
      expect(fallbackRes.status).toBe(200);
      expect(capturedRecords[0]).toMatchObject({
        provider: "gemini",
        attempts: 2,
        promptTokens: 200,
      });
      expect(capturedRecords[0]).not.toHaveProperty("completionTokens");
      expect(capturedRecords[0]).not.toHaveProperty("totalTokens");
      expect(capturedRecords[0]).not.toHaveProperty(
        "rateLimitRemainingRequests",
      );
      expect(capturedRecords[0]).not.toHaveProperty("rateLimitRemainingTokens");

      capturedRecords = [];
      captureFetch(async () => {
        return new Response(null, {
          status: 429,
          headers: { "x-ratelimit-remaining-requests": "0" },
        });
      });
      const exhaustedRes = await postChat();
      expect(exhaustedRes.status).toBe(429);
      expect(capturedRecords[0]?.rateLimitRemainingRequests).toBe(0);
      expect(capturedRecords[0]?.rateLimitRemainingTokens).toBeUndefined();

      capturedRecords = [];
      const { usage: _omitted, ...noUsageCompletion } =
        groqFixtures.textCompletion;
      captureFetch(async () => Response.json(noUsageCompletion));
      const noUsageRes = await postChat();
      expect(noUsageRes.status).toBe(200);
      expect(capturedRecords[0]).not.toHaveProperty("promptTokens");
      expect(capturedRecords[0]).not.toHaveProperty("completionTokens");
      expect(capturedRecords[0]).not.toHaveProperty("totalTokens");

      capturedRecords = [];
      captureFetch(async () =>
        Response.json({ ...noUsageCompletion, usage: {} }),
      );
      const emptyUsageRes = await postChat();
      expect(emptyUsageRes.status).toBe(200);
      expect(capturedRecords[0]).not.toHaveProperty("promptTokens");
    });

    it("preserves rate-limit metrics when response-body reading aborts on primary or fallback", async () => {
      const makeAbortedBody = (controller: AbortController) =>
        new ReadableStream<Uint8Array>({
          start(streamController) {
            queueMicrotask(() => {
              controller.abort();
              streamController.error(new DOMException("Aborted", "AbortError"));
            });
          },
        });

      const primaryController = new AbortController();
      captureFetch(async () => {
        return new Response(makeAbortedBody(primaryController), {
          status: 200,
          headers: {
            "x-ratelimit-remaining-requests": "7",
            "x-ratelimit-remaining-tokens": "420",
          },
        });
      });

      const request = {
        model: "fast" as const,
        messages: [{ role: "user" as const, content: SECRET_PROMPT_CONTENT }],
        stream: false as const,
        extensions: {},
      };

      const primaryAborted = await forwardChatCompletion(request, mockEnv, {
        signal: primaryController.signal,
      });
      expect(primaryAborted.ok).toBe(false);
      if (!primaryAborted.ok) {
        expect(primaryAborted.status).toBe(504);
      }
      expect(primaryAborted.diagnostic).toMatchObject({
        provider: "groq",
        attempts: 1,
        upstreamStatus: 200,
        rateLimitRemainingRequests: 7,
        rateLimitRemainingTokens: 420,
      });

      const fallbackController = new AbortController();
      captureFetch(async (url) => {
        if (isGroqRequest(url)) {
          return new Response(null, { status: 429 });
        }
        return new Response(makeAbortedBody(fallbackController), {
          status: 200,
          headers: {
            "x-ratelimit-remaining-requests": "3",
            "x-ratelimit-remaining-tokens": "150",
          },
        });
      });

      const fallbackAborted = await forwardChatCompletion(request, mockEnv, {
        signal: fallbackController.signal,
      });
      expect(fallbackAborted.ok).toBe(false);
      if (!fallbackAborted.ok) {
        expect(fallbackAborted.status).toBe(504);
      }
      expect(fallbackAborted.diagnostic).toMatchObject({
        provider: "gemini",
        attempts: 2,
        upstreamStatus: 200,
        fallbackReason: "rate_limit_exceeded",
        rateLimitRemainingRequests: 3,
        rateLimitRemainingTokens: 150,
      });
    });
  });
});
