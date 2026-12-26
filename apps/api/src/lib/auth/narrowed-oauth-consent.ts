import { isRecord } from "@/api/lib/type-guards";

/**
 * The app an accepting consent answer narrows, or null when the answer grants
 * everything the app asked for.
 */
export const narrowedOAuthConsent = (
  body: unknown,
): { clientId: string; keptScopes: string[] } | null => {
  if (
    !isRecord(body) ||
    body["accept"] !== true ||
    typeof body["scope"] !== "string" ||
    typeof body["oauth_query"] !== "string"
  ) {
    return null;
  }
  const query = new URLSearchParams(body["oauth_query"]);
  const clientId = query.get("client_id");
  const requested = query.get("scope");
  if (clientId === null || requested === null) {
    return null;
  }
  const keptScopes = body["scope"].split(" ");
  const kept = new Set(keptScopes);
  return requested.split(" ").some((scope) => !kept.has(scope))
    ? { clientId, keptScopes }
    : null;
};
