import { describe, expect, it } from "vitest";
import {
  readAndValidateSearchRequest,
  validateSearchRequest,
  validateSearchRequestText,
} from "../src/search/request.js";

function searchBody(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return { query: "gateway docs", ...overrides };
}

describe("search request validation", () => {
  it("applies defaults and trims the query when limits are omitted", () => {
    const result = validateSearchRequest(
      searchBody({ query: "  gateway docs  " }),
    );

    expect(result).toEqual({
      ok: true,
      data: {
        query: "gateway docs",
        max_results: 10,
        search_depth: "basic",
      },
    });
  });

  it("accepts a query of exactly 500 characters and explicit bounds", () => {
    const result = validateSearchRequest(
      searchBody({
        query: "\u{10437}".repeat(500),
        max_results: 20,
        search_depth: "advanced",
        provider: "  exa  ",
        include_domains: ["https://Docs.Example.com/guide"],
        exclude_domains: ["spam.example"],
      }),
    );

    expect(result).toEqual({
      ok: true,
      data: {
        query: "\u{10437}".repeat(500),
        max_results: 20,
        search_depth: "advanced",
        provider: "exa",
        include_domains: ["docs.example.com"],
        exclude_domains: ["spam.example"],
      },
    });
  });

  it("accepts the minimum result count", () => {
    const result = validateSearchRequest(searchBody({ max_results: 1 }));
    expect(result).toMatchObject({ ok: true, data: { max_results: 1 } });
  });

  it.each([
    ["   ", "query"],
    ["", "query"],
    ["a".repeat(501), "query"],
    ["\u{10437}".repeat(501), "query"],
    [` ${"a".repeat(500)}`, "query"],
    [null, "query"],
    [undefined, "query"],
  ])("rejects query %# as invalid_parameter", (query, param) => {
    const result = validateSearchRequest(searchBody({ query }));
    expect(result).toMatchObject({
      ok: false,
      status: 400,
      error: { error: { code: "invalid_parameter", param } },
    });
  });

  it.each([0, -1, 21, 1.5, "10", null, true])(
    "rejects max_results %j",
    (maxResults) => {
      const result = validateSearchRequest(
        searchBody({ max_results: maxResults }),
      );
      expect(result).toMatchObject({
        ok: false,
        status: 400,
        error: {
          error: {
            code: "invalid_parameter",
            param: "max_results",
            message: "max_results must be an integer from 1 to 20.",
          },
        },
      });
    },
  );

  it("rejects an unknown search depth and names the allowed values", () => {
    const result = validateSearchRequest(searchBody({ search_depth: "deep" }));
    expect(result).toMatchObject({
      ok: false,
      status: 400,
      error: {
        error: {
          code: "invalid_parameter",
          param: "search_depth",
          message: "search_depth must be one of: basic, advanced.",
        },
      },
    });
  });

  it.each(["  ", null])("rejects an invalid provider %j", (provider) => {
    const result = validateSearchRequest(searchBody({ provider }));
    expect(result).toMatchObject({
      ok: false,
      status: 400,
      error: { error: { code: "invalid_parameter", param: "provider" } },
    });
  });

  it.each(["include_domains", "exclude_domains"])(
    "rejects an invalid domain in %s through the shared filter",
    (param) => {
      const result = validateSearchRequest(
        searchBody({ [param]: ["bad host"] }),
      );
      expect(result).toMatchObject({
        ok: false,
        status: 400,
        error: { error: { code: "invalid_parameter", param } },
      });
    },
  );

  it("rejects unknown fields", () => {
    const result = validateSearchRequest(searchBody({ freshness: "day" }));
    expect(result).toMatchObject({
      ok: false,
      status: 400,
      error: {
        error: { code: "unsupported_parameter", param: "freshness" },
      },
    });
  });

  it("rejects a JSON array", () => {
    const result = validateSearchRequest([]);
    expect(result).toMatchObject({
      ok: false,
      status: 400,
      error: { error: { code: "invalid_parameter", param: "body" } },
    });
  });

  it("returns invalid_json for a non-JSON body", () => {
    const result = validateSearchRequestText("not json");
    expect(result).toEqual({
      ok: false,
      status: 400,
      error: {
        error: {
          message: "Invalid JSON request body",
          type: "invalid_request_error",
          param: null,
          code: "invalid_json",
        },
      },
    });
  });

  it("does not mutate the caller object", () => {
    const body = Object.freeze(searchBody({ max_results: 2 }));
    expect(validateSearchRequest(body).ok).toBe(true);
  });

  it("reads a valid request under the search body ceiling", async () => {
    const req = new Request("https://example.com/v1/search", {
      method: "POST",
      body: JSON.stringify(searchBody()),
    });
    await expect(readAndValidateSearchRequest(req)).resolves.toMatchObject({
      ok: true,
      data: { query: "gateway docs", max_results: 10, search_depth: "basic" },
    });
  });

  it("accepts a valid body at the 1 MiB search ceiling", async () => {
    const json = JSON.stringify(searchBody());
    const req = new Request("https://example.com/v1/search", {
      method: "POST",
      body: json.padEnd(1_048_576),
    });

    await expect(readAndValidateSearchRequest(req)).resolves.toMatchObject({
      ok: true,
    });
  });

  it("rejects a malformed UTF-8 search body", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(searchBody()));
    bytes[bytes.indexOf("g".charCodeAt(0))] = 0xff;
    const req = new Request("https://example.com/v1/search", {
      method: "POST",
      body: bytes,
    });

    await expect(readAndValidateSearchRequest(req)).resolves.toMatchObject({
      ok: false,
      status: 400,
      error: { error: { code: "invalid_json" } },
    });
  });

  it("rejects a body above the 1 MiB search ceiling", async () => {
    const req = new Request("https://example.com/v1/search", {
      method: "POST",
      body: new Uint8Array(1_048_577),
    });
    const result = await readAndValidateSearchRequest(req);
    expect(result).toMatchObject({
      ok: false,
      status: 413,
      error: { error: { code: "payload_too_large" } },
    });
  });
});
