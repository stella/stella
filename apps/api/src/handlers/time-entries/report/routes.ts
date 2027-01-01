import readTimeEntryReport from "@/api/handlers/time-entries/report/get";
import { routes } from "@/api/http/route";
import { featureAccessGate } from "@/api/lib/auth/feature-access/route";
import { createStandardApiBudget } from "@/api/lib/rate-limit/standard-api";

export const timeEntryReportRoute = routes(
  { "/": { GET: readTimeEntryReport } },
  {
    prefix: "/v1/time-entries/report",
    deployment: { type: "flag", flag: "FEATURE_TIME_BILLING" },
    middleware: [createStandardApiBudget(), featureAccessGate("time-billing")],
  },
);
