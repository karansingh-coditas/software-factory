/**
 * Classify provider failures so callers can tell infrastructure problems from model behaviour.
 * Pi surfaces provider errors as message text (e.g. `400 [{"error":...}]`, `{"error":{"code":429,...}}`),
 * so this works on text: status codes first, then well-known phrases.
 */
export type ProviderErrorKind = "rate_limit" | "auth" | "bad_request" | "not_found" | "server" | "network" | "unknown";

/** Infrastructure kinds are worth retrying later; they say nothing about model quality. */
export const TRANSIENT_ERROR_KINDS: ReadonlySet<ProviderErrorKind> = new Set(["rate_limit", "server", "network"]);

export function classifyProviderError(message: string): ProviderErrorKind {
  const m = message.toLowerCase();
  const code = /(?:^|\D)(4\d\d|5\d\d)(?:\D|$)/.exec(message)?.[1] ?? /"code"\s*:\s*(\d{3})/.exec(message)?.[1];

  if (code === "429" || /rate.?limit|quota|resource_exhausted|too many requests/.test(m)) return "rate_limit";
  if (code === "401" || code === "403" || /unauthori[sz]ed|permission_denied|invalid api key|api key not valid/.test(m)) return "auth";
  if (code === "404" || /not_found|model .* not found|no such model/.test(m)) return "not_found";
  if (code?.startsWith("5") || /unavailable|overloaded|internal error/.test(m)) return "server";
  if (/econnrefused|econnreset|enotfound|etimedout|fetch failed|socket hang up|network|timed? ?out/.test(m)) return "network";
  if (code === "400" || /invalid_argument|bad request/.test(m)) return "bad_request";
  return "unknown";
}
