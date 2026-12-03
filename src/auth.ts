// Hash both inputs to equal-size buffers so Workers' native comparator accepts
// different token lengths. This avoids content-dependent string comparisons;
// hashing time can still depend on input length.
export async function constantTimeTokenEqual(
  left: string,
  right: string,
): Promise<boolean> {
  const encoder = new TextEncoder();
  const [leftHash, rightHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  return crypto.subtle.timingSafeEqual(leftHash, rightHash);
}

export const DEFAULT_CLIENT_LABEL = "default";

const CLIENT_LABEL_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;

/**
 * Parsed gateway credential associating a client label with its bearer secret.
 */
export interface GatewayTokenEntry {
  readonly label: string;
  readonly token: string;
}

/**
 * Parses comma-separated gateway token entries supporting optional `<label>:<secret>` prefixes.
 *
 * Unlabeled entries default to `"default"`. Labeled entries with invalid labels or empty
 * secrets are ignored. Duplicate secrets keep the first valid entry.
 *
 * @param raw - Raw environment secret string.
 * @returns Deduplicated array of valid token entries.
 */
export function parseGatewayTokenEntries(
  raw: string | undefined,
): GatewayTokenEntry[] {
  if (!raw) {
    return [];
  }
  const seenTokens = new Set<string>();
  const entries: GatewayTokenEntry[] = [];
  for (const rawPart of raw.split(",")) {
    const part = rawPart.trim();
    if (!part) {
      continue;
    }
    const colonIndex = part.indexOf(":");
    let label = DEFAULT_CLIENT_LABEL;
    let token = part;
    if (colonIndex !== -1) {
      label = part.slice(0, colonIndex).trim();
      token = part.slice(colonIndex + 1).trim();
      if (!token || !CLIENT_LABEL_PATTERN.test(label)) {
        continue;
      }
    }
    if (!seenTokens.has(token)) {
      seenTokens.add(token);
      entries.push({ label, token });
    }
  }
  return entries;
}

/**
 * Parses a comma-separated gateway token configuration into distinct non-empty tokens.
 *
 * @param raw - Raw environment secret string.
 * @returns Deduplicated array of trimmed, non-empty tokens.
 */
export function parseGatewayTokens(raw: string | undefined): string[] {
  return parseGatewayTokenEntries(raw).map((entry) => entry.token);
}

/**
 * Matches a candidate token against configured labeled entries using constant-time digests.
 *
 * Evaluates all entries without short-circuiting so response timing does not depend on slot order.
 *
 * @param token - Caller-supplied credential.
 * @param configuredEntries - Allowed labeled gateway token entries.
 * @returns Matched client label, or `undefined` when no entry matches.
 */
export async function resolveGatewayClient(
  token: string,
  configuredEntries: readonly GatewayTokenEntry[],
): Promise<string | undefined> {
  if (configuredEntries.length === 0) {
    return undefined;
  }
  // Evaluate every configured candidate without short-circuiting so response
  // timing does not depend on which slot matched.
  const results = await Promise.all(
    configuredEntries.map((entry) =>
      constantTimeTokenEqual(token, entry.token),
    ),
  );
  const matchedIndex = results.findIndex(Boolean);
  return matchedIndex === -1
    ? undefined
    : configuredEntries[matchedIndex]?.label;
}

/**
 * Compares a candidate token against all configured tokens using constant-time digests.
 *
 * @param token - Caller-supplied credential.
 * @param configuredTokens - Allowed gateway tokens.
 * @returns True if the candidate matches any configured token.
 */
export async function matchesAnyGatewayToken(
  token: string,
  configuredTokens: readonly string[],
): Promise<boolean> {
  if (configuredTokens.length === 0) {
    return false;
  }
  // Evaluate every configured candidate without short-circuiting so response
  // timing does not depend on which slot matched.
  const results = await Promise.all(
    configuredTokens.map((candidate) =>
      constantTimeTokenEqual(token, candidate),
    ),
  );
  return results.some(Boolean);
}
