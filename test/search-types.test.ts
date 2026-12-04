import { expectTypeOf, it } from "vitest";
import type { SearchResultItem as NormalizerResult } from "../src/search/normalizer.js";
import type { SearchProvider } from "../src/search/provider.js";
import type {
  routeSearchRequest,
  SearchRouteResult,
} from "../src/search/router.js";
import type {
  SearchError,
  SearchErrorReason,
  SearchProviderMetadata,
  SearchRequest,
  SearchResponse,
  SearchResultItem,
} from "../src/search/types.js";

it("shares the canonical result and provider contracts with search consumers", () => {
  expectTypeOf<NormalizerResult>().toEqualTypeOf<SearchResultItem>();
  expectTypeOf<SearchProvider>().toExtend<SearchProviderMetadata>();
  expectTypeOf<
    Parameters<SearchProvider["search"]>[0]
  >().toEqualTypeOf<SearchRequest>();
  expectTypeOf<SearchResponse["results"]>().toEqualTypeOf<
    readonly SearchResultItem[]
  >();
  expectTypeOf<SearchRequest["provider"]>().toEqualTypeOf<string | undefined>();
  expectTypeOf<
    Extract<SearchError, { retryable: true }>["retryAfter"]
  >().toEqualTypeOf<string | undefined>();
});

it("keeps the legacy router boundary separate from the canonical contracts", () => {
  type RouterRequest = Parameters<typeof routeSearchRequest>[0];
  type RouterSuccess = Extract<SearchRouteResult, { ok: true }>["data"];
  type RouterFailure = Extract<SearchRouteResult, { ok: false }>["error"];

  expectTypeOf<SearchRequest>().not.toExtend<RouterRequest>();
  expectTypeOf<RouterSuccess>().not.toExtend<SearchResponse>();
  expectTypeOf<RouterFailure>().not.toExtend<SearchError>();
});

it("only allows eligible reasons to be classified as retryable", () => {
  expectTypeOf<
    Extract<SearchError, { retryable: true }>["reason"]
  >().toEqualTypeOf<
    | "rate_limit_exceeded"
    | "quota_exceeded"
    | "upstream_unavailable"
    | "upstream_timeout"
    | "network_error"
    | "invalid_upstream_response"
  >();
  expectTypeOf<
    Extract<SearchError, { retryable: false }>["reason"]
  >().toEqualTypeOf<SearchErrorReason>();
});
