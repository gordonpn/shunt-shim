import { type ApiError, createErrorResponse } from "../errors.js";
import { readRequestBodyWithLimit } from "../validation.js";
import { validateDomainFilter } from "./domain-filter.js";
import type { SearchDepth, SearchRequest } from "./types.js";

/** Maximum raw search request body accepted before JSON parsing. */
export const SEARCH_MAX_BODY_BYTES = 1024 * 1024;

const MAX_QUERY_CHARS = 500;
const MIN_RESULTS = 1;
const MAX_RESULTS = 20;
const DEFAULT_MAX_RESULTS = 10;
const DEFAULT_SEARCH_DEPTH: SearchDepth = "basic";
const KNOWN_FIELDS = new Set([
  "query",
  "max_results",
  "search_depth",
  "include_domains",
  "exclude_domains",
  "provider",
]);

type SearchRequestResult =
  | { readonly ok: true; readonly data: SearchRequest }
  | { readonly ok: false; readonly status: 400; readonly error: ApiError };

function invalidParameter(message: string, param: string): SearchRequestResult {
  return {
    ok: false,
    status: 400,
    error: createErrorResponse(
      message,
      "invalid_request_error",
      "invalid_parameter",
      param,
    ),
  };
}

function isSearchRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSearchDepth(value: unknown): value is SearchDepth {
  return value === "basic" || value === "advanced";
}

/**
 * Validates a parsed search body against the canonical request contract.
 *
 * @param body - Parsed JSON value.
 * @returns The validated request, or HTTP 400 details.
 */
export function validateSearchRequest(body: unknown): SearchRequestResult {
  if (!isSearchRecord(body)) {
    return invalidParameter(
      "Search request body must be a JSON object.",
      "body",
    );
  }

  for (const key of Object.keys(body)) {
    if (!KNOWN_FIELDS.has(key)) {
      return {
        ok: false,
        status: 400,
        error: createErrorResponse(
          `Unsupported parameter: ${key}.`,
          "invalid_request_error",
          "unsupported_parameter",
          key,
        ),
      };
    }
  }

  const query = body.query;
  if (typeof query !== "string") {
    return invalidParameter(
      `query must be a string of 1 to ${MAX_QUERY_CHARS} characters.`,
      "query",
    );
  }
  const trimmedQuery = query.trim();
  if (trimmedQuery.length === 0 || [...query].length > MAX_QUERY_CHARS) {
    return invalidParameter(
      `query must be a string of 1 to ${MAX_QUERY_CHARS} characters.`,
      "query",
    );
  }

  let maxResults = DEFAULT_MAX_RESULTS;
  if (body.max_results !== undefined) {
    const value = body.max_results;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < MIN_RESULTS ||
      value > MAX_RESULTS
    ) {
      return invalidParameter(
        `max_results must be an integer from ${MIN_RESULTS} to ${MAX_RESULTS}.`,
        "max_results",
      );
    }
    maxResults = value;
  }

  let searchDepth = DEFAULT_SEARCH_DEPTH;
  if (body.search_depth !== undefined) {
    if (!isSearchDepth(body.search_depth)) {
      return invalidParameter(
        "search_depth must be one of: basic, advanced.",
        "search_depth",
      );
    }
    searchDepth = body.search_depth;
  }

  const includeDomains = validateDomainFilter(
    body.include_domains,
    "include_domains",
  );
  if (!includeDomains.ok) {
    return includeDomains;
  }
  const excludeDomains = validateDomainFilter(
    body.exclude_domains,
    "exclude_domains",
  );
  if (!excludeDomains.ok) {
    return excludeDomains;
  }

  let provider: string | undefined;
  if (body.provider !== undefined) {
    if (
      typeof body.provider !== "string" ||
      body.provider.trim().length === 0
    ) {
      return invalidParameter(
        "provider must be a non-empty string.",
        "provider",
      );
    }
    provider = body.provider.trim();
  }

  return {
    ok: true,
    data: {
      query: trimmedQuery,
      max_results: maxResults,
      search_depth: searchDepth,
      ...(includeDomains.domains !== undefined
        ? { include_domains: includeDomains.domains }
        : {}),
      ...(excludeDomains.domains !== undefined
        ? { exclude_domains: excludeDomains.domains }
        : {}),
      ...(provider !== undefined ? { provider } : {}),
    },
  };
}

/**
 * Parses a raw search body and validates it.
 *
 * @param text - Raw request body text.
 * @returns The validated request, or HTTP 400 details.
 */
export function validateSearchRequestText(text: string): SearchRequestResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      status: 400,
      error: createErrorResponse(
        "Invalid JSON request body",
        "invalid_request_error",
        "invalid_json",
      ),
    };
  }
  return validateSearchRequest(parsed);
}

/**
 * Reads a search request up to the search body ceiling and validates it.
 *
 * @param req - Incoming HTTP request.
 * @returns The validated request, or HTTP 400 or 413 details.
 */
export async function readAndValidateSearchRequest(
  req: Request,
): Promise<
  SearchRequestResult | { ok: false; status: 413 | 400; error: ApiError }
> {
  const body = await readRequestBodyWithLimit(req, SEARCH_MAX_BODY_BYTES, true);
  if (!body.ok) {
    return body;
  }
  return validateSearchRequestText(body.text);
}
