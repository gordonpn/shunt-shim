import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayEnv } from "../src/index.js";
import {
  forwardChatCompletion,
  sanitizeGeminiSchema,
} from "../src/upstream.js";
import { geminiFixtures } from "./fixtures/factories.js";

const mockEnv: GatewayEnv = {
  GATEWAY_TOKENS: "test-gateway-token",
  GROQ_API_KEY: "test-groq-key",
  GEMINI_API_KEY: "test-gemini-key",
};

function isGroqRequest(rawUrl: string): boolean {
  return new URL(rawUrl).hostname === "api.groq.com";
}

describe("Gemini Tool Schema Sanitization", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("strips unsupported JSON Schema keywords and formats without dropping property names or mutating input", () => {
    expect(sanitizeGeminiSchema("text")).toBe("text");
    expect(sanitizeGeminiSchema(null)).toBeNull();

    const conditionalThenKey = "then";
    const rawSchema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "urn:tool:search",
      $defs: { Filter: { type: "string" } },
      definitions: { Legacy: { type: "number" } },
      type: "object",
      additionalProperties: false,
      unevaluatedProperties: false,
      patternProperties: { "^x-": { type: "string" } },
      propertyNames: { pattern: "^[a-z]+$" },
      examples: [{ query: "status" }],
      if: { properties: { strict: { const: true } } },
      [conditionalThenKey]: { required: ["query"] },
      else: {},
      not: { required: ["forbidden"] },
      dependentRequired: { strict: ["query"] },
      dependentSchemas: { strict: { type: "object" } },
      properties: {
        default: {
          type: ["string", "null"],
          default: "fallback",
          const: "fixed",
          format: "uri",
        },
        created_at: {
          type: ["null", 123],
          format: "date-time",
        },
        kind: {
          type: "string",
          format: "enum",
          enum: ["open", "closed"],
        },
        count: {
          type: "integer",
          exclusiveMinimum: 0,
          exclusiveMaximum: 100,
          $ref: "#/$defs/Filter",
          format: 42,
        },
        tags: {
          type: "array",
          items: [
            {
              type: "string",
              additionalProperties: false,
            },
          ],
        },
      },
      required: ["default"],
    };

    const snapshot = structuredClone(rawSchema);
    const sanitized = sanitizeGeminiSchema(rawSchema);

    expect(rawSchema).toEqual(snapshot);
    expect(sanitized).toEqual({
      type: "object",
      properties: {
        default: {
          type: "string",
        },
        created_at: {
          type: "string",
          format: "date-time",
        },
        kind: {
          type: "string",
          format: "enum",
          enum: ["open", "closed"],
        },
        count: {
          type: "integer",
          format: 42,
        },
        tags: {
          type: "array",
          items: [
            {
              type: "string",
            },
          ],
        },
      },
      required: ["default"],
    });

    expect(
      sanitizeGeminiSchema({
        type: "object",
        properties: null,
      }),
    ).toEqual({
      type: "object",
      properties: null,
    });

    const protoInput = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":["string","null"],"default":"fallback"}},"required":["__proto__"]}',
    ) as unknown;
    const protoSanitized = sanitizeGeminiSchema(protoInput) as {
      properties: Record<string, unknown>;
    };
    expect(Object.hasOwn(protoSanitized.properties, "__proto__")).toBe(true);
    expect(JSON.stringify(protoSanitized)).toBe(
      '{"type":"object","properties":{"__proto__":{"type":"string"}},"required":["__proto__"]}',
    );
  });

  it("keeps Groq tool schemas intact and sanitizes Gemini payloads on fallback and primary paths", async () => {
    const rawParameters = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      additionalProperties: false,
      properties: {
        limit: {
          type: ["integer", "null"],
          default: 10,
          format: "int32",
        },
      },
    };

    const request = {
      model: "fast" as const,
      messages: [{ role: "user" as const, content: "Inspect open issues" }],
      stream: false as const,
      tools: [
        {
          type: "function" as const,
          function: {
            name: "list_issues",
            description: "List repository issues",
            parameters: rawParameters,
          },
        },
        {
          type: "function" as const,
          function: {
            name: "ping_status",
            description: "Parameterless health tool",
          },
        },
      ],
      extensions: {},
    };

    const recordedBodies: Array<{
      provider: string;
      tools: Array<{ function: { parameters?: Record<string, unknown> } }>;
    }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof Request
            ? input.url
            : input.toString();
      const body = JSON.parse(String(init?.body)) as {
        tools: Array<{ function: { parameters?: Record<string, unknown> } }>;
      };
      if (isGroqRequest(url)) {
        recordedBodies.push({ provider: "groq", tools: body.tools });
        return new Response(null, { status: 429 });
      }
      recordedBodies.push({ provider: "gemini", tools: body.tools });
      return Response.json(geminiFixtures.textCompletion);
    });

    const fallbackRes = await forwardChatCompletion(request, mockEnv);
    expect(fallbackRes.ok).toBe(true);
    expect(recordedBodies).toHaveLength(2);
    expect(recordedBodies[0]?.provider).toBe("groq");
    expect(recordedBodies[0]?.tools[0]?.function.parameters).toEqual(
      rawParameters,
    );
    expect(recordedBodies[1]?.provider).toBe("gemini");
    expect(recordedBodies[1]?.tools[0]?.function.parameters).toEqual({
      type: "object",
      properties: {
        limit: {
          type: "integer",
        },
      },
    });
    expect(recordedBodies[1]?.tools[1]?.function.parameters).toBeUndefined();

    recordedBodies.length = 0;
    const primaryRes = await forwardChatCompletion(request, {
      ...mockEnv,
      PRIMARY_PROVIDER: "gemini",
    });
    expect(primaryRes.ok).toBe(true);
    expect(recordedBodies).toHaveLength(1);
    expect(recordedBodies[0]?.provider).toBe("gemini");
    expect(recordedBodies[0]?.tools[0]?.function.parameters).toEqual({
      type: "object",
      properties: {
        limit: {
          type: "integer",
        },
      },
    });
    expect(recordedBodies[0]?.tools[1]?.function.parameters).toBeUndefined();
    expect(request.tools[0]?.function.parameters).toEqual(rawParameters);
  });
});
