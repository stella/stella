import { DESKTOP_RUNNER_PATH } from "@stll/api-contract/desktop-runner";

import { routes } from "@/api/http/route";
import { createStandardApiBudget } from "@/api/lib/rate-limit/standard-api";

import connect from "./connect";

export const desktopRunnerRoute = routes(
  { "/": { GET: connect } },
  {
    prefix: DESKTOP_RUNNER_PATH,
    middleware: [createStandardApiBudget()],
  },
);
