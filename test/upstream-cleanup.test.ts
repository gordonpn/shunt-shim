import { afterEach, describe, expect, it, vi } from "vitest";
import {
  forwardChatCompletion,
  readUpstreamResponseJson,
} from "../src/upstream.js";
import type { ValidatedChatCompletionRequest } from "../src/validation.js";
import { groqFixtures } from "./fixtures/factories.js";

const request: ValidatedChatCompletionRequest = {
  model: "fast" as const,
  messages: [{ role: "user" as const, content: "hello" }],
  stream: false,
  extensions: {},
};
const env = { GROQ_API_KEY: "test-groq", GEMINI_API_KEY: "test-gemini" };

function barrier() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function failure(status: number, cancel: () => void | Promise<void>) {
  return new Response(new ReadableStream({ cancel }), {
    status,
    headers: { "Retry-After": "17" },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Failed upstream response cleanup", () => {
  it.each([413, 429, 503, 530])(
    "awaits primary %i cleanup before fallback",
    async (status) => {
      const started = barrier();
      const finished = barrier();
      const cancel = vi.fn(() => {
        started.resolve();
        return finished.promise;
      });
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(failure(status, cancel))
        .mockResolvedValueOnce(
          new Response(JSON.stringify(groqFixtures.textCompletion)),
        );
      const operation = forwardChatCompletion(request, env);
      await started.promise;
      expect(fetch).toHaveBeenCalledTimes(1);
      finished.resolve();
      expect((await operation).ok).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it.each([400, 401, 403, 500])(
    "cancels terminal primary %i without fallback",
    async (status) => {
      const cancel = vi.fn();
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(failure(status, cancel));
      const result = await forwardChatCompletion(request, env);
      expect(result).toMatchObject({ ok: false, status: 502 });
      expect(cancel).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([429, 503, 400, 500])(
    "awaits fallback %i cleanup before returning",
    async (status) => {
      const started = barrier();
      const finished = barrier();
      const cancel = vi.fn(() => {
        started.resolve();
        return finished.promise;
      });
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(failure(429, () => {}))
        .mockResolvedValueOnce(failure(status, cancel));
      let settled = false;
      const operation = forwardChatCompletion(request, env).then((result) => {
        settled = true;
        return result;
      });
      await started.promise;
      expect(settled).toBe(false);
      finished.resolve();
      const result = await operation;
      expect(result).toMatchObject({
        ok: false,
        status: status === 429 || status === 503 ? status : 502,
      });
      if (!result.ok && status === 429) {
        expect(result.headers?.["Retry-After"]).toBe("17");
      }
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it("preserves the upstream error when both cancellation hooks reject", async () => {
    const cancel = vi.fn().mockRejectedValue(new Error("cleanup failed"));
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(failure(429, cancel))
      .mockResolvedValueOnce(failure(503, cancel));
    expect(await forwardChatCompletion(request, env)).toMatchObject({
      ok: false,
      status: 503,
    });
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it("accepts an error response without a body", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 400 }),
    );
    expect(await forwardChatCompletion(request, env)).toMatchObject({
      ok: false,
      status: 502,
    });
  });

  it.each(["primary", "fallback"])(
    "bounds hung %s cleanup by the total deadline",
    async (stage) => {
      vi.useFakeTimers();
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      const fetch = vi.spyOn(globalThis, "fetch");
      if (stage === "fallback")
        fetch.mockResolvedValueOnce(failure(429, () => {}));
      fetch.mockResolvedValueOnce(failure(503, cancel));
      const operation = forwardChatCompletion(request, env, {
        totalDeadlineMs: 50,
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(await operation).toMatchObject({
        ok: false,
        status: 504,
        diagnostic: { upstreamStatus: 503 },
      });
      expect(cancel).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledTimes(stage === "primary" ? 1 : 2);
    },
  );

  it.each(["primary", "fallback"])(
    "stops waiting on %s cleanup after client disconnect",
    async (stage) => {
      const started = barrier();
      const controller = new AbortController();
      const cancel = vi.fn(() => {
        started.resolve();
        return new Promise<void>(() => {});
      });
      const fetch = vi.spyOn(globalThis, "fetch");
      if (stage === "fallback")
        fetch.mockResolvedValueOnce(failure(429, () => {}));
      fetch.mockResolvedValueOnce(failure(503, cancel));
      const operation = forwardChatCompletion(request, env, {
        signal: controller.signal,
      });
      await started.promise;
      controller.abort();
      expect(await operation).toMatchObject({
        ok: false,
        status: 504,
        diagnostic: { upstreamStatus: 503 },
      });
      expect(fetch).toHaveBeenCalledTimes(stage === "primary" ? 1 : 2);
    },
  );
});

const MAX_UPSTREAM_RESPONSE_BYTES = 10 * 1024 * 1024;
const oversizedBody = new Uint8Array(MAX_UPSTREAM_RESPONSE_BYTES + 1);

function oversizedSuccess(
  headers?: Record<string, string>,
  cancelBody?: () => void | Promise<void>,
): {
  response: Response;
  cancel: ReturnType<typeof vi.fn>;
} {
  const cancel = vi.fn(cancelBody);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(oversizedBody);
      controller.enqueue(new Uint8Array([0x7b]));
    },
    cancel,
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        ...headers,
      },
    }),
    cancel,
  };
}

describe("Upstream response bounds and redirect refusal", () => {
  const openSignal = new AbortController().signal;

  it("parses JSON whose raw body is exactly the supplied ceiling", async () => {
    const payload = JSON.stringify(groqFixtures.textCompletion);
    const bytes = new TextEncoder().encode(payload);
    const parsed = await readUpstreamResponseJson(
      new Response(bytes),
      bytes.byteLength,
      openSignal,
    );
    expect(parsed).toMatchObject({ id: groqFixtures.textCompletion.id });
  });

  it("rejects a null upstream body as invalid JSON", async () => {
    await expect(
      readUpstreamResponseJson(new Response(null), 1, openSignal),
    ).rejects.toThrow(SyntaxError);
  });

  it("cancels the remainder once a chunked body exceeds the supplied ceiling", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
        controller.enqueue(new TextEncoder().encode("}"));
      },
      cancel,
    });
    await expect(
      readUpstreamResponseJson(new Response(stream), 1, openSignal),
    ).rejects.toThrow("Upstream provider response exceeded the maximum size");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("stops waiting when oversized-body cancellation never settles", async () => {
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new Uint8Array([1, 2]));
      },
      cancel: () => new Promise<void>(() => {}),
    });
    const operation = readUpstreamResponseJson(
      new Response(stream),
      1,
      controller.signal,
    );
    controller.abort();
    const outcome = await Promise.race([
      operation.then(
        () => "resolved",
        (error: unknown) => error,
      ),
      new Promise<string>((resolve) => {
        setTimeout(() => resolve("still-pending"), 100);
      }),
    ]);
    expect(outcome).toBeInstanceOf(Error);
    if (!(outcome instanceof Error)) {
      throw new Error("expected oversized-body failure");
    }
    expect(outcome.message).toBe(
      "Upstream provider response exceeded the maximum size",
    );
  });

  it("keeps the oversized-body error when cancellation rejects", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new Uint8Array([1, 2]));
      },
      cancel: () => Promise.reject(new Error("cleanup failed")),
    });
    await expect(
      readUpstreamResponseJson(new Response(stream), 1, openSignal),
    ).rejects.toThrow("Upstream provider response exceeded the maximum size");
  });

  it("returns HTTP 502 for an oversized primary body without failover", async () => {
    const primary = oversizedSuccess({
      "x-ratelimit-remaining-requests": "9",
    });
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(primary.response);
    const result = await forwardChatCompletion(request, env);
    expect(result).toMatchObject({
      ok: false,
      status: 502,
      error: {
        error: {
          message: "Upstream provider response exceeded the maximum size",
          type: "invalid_request_error",
          code: "bad_gateway",
        },
      },
      diagnostic: {
        provider: "groq",
        model: "qwen/qwen3.8-27b",
        attempts: 1,
        upstreamStatus: 200,
        rateLimitRemainingRequests: 9,
      },
    });
    expect(result.diagnostic).not.toHaveProperty("fallbackReason");
    expect(fetch).toHaveBeenCalledOnce();
    expect(primary.cancel).toHaveBeenCalledOnce();
  });

  it("returns HTTP 502 when fallback succeeds with an oversized body", async () => {
    const fallback = oversizedSuccess({
      "x-ratelimit-remaining-tokens": "15",
    });
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("limited", { status: 429 }))
      .mockResolvedValueOnce(fallback.response);
    const result = await forwardChatCompletion(request, env);
    expect(result).toMatchObject({
      ok: false,
      status: 502,
      error: {
        error: {
          message: "Upstream provider response exceeded the maximum size",
          type: "invalid_request_error",
          code: "bad_gateway",
        },
      },
      diagnostic: {
        provider: "gemini",
        model: "gemini-2.5-flash-lite",
        attempts: 2,
        upstreamStatus: 200,
        fallbackReason: "rate_limit_exceeded",
        rateLimitRemainingTokens: 15,
      },
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fallback.cancel).toHaveBeenCalledOnce();
  });

  it("uses manual redirect handling on both provider fetches", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(groqFixtures.textCompletion), {
          status: 200,
        }),
      );
    const result = await forwardChatCompletion(request, env);
    expect(result.ok).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of fetch.mock.calls) {
      expect(init).toMatchObject({ redirect: "manual" });
    }
  });

  it("refuses and cancels a primary 3xx redirect and fails over without leaking location or credentials", async () => {
    const cancel = vi.fn();
    const redirectLocation = `https://evil.example/leak?key=${env.GROQ_API_KEY}`;
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(new ReadableStream({ cancel }), {
          status: 302,
          headers: { Location: redirectLocation },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(groqFixtures.textCompletion), {
          status: 200,
        }),
      );
    const result = await forwardChatCompletion(request, env);
    expect(result).toMatchObject({
      ok: true,
      diagnostic: {
        provider: "gemini",
        model: "gemini-2.5-flash-lite",
        attempts: 2,
        fallbackReason: "upstream_redirect",
      },
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).not.toContain(env.GROQ_API_KEY);
    expect(JSON.stringify(result)).not.toContain(env.GEMINI_API_KEY);
    expect(JSON.stringify(result)).not.toContain(redirectLocation);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of fetch.mock.calls) {
      expect(init).toMatchObject({ redirect: "manual" });
    }
  });

  it("refuses a fallback 3xx redirect with HTTP 502 bad_gateway without leaking location or credentials", async () => {
    const cancel = vi.fn();
    const redirectLocation = `https://evil.example/fallback-leak?key=${env.GEMINI_API_KEY}`;
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(
        new Response(new ReadableStream({ cancel }), {
          status: 307,
          headers: { Location: redirectLocation },
        }),
      );
    const result = await forwardChatCompletion(request, env);
    expect(result).toMatchObject({
      ok: false,
      status: 502,
      error: {
        error: {
          message: "Upstream provider returned a redirect response",
          type: "invalid_request_error",
          code: "bad_gateway",
        },
      },
      diagnostic: {
        provider: "gemini",
        model: "gemini-2.5-flash-lite",
        attempts: 2,
        upstreamStatus: 307,
        fallbackReason: "rate_limit_exceeded",
      },
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).not.toContain(env.GROQ_API_KEY);
    expect(JSON.stringify(result)).not.toContain(env.GEMINI_API_KEY);
    expect(JSON.stringify(result)).not.toContain(redirectLocation);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of fetch.mock.calls) {
      expect(init).toMatchObject({ redirect: "manual" });
    }
  });

  it("returns HTTP 502 when oversized-body cancellation rejects", async () => {
    const primary = oversizedSuccess(undefined, () =>
      Promise.reject(new Error("cleanup failed")),
    );
    vi.spyOn(globalThis, "fetch").mockResolvedValue(primary.response);
    const result = await forwardChatCompletion(request, env);
    expect(result).toMatchObject({
      ok: false,
      status: 502,
      error: {
        error: {
          message: "Upstream provider response exceeded the maximum size",
          type: "invalid_request_error",
          code: "bad_gateway",
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain("cleanup failed");
  });

  it.each(["primary", "fallback"])(
    "bounds hung oversized %s cancellation by the total deadline",
    async (stage) => {
      vi.useFakeTimers();
      const body = oversizedSuccess(
        undefined,
        () => new Promise<void>(() => {}),
      );
      const fetch = vi.spyOn(globalThis, "fetch");
      if (stage === "fallback") {
        fetch.mockResolvedValueOnce(failure(429, () => {}));
      }
      fetch.mockResolvedValueOnce(body.response);
      const operation = forwardChatCompletion(request, env, {
        totalDeadlineMs: 20,
      });
      await vi.advanceTimersByTimeAsync(20);
      expect(await operation).toMatchObject({
        ok: false,
        status: 504,
        diagnostic: { upstreamStatus: 200 },
      });
      expect(body.cancel).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledTimes(stage === "primary" ? 1 : 2);
    },
  );

  it.each(["primary", "fallback"])(
    "stops waiting on hung oversized %s cancellation after client disconnect",
    async (stage) => {
      const started = barrier();
      const controller = new AbortController();
      const body = oversizedSuccess(undefined, () => {
        started.resolve();
        return new Promise<void>(() => {});
      });
      const fetch = vi.spyOn(globalThis, "fetch");
      if (stage === "fallback") {
        fetch.mockResolvedValueOnce(failure(429, () => {}));
      }
      fetch.mockResolvedValueOnce(body.response);
      const operation = forwardChatCompletion(request, env, {
        signal: controller.signal,
      });
      await started.promise;
      controller.abort();
      expect(await operation).toMatchObject({
        ok: false,
        status: 504,
        diagnostic: { upstreamStatus: 200 },
      });
      expect(fetch).toHaveBeenCalledTimes(stage === "primary" ? 1 : 2);
    },
  );
});
