import type {
  SearchProviderMetadata,
  SearchRequest,
  SearchResultItem,
} from "./types.js";

export type {
  SearchDepth,
  SearchProviderCapabilities,
  SearchRequest,
  SearchResultItem,
} from "./types.js";

export interface RawSearchExecutionResult {
  readonly provider: string;
  readonly results: readonly SearchResultItem[];
  readonly creditsUsed: number;
  readonly upstreamStatus?: number;
}

export interface SearchProviderEnv {
  readonly TAVILY_API_KEY?: string;
  readonly EXA_API_KEY?: string;
  readonly BRAVE_API_KEY?: string;
  readonly PARALLEL_API_KEY?: string;
  readonly LINKUP_API_KEY?: string;
  readonly PRIMARY_SEARCH_PROVIDER?: string;
  readonly [key: string]: string | undefined;
}

export interface SearchProvider extends SearchProviderMetadata {
  search(
    req: SearchRequest,
    env: SearchProviderEnv,
    signal: AbortSignal,
  ): Promise<RawSearchExecutionResult>;
}

export interface SearchProviderRegistration {
  readonly id: string;
  readonly secretKey: keyof SearchProviderEnv;
  readonly factory: (apiKey: string, env: SearchProviderEnv) => SearchProvider;
}
