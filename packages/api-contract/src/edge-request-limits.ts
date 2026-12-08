/**
 * The request sizes the edge in front of the API admits. The managed
 * request-inspection rules there refuse a request whose URI path or query
 * string is longer, before the API sees it: `SizeRestrictions_URIPATH` and
 * `SizeRestrictions_QUERYSTRING` of the AWS managed rule group
 * `AWSManagedRulesCommonRuleSet`. Both count encoded bytes.
 *
 * Every route schema and every URL the API builds stays within these; the
 * route census (`apps/api/src/tests/edge-request-limits.census.test.ts`)
 * checks each route's worst case against them.
 */
export const EDGE_REQUEST_LIMITS = {
  uriPathBytes: 1024,
  queryStringBytes: 2048,
} as const;

/**
 * The longest path prefix a deployment serves the API under: the web app's
 * same-origin mount (`<web origin>/api/v1/...`). A path's worst case is
 * counted behind it.
 */
export const LONGEST_API_MOUNT_PREFIX = "/api" as const;
