import { expectTypeOf, it } from "vitest";
import type { SearchResultItem as NormalizerResult } from "../src/search/normalizer.js";
import type { SearchProvider } from "../src/search/provider.js";
import type {
  SearchError,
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
