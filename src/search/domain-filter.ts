import { type ApiError, createErrorResponse } from "../errors.js";

const MAX_DOMAINS = 20;
const MAX_HOSTNAME_LENGTH = 253;
const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HTTP_URL_PREFIX = /^https?:\/\//i;

type DomainFilterField = "include_domains" | "exclude_domains";
type DomainFilterResult =
  | { readonly ok: true; readonly domains: readonly string[] | undefined }
  | { readonly ok: false; readonly status: 400; readonly error: ApiError };

function invalidFilter(
  field: DomainFilterField,
  message: string,
): DomainFilterResult {
  return {
    ok: false,
    status: 400,
    error: createErrorResponse(
      message,
      "invalid_request_error",
      "invalid_parameter",
      field,
    ),
  };
}

/** Validates an optional search domain filter and returns normalized hostnames or an HTTP 400 error. */
export function validateDomainFilter(
  value: unknown,
  field: DomainFilterField,
): DomainFilterResult {
  if (value === undefined) {
    return { ok: true, domains: undefined };
  }
  if (!Array.isArray(value) || value.length > MAX_DOMAINS) {
    return invalidFilter(
      field,
      `${field} must be an array of at most ${MAX_DOMAINS} domains.`,
    );
  }

  const domains: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || /[\s\p{Cc}\\]/u.test(entry)) {
      return invalidFilter(
        field,
        `${field} entries must be valid hostnames or HTTP(S) URLs.`,
      );
    }
    const authority = entry
      .replace(HTTP_URL_PREFIX, "")
      .split(/[/?#]/, 1)
      .join("");
    // Validate ports with the URL parser without letting it rewrite the raw hostname.
    const hostname = (
      HTTP_URL_PREFIX.test(entry) && URL.canParse(entry)
        ? authority.replace(/:\d*$/, "")
        : authority
    )
      .replace(/\.$/, "")
      .toLowerCase();
    if (
      hostname.length > MAX_HOSTNAME_LENGTH ||
      /(?:^|\.)\d+$/.test(hostname) ||
      !hostname.split(".").every((label) => HOSTNAME_LABEL.test(label))
    ) {
      return invalidFilter(
        field,
        `${field} entries must be valid hostnames or HTTP(S) URLs.`,
      );
    }
    domains.push(hostname);
  }
  return { ok: true, domains };
}
