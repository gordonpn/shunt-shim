import { describe, expect, it } from "vitest";
import { validateDomainFilter } from "../src/search/domain-filter.js";

describe("search domain filters", () => {
  it.each(["include_domains", "exclude_domains"] as const)(
    "normalizes %s without changing input order or its entries",
    (field) => {
      const input = Object.freeze([
        "https://GitHub.com/",
        "HTTP://docs.example.com/guide?ref=1#title",
        "api.example.net",
        "https://Docs.Example.Org.:8443/guide",
        "api.example.com.",
      ]);

      expect(validateDomainFilter(input, field)).toEqual({
        ok: true,
        domains: [
          "github.com",
          "docs.example.com",
          "api.example.net",
          "docs.example.org",
          "api.example.com",
        ],
      });
      expect(input[0]).toBe("https://GitHub.com/");
    },
  );

  it("preserves absent and empty filters and accepts exactly 20 entries", () => {
    const domains = Array.from({ length: 20 }, (_, i) => `docs-${i}.example`);

    expect(validateDomainFilter(undefined, "include_domains")).toEqual({
      ok: true,
      domains: undefined,
    });
    expect(validateDomainFilter([], "include_domains")).toEqual({
      ok: true,
      domains: [],
    });
    expect(validateDomainFilter(domains, "include_domains")).toEqual({
      ok: true,
      domains,
    });
  });

  it.each(
    [
      null,
      "example.com",
      [null],
      [""],
      ["bad host.example"],
      ["example.com/\tpath"],
      ["ftp://example.com/"],
      ["user@example.com"],
      ["example.com:8080"],
      ["https://example.com:65536/"],
      ["https://example.com:abc/"],
      ["https://user@example.com:8443/"],
      ["example.com.."],
      ["example.123"],
      ["https://example.123:443/"],
      ["-bad.example"],
      ["bad..example"],
      [`${"a".repeat(64)}.example`],
      [Array.from({ length: 4 }, () => "a".repeat(63)).join(".")],
      Array.from({ length: 21 }, () => "example.com"),
    ].map((input) => ({ input })),
  )("rejects invalid filter %#", ({ input }) => {
    const result = validateDomainFilter(input, "exclude_domains");

    expect(result).toMatchObject({
      ok: false,
      status: 400,
      error: {
        error: { code: "invalid_parameter", param: "exclude_domains" },
      },
    });
  });
});
