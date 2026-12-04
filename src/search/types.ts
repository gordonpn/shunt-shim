/** Retrieval depth requested from a search provider. */
export type SearchDepth = "basic" | "advanced";

/** Validated gateway search request with defaults applied and snake_case options. */
export interface SearchRequest {
  /** Non-empty query text. */
  readonly query: string;
  /** Maximum number of results to return, from 1 to 20. */
  readonly max_results: number;
  /** Retrieval depth. */
  readonly search_depth: SearchDepth;
  /** Hostnames to include when provided. */
  readonly include_domains?: readonly string[];
  /** Hostnames to exclude when provided. */
  readonly exclude_domains?: readonly string[];
  /** Requested provider override, subject to gateway policy. */
  readonly provider?: string;
}

/** Normalized result from a search provider. */
export interface SearchResultItem {
  /** Display title. */
  readonly title: string;
  /** Canonical result URL. */
  readonly url: string;
  /** Plain-text excerpt. */
  readonly snippet: string;
  /** Publication date, when known. */
  readonly published_date: string | null;
  /** Normalized relevance score, when available. */
  readonly score: number | null;
  /** Provider that returned this result. */
  readonly provider: string;
}

/** Public search response with normalized results and per-item provider attribution. */
export interface SearchResponse {
  /** Unique identifier for the response. */
  readonly id: string;
  /** Query used to produce the results. */
  readonly query: string;
  /** Normalized results in response order. */
  readonly results: readonly SearchResultItem[];
  /** Provider that fulfilled the request. */
  readonly provider: string;
  /** Metering for the successful provider request. */
  readonly usage: {
    /** Provider credits or request units consumed. */
    readonly credits: number;
  };
}

/** Filtering and retrieval features supported by a search provider. */
export interface SearchProviderCapabilities {
  /** Whether domain inclusion and exclusion filters are supported. */
  readonly supportsDomainFilter: boolean;
  /** Whether the provider supports retrieval depth selection. */
  readonly supportsSearchDepth: boolean;
  /** Whether the provider supports freshness filters. */
  readonly supportsFreshness: boolean;
}

/** Identity, capabilities, and cost declarations for a search provider. */
export interface SearchProviderMetadata {
  /** Stable provider identifier. */
  readonly id: string;
  /** Display name of the provider. */
  readonly name: string;
  /** Whether the provider requires a card-backed account. */
  readonly requiresCreditCard: boolean;
  /** Features supported by the provider. */
  readonly capabilities: SearchProviderCapabilities;
  /** Estimates credits or request units for a validated request. */
  readonly estimateCost: (req: SearchRequest) => number;
}

/** Failure reasons eligible for retry when the active routing policy allows it. */
type RetryEligibleSearchErrorReason =
  | "rate_limit_exceeded"
  | "quota_exceeded"
  | "upstream_unavailable"
  | "upstream_timeout"
  | "network_error"
  | "invalid_upstream_response";

/** Machine-readable classification for a search execution failure. */
export type SearchErrorReason =
  | RetryEligibleSearchErrorReason
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "policy_quarantine"
  | "client_cancelled";

/** Metadata shared by retryable and terminal search failures. */
interface SearchErrorDetails {
  /** Description of the failure. */
  readonly message: string;
  /** Provider associated with the failure, if any. */
  readonly provider?: string;
  /** HTTP status associated with the failure, if available. */
  readonly status?: number;
}

/** Classified execution failure with an explicit retry decision, separate from HTTP error payloads. */
export type SearchError = SearchErrorDetails &
  (
    | {
        /** Failure reason eligible for retry. */
        readonly reason: RetryEligibleSearchErrorReason;
        /** Whether the failure allows retry under the active policy. */
        readonly retryable: true;
        /** Retry-After field value, if reported. */
        readonly retryAfter?: string;
      }
    | {
        /** Failure reason, including eligible reasons denied a retry by current request policy. */
        readonly reason: SearchErrorReason;
        /** Whether the failure allows retry under the active policy. */
        readonly retryable: false;
      }
  );
