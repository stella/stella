import { STELLA_API_VERSION_PREFIX } from "@stll/api-contract";

import { routes } from "@/api/http/route";
import { rateLimit } from "@/api/lib/rate-limit/rate-limit";
import { createStandardApiRateLimitOptions } from "@/api/lib/rate-limit/standard-api";

import publish from "./publish";
import read from "./read";

export const pinSyncRoute = routes(
  {
    "/": { POST: publish, GET: read },
  },
  {
    prefix: `${STELLA_API_VERSION_PREFIX}/desktop/pin-sync`,
    middleware: [rateLimit(createStandardApiRateLimitOptions())],
  },
);
