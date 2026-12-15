import { STELLA_API_VERSION_PREFIX } from "@stll/api-contract";

import unsubscribeFromEmail from "@/api/handlers/email-unsubscribe/unsubscribe";
import { routes } from "@/api/http/route";
import { rateLimit } from "@/api/lib/rate-limit/rate-limit";
import { createStandardApiRateLimitOptions } from "@/api/lib/rate-limit/standard-api";

/**
 * An email's unsubscribe link carries a signed token instead of a session, so
 * it lives outside the signed-in groups, behind the shared API limiter.
 */
export const emailUnsubscribeRoute = routes(
  {
    "/email-unsubscribe/:token": { POST: unsubscribeFromEmail },
  },
  {
    prefix: STELLA_API_VERSION_PREFIX,
    middleware: [rateLimit(createStandardApiRateLimitOptions())],
  },
);
