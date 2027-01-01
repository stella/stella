import { STELLA_API_VERSION_PREFIX } from "@stll/api-contract";

import { routes } from "@/api/http/route";
import { createStandardApiBudget } from "@/api/lib/rate-limit/standard-api";

import read from "./read";
import report from "./report";

export const desktopPresenceRoute = routes(
  {
    "/": { POST: report, GET: read },
  },
  {
    prefix: `${STELLA_API_VERSION_PREFIX}/desktop/presence`,
    middleware: [createStandardApiBudget()],
  },
);
